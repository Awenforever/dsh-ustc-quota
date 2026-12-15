import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Mount apply() with a host that records event handlers, so the hook can be called for real. */
async function mount(t) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-stream-'))
  process.env.DSH_HOME = home
  mkdirSync(join(home, 'profiles', 'desktop'), { recursive: true })
  writeFileSync(join(home, 'profiles', 'desktop', 'package.json'), '{"name":"desktop"}')
  t.after(() => {
    delete process.env.DSH_HOME
    try { rmSync(home, { recursive: true, force: true }) } catch {}
  })
  const handlers = new Map()
  const ctx = {
    effect: (fn) => { const cleanup = fn(); if (typeof cleanup === 'function') t.after(cleanup) },
    on: (name, handler) => {
      const list = handlers.get(name) || []
      list.push(handler)
      handlers.set(name, list)
    },
    get: (name) => {
      if (name === 'configEditor') return { configuration: () => [], edit: async () => {} }
      if (name === 'credentials') return { resolve: async () => null, set: async () => {}, unset: async () => {} }
      if (name === 'profileContext') return { dir: join(home, 'profiles', 'desktop') }
      return undefined
    },
    webServer: { port: 1, getOrigin: () => 'http://127.0.0.1:1', register: () => () => {} },
  }
  const mod = await import('../index.js')
  mod.apply(ctx, { keys: [] })
  return { handlers, home }
}

test('the stream observer can be consumed without throwing', async (t) => {
  const { handlers } = await mount(t)
  const hooks = handlers.get('llm/stream') || []
  assert.equal(hooks.length > 0, true, 'the plugin must register an llm/stream observer')
  for (const hook of hooks) {
    // 3.4.3 threw ReferenceError: callSession is not defined as soon as a stream was consumed.
    async function* upstream() {
      yield { type: 'text-delta', text: 'hi' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
    const stream = hook({ sessionId: 'session-1', provider: 'ustc-a', model: 'deepseek-flash' }, () => upstream())
    assert.equal(typeof stream[Symbol.asyncIterator], 'function', 'the hook must return an async iterable')
    const chunks = []
    for await (const chunk of stream) chunks.push(chunk)
    assert.equal(chunks.length, 2, 'chunks must pass through unchanged: ' + JSON.stringify(chunks))
    assert.equal(chunks[0].type, 'text-delta')
  }
})

test('the stream observer survives an early break and an error chunk', async (t) => {
  const { handlers } = await mount(t)
  const hooks = handlers.get('llm/stream') || []
  for (const hook of hooks) {
    let closed = false
    async function* upstream() {
      try {
        yield { type: 'text-delta', text: 'a' }
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'boom' } } }
      } finally {
        // Breaking out of the consumer must reach the upstream generator's cleanup.
        closed = true
      }
    }
    const stream = hook({ sessionId: 'session-2', provider: 'ustc-a', model: 'deepseek-flash' }, () => upstream())
    for await (const chunk of stream) {
      assert.ok(chunk && typeof chunk.type === 'string')
      break
    }
    assert.equal(closed, true, 'an early break must close the upstream stream')
  }
})

test('an open stream is counted in flight and released on cancel', async (t) => {
  const { handlers } = await mount(t)
  const hooks = handlers.get('llm/stream') || []
  const mod = await import('../index.js')
  assert.equal(hooks.length > 0, true)
  let release
  const gate = new Promise((resolve) => { release = resolve })
  async function* upstream() {
    yield { type: 'text-delta', text: 'a' }
    await gate
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  try {
    for (const hook of hooks) {
      const stream = hook({ sessionId: 'session-inflight', provider: 'ustc-inflight-a', model: 'deepseek-flash' }, () => upstream())
      const it = stream[Symbol.asyncIterator]()
      const first = await it.next()
      assert.equal(first.done, false)
      assert.equal(mod.inFlightOf('ustc-inflight-a'), 1, 'an open stream is in flight')
      await it.return()
      assert.equal(mod.inFlightOf('ustc-inflight-a'), 0, 'cancelling releases the in-flight count')
    }
  } finally {
    release()
  }
})

test('a burst of fresh allocations spreads by in-flight streams instead of one key', async (t) => {
  const { handlers } = await mount(t)
  const hooks = handlers.get('llm/stream') || []
  const mod = await import('../index.js')
  assert.equal(hooks.length > 0, true)
  const hook = hooks[0]
  const key = (provider, ratio) => ({ provider, blocked: false, windows: [{ id: '3h', ratio }, { id: '12h', ratio }] })
  // b has the largest headroom; by headroom alone every fresh allocation would choose b.
  const keys = [key('ustc-a', 0.5), key('ustc-b', 0.1), key('ustc-c', 0.3)]
  let release
  const gate = new Promise((resolve) => { release = resolve })
  async function* upstream() {
    yield { type: 'text-delta', text: 'x' }
    await gate
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const open = async (provider) => {
    const stream = hook({ sessionId: 'burst-' + provider, provider, model: 'deepseek-flash' }, () => upstream())
    const it = stream[Symbol.asyncIterator]()
    await it.next()
    return it
  }
  const openStreams = []
  try {
    openStreams.push(await open('ustc-b'))
    assert.equal(mod.inFlightOf('ustc-b'), 1)
    // b is busy with a stream: the next fresh conversation must go to another comfortable key.
    const first = mod.pickPoolKey(keys, 'burst-session-1')
    assert.equal(first.provider, 'ustc-c', 'picks the least in-flight comfortable key, not the single most empty: ' + JSON.stringify(first))
    openStreams.push(await open('ustc-c'))
    const second = mod.pickPoolKey(keys, 'burst-session-2')
    assert.equal(second.provider, 'ustc-a', 'next fresh allocation goes to the remaining idle key: ' + JSON.stringify(second))
    openStreams.push(await open('ustc-a'))
    const third = mod.pickPoolKey(keys, 'burst-session-3')
    assert.equal(third.provider, 'ustc-b', 'with every key at one stream, headroom decides: ' + JSON.stringify(third))
  } finally {
    release()
    for (const it of openStreams) await it.return()
  }
  for (const p of ['ustc-a', 'ustc-b', 'ustc-c']) assert.equal(mod.inFlightOf(p), 0, 'all counts released: ' + p)
})
