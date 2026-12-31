import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Drive the real agent/pre-step hook against a stubbed gateway, one scenario per branch.
 *
 * nextSelectionFor is unit-tested elsewhere; what was never tested is whether the HOOK is
 * wired to it. A TDZ ReferenceError inside the hook body was swallowed by its catch-all and
 * the pool silently made no decision for weeks worth of releases, while every unit test stayed
 * green. These tests call the hook the host calls, with quota answers chosen per key.
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function mount(t, options = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-pre-step-'))
  process.env.DSH_HOME = home
  mkdirSync(join(home, 'profiles', 'desktop'), { recursive: true })
  writeFileSync(join(home, 'profiles', 'desktop', 'package.json'), '{"name":"desktop"}')
  t.after(() => {
    delete process.env.DSH_HOME
    try { rmSync(home, { recursive: true, force: true }) } catch {}
  })

  const keys = options.keys || []
  const ratios = options.ratios || {}
  const providers = Object.fromEntries(keys.map((k) => {
    const rawModels = Array.isArray(k.models) ? k.models : options.models
    const models = (Array.isArray(rawModels) ? rawModels : ['deepseek-flash'])
      .map((id) => (typeof id === 'string' ? { id } : id))
    return ['ustc-' + k.id, {
      apiKeyEnv: k.credential,
      baseURL: 'https://api.llm.ustc.edu.cn/',
      models,
    }]
  }))

  const hooks = new Map()
  const routes = new Map()
  const ctx = {
    effect: (fn) => { const cleanup = fn(); if (typeof cleanup === 'function') t.after(cleanup) },
    on: (name, handler) => {
      const list = hooks.get(name) || []
      list.push(handler)
      hooks.set(name, list)
    },
    get: (name) => {
      if (name === 'configEditor') {
        return {
          configuration: () => [
            { entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers } } } },
            { entry: { options: { name: '@deepseek-ai/dsh-agent-default-model', config: { provider: 'ustc-' + (keys[0] && keys[0].id), model: 'deepseek-flash' } } } },
          ],
          edit: async (entry, mutate) => {
            const next = mutate(entry.options.config)
            for (const id of Object.keys(providers)) delete providers[id]
            for (const [id, definition] of Object.entries((next && next.providers) || {})) providers[id] = definition
          },
        }
      }
      if (name === 'credentials') {
        if (options.noCredentials === true) return undefined
        return {
          // The stub fetch maps authorization back to a key, so each provider can answer with
          // its own quota instead of sharing one number.
          resolve: async (ref) => ({ value: 'sk-' + String(ref) }),
          set: async () => {},
          unset: async () => {},
        }
      }
      if (name === 'profileContext') return { dir: join(home, 'profiles', 'desktop') }
      if (name === 'connection') return { requestRejection: () => null }
      if (name === 'agents') return options.agents || { get: () => null, list: () => [] }
      if (name === 'sessionController') return { list: async () => ({ items: [] }), create: async () => ({ sessionId: 's' }), prompt: async () => true }
      if (name === 'llm') return options.llm
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'ustc-' + (keys[0] && keys[0].id), model: 'deepseek-flash' }), saveSelection: async () => {} }
      return undefined
    },
    webServer: { port: 1, getOrigin: () => 'http://127.0.0.1:1', register: (route) => { routes.set(route.path, route); return () => {} } },
  }

  const fetchCounts = {}
  const realFetch = globalThis.fetch
  const defaultFetch = async (url, init) => {
    const auth = String((init && init.headers && init.headers.authorization) || '')
    const ref = auth.replace(/^Bearer\s+sk-/, '')
    fetchCounts[ref] = (fetchCounts[ref] || 0) + 1
    const ratio = Object.prototype.hasOwnProperty.call(ratios, ref) ? ratios[ref] : 0.1
    const pressure = options.pressures && Object.prototype.hasOwnProperty.call(options.pressures, ref) ? options.pressures[ref] : null
    const body = { info: { spend: ratio * 100, max_budget: 100, budget_duration: '3h', budget_reset_at: new Date(Date.now() + 3600_000).toISOString(), ...(pressure || {}) } }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  globalThis.fetch = typeof options.fetchImpl === 'function' ? options.fetchImpl : defaultFetch
  t.after(() => { globalThis.fetch = realFetch })

  const mod = await import('../index.js')
  mod.apply(ctx, { ...(options.config || {}), keys })
  // The snapshot is filled by an effect-driven refresh; give it a tick before the hook runs.
  await sleep(40)
  return { hooks, routes, fetchCounts, home, providers }
}

const j = (routes, path) => new Promise((resolve) => {
  const route = routes.get(path)
  const response = { statusCode: 200, writeHead(c) { this.statusCode = c; return this }, end(b) { resolve(b ? JSON.parse(String(b)) : {}) }, on() {} }
  route.handler({ method: 'GET', url: path, headers: { host: '127.0.0.1:1', origin: 'http://127.0.0.1:1' }, socket: { remoteAddress: '127.0.0.1' }, on() {} }, response)
})

const preStep = (hooks) => {
  const list = hooks.get('agent/pre-step') || []
  assert.equal(list.length > 0, true, 'the plugin must register agent/pre-step')
  return list
}

const makeAgent = (provider, sessionId = 'session-pre-step') => {
  const selects = []
  return {
    selects,
    agent: {
      session: { id: sessionId },
      options: { subagentDepth: 0 },
      model: { current: () => ({ provider, model: 'deepseek-flash' }), select: (choice) => selects.push(choice) },
    },
  }
}

const twoKeys = [
  { id: 'a', credential: 'USTC_POOL_A_API_KEY' },
  { id: 'b', credential: 'USTC_POOL_B_API_KEY' },
]

test('S-sticky: a healthy conversation below the wall keeps its key', async (t) => {
  const { hooks } = await mount(t, { keys: twoKeys, ratios: { USTC_POOL_A_API_KEY: 0.2, USTC_POOL_B_API_KEY: 0.1 } })
  const { agent, selects } = makeAgent('ustc-a')
  // Establish affinity first (a new conversation is allocated), then assert that the next wake --
  // which the host reports as step 1 again -- does NOT move it.
  for (const hook of preStep(hooks)) await hook({ agent, step: 1 }, () => {})
  const afterFirst = selects.length
  for (const hook of preStep(hooks)) await hook({ agent, step: 1 }, () => {})
  assert.equal(selects.length, afterFirst, 'a healthy key must not be disturbed on the next wake: ' + JSON.stringify(selects))
})

test('S1 wall: a conversation on a key inside its absolute reserve moves on the next step', async (t) => {
  // The stub reports a $100 3h window: 0.98 leaves $2, inside the $3 absolute reserve. (3.32.0:
  // 0.95 leaving $5 is no longer a wall — see pool-select absolute-unit tests.)
  const { hooks } = await mount(t, { keys: twoKeys, ratios: { USTC_POOL_A_API_KEY: 0.98, USTC_POOL_B_API_KEY: 0.1 } })
  const { agent, selects } = makeAgent('ustc-a')
  for (const hook of preStep(hooks)) await hook({ agent, step: 6 }, () => {})
  assert.equal(selects.length, 1, 'the hook must select once: ' + JSON.stringify(selects))
  assert.equal(selects[0].provider, 'ustc-b', 'it must move off the key at the wall: ' + JSON.stringify(selects))
})

test('S2 blocked: blocking the key in use moves the conversation next step', async (t) => {
  const { hooks, routes } = await mount(t, { keys: twoKeys, ratios: { USTC_POOL_A_API_KEY: 0.2, USTC_POOL_B_API_KEY: 0.1 } })
  const enable = routes.get('/plugins/dsh-ustc-quota/key/enable')
  assert.ok(enable !== undefined, 'the enable route must exist')
  const reply = await new Promise((resolve) => {
    const response = {
      statusCode: 200, headersSent: false, writableEnded: false, destroyed: false,
      writeHead(code) { this.statusCode = code; return this },
      end(body) { this.writableEnded = true; resolve({ status: this.statusCode, body: String(body || '') }) },
      on() {},
    }
    enable.handler({
      method: 'POST', url: '/plugins/dsh-ustc-quota/key/enable',
      headers: { host: '127.0.0.1:1', 'content-type': 'application/json', origin: 'http://127.0.0.1:1' },
      socket: { remoteAddress: '127.0.0.1' },
      on: (event, handler) => { if (event === 'data') handler(Buffer.from(JSON.stringify({ id: 'a', enabled: false }))); if (event === 'end') handler() },
    }, response)
  })
  assert.equal(JSON.parse(reply.body).enabled, false, reply.body)
  await sleep(40)
  const { agent, selects } = makeAgent('ustc-a', 'session-blocked')
  for (const hook of preStep(hooks)) await hook({ agent, step: 3 }, () => {})
  assert.equal(selects.length, 1, 'a blocked key must not be kept: ' + JSON.stringify(selects))
  assert.equal(selects[0].provider, 'ustc-b', JSON.stringify(selects))
})

test('S5 all blocked: no throw, no bogus move', async (t) => {
  const { hooks, routes } = await mount(t, { keys: twoKeys, ratios: { USTC_POOL_A_API_KEY: 0.2, USTC_POOL_B_API_KEY: 0.1 } })
  const enable = routes.get('/plugins/dsh-ustc-quota/key/enable')
  for (const id of ['a', 'b']) {
    await new Promise((resolve) => {
      const response = { statusCode: 200, headersSent: false, writableEnded: false, destroyed: false, writeHead(c) { this.statusCode = c; return this }, end() { this.writableEnded = true; resolve() }, on() {} }
      enable.handler({
        method: 'POST', url: '/plugins/dsh-ustc-quota/key/enable',
        headers: { host: '127.0.0.1:1', 'content-type': 'application/json', origin: 'http://127.0.0.1:1' },
        socket: { remoteAddress: '127.0.0.1' },
        on: (event, handler) => { if (event === 'data') handler(Buffer.from(JSON.stringify({ id, enabled: false }))); if (event === 'end') handler() },
      }, response)
    })
  }
  await sleep(40)
  const { agent, selects } = makeAgent('ustc-a', 'session-all-blocked')
  let called = 0
  for (const hook of preStep(hooks)) await hook({ agent, step: 4 }, () => { called += 1 })
  assert.equal(called, 1, 'the step must continue even when nothing is usable')
  assert.deepEqual(selects, [], 'with no usable key there is nothing to select: ' + JSON.stringify(selects))
})


test('S3 422: a key rejected for budget is left on the next step', async (t) => {
  const keys = [{ id: 'r1', credential: 'USTC_POOL_R1_API_KEY' }, { id: 'r2', credential: 'USTC_POOL_R2_API_KEY' }]
  const { hooks } = await mount(t, { keys, ratios: { USTC_POOL_R1_API_KEY: 0.2, USTC_POOL_R2_API_KEY: 0.1 } })
  for (const hook of hooks.get('llm/stream') || []) {
    async function* upstream() {
      yield { type: 'text-delta', text: 'x' }
      yield { type: 'finish', reason: { kind: 'error', failure: { message: '422: {"message":"ExceededBudget: Key over 3h budget. Spend=$30.4684, Limit=$30.00","type":"budget_exceeded","code":"422"}' } } }
    }
    const stream = hook({ sessionId: 'session-422', provider: 'ustc-r1', model: 'deepseek-flash' }, () => upstream())
    for await (const chunk of stream) { void chunk }
  }
  const { agent, selects } = makeAgent('ustc-r1', 'session-422')
  for (const hook of preStep(hooks)) await hook({ agent, step: 7 }, () => {})
  assert.equal(selects.length, 1, 'a budget-rejected key must not be kept: ' + JSON.stringify(selects))
  assert.equal(selects[0].provider, 'ustc-r2', JSON.stringify(selects))
})

test('S3 500: a server error must not cost the key its place', async (t) => {
  const keys = [{ id: 's1', credential: 'USTC_POOL_S1_API_KEY' }, { id: 's2', credential: 'USTC_POOL_S2_API_KEY' }]
  const { hooks } = await mount(t, { keys, ratios: { USTC_POOL_S1_API_KEY: 0.2, USTC_POOL_S2_API_KEY: 0.1 } })
  for (const hook of hooks.get('llm/stream') || []) {
    async function* upstream() {
      yield { type: 'text-delta', text: 'x' }
      yield { type: 'finish', reason: { kind: 'error', failure: { message: '500: upstream connect error' } } }
    }
    const stream = hook({ sessionId: 'session-500', provider: 'ustc-s1', model: 'deepseek-flash' }, () => upstream())
    for await (const chunk of stream) { void chunk }
  }
  const { agent, selects } = makeAgent('ustc-s1', 'session-500')
  // Warm the affinity, then require that the 500 leaves the conversation where it is.
  for (const hook of preStep(hooks)) await hook({ agent, step: 1 }, () => {})
  const afterWarm = selects.length
  for (const hook of preStep(hooks)) await hook({ agent, step: 2 }, () => {})
  assert.equal(selects.length, afterWarm, 'a 500 is not the key\'s fault: ' + JSON.stringify(selects))
})

test('S6 delete-in-use: a conversation moves off a deleted key', async (t) => {
  const keys = [{ id: 'd1', credential: 'USTC_POOL_D1_API_KEY' }, { id: 'd2', credential: 'USTC_POOL_D2_API_KEY' }]
  const { hooks, routes } = await mount(t, { keys, ratios: { USTC_POOL_D1_API_KEY: 0.2, USTC_POOL_D2_API_KEY: 0.1 } })
  const del = routes.get('/plugins/dsh-ustc-quota/key/delete')
  assert.ok(del !== undefined, 'the delete route must exist')
  const reply = await new Promise((resolve) => {
    const response = { statusCode: 200, headersSent: false, writableEnded: false, destroyed: false, writeHead(c) { this.statusCode = c; return this }, end(b) { this.writableEnded = true; resolve({ status: this.statusCode, body: String(b || '') }) }, on() {} }
    del.handler({
      method: 'POST', url: '/plugins/dsh-ustc-quota/key/delete',
      headers: { host: '127.0.0.1:1', 'content-type': 'application/json', origin: 'http://127.0.0.1:1' },
      socket: { remoteAddress: '127.0.0.1' },
      on: (event, handler) => { if (event === 'data') handler(Buffer.from(JSON.stringify({ id: 'd1' }))); if (event === 'end') handler() },
    }, response)
  })
  assert.equal(JSON.parse(reply.body).removed, 'd1', reply.body)
  await sleep(40)
  const { agent, selects } = makeAgent('ustc-d1', 'session-deleted')
  for (const hook of preStep(hooks)) await hook({ agent, step: 9 }, () => {})
  const err = (await j(routes, '/plugins/dsh-ustc-quota/pool/last')).stepError
  assert.equal(selects.length, 1, 'a conversation must not be stranded on a deleted key: ' + JSON.stringify({ selects, err }))
  assert.equal(selects[0].provider, 'ustc-d2', JSON.stringify(selects))
})


test('S4 resume: a conversation returning after a gap re-polls its own key', async (t) => {
  const keys = [{ id: 'x1', credential: 'USTC_POOL_X1_API_KEY' }, { id: 'x2', credential: 'USTC_POOL_X2_API_KEY' }]
  const { hooks, fetchCounts } = await mount(t, { keys, ratios: { USTC_POOL_X1_API_KEY: 0.2, USTC_POOL_X2_API_KEY: 0.1 } })
  const realNow = Date.now
  let clock = realNow()
  Date.now = () => clock
  t.after(() => { Date.now = realNow })
  const { agent } = makeAgent('ustc-x1', 'session-resume')
  for (const hook of preStep(hooks)) await hook({ agent, step: 12 }, () => {})
  const before = fetchCounts.USTC_POOL_X1_API_KEY || 0
  // 31 seconds later the conversation counts as resumed: its key may have been spent while it was
  // idle, so the hook must re-poll THAT key before deciding -- and only that one.
  const otherBefore = fetchCounts.USTC_POOL_X2_API_KEY || 0
  clock += 31_000
  for (const hook of preStep(hooks)) await hook({ agent, step: 13 }, () => {})
  const after = fetchCounts.USTC_POOL_X1_API_KEY || 0
  assert.ok(after > before, 'a resumed step must re-poll the conversation key: ' + JSON.stringify({ before, after }))
  assert.equal(fetchCounts.USTC_POOL_X2_API_KEY || 0, otherBefore, 'and it must not re-poll the other keys: ' + JSON.stringify(fetchCounts))
})

test('S7 rotation decision: hold a healthy default, move one at the wall', async () => {
  const mod = await import('../index.js')
  const healthy = { provider: 'ustc-h1', enabled: true, windows: [{ id: '12h', ratio: 0.42 }] }
  const walled = { provider: 'ustc-w1', enabled: true, windows: [{ id: '12h', ratio: 0.91 }] }
  const blocked = { provider: 'ustc-b1', enabled: false, windows: [{ id: '12h', ratio: 0.10 }] }
  assert.equal(mod.mustRotateDefault(healthy, false), false, 'a healthy default must be held: ' + JSON.stringify(healthy))
  assert.equal(mod.mustRotateDefault(walled, false), true, 'a default at the wall must move: ' + JSON.stringify(walled))
  assert.equal(mod.mustRotateDefault(blocked, false), true, 'a blocked default must move: ' + JSON.stringify(blocked))
  assert.equal(mod.mustRotateDefault(undefined, true), true, 'a default whose key was deleted must move')
  assert.equal(mod.mustRotateDefault(undefined, false), true, 'a pool with no default must seed one')
})

test('a profile without a credentials service says so instead of a bare no-key', async (t) => {
  // 2026-12-15: the web template mounts no credentials service, so ctx.get('credentials') is
  // undefined and every key reported exactly "no-key" -- which reads like a bad key rather than a
  // missing service. The row must name the missing service.
  const keys = [{ id: 'n1', credential: 'USTC_POOL_N1_API_KEY' }]
  const { routes } = await mount(t, { keys, ratios: { USTC_POOL_N1_API_KEY: 0.2 }, noCredentials: true })
  const snapRoute = routes.get('/plugins/dsh-ustc-quota/snapshot')
  assert.ok(snapRoute !== undefined, 'the snapshot route must exist')
  const body = await new Promise((resolve) => {
    const response = { statusCode: 200, headersSent: false, writableEnded: false, destroyed: false, writeHead(c) { this.statusCode = c; return this }, end(b) { this.writableEnded = true; resolve(String(b || '{}')) }, on() {} }
    snapRoute.handler({ method: 'GET', url: '/plugins/dsh-ustc-quota/snapshot', headers: { host: '127.0.0.1:1', origin: 'http://127.0.0.1:1' }, socket: { remoteAddress: '127.0.0.1' }, on() {} }, response)
  })
  const snap = JSON.parse(body)
  const row = (snap.keys || [])[0] || {}
  assert.equal(row.ok, false)
  // With no service and no environment value the row must name the missing service.
  assert.equal(row.error, 'no-key:no-credentials-service', 'the missing service must be named: ' + JSON.stringify(row.error))
})

test('without a credentials service the environment still resolves the key', async (t) => {
  // A CLI-booted profile has no credentials service (it is injected by the desktop host), yet the
  // operator may well have exported the reference. Falling back to the environment is exactly what
  // the store itself would do, and without it the whole pool is unusable from the CLI.
  const keys = [{ id: 'e1', credential: 'USTC_POOL_E1_API_KEY' }]
  process.env.USTC_POOL_E1_API_KEY = 'sk-from-environment'
  t.after(() => { delete process.env.USTC_POOL_E1_API_KEY })
  const { routes } = await mount(t, { keys, ratios: { 'from-environment': 0.1 }, noCredentials: true })
  const snapRoute = routes.get('/plugins/dsh-ustc-quota/snapshot')
  const body = await new Promise((resolve) => {
    const response = { statusCode: 200, headersSent: false, writableEnded: false, destroyed: false, writeHead(c) { this.statusCode = c; return this }, end(b) { this.writableEnded = true; resolve(String(b || '{}')) }, on() {} }
    snapRoute.handler({ method: 'GET', url: '/plugins/dsh-ustc-quota/snapshot', headers: { host: '127.0.0.1:1', origin: 'http://127.0.0.1:1' }, socket: { remoteAddress: '127.0.0.1' }, on() {} }, response)
  })
  const row = (JSON.parse(body).keys || [])[0] || {}
  assert.equal(row.ok, true, 'the environment value must be used when the service is absent: ' + JSON.stringify(row))
})

test('a wake after idle is not a new conversation (step resets to 1)', async (t) => {
  // dsh-agent-loop sets step: 0 when the driver wakes, so pre-step reports step 1 again after every
  // pause. The old fresh = (step <= 1) rule therefore re-allocated the conversation on every user
  // message -- exactly the field complaint that a chosen key kept switching.
  const keys = [{ id: 'w1', credential: 'USTC_POOL_W1_API_KEY' }, { id: 'w2', credential: 'USTC_POOL_W2_API_KEY' }]
  const { hooks } = await mount(t, { keys, ratios: { USTC_POOL_W1_API_KEY: 0.5, USTC_POOL_W2_API_KEY: 0.2 } })
  const { agent, selects } = makeAgent('ustc-w1', 'session-wake')
  for (const hook of preStep(hooks)) await hook({ agent, step: 1 }, () => {})
  const first = selects.length
  // second wake: same session, host again says step 1; the pool must keep its affinity
  for (const hook of preStep(hooks)) await hook({ agent, step: 1 }, () => {})
  assert.equal(selects.length, first, 'a second step-1 wake must not re-allocate: ' + JSON.stringify(selects))
})

test('a 422 leaves a durable record on /pool/last (S3 evidence)', async (t) => {
  const keys = [{ id: 'q1', credential: 'USTC_POOL_Q1_API_KEY' }, { id: 'q2', credential: 'USTC_POOL_Q2_API_KEY' }]
  const { hooks, routes } = await mount(t, { keys, ratios: { USTC_POOL_Q1_API_KEY: 0.2, USTC_POOL_Q2_API_KEY: 0.1 } })
  for (const hook of hooks.get('llm/stream') || []) {
    async function* upstream() {
      yield { type: 'text-delta', text: 'x' }
      yield { type: 'finish', reason: { kind: 'error', failure: { message: '422: {"message":"ExceededBudget: Key over 3h budget.","type":"budget_exceeded","code":"422"}' } } }
    }
    const stream = hook({ sessionId: 'session-q', provider: 'ustc-q1', model: 'deepseek-flash' }, () => upstream())
    for await (const chunk of stream) { void chunk }
  }
  const last = await j(routes, '/plugins/dsh-ustc-quota/pool/last')
  const events = last.rateLimits || []
  assert.equal(events.length > 0, true, 'a 422 must leave a durable event: ' + JSON.stringify(last))
  assert.equal(events[events.length - 1].provider, 'ustc-q1', JSON.stringify(events))
})

test('S2 block: a key blocked right now is left on the very next step', async (t) => {
  // The 2026-12-14/15 field report: blocking the key a conversation was on did not move it,
  // because the pre-step hook still used the snapshot taken before the click. The block must be
  // visible on the next step without waiting for the 60s poll.
  const { hooks, routes } = await mount(t, { keys: twoKeys, ratios: { USTC_POOL_A_API_KEY: 0.2, USTC_POOL_B_API_KEY: 0.1 } })
  await sleep(60)
  const first = makeAgent('ustc-a', 'session-block-next')
  for (const hook of preStep(hooks)) await hook({ agent: first.agent, step: 1 }, () => {})
  const picked = first.selects.length > 0 ? first.selects[first.selects.length - 1].provider : 'ustc-b'
  const id = picked.replace(/^ustc-/, '')
  const enable = routes.get('/plugins/dsh-ustc-quota/key/enable')
  await new Promise((resolve) => {
    const response = { statusCode: 200, headersSent: false, writableEnded: false, destroyed: false, writeHead(c) { this.statusCode = c; return this }, end() { this.writableEnded = true; resolve() }, on() {} }
    enable.handler({
      method: 'POST', url: '/plugins/dsh-ustc-quota/key/enable',
      headers: { host: '127.0.0.1:1', 'content-type': 'application/json', origin: 'http://127.0.0.1:1' },
      socket: { remoteAddress: '127.0.0.1' },
      on: (event, handler) => { if (event === 'data') handler(Buffer.from(JSON.stringify({ id, enabled: false }))); if (event === 'end') handler() },
    }, response)
  })
  const second = makeAgent(picked, 'session-block-next')
  for (const hook of preStep(hooks)) await hook({ agent: second.agent, step: 1 }, () => {})
  assert.equal(second.selects.length > 0, true, 'the next step must move off the blocked key: ' + picked)
  assert.notEqual(second.selects[second.selects.length - 1].provider, picked, JSON.stringify(second.selects))
})

test('S6: deleting the key a conversation is on moves it on the next step', async (t) => {
  const { hooks, routes } = await mount(t, { keys: twoKeys, ratios: { USTC_POOL_A_API_KEY: 0.2, USTC_POOL_B_API_KEY: 0.1 } })
  await sleep(60)
  const first = makeAgent('ustc-a', 'session-del-next')
  for (const hook of preStep(hooks)) await hook({ agent: first.agent, step: 1 }, () => {})
  const picked = first.selects.length > 0 ? first.selects[first.selects.length - 1].provider : 'ustc-b'
  const id = picked.replace(/^ustc-/, '')
  const del = routes.get('/plugins/dsh-ustc-quota/key/delete')
  await new Promise((resolve) => {
    const response = { statusCode: 200, headersSent: false, writableEnded: false, destroyed: false, writeHead(c) { this.statusCode = c; return this }, end() { this.writableEnded = true; resolve() }, on() {} }
    del.handler({
      method: 'POST', url: '/plugins/dsh-ustc-quota/key/delete',
      headers: { host: '127.0.0.1:1', 'content-type': 'application/json', origin: 'http://127.0.0.1:1' },
      socket: { remoteAddress: '127.0.0.1' },
      on: (event, handler) => { if (event === 'data') handler(Buffer.from(JSON.stringify({ id }))); if (event === 'end') handler() },
    }, response)
  })
  await sleep(80)
  const second = makeAgent(picked, 'session-del-next')
  for (const hook of preStep(hooks)) await hook({ agent: second.agent, step: 1 }, () => {})
  assert.equal(second.selects.length > 0, true, 'deleting the current key must move the conversation: ' + picked)
})

test('S6 (real-host shape): a delete marker survives the read inside the same save', async (t) => {
  // The 2026-12-15 valentines failure: with a real key file already on disk, deleteKey called
  // rememberRemoved(id) and then persistKeys; persistKeys reads the file first, and readKeys reset
  // lastRemoved from that file, so the marker never reached disk and the hook kept the deleted key.
  const { hooks, routes } = await mount(t, { keys: twoKeys, ratios: { USTC_POOL_A_API_KEY: 0.2, USTC_POOL_B_API_KEY: 0.1 } })
  writeFileSync(join(process.env.DSH_HOME, 'dsh-ustc-quota.keys.json'), JSON.stringify({ version: 1, keys: [
    { id: 'a', label: 'a', credential: 'USTC_POOL_A_API_KEY', enabled: true },
    { id: 'b', label: 'b', credential: 'USTC_POOL_B_API_KEY', enabled: true },
  ] }, null, 2), 'utf8')
  await sleep(60)
  const first = makeAgent('ustc-a', 'session-del-real')
  for (const hook of preStep(hooks)) await hook({ agent: first.agent, step: 1 }, () => {})
  const picked = first.selects.length > 0 ? first.selects[first.selects.length - 1].provider : 'ustc-b'
  const id = picked.replace(/^ustc-/, '')
  const del = routes.get('/plugins/dsh-ustc-quota/key/delete')
  await new Promise((resolve) => {
    const response = { statusCode: 200, headersSent: false, writableEnded: false, destroyed: false, writeHead(c) { this.statusCode = c; return this }, end() { this.writableEnded = true; resolve() }, on() {} }
    del.handler({
      method: 'POST', url: '/plugins/dsh-ustc-quota/key/delete',
      headers: { host: '127.0.0.1:1', 'content-type': 'application/json', origin: 'http://127.0.0.1:1' },
      socket: { remoteAddress: '127.0.0.1' },
      on: (event, handler) => { if (event === 'data') handler(Buffer.from(JSON.stringify({ id }))); if (event === 'end') handler() },
    }, response)
  })
  await sleep(80)
  const { readRemovedIds } = await import('../pool-store.js')
  assert.equal(readRemovedIds().has(id), true, 'the removed marker must persist for ' + id)
  const second = makeAgent(picked, 'session-del-real')
  for (const hook of preStep(hooks)) await hook({ agent: second.agent, step: 1 }, () => {})
  assert.equal(second.selects.length > 0, true, 'the next step must move off the deleted key ' + picked)
})

test('S6: deleting a key moves the live conversation before its next step is prepared', async (t) => {
  // The host captures a step's model selection before agent/pre-step runs, so a pre-step
  // migration only affects the step AFTER the next one. The next request after a delete would
  // still go to the removed provider row and fail (R-S6-1). The delete must select the new
  // provider on the live agent right away.
  const selects = []
  const live = {
    session: { id: 'session-live' },
    model: {
      current: () => (selects.length > 0 ? selects[selects.length - 1] : { provider: 'ustc-b', model: 'm' }),
      select: (choice) => selects.push(choice),
    },
  }
  const { routes } = await mount(t, { keys: twoKeys, ratios: { USTC_POOL_A_API_KEY: 0.2, USTC_POOL_B_API_KEY: 0.1 }, agents: { get: () => live, list: () => [live] } })
  await sleep(60)
  const del = routes.get('/plugins/dsh-ustc-quota/key/delete')
  await new Promise((resolve) => {
    const response = { statusCode: 200, headersSent: false, writableEnded: false, destroyed: false, writeHead(c) { this.statusCode = c; return this }, end() { this.writableEnded = true; resolve() }, on() {} }
    del.handler({
      method: 'POST', url: '/plugins/dsh-ustc-quota/key/delete',
      headers: { host: '127.0.0.1:1', 'content-type': 'application/json', origin: 'http://127.0.0.1:1' },
      socket: { remoteAddress: '127.0.0.1' },
      on: (event, handler) => { if (event === 'data') handler(Buffer.from(JSON.stringify({ id: 'b' }))); if (event === 'end') handler() },
    }, response)
  })
  await sleep(80)
  assert.equal(selects.length > 0, true, 'the live conversation must be moved off the deleted key at once')
  assert.notEqual(selects[selects.length - 1].provider, 'ustc-b', JSON.stringify(selects))
})

test('a plugin reload does not re-allocate running conversations (affinity survives)', async (t) => {
  // The 2026-12-15 field report: four running conversations all jumped onto wmw right after the
  // plugin was reloaded (toggled in Settings -> Plugins for an update). Each reload rebuilt the
  // module state, the in-memory sticky map was empty, so the next step of every conversation was
  // treated as "new" and all of them were re-allocated to the single least-loaded key.
  const mod = await import('../index.js')
  const keys = [{ id: 'a', credential: 'USTC_POOL_A_API_KEY' }, { id: 'b', credential: 'USTC_POOL_B_API_KEY' }, { id: 'c', credential: 'USTC_POOL_C_API_KEY' }]
  const ratios = { USTC_POOL_A_API_KEY: 0.5, USTC_POOL_B_API_KEY: 0.3, USTC_POOL_C_API_KEY: 0.1 }
  const { hooks, routes } = await mount(t, { keys, ratios })
  const first = makeAgent('ustc-a', 'session-reload')
  for (const hook of preStep(hooks)) await hook({ agent: first.agent, step: 1 }, () => {})
  const picked = first.selects.length > 0 ? first.selects[first.selects.length - 1].provider : null
  assert.ok(picked, 'a new conversation is allocated: ' + JSON.stringify(first.selects))
  // Wait for the debounced sticky write, then change the ranking so the current key is no longer best.
  await sleep(1700)
  ratios.USTC_POOL_A_API_KEY = 0.2
  ratios.USTC_POOL_B_API_KEY = 0.3
  ratios.USTC_POOL_C_API_KEY = 0.8
  // Rebuild the snapshot the hook reads (an enable change forces a fresh snapshot).
  const toggle = routes.get('/plugins/dsh-ustc-quota/key/enable')
  await new Promise((resolve) => {
    const response = { statusCode: 200, headersSent: false, writableEnded: false, destroyed: false, writeHead(c) { this.statusCode = c; return this }, end() { this.writableEnded = true; resolve() }, on() {} }
    toggle.handler({
      method: 'POST', url: '/plugins/dsh-ustc-quota/key/enable',
      headers: { host: '127.0.0.1:1', 'content-type': 'application/json', origin: 'http://127.0.0.1:1' },
      socket: { remoteAddress: '127.0.0.1' },
      on: (event, handler) => { if (event === 'data') handler(Buffer.from(JSON.stringify({ id: 'a', enabled: true }))); if (event === 'end') handler() },
    }, response)
  })
  await sleep(80)
  // Simulate the plugin reload: module state gone, only the persisted file remains.
  mod.forgetStickyMemory()
  const second = makeAgent(picked, 'session-reload')
  for (const hook of preStep(hooks)) await hook({ agent: second.agent, step: 1 }, () => {})
  assert.equal(second.selects.length, 0, 'a reloaded plugin must keep the conversation on its key: ' + JSON.stringify(second.selects))
})

test('a burst of new conversations spreads across keys (allocations count as live load)', async (t) => {
  // Unique provider ids: recent assignments are module-global and earlier tests in this file
  // have just allocated on ustc-a/b.
  const keys = [{ id: 'ba', credential: 'USTC_POOL_BA_API_KEY' }, { id: 'bb', credential: 'USTC_POOL_BB_API_KEY' }, { id: 'bc', credential: 'USTC_POOL_BC_API_KEY' }]
  const ratios = { USTC_POOL_BA_API_KEY: 0.10, USTC_POOL_BB_API_KEY: 0.12, USTC_POOL_BC_API_KEY: 0.15 }
  const { hooks } = await mount(t, { keys, ratios })
  const picks = []
  for (let i = 0; i < 3; i += 1) {
    // Every "new" conversation inherits whatever default the host had (here ustc-bc), not the best key.
    const { agent, selects } = makeAgent('ustc-bc', 'burst-fresh-' + i)
    for (const hook of preStep(hooks)) await hook({ agent, step: 1 }, () => {})
    picks.push(selects.length > 0 ? selects[selects.length - 1].provider : 'ustc-bc')
  }
  assert.deepEqual(picks, ['ustc-ba', 'ustc-bb', 'ustc-bc'], 'three new conversations in one burst must spread over three keys: ' + JSON.stringify(picks))
})

test('R-A: the inbox claim hook selects before the host captures the step modelSelection', async (t) => {
  // 2026-12-16 23:48 field report: a session woke after a long idle with its recorded selection on
  // wmw, which had hit its wall hours earlier. The pre-step handler selected lxy, but the host
  // had already captured modelSelection for that step, so the request still went to wmw and got
  // 422. The inbox emits agent/inbox/claimed synchronously inside claim(), before the selection
  // is captured; the pool's handler must select there so the SAME step goes to the live key.
  const keys = [{ id: 'ca', credential: 'USTC_POOL_CA_API_KEY' }, { id: 'cb', credential: 'USTC_POOL_CB_API_KEY' }]
  const ratios = { USTC_POOL_CA_API_KEY: 0.97, USTC_POOL_CB_API_KEY: 0.2 }
  const { hooks } = await mount(t, { keys, ratios })
  const claimHooks = hooks.get('agent/inbox/claimed') || []
  assert.ok(claimHooks.length > 0, 'the plugin must listen for agent/inbox/claimed')
  const { agent, selects } = makeAgent('ustc-ca', 'session-claim-wall')
  for (const hook of claimHooks) await hook({ agent, message: { role: 'user' }, turn: 1 })
  assert.equal(selects.length, 1, 'the claim hook must select before the step is prepared: ' + JSON.stringify(selects))
  assert.equal(selects[0].provider, 'ustc-cb', 'it must move off the key at its wall: ' + JSON.stringify(selects))
  // The pre-step that follows sees the updated provider (pending selection = cb) and must not
  // select a second time.
  const afterClaim = makeAgent('ustc-cb', 'session-claim-wall')
  for (const hook of preStep(hooks)) await hook({ agent: afterClaim.agent, step: 1 }, () => {})
  assert.equal(afterClaim.selects.length, 0, 'no second selection once the key is healthy: ' + JSON.stringify(afterClaim.selects))
})

test('R-A: a new conversation is allocated by the claim hook (first request, not just step 2)', async (t) => {
  const keys = [{ id: 'na', credential: 'USTC_POOL_NA_API_KEY' }, { id: 'nb', credential: 'USTC_POOL_NB_API_KEY' }]
  const ratios = { USTC_POOL_NA_API_KEY: 0.6, USTC_POOL_NB_API_KEY: 0.1 }
  const { hooks } = await mount(t, { keys, ratios })
  const claimHooks = hooks.get('agent/inbox/claimed') || []
  // A fresh conversation inherits the agent default (ustc-na) before any pool decision.
  const { agent, selects } = makeAgent('ustc-na', 'session-claim-fresh')
  for (const hook of claimHooks) await hook({ agent, message: { role: 'user' }, turn: 1 })
  assert.equal(selects.length, 1, 'the first allocation must happen in the claim hook: ' + JSON.stringify(selects))
  assert.equal(selects[0].provider, 'ustc-nb', 'the idlest key wins: ' + JSON.stringify(selects))
})

test('R-C: below the wall the claim hook never moves an established conversation', async (t) => {
  const keys = [{ id: 'wa', credential: 'USTC_POOL_WA_API_KEY' }, { id: 'wb', credential: 'USTC_POOL_WB_API_KEY' }]
  // wa is the busier key and wb the idler: a new conversation is allocated to wb and sticks there.
  const ratios = { USTC_POOL_WA_API_KEY: 0.3, USTC_POOL_WB_API_KEY: 0.05 }
  const { hooks } = await mount(t, { keys, ratios })
  const claimHooks = hooks.get('agent/inbox/claimed') || []
  const first = makeAgent('ustc-wa', 'session-claim-sticky')
  for (const hook of preStep(hooks)) await hook({ agent: first.agent, step: 1 }, () => {})
  assert.equal(first.selects.length, 1, 'new conversation allocated once')
  const allocated = first.selects[0].provider
  assert.equal(allocated, 'ustc-wb', 'the idler key is allocated: ' + JSON.stringify(first.selects))
  // Now the busier neighbour (wa) is 25 points emptier-looking than nothing — it is simply lower
  // than the wall. A later message arrives: the claim hook must leave the conversation on wb.
  const probe = makeAgent(allocated, 'session-claim-sticky')
  for (const hook of claimHooks) await hook({ agent: probe.agent, message: { role: 'user' }, turn: 2 })
  assert.equal(probe.selects.length, 0, 'below the wall an existing conversation keeps its key: ' + JSON.stringify(probe.selects))
})

test('3.32.0 fail-safe: a 422 pushes live agents still on that key onto a healthy key immediately', async (t) => {
  // 2026-12-20 17:23-17:24: wmw answered 422 for one session; sibling sessions still pointing at
  // wmw only selected a new key inside pre-step, which the host applies to the FOLLOWING step,
  // so each logged a switch and then a 422 on wmw 0.47-0.57 s later. The observer must move their
  // model cursor at once, before their next step captures the selection.
  const keys = [{ id: 'r1', credential: 'USTC_POOL_R1_API_KEY' }, { id: 'r2', credential: 'USTC_POOL_R2_API_KEY' }]
  const { agent, selects } = makeAgent('ustc-r1', 'session-422-live')
  const { hooks } = await mount(t, { keys, ratios: { USTC_POOL_R1_API_KEY: 0.2, USTC_POOL_R2_API_KEY: 0.1 }, agents: { get: () => null, list: () => [agent] } })
  const failure = { message: '422: {"message":"ExceededBudget: Key over 3h budget. Spend=$30.0287, Limit=$30.00","type":"budget_exceeded","code":"422"}', status: 422 }
  for (const hook of hooks.get('llm/stream') || []) {
    async function* upstream() {
      yield { type: 'text-delta', text: 'x' }
      yield { type: 'finish', reason: { kind: 'error', failure } }
    }
    const stream = hook({ sessionId: 'session-422-live', provider: 'ustc-r1', model: 'deepseek-flash' }, () => upstream())
    for await (const chunk of stream) { void chunk }
  }
  assert.equal(selects.length, 1, 'the fail-safe must reselect the live agent immediately: ' + JSON.stringify(selects))
  assert.equal(selects[0].provider, 'ustc-r2', JSON.stringify(selects))
  assert.equal(selects[0].model, 'deepseek-flash')
  // A following pre-step, now reading the pushed selection, must not move again.
  const after = makeAgent('ustc-r2', 'session-422-live')
  for (const hook of preStep(hooks)) await hook({ agent: after.agent, step: 8 }, () => {})
  assert.equal(after.selects.length, 0, 'the pushed-to key is healthy and stays: ' + JSON.stringify(after.selects))
})

test('3.32.2 fail-safe does not push live agents onto a key already inside its reserve', async (t) => {
  const keys = [{ id: 'w1', credential: 'USTC_POOL_W1_API_KEY' }, { id: 'w2', credential: 'USTC_POOL_W2_API_KEY' }]
  const { agent, selects } = makeAgent('ustc-w1', 'session-422-walltarget')
  const { hooks } = await mount(t, { keys, ratios: { USTC_POOL_W1_API_KEY: 0.2, USTC_POOL_W2_API_KEY: 0.99 }, agents: { get: () => null, list: () => [agent] } })
  const failure = { message: '422: {"message":"ExceededBudget: Key over 3h budget. Spend=$30.0, Limit=$30.00","type":"budget_exceeded","code":"422"}', status: 422 }
  for (const hook of hooks.get('llm/stream') || []) {
    async function* upstream() { yield { type: 'finish', reason: { kind: 'error', failure } } }
    const stream = hook({ sessionId: 'session-422-walltarget', provider: 'ustc-w1', model: 'deepseek-flash' }, () => upstream())
    for await (const chunk of stream) { void chunk }
  }
  assert.equal(selects.length, 0, 'w2 has only $1 headroom inside the $3 reserve: do not migrate there: ' + JSON.stringify(selects))
})

test('3.32.2 same-step reroute: llm/stream dispatches through the pending healthy selection instead of the frozen old key', async (t) => {
  const keys = [{ id: 's1', credential: 'USTC_POOL_S1_API_KEY' }, { id: 's2', credential: 'USTC_POOL_S2_API_KEY' }]
  const agent = { session: { id: 'session-reroute' }, options: { subagentDepth: 0 }, model: { current: () => ({ provider: 'ustc-s2', model: 'deepseek-flash' }), select: () => { throw new Error('should not need another select') } } }
  const calls = []
  const llm = { stream: (opts) => { calls.push({ provider: opts.provider, model: opts.model, sessionId: opts.sessionId }); return (async function* () { yield { type: 'text-delta', text: 'ok' }; yield { type: 'finish', reason: { kind: 'stop' } } })() } }
  const { hooks } = await mount(t, { keys, ratios: { USTC_POOL_S1_API_KEY: 0.98, USTC_POOL_S2_API_KEY: 0.1 }, agents: { get: () => null, list: () => [agent] }, llm })
  const hook = (hooks.get('llm/stream') || [])[0]
  assert.ok(hook, 'llm/stream hook exists')
  const stream = hook({ sessionId: 'session-reroute', provider: 'ustc-s1', model: 'deepseek-flash' }, () => { throw new Error('frozen s1 upstream must be bypassed') })
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk.type)
  assert.equal(calls.length, 1, 'one rerouted inner call')
  assert.equal(calls[0].provider, 'ustc-s2', 'dispatched through pending healthy key s2: ' + JSON.stringify(calls))
  assert.deepEqual(chunks, ['text-delta', 'finish'])
})

test('3.33.0 same-step retry: a pre-content 422 is retried on another healthy key and the host sees only success', async (t) => {
  const keys = [{ id: 'x1', credential: 'USTC_POOL_X1_API_KEY' }, { id: 'x2', credential: 'USTC_POOL_X2_API_KEY' }]
  let current = { provider: 'ustc-x1', model: 'deepseek-flash' }
  const selects = []
  const agent = { session: { id: 'session-retry-422' }, options: { subagentDepth: 0 }, model: { current: () => current, select: (choice) => { selects.push(choice); current = { provider: choice.provider, model: choice.model } } } }
  const calls = []
  const llm = { stream: (opts) => { calls.push(opts.provider); return (async function* () { yield { type: 'text-delta', text: 'ok' }; yield { type: 'finish', reason: { kind: 'stop' } } })() } }
  const { hooks } = await mount(t, { keys, ratios: { USTC_POOL_X1_API_KEY: 0.2, USTC_POOL_X2_API_KEY: 0.1 }, agents: { get: () => null, list: () => [agent] }, llm })
  const hook = (hooks.get('llm/stream') || [])[0]
  const failure = { message: '422: {"message":"ExceededBudget: Key over 3h budget. Spend=$30.01, Limit=$30.00","type":"budget_exceeded","code":"422"}', status: 422 }
  const stream = hook({ sessionId: 'session-retry-422', provider: 'ustc-x1', model: 'deepseek-flash' }, () => (async function* () { yield { type: 'finish', reason: { kind: 'error', failure } } })())
  const events = []
  for await (const chunk of stream) events.push(chunk.type === 'finish' ? 'finish:' + chunk.reason.kind : chunk.type)
  assert.deepEqual(events, ['text-delta', 'finish:stop'], 'host never sees the transient 422: ' + JSON.stringify(events))
  assert.deepEqual(calls, ['ustc-x2'], 'retried on x2')
  assert.equal(selects[0].provider, 'ustc-x2')
  assert.equal(current.provider, 'ustc-x2')
})

test('3.32.1 race: a failover selection arriving while pre-step awaits the quota refresh is respected', async (t) => {
  // 25-day stress found 19 cases where pre-step captured current=a, awaited refreshProvider, and
  // meanwhile the 422 failover microtask selected b. Pre-step then decided using stale a and
  // overwrote b (or logged the wrong from). After the await it must re-read model.current().
  const keys = [{ id: 'q1', credential: 'USTC_POOL_Q1_API_KEY' }, { id: 'q2', credential: 'USTC_POOL_Q2_API_KEY' }]
  const { hooks } = await mount(t, { keys, ratios: { USTC_POOL_Q1_API_KEY: 0.98, USTC_POOL_Q2_API_KEY: 0.1 } })
  const originalFetch = globalThis.fetch
  let releaseFetch = null
  let fetchStartedResolve = null
  const fetchStarted = new Promise((resolve) => { fetchStartedResolve = resolve })
  const gate = new Promise((resolve) => { releaseFetch = resolve })
  globalThis.fetch = async (url, init) => {
    const auth = String((init && init.headers && init.headers.authorization) || '')
    if (auth.includes('USTC_POOL_Q1_API_KEY')) { fetchStartedResolve(); await gate }
    return originalFetch(url, init)
  }
  t.after(() => { globalThis.fetch = originalFetch })
  let provider = 'ustc-q1'
  const selects = []
  const agent = {
    session: { id: 'session-race' }, options: { subagentDepth: 0 },
    model: {
      current: () => ({ provider, model: 'deepseek-flash' }),
      select: (choice) => { selects.push({ from: provider, ...choice }); provider = choice.provider },
    },
  }
  const hook = preStep(hooks)[0]
  const pending = hook({ agent, step: 6 }, () => {})
  await fetchStarted
  provider = 'ustc-q2' // sibling 422 failover microtask changed the model cursor during the await
  releaseFetch()
  await pending
  assert.equal(selects.length, 0, 'pre-step must keep the failover choice q2 instead of deciding from stale q1: ' + JSON.stringify(selects))
  assert.equal(provider, 'ustc-q2')
})

test('3.34.0 exhausted pool: a 422 neither retries on nor moves to another key at the wall', async (t) => {
  const keys = [
    { id: 'wmw', credential: 'USTC_POOL_WMW_API_KEY' },
    { id: 'wjh', credential: 'USTC_POOL_WJH_API_KEY' },
    { id: 'lxy', credential: 'USTC_POOL_LXY_API_KEY' },
  ]
  let current = { provider: 'ustc-wmw', model: 'deepseek-flash' }
  const selects = []
  const agent = {
    session: { id: 'session-exhausted-wall' }, options: { subagentDepth: 0 },
    model: { current: () => current, select: (choice) => { selects.push(choice); current = { provider: choice.provider, model: choice.model } } },
  }
  const calls = []
  const llm = { stream: (opts) => { calls.push(opts.provider); return (async function* () { yield { type: 'text-delta', text: 'should not happen' }; yield { type: 'finish', reason: { kind: 'stop' } } })() } }
  const { hooks } = await mount(t, {
    keys,
    // 100-unit 3h window: remaining is 0 (over budget), 0.8 and 0.5 respectively — all at/below the $1 drained floor.
    ratios: { USTC_POOL_WMW_API_KEY: 1.001, USTC_POOL_WJH_API_KEY: 0.992, USTC_POOL_LXY_API_KEY: 0.995 },
    agents: { get: () => null, list: () => [agent] }, llm,
  })
  const mod = await import('../index.js')
  mod.setSticky('session-exhausted-wall', 'ustc-wmw')
  const hook = (hooks.get('llm/stream') || [])[0]
  assert.ok(hook, 'llm/stream hook exists')
  const failure = { message: '422: {"message":"ExceededBudget: Key over 3h budget. Spend=$30.01, Limit=$30.00","type":"budget_exceeded","code":"422"}', status: 422 }
  const stream = hook({ sessionId: 'session-exhausted-wall', provider: 'ustc-wmw', model: 'deepseek-flash' }, () => (async function* () { yield { type: 'finish', reason: { kind: 'error', failure } } })())
  const events = []
  for await (const chunk of stream) events.push(chunk.type === 'finish' ? 'finish:' + chunk.reason.kind : chunk.type)
  await sleep(30)
  assert.deepEqual(events, ['finish:error'], 'host sees the original 422 once: ' + JSON.stringify(events))
  assert.deepEqual(calls, [], 'no same-step retry onto a key that is also inside its reserve')
  assert.equal(selects.length, 0, 'failover does not push live agents onto another exhausted key: ' + JSON.stringify(selects))
  // Next pre-step: wmw is now known 422-limited, wjh and lxy are also at the wall. Stay on wmw.
  const next = makeAgent('ustc-wmw', 'session-exhausted-wall')
  for (const h of preStep(hooks)) await h({ agent: next.agent, step: 4 }, () => {})
  assert.equal(next.selects.length, 0, 'pre-step must not hop wmw -> wjh/lxy when every key is at the wall: ' + JSON.stringify(next.selects))
})


test('3.34.1 post-wall 422 retry: a real budget wall may move to a zero-pressure target with positive raw room inside its $3 reserve', async (t) => {
  const keys = [{ id: 'p1', credential: 'USTC_POOL_P1_API_KEY' }, { id: 'p2', credential: 'USTC_POOL_P2_API_KEY' }]
  let current = { provider: 'ustc-p1', model: 'deepseek-flash' }
  const selects = []
  const agent = { session: { id: 'session-post-wall' }, options: { subagentDepth: 0 }, model: { current: () => current, select: (choice) => { selects.push(choice); current = { provider: choice.provider, model: choice.model } } } }
  const calls = []
  const llm = { stream: (opts) => { calls.push(opts.provider); return (async function* () { yield { type: 'text-delta', text: 'ok' }; yield { type: 'finish', reason: { kind: 'stop' } } })() } }
  const { hooks } = await mount(t, {
    keys,
    // p1 is inside soft reserve (headroom $2), not hard-zero; p2 is also inside reserve (headroom $3)
    // but has zero rpm/inflight pressure. Only an actual 422 may use p2.
    ratios: { USTC_POOL_P1_API_KEY: 0.98, USTC_POOL_P2_API_KEY: 0.97 },
    pressures: { USTC_POOL_P2_API_KEY: { rpm_limit: 20, max_parallel_requests: 20 } },
    agents: { get: () => null, list: () => [agent] }, llm,
  })
  const hook = (hooks.get('llm/stream') || [])[0]
  assert.ok(hook, 'llm/stream hook exists')
  const failure = { message: '422: {"message":"ExceededBudget: Key over 24h budget. Spend=$100.2, Limit=$100.00","type":"budget_exceeded","code":"422"}', status: 422 }
  const stream = hook({ sessionId: 'session-post-wall', provider: 'ustc-p1', model: 'deepseek-flash' }, () => (async function* () { yield { type: 'finish', reason: { kind: 'error', failure } } })())
  const events = []
  for await (const chunk of stream) events.push(chunk.type === 'finish' ? 'finish:' + chunk.reason.kind : chunk.type)
  assert.deepEqual(events, ['text-delta', 'finish:stop'], 'host sees the successful retry: ' + JSON.stringify(events))
  assert.deepEqual(calls, ['ustc-p2'], 'retried on the zero-pressure positive-raw-room key inside reserve')
  assert.equal(current.provider, 'ustc-p2', 'cursor moved after proven 422: ' + JSON.stringify(selects))
})

// 3.35.2 reset-buffer handling: the gateway can still enforce the OLD bucket after the quota row
// already shows the new bucket (state resetting, resetAt passed, or fresh used~0). A pre-content
// 422/throw must not surface: reroute if possible, otherwise suspend this step until the window
// finishes rolling over and retry transparently.
const resetKeyBody = (mode) => {
  const now = Date.now()
  const reset3h = mode === 'resetting' ? new Date(now - 1000).toISOString() : new Date(now + 3 * 3600_000).toISOString()
  const used3h = mode === 'resetting' ? 30.1815 : 0
  return {
    spend: 2000, rpm_limit: 20, max_parallel_requests: 20, max_budget: null, budget_duration: null,
    budget_limits: [
      { budget_duration: '3h', max_budget: 30, reset_at: reset3h },
      { budget_duration: '24h', max_budget: 100, reset_at: new Date(now + 12 * 3600_000).toISOString() },
    ],
    budget_limits_usage: { '3h': { current_spend: used3h }, '24h': { current_spend: 20 } },
    metadata: { platform_budget_scope: 'key' },
  }
}
const jsonResponse = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })

test('3.35.2 reset-buffer pre-dispatch: a resetting target suspends the step until the window is active, then dispatches normally', async (t) => {
  let keyInfoCalls = 0
  const fetchImpl = async (url) => {
    if (String(url).includes('/user/info')) return jsonResponse({})
    keyInfoCalls++
    // initial snapshot & pre-dispatch refresh both still show the old bucket resetting; the first
    // wait-loop poll proves the new active bucket.
    return jsonResponse(resetKeyBody(keyInfoCalls <= 2 ? 'resetting' : 'active'))
  }
  const dispatched = []
  const hookFactory = (hooks) => (hooks.get('llm/stream') || [])[0]
  const { hooks } = await mount(t, { keys: [{ id: 'r1', credential: 'USTC_POOL_R1_API_KEY' }], fetchImpl })
  const hook = hookFactory(hooks)
  let dispatchCount = 0
  const stream = hook(
    { sessionId: 'session-reset-pre', provider: 'ustc-r1', model: 'deepseek-flash' },
    () => { dispatchCount++; return (async function* () { yield { type: 'text-delta', text: 'ok' }; yield { type: 'finish', reason: { kind: 'stop' } } })() }
  )
  const events = []
  for await (const chunk of stream) events.push(chunk.type === 'finish' ? 'finish:' + chunk.reason.kind : chunk.type)
  assert.deepEqual(events, ['text-delta', 'finish:stop'], 'pre-dispatch suspension must deliver a normal stream')
  assert.equal(dispatchCount, 1)
  assert.ok(keyInfoCalls >= 3, 'wait loop must poll until the window is active: ' + keyInfoCalls)
})

test('3.35.2 reset-buffer same-step: a pre-content 422 during reset lag waits for the new bucket, then retries the same key with no visible failure', async (t) => {
  let keyInfoCalls = 0
  let afterError = false
  const fetchImpl = async (url) => {
    if (String(url).includes('/user/info')) return jsonResponse({})
    keyInfoCalls++
    // initial snapshot = fresh active bucket; first wait poll still resetting, second active.
    if (afterError) return jsonResponse(resetKeyBody(keyInfoCalls >= 3 ? 'active' : 'resetting'))
    return jsonResponse(resetKeyBody('active'))
  }
  let current = { provider: 'ustc-r1', model: 'deepseek-flash' }
  const agent = { session: { id: 'session-reset-422' }, options: { subagentDepth: 0 }, model: { current: () => current, select: (choice) => { current = { provider: choice.provider, model: choice.model } } } }
  const calls = []
  const llm = { stream: (opts) => { calls.push(opts.provider); return (async function* () { yield { type: 'text-delta', text: 'ok' }; yield { type: 'finish', reason: { kind: 'stop' } } })() } }
  const { hooks } = await mount(t, {
    keys: [{ id: 'r1', credential: 'USTC_POOL_R1_API_KEY' }],
    fetchImpl, llm, agents: { get: () => null, list: () => [agent] },
    config: { resettingRefreshIntervalMs: 5000 },
  })
  const hook = (hooks.get('llm/stream') || [])[0]
  const failure = { message: '422: {"message":"ExceededBudget: Key over 3h budget. Spend=$30.1815, Limit=$30.00","type":"budget_exceeded","code":"422"}', status: 422 }
  const stream = hook(
    { sessionId: 'session-reset-422', provider: 'ustc-r1', model: 'deepseek-flash' },
    () => { afterError = true; return (async function* () { yield { type: 'finish', reason: { kind: 'error', failure } } })() }
  )
  const events = []
  for await (const chunk of stream) events.push(chunk.type === 'finish' ? 'finish:' + chunk.reason.kind : chunk.type)
  assert.deepEqual(events, ['text-delta', 'finish:stop'], 'host must not see the reset-buffer 422: ' + JSON.stringify(events))
  assert.deepEqual(calls, ['ustc-r1'], 'retry must return to the same key after its window becomes active')
  assert.ok(keyInfoCalls >= 3, 'must include the resetting poll and the active poll: ' + keyInfoCalls)
})

test('3.35.2 reset-buffer thrown 422: an exception-style 422 is also transparently retried after the window resets', async (t) => {
  let afterError = false
  const fetchImpl = async (url) => {
    if (String(url).includes('/user/info')) return jsonResponse({})
    return jsonResponse(resetKeyBody(afterError ? 'active' : 'active'))
  }
  let current = { provider: 'ustc-r1', model: 'deepseek-flash' }
  const agent = { session: { id: 'session-reset-throw' }, options: { subagentDepth: 0 }, model: { current: () => current, select: (choice) => { current = { provider: choice.provider, model: choice.model } } } }
  const calls = []
  const llm = { stream: (opts) => { calls.push(opts.provider); return (async function* () { yield { type: 'text-delta', text: 'ok' }; yield { type: 'finish', reason: { kind: 'stop' } } })() } }
  const { hooks } = await mount(t, {
    keys: [{ id: 'r1', credential: 'USTC_POOL_R1_API_KEY' }],
    fetchImpl, llm, agents: { get: () => null, list: () => [agent] },
  })
  const hook = (hooks.get('llm/stream') || [])[0]
  const stream = hook(
    { sessionId: 'session-reset-throw', provider: 'ustc-r1', model: 'deepseek-flash' },
    () => { afterError = true; return (async function* () { throw new Error('422: {"message":"ExceededBudget: Key over 3h budget. Spend=$30.1815, Limit=$30.00"}') })() }
  )
  const events = []
  for await (const chunk of stream) events.push(chunk.type === 'finish' ? 'finish:' + chunk.reason.kind : chunk.type)
  assert.deepEqual(events, ['text-delta', 'finish:stop'], 'thrown 422 must be rescued too')
  assert.deepEqual(calls, ['ustc-r1'])
})

test('3.35.3 last-mile gate: a live stream longer than the 15s wait-TTL keeps the gate; a second session waits until it ends', async (t) => {
  const keys = [{ id: 'g1', credential: 'USTC_POOL_G1_API_KEY' }, { id: 'g2', credential: 'USTC_POOL_G2_API_KEY' }]
  // Both keys have >$1 and <=$5 headroom -> last-mile mode.
  const { hooks } = await mount(t, { keys, ratios: { USTC_POOL_G1_API_KEY: 0.955, USTC_POOL_G2_API_KEY: 0.965 } })
  const agentA = { session: { id: 'gate-A' }, options: { subagentDepth: 0 }, model: { current: () => ({ provider: 'ustc-g1', model: 'deepseek-flash' }), select: () => {} } }
  const agentB = { session: { id: 'gate-B' }, options: { subagentDepth: 0 }, model: { current: () => ({ provider: 'ustc-g2', model: 'deepseek-flash' }), select: () => {} } }
  const pre = preStep(hooks)[0]
  await pre({ agent: agentA, step: 1 }, () => {})
  const streamHook = (hooks.get('llm/stream') || [])[0]
  assert.ok(streamHook, 'llm/stream hook exists')
  let releaseUpstream
  const hold = new Promise((resolve) => { releaseUpstream = resolve })
  const streamA = streamHook(
    { sessionId: 'gate-A', provider: 'ustc-g1', model: 'deepseek-flash' },
    () => (async function* () { yield { type: 'text-delta', text: 'first' }; await hold; yield { type: 'finish', reason: { kind: 'stop' } } })()
  )
  const iterator = streamA[Symbol.asyncIterator]()
  const realNow = Date.now
  let finishedA = false
  let bDone = false
  let bPromise = null
  try {
    const first = await iterator.next()
    assert.equal(first.value.type, 'text-delta')
    // Simulate a long stream outliving the 15s pre-dispatch gate TTL.
    Date.now = () => realNow() + 60_000
    bPromise = pre({ agent: agentB, step: 1 }, () => {})
    bPromise.then(() => { bDone = true })
    await sleep(160)
    assert.equal(bDone, false, 'second session must stay queued while the first stream is still live past the old TTL')
    releaseUpstream()
    for (;;) { const nx = await iterator.next(); if (nx.done) break }
    finishedA = true
    await Promise.race([bPromise, sleep(4000).then(() => { throw new Error('second session did not acquire the gate after the first stream ended') })])
    assert.equal(bDone, true)
  } finally {
    Date.now = realNow
    releaseUpstream()
    if (!finishedA) { try { await iterator.return() } catch {} }
  }
})

test('3.39.3 LM-01: a pre-step that loses its gate cannot dispatch past the wait deadline while another session owns it', async (t) => {
  const keys = [{ id: 'lg1', credential: 'USTC_POOL_LG1_API_KEY' }, { id: 'lg2', credential: 'USTC_POOL_LG2_API_KEY' }]
  // Both keys have >$1 and <=$5 headroom -> last-mile mode.
  const { hooks, home } = await mount(t, { keys, ratios: { USTC_POOL_LG1_API_KEY: 0.955, USTC_POOL_LG2_API_KEY: 0.965 } })
  const originalFetch = globalThis.fetch
  let releaseFetch = null
  let fetchStartedResolve = null
  const fetchStarted = new Promise((resolve) => { fetchStartedResolve = resolve })
  const gate = new Promise((resolve) => { releaseFetch = resolve })
  let blockedOnce = false
  globalThis.fetch = async (url, init) => {
    const auth = String((init && init.headers && init.headers.authorization) || '')
    if (!blockedOnce && auth.includes('USTC_POOL_LG1_API_KEY') && !String(url).includes('/user/info')) {
      blockedOnce = true
      fetchStartedResolve()
      await gate
    }
    return originalFetch(url, init)
  }
  t.after(() => { globalThis.fetch = originalFetch })
  const pre = preStep(hooks)[0]
  const agentA = makeAgent('ustc-lg1', 'gate-A-lm01')
  const agentB = makeAgent('ustc-lg2', 'gate-B-lm01')
  const realNow = Date.now
  let clockOffset = 0
  let aDone = false
  let bDone = false
  const prev = process.env.NODE_TEST_CONTEXT
  delete process.env.NODE_TEST_CONTEXT
  try {
    const aPromise = pre({ agent: agentA.agent, step: 1, turn: 1 }, () => {})
    aPromise.then(() => { aDone = true })
    await fetchStarted
    // A's gate TTL expires while its refresh is still awaiting (simulated clock jump).
    Date.now = () => realNow() + clockOffset
    clockOffset = 70_000
    const bPromise = pre({ agent: agentB.agent, step: 1, turn: 1 }, () => {})
    bPromise.then(() => { bDone = true })
    await Promise.race([bPromise, sleep(4000).then(() => { throw new Error('B did not take over the expired gate') })])
    assert.equal(bDone, true)
    // B owns the gate (non-streaming until its stream starts). A resumes and must wait for it.
    releaseFetch()
    await sleep(120)
    assert.equal(aDone, false, 'A must not finish pre-step while B owns the gate')
    // Even after A's 30s free-target wait deadline expires, a gate owned by B still blocks dispatch.
    clockOffset = 110_000
    await sleep(160)
    assert.equal(aDone, false, 'A must never bypass another session\'s last-mile gate by deadline: ' + JSON.stringify(agentA.selects))
    // Start and finish B's stream: stream start must record gateOwned=true, and ending it releases the gate.
    const streamHook = (hooks.get('llm/stream') || [])[0]
    assert.ok(streamHook, 'llm/stream hook exists')
    const streamB = streamHook(
      { sessionId: 'gate-B-lm01', provider: 'ustc-lg2', model: 'deepseek-flash' },
      () => (async function* () { yield { type: 'text-delta', text: 'B' }; yield { type: 'finish', reason: { kind: 'stop' } } })(),
    )
    const iteratorB = streamB[Symbol.asyncIterator]()
    const firstB = await iteratorB.next()
    assert.equal(firstB.value.type, 'text-delta')
    const lines = readFileSync(join(home, 'dsh-ustc-quota.switches.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const startB = lines.find((r) => r.type === 'stream' && r.phase === 'start' && r.sessionId === 'gate-B-lm01')
    assert.ok(startB, 'B stream start is logged')
    assert.equal(startB.gateOwned, true, 'B must own the last-mile gate at stream start: ' + JSON.stringify(startB.gate))
    assert.equal(startB.gate && startB.gate.owner, 'gate-B-lm01')
    for (;;) { const nx = await iteratorB.next(); if (nx.done) break }
    await Promise.race([aPromise, sleep(4000).then(() => { throw new Error('A did not acquire the gate after B ended') })])
    assert.equal(aDone, true)
    assert.equal(agentA.selects.length, 0, 'A stays on its own key after re-acquiring the gate')
  } finally {
    Date.now = realNow
    releaseFetch()
    if (prev === undefined) delete process.env.NODE_TEST_CONTEXT; else process.env.NODE_TEST_CONTEXT = prev
  }
})

test('LOG-01: pre-step switch records carry the host turn number, instanceId and enabled flags', async (t) => {
  const keys = [{ id: 'a', credential: 'USTC_POOL_A_API_KEY' }, { id: 'b', credential: 'USTC_POOL_B_API_KEY' }]
  const { hooks, home } = await mount(t, { keys, ratios: { USTC_POOL_A_API_KEY: 0.98, USTC_POOL_B_API_KEY: 0.1 } })
  const { agent } = makeAgent('ustc-a', 'session-log-turn')
  const prev = process.env.NODE_TEST_CONTEXT
  delete process.env.NODE_TEST_CONTEXT
  try {
    await preStep(hooks)[0]({ agent, step: 6, turn: 42 }, () => {})
    await sleep(20)
    const file = join(home, 'dsh-ustc-quota.switches.jsonl')
    const lines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const sw = lines.find((r) => r.type === 'switch' && r.sessionId === 'session-log-turn')
    assert.ok(sw, 'switch record written: ' + JSON.stringify(lines))
    assert.equal(sw.turn, 42, 'host turn number is preserved')
    assert.ok(typeof sw.instanceId === 'string' && sw.instanceId.length > 0)
    assert.ok(sw.keys.every((k) => typeof k.enabled === 'boolean'), 'each key row includes enabled')
  } finally {
    if (prev === undefined) delete process.env.NODE_TEST_CONTEXT; else process.env.NODE_TEST_CONTEXT = prev
  }
})

test('LOG-02: external provider changes are logged as provider-change events, not policy switches', async (t) => {
  const { hooks, home } = await mount(t, { keys: twoKeys, ratios: { USTC_POOL_A_API_KEY: 0.2, USTC_POOL_B_API_KEY: 0.1 } })
  const prev = process.env.NODE_TEST_CONTEXT
  delete process.env.NODE_TEST_CONTEXT
  try {
    let provider = 'ustc-a'
    let recorded = { provider: 'ustc-a', model: 'deepseek-flash' }
    const selects = []
    const agent = {
      session: { id: 'session-log02-pre' }, options: { subagentDepth: 0 },
      model: {
        current: () => ({ provider, model: 'deepseek-flash' }),
        recordedSelection: () => recorded,
        select: (choice) => selects.push(choice),
      },
    }
    await preStep(hooks)[0]({ agent, step: 1, turn: 11 }, () => {})
    assert.equal(selects.length, 0)
    provider = 'ustc-b'; recorded = { provider: 'ustc-b', model: 'deepseek-flash' }
    await preStep(hooks)[0]({ agent, step: 2, turn: 77 }, () => {})
    assert.equal(selects.length, 0, 'a healthy externally chosen provider must be kept')
    await preStep(hooks)[0]({ agent, step: 3, turn: 78 }, () => {})

    let provider2 = 'ustc-a'
    let recorded2 = { provider: 'ustc-a', model: 'deepseek-flash' }
    const selects2 = []
    const agent2 = {
      session: { id: 'session-log02-inbox' }, options: { subagentDepth: 0 },
      model: {
        current: () => ({ provider: provider2, model: 'deepseek-flash' }),
        recordedSelection: () => recorded2,
        select: (choice) => selects2.push(choice),
      },
    }
    await preStep(hooks)[0]({ agent: agent2, step: 1, turn: 20 }, () => {})
    provider2 = 'ustc-b'; recorded2 = { provider: 'ustc-b', model: 'deepseek-flash' }
    const inbox = (hooks.get('agent/inbox/claimed') || [])[0]
    assert.ok(inbox, 'agent/inbox/claimed hook must be registered')
    inbox({ agent: agent2, turn: 88 })
    await sleep(20)

    const lines = readFileSync(join(home, 'dsh-ustc-quota.switches.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const events = lines.filter((r) => r.type === 'provider-change')
    assert.equal(events.length, 2, 'one event per external change, no duplicate from pre-step retries')
    const pre = events.filter((r) => r.sessionId === 'session-log02-pre')
    assert.equal(pre.length, 1)
    assert.equal(pre[0].from, 'ustc-a')
    assert.equal(pre[0].to, 'ustc-b')
    assert.equal(pre[0].source, 'unknown')
    assert.equal(pre[0].trigger, 'external')
    assert.equal(pre[0].turn, 77)
    assert.equal(pre[0].step, 2)
    assert.equal(pre[0].recordedProvider, 'ustc-b')
    assert.equal(pre[0].defaultProvider, 'ustc-a')
    assert.ok(typeof pre[0].instanceId === 'string' && pre[0].instanceId.length > 0)
    const inboxEvent = events.find((r) => r.sessionId === 'session-log02-inbox')
    assert.ok(inboxEvent, 'inbox claim also detects the manual provider change: ' + JSON.stringify(lines))
    assert.equal(inboxEvent.step, 0)
    assert.equal(inboxEvent.turn, 88)
    assert.equal(inboxEvent.from, 'ustc-a')
    assert.equal(inboxEvent.to, 'ustc-b')
    assert.equal(lines.filter((r) => r.type === 'switch').length, 0, 'external observations are not policy switches')
  } finally {
    if (prev === undefined) delete process.env.NODE_TEST_CONTEXT; else process.env.NODE_TEST_CONTEXT = prev
  }
})

test('LOG-GAP-01: sticky affinity load/set/evict are audited in the durable switch log', async (t) => {
  const { hooks, home } = await mount(t, { keys: twoKeys, ratios: { USTC_POOL_A_API_KEY: 0.2, USTC_POOL_B_API_KEY: 0.1 } })
  const mod = await import('../index.js')
  const prev = process.env.NODE_TEST_CONTEXT
  delete process.env.NODE_TEST_CONTEXT
  try {
    mod.forgetStickyMemory()
    writeFileSync(join(home, 'dsh-ustc-quota.sticky.json'), JSON.stringify({
      version: 1,
      sticky: { 'session-sticky-load': 'ustc-b' },
    }), 'utf8')
    // The loaded affinity points at b but the conversation is on a: the external-change repair
    // must log both the sticky set (b -> a) and the provider-change observation.
    const { agent } = makeAgent('ustc-a', 'session-sticky-load')
    await preStep(hooks)[0]({ agent, step: 1 }, () => {})
    await sleep(20)
    const file = join(home, 'dsh-ustc-quota.switches.jsonl')
    const readEvents = () => readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const first = readEvents().filter((r) => r.type === 'sticky')
    const load = first.find((r) => r.action === 'load')
    assert.ok(load, 'sticky load must be audited: ' + JSON.stringify(first))
    assert.equal(load.count, 1)
    assert.equal(load.sticky['session-sticky-load'], 'ustc-b', 'the loaded snapshot is recorded')
    assert.equal(load.logSchema, 2)
    assert.ok(typeof load.instanceId === 'string' && load.instanceId.length > 0)
    const repair = first.find((r) => r.action === 'set' && r.sessionId === 'session-sticky-load')
    assert.ok(repair, 'repairing a stale sticky must be audited: ' + JSON.stringify(first))
    assert.equal(repair.from, 'ustc-b')
    assert.equal(repair.to, 'ustc-a')
    const observed = readEvents().find((r) => r.type === 'provider-change' && r.sessionId === 'session-sticky-load')
    assert.ok(observed, 'the external-change observation stays alongside the sticky audit')
    // Filling past the 512-entry cap must record which oldest conversation was evicted.
    for (let i = 0; i < 512; i += 1) mod.setSticky('session-sticky-fill-' + i, 'ustc-a')
    await sleep(20)
    const evicts = readEvents().filter((r) => r.type === 'sticky' && r.action === 'evict')
    assert.equal(evicts.length >= 1, true, 'LRU overflow must be audited')
    const oldest = evicts.find((r) => r.sessionId === 'session-sticky-load')
    assert.ok(oldest, 'the oldest affinity must be the one evicted: ' + JSON.stringify(evicts.slice(0, 3)))
    assert.equal(oldest.from, 'ustc-a')
    assert.equal(oldest.to, null)
    assert.equal(oldest.limit, 512)
    const sets = readEvents().filter((r) => r.type === 'sticky' && r.action === 'set')
    assert.equal(sets.length >= 513, true, 'each changed sticky value is audited')
  } finally {
    if (prev === undefined) delete process.env.NODE_TEST_CONTEXT; else process.env.NODE_TEST_CONTEXT = prev
  }
})

test('STICKY-01: one decision commits one sticky set, aligned with its switch record and without provider-change noise', async (t) => {
  const keys = [{ id: 's1', credential: 'USTC_POOL_S1_API_KEY' }, { id: 's2', credential: 'USTC_POOL_S2_API_KEY' }]
  const { hooks, home } = await mount(t, { keys, ratios: { USTC_POOL_S1_API_KEY: 0.98, USTC_POOL_S2_API_KEY: 0.1 } })
  const mod = await import('../index.js')
  const prev = process.env.NODE_TEST_CONTEXT
  delete process.env.NODE_TEST_CONTEXT
  try {
    mod.forgetStickyMemory()
    writeFileSync(join(home, 'dsh-ustc-quota.sticky.json'), JSON.stringify({
      version: 1,
      sticky: { 'session-sticky-single': 'ustc-s1' },
    }), 'utf8')
    const { agent, selects } = makeAgent('ustc-s1', 'session-sticky-single')
    await preStep(hooks)[0]({ agent, step: 7, turn: 3 }, () => {})
    await sleep(20)
    const lines = readFileSync(join(home, 'dsh-ustc-quota.switches.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const switches = lines.filter((r) => r.type === 'switch' && r.sessionId === 'session-sticky-single')
    assert.equal(switches.length, 1, 'one switch record: ' + JSON.stringify(switches))
    assert.equal(switches[0].changed, true)
    assert.equal(switches[0].reason, 'reserve')
    const stickies = lines.filter((r) => r.type === 'sticky' && r.action === 'set' && r.sessionId === 'session-sticky-single')
    assert.equal(stickies.length, 1, 'one final decision must produce exactly one sticky set: ' + JSON.stringify(stickies))
    assert.equal(stickies[0].from, 'ustc-s1')
    assert.equal(stickies[0].to, 'ustc-s2')
    assert.ok(stickies[0].at <= switches[0].at, 'sticky set must not postdate its switch record: ' + JSON.stringify({ sticky: stickies[0].at, sw: switches[0].at }))
    for (let i = 1; i < lines.length; i += 1) {
      assert.ok(lines[i].at >= lines[i - 1].at, 'log timestamps must not go backwards at line ' + (i + 1))
    }
    assert.equal(lines.filter((r) => r.type === 'provider-change' && r.sessionId === 'session-sticky-single').length, 0, 'the real provider stayed s1 before the switch; no external change')
    assert.equal(selects.length, 1)
    assert.equal(selects[0].provider, 'ustc-s2')
  } finally {
    if (prev === undefined) delete process.env.NODE_TEST_CONTEXT; else process.env.NODE_TEST_CONTEXT = prev
  }
})

test('3.40.0 signal-normalize: compaction max-tokens becomes CONTEXT_WINDOW_EXCEEDED before reaching DSH', async (t) => {
  const keys = [{ id: 'm1', credential: 'USTC_POOL_M1_API_KEY', models: ['deepseek-flash', 'deepseek-flash-2'] }]
  const { hooks, home } = await mount(t, {
    keys, ratios: { USTC_POOL_M1_API_KEY: 0.1 }, config: { channelRetryBudgetMs: 0 },
  })
  const hook = (hooks.get('llm/stream') || [])[0]
  assert.ok(hook, 'llm/stream hook exists')
  const prev = process.env.NODE_TEST_CONTEXT
  delete process.env.NODE_TEST_CONTEXT
  try {
    const options = {
      sessionId: 'session-signal-compaction', provider: 'ustc-m1', model: 'deepseek-flash',
      purpose: 'compaction', maxTokens: 65536,
    }
    const next = () => (async function* () {
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 3 } }
      yield { type: 'finish', reason: { kind: 'max-tokens', maxTokens: 65536 } }
    })()
    const chunks = []
    for await (const chunk of hook(options, next)) chunks.push(chunk)
    const finishChunk = chunks.find((chunk) => chunk.type === 'finish')
    assert.ok(finishChunk, 'finish chunk emitted')
    assert.equal(finishChunk.reason.kind, 'error')
    assert.equal(finishChunk.reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED')
    await sleep(20)
    const lines = readFileSync(join(home, 'dsh-ustc-quota.switches.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const normalized = lines.find((r) => r.type === 'signal-normalize' && r.sessionId === 'session-signal-compaction')
    assert.ok(normalized, 'signal-normalize audit event written')
    assert.equal(normalized.action, 'compaction-max-tokens-to-context-overflow')
    assert.equal(normalized.originalKind, 'max-tokens')
    assert.equal(normalized.normalizedKind, 'error')
    assert.equal(normalized.normalizedCode, 'CONTEXT_WINDOW_EXCEEDED')
    assert.equal(normalized.outputTokens, 3)
    assert.equal(lines.filter((r) => r.type === 'switch' && r.sessionId === 'session-signal-compaction').length, 0, 'normalization is not a key switch')
  } finally {
    if (prev === undefined) delete process.env.NODE_TEST_CONTEXT; else process.env.NODE_TEST_CONTEXT = prev
  }
})

test('3.37.0 channel pool: APIConnectionError falls back to a sibling model on the same key', async (t) => {
  const keys = [{ id: 'm1', credential: 'USTC_POOL_M1_API_KEY', models: ['deepseek-flash', 'deepseek-flash-2', 'deepseek-flash-3'] }]
  const errorMessage = "litellm.APIConnectionError: APIConnectionError: OpenAIException - Response payload is not completed: <TransferEncodingError: 400, message='Not enough data to satisfy transfer length header.'> INVALID_REQUEST"
  const calls = []
  const errorGen = () => (async function* () { yield { type: 'finish', reason: { kind: 'error', failure: { message: errorMessage } } } })()
  const okGen = () => (async function* () { yield { type: 'text-delta', text: 'ok' }; yield { type: 'finish', reason: { kind: 'stop' } } })()
  const llm = { stream: (opts) => { calls.push({ provider: opts.provider, model: opts.model }); return opts.model === 'deepseek-flash-2' ? okGen() : errorGen() } }
  const { hooks, home } = await mount(t, { keys, ratios: { USTC_POOL_M1_API_KEY: 0.1 }, llm })
  const hook = (hooks.get('llm/stream') || [])[0]
  assert.ok(hook, 'llm/stream hook exists')
  const prev = process.env.NODE_TEST_CONTEXT
  delete process.env.NODE_TEST_CONTEXT
  try {
    const events = []
    for await (const chunk of hook({ sessionId: 'session-channel-1', provider: 'ustc-m1', model: 'deepseek-flash' }, errorGen)) {
      events.push(chunk.type === 'finish' ? 'finish:' + chunk.reason.kind : chunk.type)
    }
    assert.deepEqual(events, ['text-delta', 'finish:stop'])
    assert.equal(calls.length, 1, 'one fallback request')
    assert.equal(calls[0].provider, 'ustc-m1', 'fallback stays on the same key')
    assert.equal(calls[0].model, 'deepseek-flash-2')
    const lines = readFileSync(join(home, 'dsh-ustc-quota.switches.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const fallback = lines.filter((r) => r.type === 'channel-fallback')
    assert.equal(fallback.length, 1)
    assert.equal(fallback[0].phase, 'retry')
    assert.equal(fallback[0].from, 'deepseek-flash')
    assert.equal(fallback[0].to, 'deepseek-flash-2')
    assert.equal(fallback[0].provider, 'ustc-m1')
    assert.equal(fallback[0].sessionId, 'session-channel-1')
    assert.match(fallback[0].error, /APIConnectionError/)
    assert.ok(typeof fallback[0].instanceId === 'string' && fallback[0].instanceId.length > 0)

    const second = []
    for await (const chunk of hook({ sessionId: 'session-channel-1', provider: 'ustc-m1', model: 'deepseek-flash' }, errorGen)) {
      second.push(chunk.type === 'finish' ? 'finish:' + chunk.reason.kind : chunk.type)
    }
    assert.deepEqual(second, ['text-delta', 'finish:stop'])
    assert.equal(calls.length, 2)
    assert.equal(calls[1].model, 'deepseek-flash-2', 'a failed channel is skipped before dispatch during cooldown')
  } finally {
    if (prev === undefined) delete process.env.NODE_TEST_CONTEXT; else process.env.NODE_TEST_CONTEXT = prev
  }
})

test('3.37.0 channel pool: tries every sibling once then surfaces the original failure', async (t) => {
  const keys = [{ id: 'm1', credential: 'USTC_POOL_M1_API_KEY', models: ['deepseek-flash', 'deepseek-flash-2', 'deepseek-flash-3'] }]
  const errorMessage = 'litellm.APIConnectionError: APIConnectionError: OpenAIException - Response payload is not completed'
  const calls = []
  const errorGen = () => (async function* () { yield { type: 'finish', reason: { kind: 'error', failure: { message: errorMessage } } } })()
  const llm = { stream: (opts) => { calls.push(opts.model); return errorGen() } }
  const { hooks, home } = await mount(t, { keys, ratios: { USTC_POOL_M1_API_KEY: 0.1 }, llm, config: { channelRetryBudgetMs: 0 } })
  const hook = (hooks.get('llm/stream') || [])[0]
  const prev = process.env.NODE_TEST_CONTEXT
  delete process.env.NODE_TEST_CONTEXT
  try {
    const chunks = []
    for await (const chunk of hook({ sessionId: 'session-channel-exhaust', provider: 'ustc-m1', model: 'deepseek-flash' }, errorGen)) chunks.push(chunk)
    assert.equal(chunks.length, 1)
    assert.equal(chunks[0].type, 'finish')
    assert.equal(chunks[0].reason.kind, 'error')
    assert.deepEqual(calls, ['deepseek-flash-2', 'deepseek-flash-3'], 'every other sibling is tried once')
    const lines = readFileSync(join(home, 'dsh-ustc-quota.switches.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const fb = lines.filter((r) => r.type === 'channel-fallback')
    assert.equal(fb.filter((r) => r.phase === 'retry').length, 2)
    assert.equal(fb.filter((r) => r.phase === 'exhausted').length, 1)
    assert.equal(fb[fb.length - 1].model, 'deepseek-flash-3')
    assert.equal(lines.filter((r) => r.type === 'switch').length, 0, 'channel fallback is not a key switch')
  } finally {
    if (prev === undefined) delete process.env.NODE_TEST_CONTEXT; else process.env.NODE_TEST_CONTEXT = prev
  }
})

test('3.38.3 channel pool: exhaustion returns every attempted channel error in a readable report', async (t) => {
  const keys = [{ id: 'm1', credential: 'USTC_POOL_M1_API_KEY', models: ['deepseek-flash', 'deepseek-flash-2', 'deepseek-flash-3'] }]
  const firstError = '503 upstream connect error or disconnect/reset before headers'
  const lastError = "401: {\"message\":\"litellm.AuthenticationError: model group 'deepseek-flash-3' failed\"}"
  const calls = []
  const gen = (message) => (async function* () { yield { type: 'finish', reason: { kind: 'error', failure: { message } } } })()
  const llm = { stream: (opts) => { calls.push(opts.model); return gen(opts.model === 'deepseek-flash-3' ? lastError : firstError) } }
  const { hooks } = await mount(t, { keys, ratios: { USTC_POOL_M1_API_KEY: 0.1 }, llm, config: { channelRetryBudgetMs: 0 } })
  const hook = (hooks.get('llm/stream') || [])[0]
  const chunks = []
  for await (const chunk of hook({ sessionId: 'session-channel-first-error', provider: 'ustc-m1', model: 'deepseek-flash' }, () => gen(firstError))) chunks.push(chunk)
  assert.deepEqual(calls, ['deepseek-flash-2', 'deepseek-flash-3'])
  assert.equal(chunks.length, 1)
  assert.equal(chunks[0].reason.kind, 'error')
  const report = chunks[0].reason.failure.message
  assert.match(report, /all model channels failed on ustc-m1:/)
  assert.match(report, /- deepseek-flash: 503 upstream connect error or disconnect\/reset before headers/)
  assert.ok(report.includes(`- deepseek-flash-3: 401: {"message":"litellm.AuthenticationError: model group 'deepseek-flash-3' failed"}`), report)
  assert.equal(report.split('\n').length, 4, 'header plus one line per attempted channel')
  assert.equal(chunks[0].reason.failure.status, undefined, 'no single channel metadata is presented as the whole failure')
})

test('3.37.0 channel classifier keeps quota/rate errors key-level and catches transport/model-group failures', async () => {
  const { isChannelFallbackError } = await import('../index.js')
  assert.equal(isChannelFallbackError("litellm.AuthenticationError: AuthenticationError: OpenAIException - Unauthorized\n\nLiteLLM: model group 'deepseek-flash-3' failed", 'deepseek-flash-3'), true)
  assert.equal(isChannelFallbackError("<TransferEncodingError: 400, message='Not enough data to satisfy transfer length header.'>", 'deepseek-flash'), true)
  assert.equal(isChannelFallbackError('422: {"message":"ExceededBudget: Key over 3h budget.","code":"422"}', 'deepseek-flash'), false)
  assert.equal(isChannelFallbackError('429: rate limit exceeded', 'deepseek-flash'), false)
  assert.equal(isChannelFallbackError('400: invalid messages field', 'deepseek-flash'), false)
})

test('3.37.0 model discovery merges /v1/models ids into provider rows', async (t) => {
  const fetched = []
  const fetchImpl = async (url, init) => {
    const href = String(url)
    fetched.push(href)
    if (href.endsWith('/v1/models')) {
      return new Response(JSON.stringify({ data: [
        { id: 'deepseek-flash' }, { id: 'deepseek-flash-2' }, { id: 'deepseek-flash-3' },
        { id: 'qwen3.8-flash-next' }, { id: 'qwen3.8-flash-next-2' },
      ] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({ info: { spend: 10, max_budget: 100, budget_duration: '3h', budget_reset_at: new Date(Date.now() + 3600_000).toISOString() } }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const { routes, providers } = await mount(t, {
    keys: [{ id: 'a', credential: 'USTC_POOL_A_API_KEY' }],
    ratios: { USTC_POOL_A_API_KEY: 0.1 }, fetchImpl,
  })
  const sync = routes.get('/plugins/dsh-ustc-quota/pool/sync')
  assert.ok(sync, 'pool sync route exists')
  const prev = process.env.NODE_TEST_CONTEXT
  delete process.env.NODE_TEST_CONTEXT
  try {
    const reply = await new Promise((resolve) => {
      const response = {
        statusCode: 200, headersSent: false, writableEnded: false, destroyed: false,
        writeHead(code) { this.statusCode = code; return this },
        end(body) { this.writableEnded = true; resolve({ status: this.statusCode, body: body ? String(body) : '' }) },
        on() {},
      }
      sync.handler({
        method: 'POST', url: '/plugins/dsh-ustc-quota/pool/sync',
        headers: { host: '127.0.0.1:1', 'content-type': 'application/json', origin: 'http://127.0.0.1:1' },
        socket: { remoteAddress: '127.0.0.1' }, on() {},
      }, response)
    })
    assert.equal(reply.status, 200, reply.body)
    assert.ok(fetched.some((url) => url.includes('/v1/models')), 'model discovery hit /v1/models')
    const ids = providers['ustc-a'].models.map((m) => m.id)
    assert.ok(ids.includes('deepseek-flash-3'), 'discovered flash sibling is declared: ' + JSON.stringify(ids))
    assert.ok(ids.includes('qwen3.8-flash-next-2'), 'discovered qwen sibling is declared: ' + JSON.stringify(ids))
  } finally {
    if (prev === undefined) delete process.env.NODE_TEST_CONTEXT; else process.env.NODE_TEST_CONTEXT = prev
  }
})

test('3.38.0 midstream recovery: a post-content channel error steers a short native context injection', async (t) => {
  const keys = [{ id: 'm1', credential: 'USTC_POOL_M1_API_KEY', models: ['deepseek-flash', 'deepseek-flash-2', 'deepseek-flash-3'] }]
  const errorMessage = "litellm.APIConnectionError: APIConnectionError: OpenAIException - Response payload is not completed: <TransferEncodingError: 400, message='Not enough data to satisfy transfer length header.'> INVALID_REQUEST"
  const steered = []
  const fakeAgent = {
    session: { id: 'session-midstream' }, options: { subagentDepth: 0 },
    model: { current: () => ({ provider: 'ustc-m1', model: 'deepseek-flash' }), recordedSelection: () => null, select: () => {} },
    steer: (message) => steered.push(message),
  }
  const source = () => (async function* () {
    yield { type: 'text-delta', text: '前一分句，' }
    yield { type: 'finish', reason: { kind: 'error', failure: { message: errorMessage } } }
  })()
  const llm = { stream: () => source() }
  const { hooks, home } = await mount(t, {
    keys, ratios: { USTC_POOL_M1_API_KEY: 0.1 }, llm,
    agents: { get: (id) => id === 'session-midstream' ? fakeAgent : null, list: () => [fakeAgent] },
  })
  const hook = (hooks.get('llm/stream') || [])[0]
  const prev = process.env.NODE_TEST_CONTEXT
  delete process.env.NODE_TEST_CONTEXT
  try {
    const events = []
    for await (const chunk of hook({ sessionId: 'session-midstream', provider: 'ustc-m1', model: 'deepseek-flash' }, source)) {
      events.push(chunk.type === 'finish' ? 'finish:' + chunk.reason.kind : chunk.type)
    }
    assert.deepEqual(events, ['text-delta', 'finish:stop'], 'the host receives a clean end instead of a failed turn')
    assert.equal(steered.length, 1, 'the native agent inbox gets one steering context')
    const msg = steered[0]
    assert.equal(msg.role, 'user')
    assert.ok(typeof msg.id === 'string' && msg.id.length > 0)
    assert.equal(Object.isFrozen(msg), true)
    assert.equal(msg.source.kind, 'ustc-channel-auto-fallback')
    assert.equal(msg.source.form, 'notice')
    assert.ok(msg.source.summary.length <= 120, 'collapsed notice summary is short: ' + msg.source.summary)
    const text = msg.content[0].text
    assert.match(text, /APIConnectionError/)
    assert.match(text, /不要排查该错误，直接继续原任务/)
    assert.match(text, /T\d{2}:\d{2}:\d{2}\.\d{3}Z/)
    const lines = readFileSync(join(home, 'dsh-ustc-quota.switches.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const rec = lines.filter((r) => r.type === 'channel-recovery')
    assert.equal(rec.length, 1)
    assert.equal(rec[0].action, 'steer')
    assert.equal(rec[0].provider, 'ustc-m1')
    assert.equal(rec[0].model, 'deepseek-flash')
    assert.equal(rec[0].sessionId, 'session-midstream')
    assert.equal(rec[0].messageId, msg.id)
    assert.equal(rec[0].source, 'ustc-channel-auto-fallback')
    assert.match(rec[0].error, /APIConnectionError/)
    assert.equal(lines.filter((r) => r.type === 'switch').length, 0, 'recovery is not a key switch')
  } finally {
    if (prev === undefined) delete process.env.NODE_TEST_CONTEXT; else process.env.NODE_TEST_CONTEXT = prev
  }
})

test('3.38.4 channel pool: thrown channel errors across siblings are aggregated too', async (t) => {
  const keys = [{ id: 'm1', credential: 'USTC_POOL_M1_API_KEY', models: ['deepseek-flash', 'deepseek-flash-2'] }]
  const calls = []
  const llm = { stream: (opts) => { calls.push(opts.model); return (async function* () { throw new Error(opts.model === 'deepseek-flash' ? '503 upstream connect error' : '401 model group deepseek-flash-2 unauthorized') })() } }
  const { hooks } = await mount(t, { keys, ratios: { USTC_POOL_M1_API_KEY: 0.1 }, llm, config: { channelRetryBudgetMs: 0 } })
  const hook = (hooks.get('llm/stream') || [])[0]
  let caught = null
  try {
    for await (const chunk of hook({ sessionId: 'session-channel-thrown-aggregate', provider: 'ustc-m1', model: 'deepseek-flash' }, () => (async function* () { throw new Error('503 upstream connect error') })())) { void chunk }
  } catch (error) { caught = error }
  assert.ok(caught, 'exhaustion throws when the upstream pre-content errors were thrown')
  assert.match(caught.message, /all model channels failed on ustc-m1:/)
  assert.match(caught.message, /- deepseek-flash: 503 upstream connect error/)
  assert.match(caught.message, /- deepseek-flash-2: 401 model group deepseek-flash-2 unauthorized/)
  assert.deepEqual(calls, ['deepseek-flash-2'])
})

test('3.38.0 midstream recovery is bounded and then surfaces the original error', async (t) => {
  const keys = [{ id: 'm1', credential: 'USTC_POOL_M1_API_KEY', models: ['deepseek-flash', 'deepseek-flash-2', 'deepseek-flash-3'] }]
  const errorMessage = 'litellm.APIConnectionError: APIConnectionError: Response payload is not completed'
  const steered = []
  const fakeAgent = {
    session: { id: 'session-midlimit' }, options: { subagentDepth: 0 },
    model: { current: () => ({ provider: 'ustc-m1', model: 'deepseek-flash' }), recordedSelection: () => null, select: () => {} },
    steer: (message) => steered.push(message),
  }
  const source = () => (async function* () {
    yield { type: 'text-delta', text: '部分输出' }
    yield { type: 'finish', reason: { kind: 'error', failure: { message: errorMessage } } }
  })()
  const llm = { stream: () => source() }
  const { hooks } = await mount(t, {
    keys, ratios: { USTC_POOL_M1_API_KEY: 0.1 }, llm,
    agents: { get: (id) => id === 'session-midlimit' ? fakeAgent : null, list: () => [fakeAgent] },
  })
  const hook = (hooks.get('llm/stream') || [])[0]
  const prev = process.env.NODE_TEST_CONTEXT
  delete process.env.NODE_TEST_CONTEXT
  try {
    const results = []
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const events = []
      for await (const chunk of hook({ sessionId: 'session-midlimit', provider: 'ustc-m1', model: 'deepseek-flash' }, source)) {
        events.push(chunk.type === 'finish' ? 'finish:' + chunk.reason.kind : chunk.type)
      }
      results.push(events)
    }
    assert.deepEqual(results[0], ['text-delta', 'finish:stop'])
    assert.deepEqual(results[1], ['text-delta', 'finish:stop'])
    assert.deepEqual(results[2], ['text-delta', 'finish:error'], 'third failure is surfaced after two automatic continuations')
    assert.equal(steered.length, 2)
  } finally {
    if (prev === undefined) delete process.env.NODE_TEST_CONTEXT; else process.env.NODE_TEST_CONTEXT = prev
  }
})


test('3.39.0 channel suspend: transient failures back off and retry until a recovery inside the same call', async (t) => {
  const keys = [{ id: 'm1', credential: 'USTC_POOL_M1_API_KEY', models: ['deepseek-flash', 'deepseek-flash-2', 'deepseek-flash-3'] }]
  const err = '503 upstream connect error or disconnect/reset before headers. reset reason: connection termination'
  const calls = []
  let recovered = false
  const okGen = () => (async function* () { yield { type: 'text-delta', text: 'recovered' }; yield { type: 'finish', reason: { kind: 'stop' } } })()
  const errGen = () => (async function* () { yield { type: 'finish', reason: { kind: 'error', failure: { message: err, code: 'SERVER', status: 503 } } } })()
  const llm = { stream: (opts) => { calls.push(opts.model); return recovered ? okGen() : errGen() } }
  const { hooks, home } = await mount(t, {
    keys, ratios: { USTC_POOL_M1_API_KEY: 0.1 }, llm,
    config: { channelRetryBudgetMs: 5000, channelRetryBaseMs: 20, channelRetryMaxDelayMs: 100 },
  })
  const hook = (hooks.get('llm/stream') || [])[0]
  const prev = process.env.NODE_TEST_CONTEXT
  delete process.env.NODE_TEST_CONTEXT
  try {
    setTimeout(() => { recovered = true }, 150)
    const events = []
    for await (const chunk of hook({ sessionId: 'session-channel-suspend', provider: 'ustc-m1', model: 'deepseek-flash' }, errGen)) {
      events.push(chunk.type === 'finish' ? 'finish:' + chunk.reason.kind : chunk.type)
    }
    assert.deepEqual(events, ['text-delta', 'finish:stop'], 'the host sees only the eventual success')
    assert.ok(calls.length >= 3, 'the plugin retried instead of surfacing the first 503: ' + JSON.stringify(calls))
    const lines = readFileSync(join(home, 'dsh-ustc-quota.switches.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const fb = lines.filter((r) => r.type === 'channel-fallback')
    assert.ok(fb.some((r) => r.phase === 'suspend'), 'a suspend/backoff record is logged')
    assert.equal(fb.filter((r) => r.phase === 'exhausted').length, 0, 'it recovered before being exhausted')
    assert.equal(lines.filter((r) => r.type === 'switch').length, 0, 'channel retry is not a key switch')
  } finally {
    if (prev === undefined) delete process.env.NODE_TEST_CONTEXT; else process.env.NODE_TEST_CONTEXT = prev
  }
})

test('3.39.0 channel suspend: a model-group 401 channel is parked and transient siblings are still retried', async (t) => {
  const keys = [{ id: 'm1', credential: 'USTC_POOL_M1_API_KEY', models: ['deepseek-flash', 'deepseek-flash-2', 'deepseek-flash-3'] }]
  const transient = '503 upstream connect error or disconnect/reset before headers'
  const unavailable = "401: {\"message\":\"litellm.AuthenticationError: AuthenticationError: OpenAIException - Unauthorized\\n\\nLiteLLM: model group 'deepseek-flash-3' failed with the error above and no fallback model group was found\"}"
  const calls = []
  const gen = (message, extra) => (async function* () { yield { type: 'finish', reason: { kind: 'error', failure: { message, ...(extra || {}) } } } })()
  const llm = { stream: (opts) => { calls.push(opts.model); return opts.model === 'deepseek-flash-3' ? gen(unavailable, { code: 'AUTH', status: 401 }) : gen(transient, { code: 'SERVER', status: 503 }) } }
  const { hooks, home } = await mount(t, {
    keys, ratios: { USTC_POOL_M1_API_KEY: 0.1 }, llm,
    config: { channelRetryBudgetMs: 500, channelRetryBaseMs: 20, channelRetryMaxDelayMs: 60 },
  })
  const hook = (hooks.get('llm/stream') || [])[0]
  const prev = process.env.NODE_TEST_CONTEXT
  delete process.env.NODE_TEST_CONTEXT
  try {
    const chunks = []
    for await (const chunk of hook({ sessionId: 'session-channel-unavailable', provider: 'ustc-m1', model: 'deepseek-flash' }, () => gen(transient, { code: 'SERVER', status: 503 }))) chunks.push(chunk)
    assert.equal(calls.filter((m) => m === 'deepseek-flash-3').length, 1, 'the unavailable model group is tried once, not on every retry')
    assert.ok(calls.filter((m) => m === 'deepseek-flash-2').length >= 2, 'transient siblings are retried with backoff: ' + JSON.stringify(calls))
    assert.equal(chunks.length, 1)
    assert.equal(chunks[0].reason.kind, 'error')
    const failure = chunks[0].reason.failure
    assert.equal(failure.code, 'CHANNEL_RETRY_EXHAUSTED', 'after our own retry budget the host must not retry again or mislabel it AUTH')
    assert.match(failure.message, /all model channels failed on ustc-m1:/)
    assert.match(failure.message, /- deepseek-flash: 503 upstream connect error/)
    assert.match(failure.message, /- deepseek-flash-2: 503 upstream connect error/)
    assert.ok(failure.message.includes('- deepseek-flash-3: 401: {'), failure.message)
    const lines = readFileSync(join(home, 'dsh-ustc-quota.switches.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const fb = lines.filter((r) => r.type === 'channel-fallback')
    assert.ok(fb.some((r) => r.phase === 'suspend'), 'suspends before retrying')
    assert.equal(fb.filter((r) => r.phase === 'exhausted').length, 1)
  } finally {
    if (prev === undefined) delete process.env.NODE_TEST_CONTEXT; else process.env.NODE_TEST_CONTEXT = prev
  }
})

test('3.39.0 channel suspend: all-unavailable model groups exhaust immediately without waiting', async (t) => {
  const keys = [{ id: 'm1', credential: 'USTC_POOL_M1_API_KEY', models: ['deepseek-flash', 'deepseek-flash-2'] }]
  const gen = (model) => (async function* () {
    yield { type: 'finish', reason: { kind: 'error', failure: { message: "401: {\"message\":\"litellm.AuthenticationError: model group '" + model + "' failed\"}", code: 'AUTH', status: 401 } } }
  })()
  const calls = []
  const llm = { stream: (opts) => { calls.push(opts.model); return gen(opts.model) } }
  const { hooks, home } = await mount(t, {
    keys, ratios: { USTC_POOL_M1_API_KEY: 0.1 }, llm,
    config: { channelRetryBudgetMs: 5000, channelRetryBaseMs: 1000, channelRetryMaxDelayMs: 1000 },
  })
  const hook = (hooks.get('llm/stream') || [])[0]
  const prev = process.env.NODE_TEST_CONTEXT
  delete process.env.NODE_TEST_CONTEXT
  try {
    const t0 = Date.now()
    const chunks = []
    for await (const chunk of hook({ sessionId: 'session-channel-all-unavailable', provider: 'ustc-m1', model: 'deepseek-flash' }, () => gen('deepseek-flash'))) chunks.push(chunk)
    assert.ok(Date.now() - t0 < 2000, 'no pointless suspend when every channel is a model-group auth failure')
    assert.deepEqual(calls, ['deepseek-flash-2'], 'each sibling is tried once')
    assert.equal(chunks.length, 1)
    assert.equal(chunks[0].reason.failure.code, 'CHANNEL_RETRY_EXHAUSTED')
    assert.match(chunks[0].reason.failure.message, /model group 'deepseek-flash' failed/)
    assert.match(chunks[0].reason.failure.message, /model group 'deepseek-flash-2' failed/)
    const lines = readFileSync(join(home, 'dsh-ustc-quota.switches.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(lines.filter((r) => r.type === 'channel-fallback' && r.phase === 'suspend').length, 0)
  } finally {
    if (prev === undefined) delete process.env.NODE_TEST_CONTEXT; else process.env.NODE_TEST_CONTEXT = prev
  }
})

test('3.39.0 channel suspend: an aborted request stops waiting promptly', async (t) => {
  const keys = [{ id: 'm1', credential: 'USTC_POOL_M1_API_KEY', models: ['deepseek-flash', 'deepseek-flash-2'] }]
  const err = '503 upstream connect error or disconnect/reset before headers'
  const gen = () => (async function* () { yield { type: 'finish', reason: { kind: 'error', failure: { message: err, code: 'SERVER', status: 503 } } } })()
  const llm = { stream: () => gen() }
  const { hooks } = await mount(t, {
    keys, ratios: { USTC_POOL_M1_API_KEY: 0.1 }, llm,
    config: { channelRetryBudgetMs: 10000, channelRetryBaseMs: 1000, channelRetryMaxDelayMs: 1000 },
  })
  const hook = (hooks.get('llm/stream') || [])[0]
  const prev = process.env.NODE_TEST_CONTEXT
  delete process.env.NODE_TEST_CONTEXT
  try {
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 120)
    const t0 = Date.now()
    const chunks = []
    for await (const chunk of hook({ sessionId: 'session-channel-abort', provider: 'ustc-m1', model: 'deepseek-flash', signal: ac.signal }, gen)) chunks.push(chunk)
    const elapsed = Date.now() - t0
    assert.ok(elapsed < 1500, 'abort must stop the suspend wait; elapsed=' + elapsed)
    assert.equal(chunks.length, 1)
    assert.equal(chunks[0].reason.kind, 'error')
  } finally {
    if (prev === undefined) delete process.env.NODE_TEST_CONTEXT; else process.env.NODE_TEST_CONTEXT = prev
  }
})
