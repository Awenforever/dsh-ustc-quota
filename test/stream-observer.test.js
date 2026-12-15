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

test('an existing conversation sheds off a congested key even below the quota wall', async (t) => {
  const { handlers } = await mount(t)
  const hook = (handlers.get('llm/stream') || [])[0]
  const mod = await import('../index.js')
  assert.ok(hook, 'stream hook mounted')
  const now = Date.now()
  const key = (provider, ratio) => ({
    provider, blocked: false,
    windows: [
      { id: '3h', limit: 30, used: 30 * ratio, ratio, resetAt: '2026-12-16T00:00:00+08:00' },
      { id: '12h', limit: 70, used: 70 * ratio, ratio, resetAt: '2026-12-16T12:00:00+08:00' },
    ],
  })
  // All conversations sit on ustc-a; it is NOT near its wall (30% / 20%). b and c are empty.
  const keys = [key('ustc-a', 0.3), key('ustc-b', 0.2), key('ustc-c', 0.25)]
  const allowed = new Set(keys.map((k) => k.provider))
  const current = { provider: 'ustc-a', model: 'deepseek-flash' }
  const quiet = mod.nextSelectionFor(current, keys, 'shed-session-quiet', { allowed, fresh: false, now })
  assert.equal(quiet.changed, false, 'without concurrency pressure an existing conversation stays (wall-below no migration): ' + JSON.stringify(quiet))
  assert.equal(quiet.reason, 'sticky')
  // Two streams are now live on ustc-a (other conversations), none anywhere else.
  let release
  const gate = new Promise((resolve) => { release = resolve })
  async function* upstream() {
    yield { type: 'text-delta', text: 'x' }
    await gate
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const open = async (provider) => {
    const stream = hook({ sessionId: 'busy-' + provider, provider, model: 'deepseek-flash' }, () => upstream())
    const it = stream[Symbol.asyncIterator]()
    await it.next()
    return it
  }
  const opened = []
  try {
    opened.push(await open('ustc-a'))
    opened.push(await open('ustc-a'))
    assert.equal(mod.inFlightOf('ustc-a'), 2)
    const moved = mod.nextSelectionFor(current, keys, 'shed-session-quiet', { allowed, fresh: false, now: Date.now() })
    assert.equal(moved.changed, true, 'a congested key must shed below the wall: ' + JSON.stringify(moved))
    assert.equal(moved.reason, 'congestion')
    assert.equal(moved.provider, 'ustc-b', 'it moves to the most idle comfortable neighbour (largest absolute headroom): ' + JSON.stringify(moved))
    // Now ustc-b has a stream too: the next shed goes to the remaining idle key, not to ustc-b.
    opened.push(await open('ustc-b'))
    const next = mod.nextSelectionFor(current, keys, 'shed-session-second', { allowed, fresh: false, now: Date.now() })
    assert.equal(next.changed, true)
    assert.equal(next.provider, 'ustc-c', 'shedding spreads, it does not pile everyone on one neighbour: ' + JSON.stringify(next))
  } finally {
    release()
    for (const it of opened) await it.return()
  }
  for (const p of ['ustc-a', 'ustc-b', 'ustc-c']) assert.equal(mod.inFlightOf(p), 0, 'released: ' + p)
})
