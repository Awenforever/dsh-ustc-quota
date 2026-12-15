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

test('a congested key below the wall NEVER moves an existing conversation (cache protection)', async (t) => {
  const { handlers } = await mount(t)
  const hook = (handlers.get('llm/stream') || [])[0]
  const mod = await import('../index.js')
  assert.ok(hook, 'stream hook mounted')
  const now = Date.now()
  const key = (provider, ratio) => ({
    provider, blocked: false,
    windows: [
      { id: '3h', limit: 30, used: 30 * ratio, ratio, resetAt: '2026-12-16T12:00:00+08:00' },
      { id: '12h', limit: 70, used: 70 * ratio, ratio, resetAt: '2026-12-16T12:00:00+08:00' },
    ],
  })
  // 2026-12-16 00:10 field report: after the midnight reset every key sat at 5-32%, yet a session
  // on flh was repeatedly switched to wjh/lxy while 3.18.0 shed "congested" keys below the wall.
  // 3.19.0: below the wall nothing but the wall (or reserve/failure) may move a conversation.
  const keys = [key('ustc-a', 0.3), key('ustc-b', 0.2), key('ustc-c', 0.25)]
  const allowed = new Set(keys.map((k) => k.provider))
  const current = { provider: 'ustc-a', model: 'deepseek-flash' }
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
    opened.push(await open('ustc-a'))
    assert.equal(mod.inFlightOf('ustc-a'), 3, 'three live streams on the current key')
    assert.equal(mod.inFlightOf('ustc-b'), 0)
    const stayed = mod.nextSelectionFor(current, keys, 'no-shed-session', { allowed, fresh: false, now: Date.now() })
    assert.equal(stayed.changed, false, 'busy but below the wall: the conversation must stay (cache first): ' + JSON.stringify(stayed))
    assert.equal(stayed.reason, 'sticky')
    assert.equal(mod.congestionShed, undefined, 'the below-wall congestion shedding is gone')
  } finally {
    release()
    for (const it of opened) await it.return()
  }
  for (const p of ['ustc-a']) assert.equal(mod.inFlightOf(p), 0, 'released: ' + p)
})

test('with every key at the wall the conversation drains its current key instead of ping-ponging', async () => {
  const mod = await import('../index.js')
  const now = 9_000_000
  const win = (id, limit, used) => ({ id, limit, used, ratio: used / limit, resetAt: '2026-12-16T00:00:00+08:00' })
  // 2026-12-16 23:53 field report (session-dbd5bf62): flh 12h 91%/24h 91%, lxy 12h 91%, lja 12h 92%,
  // wmw/wjh already exhausted. The old code hopped flh -> lxy -> flh -> lja within two minutes.
  const keys = [
    { provider: 'ustc-wmw', enabled: true, blocked: true, windows: [win('3h', 30, 15.5), win('12h', 70, 60), win('24h', 100, 100.02)] },
    { provider: 'ustc-wjh', enabled: true, windows: [win('3h', 30, 16.5), win('12h', 70, 67.2), win('24h', 100, 100.07)] },
    { provider: 'ustc-lja', enabled: true, windows: [win('3h', 30, 20.1), win('12h', 70, 65.6)] },
    { provider: 'ustc-lxy', enabled: true, windows: [win('3h', 30, 19.8), win('12h', 70, 63.7)] },
    { provider: 'ustc-flh', enabled: true, windows: [win('3h', 30, 24.3), win('12h', 70, 63.7), win('24h', 100, 91.0)] },
  ]
  const allowed = new Set(keys.map((k) => k.provider))
  const current = { provider: 'ustc-flh', model: 'deepseek-flash' }
  for (let i = 0; i < 4; i += 1) {
    const stayed = mod.nextSelectionFor(current, keys, 'ping-pong-session', { allowed, fresh: false, now: now + i * 30_000 })
    assert.equal(stayed.changed, false, 'all keys are critical: stay on flh and drain it (step ' + i + '): ' + JSON.stringify(stayed))
    assert.equal(stayed.provider, 'ustc-flh')
  }
  // Once the current key reaches its reserve (2% of 70 = 1.4; 68.9 used leaves 1.1), it moves.
  const drained = keys.map((k) => k.provider === 'ustc-flh'
    ? { ...k, windows: [win('3h', 30, 28.0), { ...win('12h', 70, 68.9), ratio: 68.9 / 70 }, win('24h', 100, 95)] }
    : k)
  const moved = mod.nextSelectionFor(current, drained, 'ping-pong-session', { allowed, fresh: false, now: now + 120_000 })
  assert.equal(moved.changed, true, 'reserve reached: leave the drained key: ' + JSON.stringify(moved))
  assert.equal(moved.reason, 'reserve')
  assert.notEqual(moved.provider, 'ustc-flh')
})

test('a blocked key at the wall still moves when another key is comfortable', async () => {
  const mod = await import('../index.js')
  const win = (id, limit, used) => ({ id, limit, used, ratio: used / limit })
  const keys = [
    { provider: 'ustc-a', enabled: true, windows: [win('12h', 70, 63.5)] },
    { provider: 'ustc-b', enabled: true, windows: [win('12h', 70, 20)] },
  ]
  const allowed = new Set(['ustc-a', 'ustc-b'])
  const moved = mod.nextSelectionFor({ provider: 'ustc-a', model: 'm' }, keys, 'wall-comfortable', { allowed, fresh: false, now: 10_000_000 })
  assert.equal(moved.changed, true, 'a key at the wall moves to a comfortable neighbour: ' + JSON.stringify(moved))
  assert.equal(moved.provider, 'ustc-b')
})
