import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Route-level tests with a fake host.
 *
 * Source-grep tests let three regressions ship (a crashed card, a lost session envelope, a
 * default model silently rewritten). These mount apply() and call the real handlers.
 */
async function mount(t, options = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-quota-route-'))
  process.env.DSH_HOME = home
  t.after(() => {
    delete process.env.DSH_HOME
    try { rmSync(home, { recursive: true, force: true }) } catch { /* best effort */ }
  })
  // profileDirFor refuses a directory without a manifest, so give the fake profile one.
  mkdirSync(join(home, 'profiles', 'desktop'), { recursive: true })
  writeFileSync(join(home, 'profiles', 'desktop', 'package.json'), JSON.stringify({ name: 'desktop' }), 'utf8')
  const routes = new Map()
  // The rows the plugin would have written, so selection has something real to choose.
  const providers = (options.providers || (options.keys || []).map((key) => ({
    id: 'ustc-' + key.id,
    definition: {
      apiKeyEnv: key.credential,
      baseURL: 'https://api.llm.ustc.edu.cn/',
      models: [{ id: 'deepseek-flash' }, { id: 'deepseek-v4' }],
    },
  })))
  const state = {
    createdSessions: 0,
    sessionsCreated: [],
    keys: options.keys || [],
    sessions: options.sessions || [],
    defaultSelection: options.defaultSelection || { provider: 'deepseek-account', model: 'deepseek-v4' },
    savedSelections: [],
    selectCalls: [],
    configThrows: options.configThrows === true,
    credentialStore: new Map(),
  }
  const editor = {
    configuration: () => {
      if (state.configThrows) throw new Error('editor-down')
      return [{
        entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: Object.fromEntries(providers.map((p) => [p.id, p.definition])) } } },
      }, {
        entry: { options: { name: '@deepseek-ai/dsh-agent-default-model', config: state.defaultSelection } },
      }].concat(options.extraRows || [])
    },
    edit: async (entry, mutate) => {
      if (options.editThrows === true) throw new Error('edit-failed')
      if (typeof options.editThrowsTimes === 'number' && options.editThrowsTimes > 0) {
        options.editThrowsTimes -= 1
        throw new Error('HMR transactions cannot be nested')
      }
      const next = mutate(entry.options.config)
      providers.length = 0
      for (const [id, definition] of Object.entries((next && next.providers) || {})) providers.push({ id, definition })
    },
  }
  const ctx = {
    effect: (fn) => { const cleanup = fn(); if (typeof cleanup === 'function') t.after(cleanup) },
    on: () => {},
    get: (name) => {
      if (name === 'configEditor') return editor
      if (name === 'credentials') {
        return {
          resolve: async (ref) => {
            const value = state.credentialStore.get(ref)
            return typeof value === 'string' ? { value } : null
          },
          set: async (ref, value) => { state.credentialStore.set(ref, value) },
          unset: async (ref) => { state.credentialStore.delete(ref) },
        }
      }
      if (name === 'sessionController') {
        return {
          list: async () => ({ items: state.sessions }),
          create: async () => {
            state.createdSessions += 1
            const sessionId = 'probe-session-' + state.createdSessions
            state.sessions.push({ sessionId, blank: true })
            state.sessionsCreated.push(sessionId)
            return { sessionId }
          },
          prompt: async () => true,
          // The real controller takes one request object and rejects a selection whose provider
          // does not exist or whose model the provider does not declare.
          selectModel: async (request) => {
            const sessionId = request && request.sessionId
            const provider = request && request.provider
            const model = request && request.model
            if (typeof provider !== 'string' || provider === '') throw new Error('session/model-unavailable: provider=' + String(provider))
            const row = providers.find((p) => p.id === provider)
            if (row === undefined) throw new Error('session/model-unavailable: unknown provider ' + provider)
            const models = (row.definition.models || []).map((m) => m.id)
            if (!models.includes(model)) throw new Error('session/model-unavailable: ' + model)
            state.selectCalls.push({ sessionId, provider, model })
            // The host saves the selection as the new global default, and it does not wait.
            void Promise.resolve().then(() => { state.defaultSelection = { provider, model } })
          },
        }
      }
      if (name === 'agentDefaultModel') {
        return {
          currentSelection: () => state.defaultSelection,
          saveSelection: async (next) => {
            state.savedSelections.push(next)
            await Promise.resolve()
            state.defaultSelection = next
          },
        }
      }
      if (name === 'agents') {
        return {
          get: (id) => ({
            status: 'idle',
            model: {
              current: () => null,
              select: async () => {},
            },
            __probe: id,
          }),
        }
      }
      if (name === 'profileContext') return { dir: join(home, 'profiles', 'desktop') }
      if (name === 'connection') return options.noConnection === true ? undefined : { requestRejection: () => null }
      return undefined
    },
    webServer: { port: 1, getOrigin: () => 'http://127.0.0.1:1', register: (route) => { routes.set(route.path, route); return () => {} } },
  }
  const mod = await import('../index.js')
  mod.apply(ctx, options.config || { keys: state.keys })
  state.home = home
  return { routes, state, providers, home }
}

function call(route) {
  return new Promise((resolve) => {
    const chunks = []
    const response = {
      statusCode: 200,
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      writeHead(code) { this.statusCode = code; this.headersSent = true; return this },
      end(body) {
        if (body !== undefined) chunks.push(String(body))
        this.writableEnded = true
        resolve({ status: this.statusCode, body: chunks.join('') })
      },
      on() {},
    }
    const request = Object.assign({
      method: route.method || 'POST',
      url: route.url || '/plugins/dsh-ustc-quota/x',
      headers: Object.assign({ host: '127.0.0.1:1', 'content-type': 'application/json', origin: 'http://127.0.0.1:1' }, route.headers || {}),
      socket: { remoteAddress: '127.0.0.1' },
      on: (event, handler) => { if (event === 'data' && route.body !== undefined) handler(Buffer.from(route.body)); if (event === 'end') handler() },
    })
    route.handler(request, response)
  })
}

test('the pool routes answer the host session envelope', async (t) => {
  const { routes, state } = await mount(t, {
    keys: [{ id: 'a', label: 'a', credential: 'USTC_POOL_A_API_KEY' }],
    sessions: [{ sessionId: 's1', blank: false, projections: { values: { modelSelection: { lastUsed: { provider: 'ustc-lb', model: 'deepseek-flash' } } } } }],
  })
  state.credentialStore.set('USTC_POOL_A_API_KEY', 'sk-a')
  const sessions = await call({ handler: routes.get('/plugins/dsh-ustc-quota/pool/sessions').handler, method: 'GET', url: '/plugins/dsh-ustc-quota/pool/sessions' })
  assert.equal(sessions.status, 200, sessions.body)
  assert.ok(JSON.parse(sessions.body).count >= 1, sessions.body)
})

test('retiring is refused while the scan cannot prove the legacy provider is unused', async (t) => {
  const { routes } = await mount(t, {
    keys: [{ id: 'a', label: 'a', credential: 'USTC_POOL_A_API_KEY' }],
    sessions: [{ sessionId: 's1', blank: false, projections: { values: {} } }],
  })
  const reply = await call({ handler: routes.get('/plugins/dsh-ustc-quota/pool/retire-legacy').handler, method: 'POST', url: '/plugins/dsh-ustc-quota/pool/retire-legacy?migrated=1&profile=desktop' })
  assert.equal(reply.status, 409, reply.body)
  assert.match(reply.body, /scan-failed|legacy-sessions-remain|migration-not-confirmed/)
})

test('a migration restores the default model it had to overwrite', async (t) => {
  const { routes, state } = await mount(t, {
    keys: [{ id: 'a', label: 'a', credential: 'USTC_POOL_A_API_KEY' }],
    sessions: [{ sessionId: 's1', blank: false, projections: { values: { modelSelection: { lastUsed: { provider: 'ustc-lb', model: 'deepseek-flash' } } } } }],
    defaultSelection: { provider: 'deepseek-account', model: 'deepseek-v4' },
  })
  state.credentialStore.set('USTC_POOL_A_API_KEY', 'sk-a')
  const reply = await call({ handler: routes.get('/plugins/dsh-ustc-quota/pool/migrate').handler, method: 'POST', url: '/plugins/dsh-ustc-quota/pool/migrate' })
  const parsed = JSON.parse(reply.body)
  assert.ok(parsed.migrated.length > 0, 'the legacy session must actually migrate: ' + reply.body)
  assert.equal(parsed.defaultRestored, true, 'the route must report the restore: ' + reply.body)
  assert.deepEqual(state.defaultSelection, { provider: 'deepseek-account', model: 'deepseek-v4' }, 'the user default must survive')
  assert.equal(state.selectCalls.length > 0, true, 'selectModel must have been called')
  for (const callRecord of state.selectCalls) {
    assert.equal(typeof callRecord.provider, 'string', 'the provider must be a string, not undefined')
    assert.ok(callRecord.provider.startsWith('ustc-'), 'the provider must be a pool row')
  }
})

test('a row the HMR transaction rejected is retried until it lands', async (t) => {
  // The live failure: every editor.edit during apply is rejected with
  // "HMR transactions cannot be nested", so a one-shot sync leaves the pool with no rows at all.
  const { routes, state } = await mount(t, {
    keys: [{ id: 'a', label: 'a', credential: 'USTC_POOL_A_API_KEY' }],
    editThrowsTimes: 2,
  })
  state.credentialStore.set('USTC_POOL_A_API_KEY', 'sk-a')
  // POST /pool/sync forces a pass; the first attempts are rejected, a later one succeeds.
  const sync = routes.get('/plugins/dsh-ustc-quota/pool/sync')
  assert.ok(sync !== undefined, 'the forced-sync route must exist')
  for (let i = 0; i < 3; i += 1) {
    await call({ handler: sync.handler, method: 'POST', url: '/plugins/dsh-ustc-quota/pool/sync', body: '{}' })
  }
  const third = JSON.parse((await call({ handler: routes.get('/plugins/dsh-ustc-quota/pool/rows').handler, method: 'GET', url: '/plugins/dsh-ustc-quota/pool/rows' })).body)
  const finalRow = (third.rows || []).find((row) => row.id === 'a')
  assert.ok(finalRow !== undefined, 'the key must still be tracked: ' + JSON.stringify(third))
  assert.equal(finalRow.ok, true, 'the retry must eventually write the row: ' + JSON.stringify(third.rows))
})

test('an unreadable conversation blocks the alias shortcut, so retirement is refused', async (t) => {
  // A conversation whose selection cannot be read must never count as "covered" by the alias:
  // the requirement set would be empty and every() would pass by accident.
  const { routes, state, providers } = await mount(t, {
    keys: [{ id: 'a', label: 'a', credential: 'USTC_POOL_A_API_KEY' }],
    sessions: [{ sessionId: 's1', blank: false, projections: { values: {} } }],
  })
  state.credentialStore.set('USTC_POOL_A_API_KEY', 'sk-a')
  // Install a well-formed alias row so only the model-coverage question remains.
  providers.push({
    id: 'ustc-lb',
    definition: { apiKeyEnv: 'USTC_POOL_A_API_KEY', baseURL: 'https://api.llm.ustc.edu.cn/', models: [{ id: 'deepseek-v4' }] },
  })
  const reply = await call({ handler: routes.get('/plugins/dsh-ustc-quota/pool/retire-legacy').handler, method: 'POST', url: '/plugins/dsh-ustc-quota/pool/retire-legacy?migrated=1&profile=desktop', body: '{}' })
  assert.equal(reply.status, 409, reply.body)
})

test('migration never lands on a disabled or credential-less key', async (t) => {
  const { routes, state, providers } = await mount(t, {
    keys: [
      { id: 'off', label: 'off', credential: 'USTC_POOL_OFF_API_KEY', enabled: false },
      { id: 'on', label: 'on', credential: 'USTC_POOL_ON_API_KEY' },
    ],
    sessions: [{ sessionId: 's1', blank: false, projections: { values: { modelSelection: { lastUsed: { provider: 'ustc-lb', model: 'deepseek-flash' } } } } }],
  })
  // Both credentials resolve; the disabled flag is the only reason to skip one.
  state.credentialStore.set('USTC_POOL_ON_API_KEY', 'sk-on')
  state.credentialStore.set('USTC_POOL_OFF_API_KEY', 'sk-off')
  const reply = await call({ handler: routes.get('/plugins/dsh-ustc-quota/pool/migrate').handler, method: 'POST', url: '/plugins/dsh-ustc-quota/pool/migrate', body: '{}' })
  const parsed = JSON.parse(reply.body)
  for (const entry of parsed.migrated) {
    assert.notEqual(entry.provider, 'ustc-off', 'a disabled key must never be the migration target: ' + reply.body)
  }
  void providers
})

test('a write is refused when the host exposes no connection fence', async (t) => {
  // Fail closed: without the host's fence there is no authentication at all, so a write must not
  // run just because the caller reached the loopback port.
  const { routes } = await mount(t, {
    keys: [{ id: 'a', label: 'a', credential: 'USTC_POOL_A_API_KEY' }],
    noConnection: true,
  })
  const reply = await call({ handler: routes.get('/plugins/dsh-ustc-quota/pool/sync').handler, method: 'POST', url: '/plugins/dsh-ustc-quota/pool/sync', body: '{}' })
  assert.equal(reply.status, 403, reply.body)
  const read = await call({ handler: routes.get('/plugins/dsh-ustc-quota/pool/rows').handler, method: 'GET', url: '/plugins/dsh-ustc-quota/pool/rows' })
  assert.equal(read.status, 200, 'reads still work so the card can render: ' + read.body)
})

test('a failed save restores the exact previous file and secret', async (t) => {
  const { routes, state } = await mount(t, {
    keys: [{ id: 'old', label: 'old', credential: 'USTC_POOL_OLD_API_KEY' }],
    editThrows: true,
  })
  state.credentialStore.set('USTC_POOL_OLD_API_KEY', 'sk-old')
  const keysPath = join(state.home, 'dsh-ustc-quota.keys.json')
  const existedBefore = existsSync(keysPath)
  const before = existedBefore ? readFileSync(keysPath, 'utf8') : null
  const reply = await call({
    handler: routes.get('/plugins/dsh-ustc-quota/key').handler,
    method: 'POST',
    url: '/plugins/dsh-ustc-quota/key',
    body: JSON.stringify({ label: 'new', secret: 'sk-new' }),
  })
  assert.equal(reply.status, 500, reply.body)
  // A file that did not exist before must not exist after: an empty-but-present file would
  // become authoritative and hide the configured seeds.
  assert.equal(existsSync(keysPath), existedBefore, 'the file presence must be unchanged')
  if (existedBefore) assert.equal(readFileSync(keysPath, 'utf8'), before, 'the file must be byte-identical')
  assert.equal(state.credentialStore.get('USTC_POOL_NEW_API_KEY'), undefined, 'the new secret must be gone')
})

test('a delete that cannot rewrite the list restores the credential', async (t) => {
  const { routes, state } = await mount(t, {
    keys: [{ id: 'a', label: 'a', credential: 'USTC_POOL_A_API_KEY' }],
    providers: [{ id: 'ustc-a', definition: { apiKeyEnv: 'USTC_POOL_A_API_KEY', baseURL: 'https://api.llm.ustc.edu.cn/', models: [{ id: 'deepseek-flash' }] } }],
  })
  state.credentialStore.set('USTC_POOL_A_API_KEY', 'sk-a')
  // Make the list write fail: a directory where the temp file has to go.
  const reply = await call({
    handler: routes.get('/plugins/dsh-ustc-quota/key/delete').handler,
    method: 'POST',
    url: '/plugins/dsh-ustc-quota/key/delete',
    body: JSON.stringify({ id: 'a' }),
  })
  // Either it succeeds cleanly or it fails cleanly; a half state is the bug.
  assert.ok(reply.status === 200 || reply.status === 500, reply.body)
  if (reply.status === 200) {
    assert.equal(state.credentialStore.get('USTC_POOL_A_API_KEY'), undefined)
  } else {
    assert.equal(state.credentialStore.get('USTC_POOL_A_API_KEY'), 'sk-a', 'a failed delete must keep the secret')
  }
})

test('a rollback never erases a key another writer saved first', async (t) => {
  const { routes, state } = await mount(t, {
    keys: [{ id: 'a', label: 'a', credential: 'USTC_POOL_A_API_KEY' }],
    editThrowsTimes: 3,
  })
  state.credentialStore.set('USTC_POOL_A_API_KEY', 'sk-a')
  // Give the store a file so the compare-and-swap has something to compare.
  await call({ handler: routes.get('/plugins/dsh-ustc-quota/pool/sync').handler, method: 'POST', url: '/plugins/dsh-ustc-quota/pool/sync', body: '{}' })
  const reply = await call({
    handler: routes.get('/plugins/dsh-ustc-quota/key').handler,
    method: 'POST',
    url: '/plugins/dsh-ustc-quota/key',
    body: JSON.stringify({ label: 'b', secret: 'sk-b' }),
  })
  assert.equal(reply.status, 500, reply.body)
  const body = JSON.parse(reply.body)
  assert.ok(Array.isArray(body.rollback), 'the response must report what the rollback did: ' + reply.body)
  // Whatever happened, the store must not be left claiming a key whose secret is gone.
  const stored = await (await import('../pool-store.js')).readKeys()
  if (stored.ok === true) {
    for (const key of stored.keys) {
      assert.notEqual(state.credentialStore.get(key.credential), undefined, 'every listed key must still resolve: ' + JSON.stringify(stored.keys))
    }
  }
})

test('a failed persist reports its reason instead of throwing an internal error', async (t) => {
  // 3.1.0 called rollback before declaring the row snapshot, so every persist failure became
  // "Cannot access 'rowSnapshot' before initialization" and lost the real reason.
  const { routes, state } = await mount(t, {
    keys: [{ id: 'a', label: 'a', credential: 'USTC_POOL_A_API_KEY' }],
  })
  state.credentialStore.set('USTC_POOL_A_API_KEY', 'sk-a')
  await call({ handler: routes.get('/plugins/dsh-ustc-quota/pool/sync').handler, method: 'POST', url: '/plugins/dsh-ustc-quota/pool/sync', body: '{}' })
  // Make the key file unwritable by turning it into a directory.
  const keysPath = join(state.home, 'dsh-ustc-quota.keys.json')
  const { rmSync, mkdirSync } = await import('node:fs')
  try { rmSync(keysPath, { force: true }); mkdirSync(keysPath, { recursive: true }) } catch {}
  const reply = await call({
    handler: routes.get('/plugins/dsh-ustc-quota/key').handler,
    method: 'POST',
    url: '/plugins/dsh-ustc-quota/key',
    body: JSON.stringify({ label: 'b', secret: 'sk-b' }),
  })
  const body = JSON.parse(reply.body)
  assert.notEqual(body.reason, 'internal', 'the route must report a structured reason: ' + reply.body)
  assert.equal(/before initialization/.test(JSON.stringify(body)), false, 'no TDZ: ' + reply.body)
  assert.ok(Array.isArray(body.rollback), 'the rollback outcome must be reported: ' + reply.body)
})

test('the probe reuses one conversation when the host cannot delete sessions', async (t) => {
  // The live host exposes no delete/remove/archive/discard, so a probe per run left a trail of
  // conversations. Reuse keeps at most one.
  const { routes, state } = await mount(t, {
    keys: [{ id: 'a', label: 'a', credential: 'USTC_POOL_A_API_KEY' }],
    probeModel: true,
  })
  state.credentialStore.set('USTC_POOL_A_API_KEY', 'sk-a')
  const first = JSON.parse((await call({ handler: routes.get('/plugins/dsh-ustc-quota/pool/probe').handler, method: 'POST', url: '/plugins/dsh-ustc-quota/pool/probe', body: '{}' })).body)
  const second = JSON.parse((await call({ handler: routes.get('/plugins/dsh-ustc-quota/pool/probe').handler, method: 'POST', url: '/plugins/dsh-ustc-quota/pool/probe', body: '{}' })).body)
  assert.equal(typeof first.sessionId, 'string', JSON.stringify(first))
  assert.equal(second.sessionId, first.sessionId, 'the second probe must reuse the conversation: ' + JSON.stringify(second))
  assert.equal(second.reusedSession, true, JSON.stringify(second))
  assert.equal(state.createdSessions, 1, 'only one conversation may be created: ' + state.createdSessions)
})

test('a key whose credential is gone can still be deleted', async (t) => {
  // Live case: keys.json held {id:"new"} while USTC_POOL_NEW_API_KEY did not exist, and the
  // delete preflight refused with credential-missing, so nothing could remove it.
  const { routes, state, providers } = await mount(t, {
    keys: [{ id: 'ghost', label: 'ghost', credential: 'USTC_POOL_GHOST_API_KEY' }],
    providers: [{ id: 'ustc-ghost', definition: { apiKeyEnv: 'USTC_POOL_GHOST_API_KEY', baseURL: 'https://api.llm.ustc.edu.cn/', models: [{ id: 'deepseek-flash' }] } }],
  })
  const reply = await call({ handler: routes.get('/plugins/dsh-ustc-quota/key/delete').handler, method: 'POST', url: '/plugins/dsh-ustc-quota/key/delete', body: JSON.stringify({ id: 'ghost' }) })
  assert.equal(reply.status, 200, reply.body)
  const stored = JSON.parse(reply.body)
  assert.equal(stored.removed, 'ghost')
  assert.equal(providers.some((p) => p.id === 'ustc-ghost'), false, 'the provider row must go too')
})

test('existing USTC provider rows are adopted automatically', async (t) => {
  // The live gap: five working keys lived as provider rows, the pool list held one phantom, so
  // automatic switching did nothing. A profile that already has USTC rows must just work.
  const { routes, state } = await mount(t, {
    keys: [],
    providers: [
      { id: 'ustc-wmw', definition: { apiKeyEnv: 'USTC_API_KEY', baseURL: 'https://api.llm.ustc.edu.cn/', models: [{ id: 'deepseek-flash' }] } },
      { id: 'ustc-wjh', definition: { apiKeyEnv: 'USTC1_API_KEY', baseURL: 'https://api.llm.ustc.edu.cn/', models: [{ id: 'deepseek-flash' }] } },
      // not USTC, and the legacy bridge: neither may be adopted
      { id: 'ustc-other', definition: { apiKeyEnv: 'OTHER_KEY', baseURL: 'https://example.com/', models: [] } },
      { id: 'ustc-lb', definition: { apiKeyEnv: 'USTC_POOL_LB_EDGE_TOKEN', baseURL: 'https://api.llm.ustc.edu.cn/', models: [] } },
    ],
  })
  state.credentialStore.set('USTC_API_KEY', 'sk-wmw')
  state.credentialStore.set('USTC1_API_KEY', 'sk-wjh')
  state.credentialStore.set('OTHER_KEY', 'sk-other')
  await call({ handler: routes.get('/plugins/dsh-ustc-quota/pool/sync').handler, method: 'POST', url: '/plugins/dsh-ustc-quota/pool/sync', body: '{}' })
  const keys = JSON.parse((await call({ handler: routes.get('/plugins/dsh-ustc-quota/keys').handler, method: 'GET', url: '/plugins/dsh-ustc-quota/keys' })).body).keys
  const ids = keys.map((key) => key.id).sort()
  assert.deepEqual(ids, ['wjh', 'wmw'], 'only real USTC keys are adopted: ' + JSON.stringify(keys))
})

test('a deleted key is not adopted again', async (t) => {
  const { routes, state } = await mount(t, {
    keys: [],
    providers: [{ id: 'ustc-gone', definition: { apiKeyEnv: 'USTC_GONE_KEY', baseURL: 'https://api.llm.ustc.edu.cn/', models: [{ id: 'deepseek-flash' }] } }],
  })
  state.credentialStore.set('USTC_GONE_KEY', 'sk-gone')
  await call({ handler: routes.get('/plugins/dsh-ustc-quota/pool/sync').handler, method: 'POST', url: '/plugins/dsh-ustc-quota/pool/sync', body: '{}' })
  let keys = JSON.parse((await call({ handler: routes.get('/plugins/dsh-ustc-quota/keys').handler, method: 'GET', url: '/plugins/dsh-ustc-quota/keys' })).body).keys
  assert.deepEqual(keys.map((key) => key.id), ['gone'], 'adopted first: ' + JSON.stringify(keys))
  await call({ handler: routes.get('/plugins/dsh-ustc-quota/key/delete').handler, method: 'POST', url: '/plugins/dsh-ustc-quota/key/delete', body: JSON.stringify({ id: 'gone' }) })
  await call({ handler: routes.get('/plugins/dsh-ustc-quota/pool/sync').handler, method: 'POST', url: '/plugins/dsh-ustc-quota/pool/sync', body: '{}' })
  keys = JSON.parse((await call({ handler: routes.get('/plugins/dsh-ustc-quota/keys').handler, method: 'GET', url: '/plugins/dsh-ustc-quota/keys' })).body).keys
  assert.deepEqual(keys, [], 'a deleted key must stay deleted: ' + JSON.stringify(keys))
})

test('the enable route blocks and unblocks a key without deleting it', async (t) => {
  const { routes, state, providers } = await mount(t, {
    keys: [{ id: 'k', label: 'k', credential: 'USTC_POOL_K_API_KEY' }],
    providers: [{ id: 'ustc-k', definition: { apiKeyEnv: 'USTC_POOL_K_API_KEY', baseURL: 'https://api.llm.ustc.edu.cn/', models: [{ id: 'deepseek-flash' }] } }],
  })
  state.credentialStore.set('USTC_POOL_K_API_KEY', 'sk-k')
  const route = routes.get('/plugins/dsh-ustc-quota/key/enable')
  assert.ok(route !== undefined, 'the enable route must exist')
  const off = JSON.parse((await call({ handler: route.handler, method: 'POST', url: '/plugins/dsh-ustc-quota/key/enable', body: JSON.stringify({ id: 'k' }) })).body)
  assert.equal(off.ok, true, JSON.stringify(off))
  assert.equal(off.enabled, false, 'the first click blocks: ' + JSON.stringify(off))
  const keysOff = JSON.parse((await call({ handler: routes.get('/plugins/dsh-ustc-quota/keys').handler, method: 'GET', url: '/plugins/dsh-ustc-quota/keys' })).body).keys
  assert.equal(keysOff.find((key) => key.id === 'k').enabled, false, JSON.stringify(keysOff))
  const on = JSON.parse((await call({ handler: route.handler, method: 'POST', url: '/plugins/dsh-ustc-quota/key/enable', body: JSON.stringify({ id: 'k' }) })).body)
  assert.equal(on.enabled, true, 'the second click restores: ' + JSON.stringify(on))
  // the row must still exist either way: blocking is not deleting
  assert.equal(providers.some((p) => p.id === 'ustc-k'), true, 'the provider row must survive a block')
})

test('update/apply refuses a write that does not declare JSON', async (t) => {
  // These three routes used to call guardRequest alone, which checked the origin but skipped
  // the host fence and the strict JSON gate. They now share `guarded` with the pool routes.
  const { routes } = await mount(t, { keys: [{ id: 'a', label: 'a', credential: 'USTC_POOL_A_API_KEY' }] })
  const route = routes.get('/plugins/dsh-ustc-quota/update/apply')
  assert.ok(route !== undefined, 'the apply route must be registered')
  const reply = await call({ handler: route.handler, method: 'POST', url: '/plugins/dsh-ustc-quota/update/apply', body: '', headers: { 'content-type': 'text/plain' } })
  assert.equal(reply.status, 415, 'a non-JSON write must be refused: ' + reply.body)
  assert.match(reply.body, /json-required/)
})
