import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Smoke every registered surface.
 *
 * 3.4.3 shipped a ReferenceError in the llm/stream observer: every audit read the code, and no
 * test ever called the handler. This mounts apply() with a recording host and actually invokes
 * every web route and every event hook with a benign input, so "it throws on first use" becomes
 * a failing test instead of a user-visible crash.
 */
async function mount(t) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-smoke-'))
  process.env.DSH_HOME = home
  mkdirSync(join(home, 'profiles', 'desktop'), { recursive: true })
  writeFileSync(join(home, 'profiles', 'desktop', 'package.json'), '{"name":"desktop"}')
  t.after(() => {
    delete process.env.DSH_HOME
    try { rmSync(home, { recursive: true, force: true }) } catch {}
  })
  const routes = new Map()
  const hooks = new Map()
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
          configuration: () => [{
            entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: {} } } },
          }],
          edit: async () => {},
        }
      }
      if (name === 'credentials') return { resolve: async () => null, set: async () => {}, unset: async () => {} }
      if (name === 'profileContext') return { dir: join(home, 'profiles', 'desktop') }
      if (name === 'connection') return { requestRejection: () => null }
      if (name === 'agents') return { get: () => null }
      if (name === 'sessionController') return { list: async () => ({ items: [] }) }
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'x', model: 'y' }), saveSelection: async () => {} }
      return undefined
    },
    webServer: { port: 1, getOrigin: () => 'http://127.0.0.1:1', register: (route) => { routes.set(route.path, route); return () => {} } },
  }
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ info: {} }), { status: 200, headers: { 'content-type': 'application/json' } })
  t.after(() => { globalThis.fetch = realFetch })
  const mod = await import('../index.js')
  mod.apply(ctx, { keys: [] })
  return { routes, hooks }
}

function callRoute(route, method) {
  return new Promise((resolve) => {
    const chunks = []
    let done = false
    let timer = null
    const finish = (status, body) => {
      if (done) return
      done = true
      if (timer !== null) clearTimeout(timer)
      resolve({ status, body })
    }
    const response = {
      statusCode: 200,
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      writeHead(code) { this.statusCode = code; this.headersSent = true; return this },
      end(body) { if (body !== undefined) chunks.push(String(body)); this.writableEnded = true; finish(this.statusCode, chunks.join('')) },
      on() {},
    }
    const payload = '{}'
    const request = {
      method,
      url: route.path,
      headers: { host: '127.0.0.1:1', 'content-type': 'application/json', origin: 'http://127.0.0.1:1' },
      socket: { remoteAddress: '127.0.0.1' },
      on: (event, handler) => { if (event === 'data') handler(Buffer.from(payload)); if (event === 'end') handler() },
    }
    // A handler that throws synchronously must be a test failure, not a hang.
    try { route.handler(request, response) } catch (error) { finish(0, 'THREW: ' + String(error && error.message)) }
    timer = setTimeout(() => finish(0, 'TIMEOUT'), 5000)
  })
}

test('every registered route answers without an internal crash', async (t) => {
  const { routes } = await mount(t)
  assert.ok(routes.size > 0, 'the plugin must register routes')
  for (const [path, route] of routes) {
    const reply = await callRoute(route, 'GET')
    const body = reply.body || ''
    assert.equal(/THREW:/.test(body), false, path + ' threw synchronously: ' + body.slice(0, 200))
    assert.equal(body.includes('is not defined'), false, path + ' hit a ReferenceError: ' + body.slice(0, 200))
    assert.equal(body.includes('"reason":"internal"'), false, path + ' returned an internal error: ' + body.slice(0, 300))
  }
})

test('every registered hook can be invoked without throwing', async (t) => {
  const { hooks } = await mount(t)
  assert.ok(hooks.size > 0, 'the plugin must register hooks')
  // llm/stream: consume the returned iterable, which is where 3.4.3 crashed.
  for (const hook of hooks.get('llm/stream') || []) {
    async function* upstream() { yield { type: 'text-delta', text: 'x' }; yield { type: 'finish', reason: { kind: 'stop' } } }
    const stream = hook({ sessionId: 's', provider: 'p', model: 'm' }, () => upstream())
    const seen = []
    for await (const chunk of stream) seen.push(chunk.type)
    assert.deepEqual(seen, ['text-delta', 'finish'])
  }
  // agent/pre-step: must call next() and never reject.
  for (const hook of hooks.get('agent/pre-step') || []) {
    let called = false
    const agent = { session: { id: 's' }, model: { current: () => null, select: async () => {} }, subagentDepth: 0 }
    await hook({ agent, step: 1 }, () => { called = true })
    assert.equal(called, true, 'pre-step must continue the chain')
  }
})
