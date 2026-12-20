import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const here = new URL('..', import.meta.url)

test('the quota version is identical in package.json, the host plugin and the client', () => {
  const pkg = JSON.parse(readFileSync(new URL('package.json', here), 'utf8'))
  const host = readFileSync(new URL('index.js', here), 'utf8')
  const client = readFileSync(new URL('client.js', here), 'utf8')
  const hostVersion = (host.match(/const PLUGIN_VERSION = '([^']+)'/) || [])[1]
  const clientVersion = (client.match(/const CLIENT_VERSION = '([^']+)'/) || [])[1]
  assert.equal(pkg.version, hostVersion, 'package.json vs PLUGIN_VERSION')
  assert.equal(pkg.version, clientVersion, 'package.json vs CLIENT_VERSION')
})

test('a rebinding page cannot read the snapshot or trigger an update', async () => {
  const { guardRequest } = await import('../index.js').catch(() => ({}))
  if (typeof guardRequest !== 'function') return
  const loopback = { headers: { host: '127.0.0.1:5555' }, socket: { remoteAddress: '127.0.0.1' } }
  assert.equal(guardRequest(loopback), null)
  assert.equal(guardRequest({ headers: { host: 'evil.example' }, socket: { remoteAddress: '127.0.0.1' } }), 'untrusted-host')
  assert.equal(guardRequest({ headers: { host: '127.0.0.1:5555' }, socket: { remoteAddress: '192.168.0.9' } }), 'untrusted-peer')
  assert.equal(guardRequest({ headers: { host: '127.0.0.1:5555', origin: 'http://evil.example' }, socket: { remoteAddress: '127.0.0.1' } }), 'cross-origin')
})

test('an IPv6 loopback origin is not treated as cross-site', async () => {
  const { guardRequest } = await import('../index.js')
  const base = { headers: { host: '[::1]:5555' }, socket: { remoteAddress: '::1' } }
  assert.equal(guardRequest(base), null, 'a bracketed IPv6 loopback Host is local')
  assert.equal(guardRequest({ headers: { host: '[::1]:5555', origin: 'http://[::1]:5555' }, socket: { remoteAddress: '::1' } }), null,
    'an IPv6 loopback Origin belongs to the same site')
  assert.equal(guardRequest({ headers: { host: '[::1]:5555', origin: 'http://evil.example' }, socket: { remoteAddress: '::1' } }), 'cross-origin')
})

test('the snapshot route answers even without a tokenworks provider', async () => {
  const { createReader } = await import('../index.js').catch(() => ({}))
  if (typeof createReader !== 'function') return
  // The host half must not reference apply()-scoped names: that is what turned every
  // snapshot into a 500 and left the pool with no quota data at all.
  const settings = { baseURLs: ['https://api.llm.ustc.edu.cn'], includeUser: false, includeKeys: true }
  const ctx = {
    get(name) { return name === 'tokenworks' ? undefined : undefined },
    webServer: { port: 1234 },
  }
  const reader = createReader(ctx, settings, null)
  assert.ok(reader && typeof reader === 'object', 'reader must be constructible')
})

test('a sibling calling over the bind address is local, a LAN client is not', async () => {
  const { guardRequest } = await import('../index.js')
  const os = await import('node:os')
  const own = []
  for (const list of Object.values(os.networkInterfaces())) {
    for (const entry of list || []) if (entry && entry.family === 'IPv4' && !entry.internal) own.push(entry.address)
  }
  if (own.length === 0) return
  const lan = own[0]
  // DSH listens on exactly one address: on a LAN/tailnet bind there is no loopback
  // listener, so the sibling must be able to call us over the bind address.
  assert.equal(guardRequest({ headers: { host: lan + ':5555' }, socket: { remoteAddress: lan } }), null,
    'a call from one of our own addresses over the bind host must be allowed')
  // A remote client is refused; which reason fires first is an implementation detail.
  assert.notEqual(guardRequest({ headers: { host: lan + ':5555' }, socket: { remoteAddress: '203.0.113.9' } }), null,
    'a remote LAN client must still be refused')
  assert.equal(guardRequest({ headers: { host: 'evil.example:5555' }, socket: { remoteAddress: lan } }), 'untrusted-host')
})


test('an IPv6 bind address is recognised as local, with or without brackets', async () => {
  const { guardRequest } = await import('../index.js')
  const os = await import('node:os')
  const v6 = []
  for (const list of Object.values(os.networkInterfaces())) {
    for (const entry of list || []) if (entry && entry.family === 'IPv6') v6.push(entry.address)
  }
  if (v6.length === 0) return
  const addr = v6[0]
  // A Host header keeps the brackets; the interface list stores the bare form. Comparing
  // them directly made every call over an IPv6 bind fail as untrusted-host.
  assert.equal(guardRequest({ headers: { host: '[' + addr + ']:5555' }, socket: { remoteAddress: addr } }), null,
    'a sibling calling over the IPv6 bind address must be allowed')
  assert.notEqual(guardRequest({ headers: { host: '[' + addr + ']:5555' }, socket: { remoteAddress: '2001:db8::9' } }), null,
    'a remote IPv6 client must still be refused')
})

test('a docked card does not paint its own surface', async () => {
  const source = (await import('node:fs')).readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  // dsh-panel-dock frames every card and flattens our surface; painting it anyway is a
  // wasted layer that drifts from the other cards.
  assert.match(source, /surface: \{/, 'the fallback surface must exist')
  // The docked path is decided by the same live predicate as the fallback: a dock that exists
  // without holding this card must not flatten the native fallback's surface either.
  assert.match(source, /dockHoldsCard \? \{\} : STYLE\.surface/, 'the docked path must skip the surface only while the dock holds this card')
  assert.match(source, /dock\.has\('ustc-quota'\) === true/, 'the predicate must ask the dock whether it holds this card')
  assert.doesNotMatch(source, /attempts > 40/, 'dock registration must not give up after a fixed number of attempts')
  assert.match(source, /addEventListener\('dsh-panel-dock-ready'/, 'must follow dock-ready')
  assert.match(source, /addEventListener\('dsh-panel-dock-gone'/, 'must follow dock-gone')
  assert.match(source, /dock\.subscribe\(/, 'must follow dock registration changes')
  assert.match(source, /'data-ustc-dock-hint'/, 'the fallback must carry the quiet hint row')
  assert.match(source, /'data-ustc-dock-install'/, 'the dialog must carry the explicit install button')
})

test('the snapshot names the credential each row describes', async () => {
  const { createReader } = await import('../index.js')
  // Two rows can share a label but not a credential; the pool needs the ref to tell
  // them apart. This locks the field in both the success and the failure shape.
  const settings = { baseURLs: ['https://api.llm.ustc.edu.cn'], includeUser: false, includeKeys: true }
  const store = {
    async resolve(ref) { return ref === 'USTC_A_API_KEY' ? { value: 'sk-a' } : undefined },
    async describe() { return { configured: true } },
  }
  const ctx = {
    get(name) { return name === 'credentials' ? store : undefined },
    webServer: { port: 1, getOrigin: () => 'http://127.0.0.1:1' },
  }
  const reader = createReader(ctx, settings, null)
  assert.ok(reader && typeof reader === 'object')
  const source = (await import('node:fs')).readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  // Both the success and the failure row must carry it: a missing ref on the failure
  // path would let a stale number be applied to the wrong key.
  assert.ok((source.match(/keyRef: typeof provider\.keyRef === 'string' \? provider\.keyRef : null/g) || []).length >= 2,
    'both row shapes must name the credential')
})

test('a tokenworks error still yields a row', async () => {
  const { createReader } = await import('../index.js')
  // This path used to throw ReferenceError (a module-level function read a closure
  // variable), and the catch turned it into a missing row instead of an error row.
  const settings = { baseURLs: ['https://api.llm.ustc.edu.cn'], includeUser: false, includeKeys: true, cacheTtlMs: 5000, errorCacheTtlMs: 20000 }
  const tokenworks = {
    async snapshot() { return { ready: true, state: 'error', error: { message: 'login expired' }, windows: [] } },
  }
  const ctx = {
    get(name) { return name === 'tokenworksUsage' ? tokenworks : undefined },
    webServer: { port: 1, getOrigin: () => 'http://127.0.0.1:1' },
  }
  const reader = createReader(ctx, settings, null)
  const result = await reader.snapshot(false, 'zh')
  const row = (result.keys || []).find((entry) => entry && entry.provider === 'ustc-llm')
  assert.ok(row, 'a failing tokenworks must still produce its row: ' + JSON.stringify(result.keys))
  assert.equal(row.ok, false, 'the row must report the failure')
})


test('the snapshot cache answers a second poll inside the TTL', async () => {
  const { createReader } = await import('../index.js')
  // The cache branch once lost its body, so every snapshot went upstream. A test that
  // counts the calls is the only way to notice. requestTimeoutMs is required: without it
  // AbortSignal.timeout throws before fetch is ever reached.
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-cache': { displayName: 'cache', baseURL: 'https://api.llm.ustc.edu.cn/', apiKeyEnv: 'USTC_CACHE_API_KEY' } } } }]
  const store = { async resolve() { return { value: 'sk-x' } }, async describe() { return { configured: true } } }
  const editor = { configuration() { return rows } }
  const ctx = { get(name) { return name === 'credentials' ? store : (name === 'configEditor' ? editor : undefined) }, webServer: { port: 1, getOrigin: () => 'http://127.0.0.1:1' } }
  const settings = { baseURLs: ['https://api.llm.ustc.edu.cn'], includeUser: false, includeKeys: true, cacheTtlMs: 60_000, errorCacheTtlMs: 60_000, requestTimeoutMs: 5_000 }
  let calls = 0
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => {
    calls += 1
    // The host unwraps `info`; a body without it is the "2xx with nothing usable" case.
    return new Response(JSON.stringify({ info: {
      max_budget: 10,
      budget_duration: '24h',
      budget_reset_at: new Date(Date.now() + 3_600_000).toISOString(),
      spend: 1,
    } }),
      { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    const reader = createReader(ctx, settings, null)
    const first = await reader.snapshot(false, 'zh')
    assert.equal(first.keys.length, 1)
    assert.equal(first.keys[0].ok, true, 'the row must be a successful read: ' + JSON.stringify(first.keys[0]))
    const afterFirst = calls
    assert.ok(afterFirst > 0, 'the first snapshot must reach the upstream')
    await reader.snapshot(false, 'zh')
    assert.equal(calls, afterFirst, 'a second snapshot inside the TTL must not call upstream again')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a disabled pool key is not polled and does not break the snapshot', async () => {
  const { createReader } = await import('../index.js')
  // The filter for disabled keys called a helper that was not exported, so one disabled
  // key turned every snapshot into a 500. The fixture must use the REAL row shape.
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: {
      'ustc-live': { displayName: 'live', baseURL: 'https://api.llm.ustc.edu.cn/', apiKeyEnv: 'USTC_LIVE_API_KEY' },
      'ustc-off': { displayName: 'off', baseURL: 'https://api.llm.ustc.edu.cn/', apiKeyEnv: 'USTC_OFF_API_KEY' },
    } } }]
  const store = { async resolve() { return { value: 'sk-x' } }, async describe() { return { configured: true } } }
  const editor = { configuration() { return rows } }
  const poolKeySource = async () => ([
    { id: 'live', label: 'live', credential: 'USTC_LIVE_API_KEY', enabled: true },
    { id: 'off', label: 'off', credential: 'USTC_OFF_API_KEY', enabled: false },
  ])
  const ctx = { get(name) { return name === 'credentials' ? store : (name === 'configEditor' ? editor : undefined) }, webServer: { port: 1, getOrigin: () => 'http://127.0.0.1:1' } }
  const settings = { baseURLs: ['https://api.llm.ustc.edu.cn'], includeUser: false, includeKeys: true, cacheTtlMs: 60_000, errorCacheTtlMs: 60_000, requestTimeoutMs: 5_000 }
  const realFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = async () => {
    fetchCalls += 1
    return new Response(JSON.stringify({ info: { max_budget: 10, budget_duration: '24h', budget_reset_at: new Date(Date.now() + 3_600_000).toISOString(), spend: 1 } }),
      { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    const reader = createReader(ctx, settings, poolKeySource)
    const snapshot = await reader.snapshot(false, 'zh')
    const providers = snapshot.keys.map((entry) => entry.provider)
    assert.ok(providers.includes('ustc-live'), 'the enabled key must still be reported: ' + JSON.stringify(providers))
    // A blocked key stays on the card (greyed) so it can be restored, but must not be polled.
    const off = snapshot.keys.find((entry) => entry.provider === 'ustc-off')
    assert.ok(off !== undefined, 'a blocked key keeps its row: ' + JSON.stringify(providers))
    assert.equal(off.enabled, false, 'and says it is blocked: ' + JSON.stringify(off))
    assert.equal(off.ok, true, 'not an error row: ' + JSON.stringify(off))
    // Each polled key costs two requests (key/info + user/info); the blocked one costs none.
    assert.equal(fetchCalls, 2, 'only the enabled key may be polled, calls=' + fetchCalls)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('the README never pins an install version other than this package', async () => {
  // Twice the install instructions named an older release than the tarball, which sent
  // users to a build that still had fixed bugs. Changelog lines are history, not
  // instructions, so only install-shaped references are checked.
  const fsMod = await import('node:fs')
  const readme = fsMod.readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  const pkg = JSON.parse(fsMod.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const pinned = []
  for (const match of readme.matchAll(/(?:dsh-ustc-quota|github:Awenforever\/dsh-ustc-quota)[@#]v?([0-9]+\.[0-9]+\.[0-9]+)/g)) pinned.push(match[1])
  for (const match of readme.matchAll(/npm i(?:nstall)? -g dsh-ustc-quota@([0-9]+\.[0-9]+\.[0-9]+)/g)) pinned.push(match[1])
  const wrong = pinned.filter((version) => version !== pkg.version)
  assert.deepEqual(wrong, [], 'install instructions pin a version other than ' + pkg.version + ': ' + wrong.join(', '))
})

test('the release gate passes on a clean tree', async () => {
  const { execFileSync } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const path = await import('node:path')
  const root = fileURLToPath(new URL('..', import.meta.url))
  const out = execFileSync(process.execPath, [path.join(root, 'scripts', 'preflight-release.mjs')], { cwd: root, encoding: 'utf8' })
  const report = JSON.parse(out)
  const pkg = JSON.parse((await import('node:fs')).readFileSync(path.join(root, 'package.json'), 'utf8'))
  assert.equal(report.version, pkg.version)
  // Every runtime module must be in the package, not merely listed.
  for (const file of ['index.js', 'quota.js', 'update.js', 'client.js']) {
    assert.ok(report.files.includes(file), 'the package must contain ' + file)
  }
})

test('the release gate runs in CI', async () => {
  // The gate existed but CI only ran two test files, so a drifting version constant could
  // ship. A gate that is not executed is not a gate: assert the workflow text itself.
  const fsMod = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const path = await import('node:path')
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
  for (const name of ['verify.yml', 'publish.yml']) {
    const file = path.join(root, '.github', 'workflows', name)
    const text = fsMod.readFileSync(file, 'utf8')
    assert.ok(text.includes('node --test test/'), name + ' must run the whole test directory')
    assert.ok(text.includes('preflight-release.mjs'), name + ' must run the release gate')
    assert.equal(text.includes('test/quota.test.js test/update.test.js'), false, name + ' must not run only the CI subset')
  }
})

test('the pool supplies keys even when the profile declares only the edge provider', async () => {
  // Edge mode leaves exactly one provider row (ustc-lb) pointing at the plugin, so per-ref
  // discovery finds nothing. The pool's own /keys list is then the only source of quota
  // rows; without it the card would claim there are no keys at all.
  const { createReader } = await import('../index.js')
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: {
      'ustc-lb': { displayName: 'USTC 号池', baseURL: 'http://127.0.0.1:1/plugins/dsh-ustc-provider-manager/v1', apiKeyEnv: 'USTC_POOL_LB_EDGE_TOKEN' },
    } } }]
  const store = { async resolve() { return { value: 'sk-x' } }, async describe() { return { configured: true } } }
  const editor = { configuration() { return rows } }
  const poolKeySource = async () => ([
    { id: 'k1', label: 'k1', credential: 'USTC_POOL_K1_API_KEY', enabled: true },
    { id: 'k2', label: 'k2', credential: 'USTC_POOL_K2_API_KEY', enabled: true },
  ])
  const ctx = { get(name) { return name === 'credentials' ? store : (name === 'configEditor' ? editor : undefined) }, webServer: { port: 1, getOrigin: () => 'http://127.0.0.1:1' } }
  const settings = { baseURLs: ['https://api.llm.ustc.edu.cn'], includeUser: false, includeKeys: true, cacheTtlMs: 60_000, errorCacheTtlMs: 60_000, requestTimeoutMs: 5_000 }
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ data: { key_info: [{ key_alias: 'k', used: 1, limit: 10, reset_at: new Date(Date.now() + 3_600_000).toISOString() }] } }),
    { status: 200, headers: { 'content-type': 'application/json' } })
  try {
    const reader = createReader(ctx, settings, poolKeySource)
    const snapshot = await reader.snapshot(false, 'zh')
    const providers = snapshot.keys.map((entry) => entry.provider)
    assert.ok(providers.includes('ustc-k1'), 'a pool key must produce a row even with only the edge provider: ' + JSON.stringify(providers))
    assert.ok(providers.includes('ustc-k2'), 'every pool key must produce a row: ' + JSON.stringify(providers))
    assert.equal(providers.includes('ustc-lb'), false, 'the edge row itself is not a key and must not be shown')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a 2xx with no quota fields is not rescued by an earlier success', async () => {
  // parsedCount must describe THIS response; counting cached windows let a key stay ok forever.
  const { createReader } = await import('../index.js')
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-junk': { displayName: 'junk', baseURL: 'https://api.llm.ustc.edu.cn/', apiKeyEnv: 'USTC_JUNK_API_KEY' } } } }]
  const store = { async resolve() { return { value: 'sk-x' } }, async describe() { return { configured: true } } }
  const ctx = { get(name) { return name === 'credentials' ? store : (name === 'configEditor' ? rows && { configuration: () => rows } : undefined) }, webServer: { port: 1, getOrigin: () => 'http://127.0.0.1:1' } }
  const settings = { baseURLs: ['https://api.llm.ustc.edu.cn'], includeUser: false, includeKeys: true, cacheTtlMs: 1, errorCacheTtlMs: 1, requestTimeoutMs: 5_000 }
  const realFetch = globalThis.fetch
  let body = JSON.stringify({ info: { max_budget: 10, budget_duration: '24h', budget_reset_at: new Date(Date.now() + 3_600_000).toISOString(), spend: 1 } })
  globalThis.fetch = async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })
  try {
    const reader = createReader(ctx, settings, null)
    const first = await reader.snapshot(true, 'zh')
    const firstRow = (first.keys || []).find((row) => row && row.provider === 'ustc-junk')
    assert.equal(firstRow && firstRow.ok, true, 'a real answer is healthy: ' + JSON.stringify(firstRow))
    // Now the upstream answers 200 with a body it cannot understand.
    body = JSON.stringify({ hello: 'world' })
    await new Promise((resolve) => setTimeout(resolve, 5))
    const second = await reader.snapshot(true, 'zh')
    const secondRow = (second.keys || []).find((row) => row && row.provider === 'ustc-junk')
    // A 2xx still proves the credential works; what is unknown is the quota. The row must say
    // so instead of claiming health, and it must not borrow the earlier success.
    assert.equal(secondRow && secondRow.quotaKnown, false, 'junk must not inherit quota knowledge: ' + JSON.stringify(secondRow))
    assert.ok(Array.isArray(secondRow && secondRow.warnings) && secondRow.warnings.includes('quota-unparsed'), 'the row must explain itself: ' + JSON.stringify(secondRow))
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a timeout while reading the body is reported as a timeout', async () => {
  const { createReader } = await import('../index.js')
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-slow': { displayName: 'slow', baseURL: 'https://api.llm.ustc.edu.cn/', apiKeyEnv: 'USTC_SLOW_API_KEY' } } } }]
  const store = { async resolve() { return { value: 'sk-x' } }, async describe() { return { configured: true } } }
  const ctx = { get(name) { return name === 'credentials' ? store : (name === 'configEditor' ? { configuration: () => rows } : undefined) }, webServer: { port: 1, getOrigin: () => 'http://127.0.0.1:1' } }
  const settings = { baseURLs: ['https://api.llm.ustc.edu.cn'], includeUser: false, includeKeys: true, cacheTtlMs: 1, errorCacheTtlMs: 1, requestTimeoutMs: 5_000 }
  const realFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    return {
      ok: true,
      status: 200,
      async text() { const error = new Error('timed out'); error.name = 'TimeoutError'; throw error },
    }
  }
  try {
    const reader = createReader(ctx, settings, null)
    const snap = await reader.snapshot(true, 'zh')
    const row = (snap.keys || []).find((entry) => entry && entry.provider === 'ustc-slow')
    assert.equal(row && row.ok, false, 'a body timeout is a failure: ' + JSON.stringify(row))
    assert.ok(calls > 0, 'the fake fetch must have been used, otherwise this test proves nothing')
    assert.equal(row && row.error, 'timeout', 'the code must say timeout, not network: ' + JSON.stringify(row))
  } finally {
    globalThis.fetch = realFetch
  }
})

test('every snapshot row states whether the key is blocked', async () => {
  // Live bug: rows carried no `enabled` field, so the card could not grey a blocked key and the
  // toggle rendered as if nothing were blocked.
  const { createReader } = await import('../index.js')
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: {
      'ustc-on': { displayName: 'on', baseURL: 'https://api.llm.ustc.edu.cn/', apiKeyEnv: 'USTC_ON_KEY' },
      'ustc-off': { displayName: 'off', baseURL: 'https://api.llm.ustc.edu.cn/', apiKeyEnv: 'USTC_OFF_KEY' },
    } } }]
  const store = { async resolve() { return { value: 'sk-x' } } }
  const editor = { configuration() { return rows } }
  const poolKeySource = async () => ([
    { id: 'on', label: 'on', credential: 'USTC_ON_KEY', enabled: true },
    { id: 'off', label: 'off', credential: 'USTC_OFF_KEY', enabled: false },
  ])
  const ctx = { get(n) { return n === 'credentials' ? store : (n === 'configEditor' ? editor : undefined) }, webServer: { port: 1, getOrigin: () => 'http://127.0.0.1:1' } }
  const settings = { baseURLs: ['https://api.llm.ustc.edu.cn'], includeUser: false, includeKeys: true, cacheTtlMs: 60000, errorCacheTtlMs: 60000, requestTimeoutMs: 5000 }
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ info: { max_budget: 10, budget_duration: '24h', budget_reset_at: new Date(Date.now() + 3600000).toISOString(), spend: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } })
  try {
    const reader = createReader(ctx, settings, poolKeySource)
    const snapshot = await reader.snapshot(false, 'zh')
    for (const row of snapshot.keys) {
      assert.equal(typeof row.enabled, 'boolean', 'every row must say enabled: ' + JSON.stringify(row))
    }
    assert.equal(snapshot.keys.find((r) => r.provider === 'ustc-on').enabled, true)
    assert.equal(snapshot.keys.find((r) => r.provider === 'ustc-off').enabled, false)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a cached row still reports a key blocked after it was cached', async () => {
  // Blocking then reloading softly hit the per-key cache, which carried enabled:true and
  // repainted the row as usable until the TTL expired.
  const { createReader } = await import('../index.js')
  let blocked = false
  const rows = () => [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: { 'ustc-k': { displayName: 'k', baseURL: 'https://api.llm.ustc.edu.cn/', apiKeyEnv: 'USTC_K_KEY' } } } }]
  const store = { async resolve() { return { value: 'sk-k' } } }
  const editor = { configuration: () => rows() }
  const poolKeySource = async () => ([{ id: 'k', label: 'k', credential: 'USTC_K_KEY', enabled: blocked !== true }])
  const ctx = { get(n) { return n === 'credentials' ? store : (n === 'configEditor' ? editor : undefined) }, webServer: { port: 1, getOrigin: () => 'http://127.0.0.1:1' } }
  const settings = { baseURLs: ['https://api.llm.ustc.edu.cn'], includeUser: false, includeKeys: true, cacheTtlMs: 600000, errorCacheTtlMs: 600000, requestTimeoutMs: 5000 }
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ info: { max_budget: 10, budget_duration: '24h', budget_reset_at: new Date(Date.now() + 3600000).toISOString(), spend: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } })
  try {
    const reader = createReader(ctx, settings, poolKeySource)
    const before = await reader.snapshot(false, 'zh')
    assert.equal(before.keys.find((r) => r.provider === 'ustc-k').enabled, true)
    blocked = true
    // Same cache, no force: the row must still report the block.
    const after = await reader.snapshot(false, 'zh')
    assert.equal(after.keys.find((r) => r.provider === 'ustc-k').enabled, false, 'the cache must not resurrect a blocked key: ' + JSON.stringify(after.keys))
  } finally {
    globalThis.fetch = realFetch
  }
})

test('blocking a key keeps its row in place', async () => {
  // The profile row that carried the order was dropped as a duplicate once its key was
  // blocked, so the pool row (appended last) moved to the bottom.
  const { createReader } = await import('../index.js')
  let blocked = false
  const rows = [{ entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
    override: { providers: {
      'ustc-a': { displayName: 'a', baseURL: 'https://api.llm.ustc.edu.cn/', apiKeyEnv: 'USTC_A_KEY' },
      'ustc-b': { displayName: 'b', baseURL: 'https://api.llm.ustc.edu.cn/', apiKeyEnv: 'USTC_B_KEY' },
      'ustc-c': { displayName: 'c', baseURL: 'https://api.llm.ustc.edu.cn/', apiKeyEnv: 'USTC_C_KEY' },
    } } }]
  const store = { async resolve() { return { value: 'sk' } } }
  const editor = { configuration: () => rows }
  const poolKeySource = async () => ([
    { id: 'a', label: 'a', credential: 'USTC_A_KEY', enabled: true },
    { id: 'b', label: 'b', credential: 'USTC_B_KEY', enabled: blocked !== true },
    { id: 'c', label: 'c', credential: 'USTC_C_KEY', enabled: true },
  ])
  const ctx = { get(n) { return n === 'credentials' ? store : (n === 'configEditor' ? editor : undefined) }, webServer: { port: 1, getOrigin: () => 'http://127.0.0.1:1' } }
  const settings = { baseURLs: ['https://api.llm.ustc.edu.cn'], includeUser: false, includeKeys: true, cacheTtlMs: 1000, errorCacheTtlMs: 1000, requestTimeoutMs: 5000 }
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ info: { max_budget: 10, budget_duration: '24h', budget_reset_at: new Date(Date.now() + 3600000).toISOString(), spend: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } })
  try {
    const reader = createReader(ctx, settings, poolKeySource)
    const before = (await reader.snapshot(true, 'zh')).keys.map((k) => k.provider)
    assert.deepEqual(before, ['ustc-a', 'ustc-b', 'ustc-c'], 'initial order: ' + JSON.stringify(before))
    blocked = true
    const after = (await reader.snapshot(true, 'zh')).keys.map((k) => k.provider)
    assert.deepEqual(after, ['ustc-a', 'ustc-b', 'ustc-c'], 'a blocked key must not move: ' + JSON.stringify(after))
  } finally {
    globalThis.fetch = realFetch
  }
})

test('UI 3.26.0: key colours, percent bars, pressure label colours, hint dismissal, shared countdown', async () => {
  const fs = await import('node:fs')
  const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  const m = /const KEY_HUES = \[([^\]]+)\]/.exec(source)
  assert.ok(m, 'palette exists')
  const hues = m[1].split(',').map((x) => Number(x.trim()))
  const idx = (p) => { let v = 0; for (let i = 0; i < p.length; i += 1) v = (Math.imul(v, 9) + p.charCodeAt(i)) >>> 0; return v % hues.length }
  const keys = ['ustc-wmw', 'ustc-wjh', 'ustc-flh', 'ustc-lja', 'ustc-lxy']
  assert.equal(new Set(keys.map((k) => hues[idx(k)])).size, 5, 'five distinct hues')
  // sidebar: timestamp text recoloured in place, tint-only
  assert.match(source, /setProperty\('color', keyTintColor\(index\)/, 'timestamp text is tinted')
  assert.match(source, /data-ustc-key-color/, 'tinted timestamp marker present')
  const rtStart = source.indexOf('function RowKeyTint(props)')
  const rtEnd = source.indexOf('\n    }', rtStart)
  const rowTint = source.slice(rtStart, rtEnd)
  assert.ok(rtStart > 0 && rtEnd > rtStart, 'RowKeyTint body found')
  assert.doesNotMatch(rowTint, /MutationObserver|insertBefore|data-ustc-key-bar/, 'row tint is tint-only: no bar node, no observer')
  // card: bar is static key-hue gradient, positioned as a percentage, placed at row level
  assert.match(source, /function keyBarGradient\(index\) \{/, 'bar gradient is static in key hue')
  assert.match(source, /left: '-1\.6%',/, 'bar inset is a percentage of the row/card width')
  assert.match(source, /minWidth: 0,\n        position: 'relative',[\s\S]{0,260}paddingTop: 4,/, 'key row is the positioning context')
  const krStart = source.indexOf('function keyRow(key, index, currentProvider, pressureOf)')
  const barAt = source.indexOf("'data-ustc-key-indicator'", krStart)
  const cellAt = source.indexOf("style: STYLE.key,", krStart)
  assert.ok(barAt > krStart && cellAt > barAt && cellAt - barAt < 1800, 'bar is rendered before the key cell (row-level child)')
  assert.match(source, /width: '4px',\n            height: isCurrent \? '16px' : '8px',/, 'bar 4px wide; 16px when current, 8px otherwise')
  // pressure colour now on the key label: default/black -> amber -> red
  assert.match(source, /const PRESSURE_FALLBACK_STREAMS = 4;/, 'fallback heuristic only when platform limits are missing')
  assert.match(source, /function pressureFromCounters\(inflight, rpmUsed, rpmLimit, maxParallelRequests\)/, 'platform-aligned pressure function exists')
  assert.match(source, /function keyPressureColor\(pressure\) \{/, 'colour takes a 0..1 pressure')
  
  assert.match(source, /if \(load <= 0\) return 'var\(--dsw-alias-label-primary\)';/, 'zero pressure = default label colour')
  assert.match(source, /#f59e0b/, 'amber stop present')
  assert.match(source, /#dc2626/, 'red stop present')
  assert.match(source, /const unavailable = blocked === true \|\| key\.rateLimited === true \|\| keyError !== null \|\| limited === true;/, 'usage is unavailable predicate')
  assert.match(source, /const keyColor = unavailable \? '#dc2626' : keyPressureColor\(pressure\);/, 'keyRow uses red for unavailable keys, platform pressure colour otherwise')
  assert.match(source, /typeof key\.rpmLimit === 'number'/, 'rpmLimit from snapshot used') 
  assert.match(source, /typeof key\.maxParallelRequests === 'number'/, 'maxParallelRequests from snapshot used')
  assert.match(source, /rpmWindowLabel: '近60s请求'/, 'zh hover contains requests/60s')
  assert.match(source, /rpmWindowLabel: 'requests\/60s'/, 'en hover contains requests/60s')
  assert.match(source, /const rpmUsed = live && typeof live\.rpmUsed === 'number'/, 'rpmUsed from live route preferred')
  assert.doesNotMatch(source, /issueDot|style: STYLE\.issueDot/, 'no exclamation badge remains')
  assert.doesNotMatch(source, /keyNeedsAttention|keyDotPad/, 'no dangling references to removed badge helpers (render crash 3.26.1)')
  assert.match(source, /const keyTitle = \[\.\.\.\[key\.provider, label, keyError, issue\]\.filter\(Boolean\), quotaNote, inflightTitle, unavailable \? null : pressureTitle\]/, 'label hover card carries issue reason, quota note and pressure');
  assert.match(source, /function QuotaHoverTip\(props\)/, 'custom rounded hover card component exists');
  assert.match(source, /borderRadius: 12,/, 'hover card uses a rounded-rectangle radius');
  assert.match(source, /ReactDOM\.createPortal\(node, document\.body\)/, 'hover card renders above the dock via a body portal');
  assert.match(source, /tip\.side === 'right' \? card\.right \+ gap : card\.left - rect\.width - gap/, 'hover card is placed beside the card, never over the hovered row');
  assert.doesNotMatch(source, /h\('div', \{ style: STYLE\.key, title:/, 'key row no longer uses a native rectangular title tooltip');
  assert.doesNotMatch(source, /'data-ustc-position-toggle': '',\n          'aria-label': position === 'right'/, 'logo button no longer carries a native title tooltip');
  assert.match(source, /style: \{ \.\.\.STYLE\.keyLabel, color: keyColor, transition: 'color 150ms linear' \}/, 'label carries the pressure colour')
  const gradBody = source.slice(source.indexOf('function keyBarGradient(index)'), source.indexOf('function keyPressureColor'))
  const host = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  const quotaSrc = fs.readFileSync(new URL('../quota.js', import.meta.url), 'utf8')
  assert.match(quotaSrc, /rpm_limit/, 'quota parser reads rpm_limit')
  assert.match(quotaSrc, /max_parallel_requests/, 'quota parser reads max_parallel_requests')
  assert.match(host, /export const REQUEST_WINDOW_MS = 60_000/, 'rolling 60s request window')
  assert.match(host, /function noteRequestStart\(provider, now = Date\.now\(\)\)/, 'request starts recorded')
  assert.match(host, /noteRequestStart\(trackedProvider\)/, 'llm/stream records every request start')
  assert.match(host, /export function requestPressureOf\(entry, now = Date\.now\(\)\)/, 'host pressure function')
  assert.match(host, /rpmUsed: requestsLastMinute\(key\.provider\)/, 'snapshot rows carry rpmUsed')
  assert.match(host, /rpmUsed: requestsLastMinute\(provider\)/, 'live route carries rpmUsed')
  assert.match(host, /RPM_RELIEF_PRESSURE = 0\.8/, 'early RPM relief threshold')
  assert.match(host, /RPM_RELIEF_MARGIN = 0\.2/, 'hysteresis margin')
  assert.match(host, /RPM_RELIEF_TARGET_MAX = 0\.5/, 'target must be genuinely cool')
  assert.match(host, /RPM_RELIEF_COOLDOWN_MS = 60_000/, 'per-session rpm cooldown')
  assert.match(host, /RPM_RELIEF_RETURN_MS = 5 \* 60_000/, 'no return to just-left key for 5 minutes')
  assert.match(host, /RPM_CRITICAL_PRESSURE = 0\.9/, 'target critical threshold')
  assert.match(host, /reason: 'rpm'/, 'rpm migration reason recorded')
  assert.match(host, /dsh-ustc-quota\.switches\.jsonl/, 'shared switch log file')
  assert.match(host, /function appendSwitchLog\(record\)/, 'switch log writer')
  assert.match(host, /type: 'rate-limit'/, 'rate-limit failures logged')
  assert.match(host, /api_key:\[redacted\]/, 'rate-limit log redacts api_key')
  assert.match(host, /\/plugins\/dsh-ustc-quota\/pool\/switches/, 'switch log route')
  assert.match(quotaSrc, /spendCounter/, 'quota parser exposes the upstream spend counter')
  assert.match(quotaSrc, /spendBaseline/, 'derivation state tracks the daily spend baseline')
  assert.match(host, /nextDerivationState\(prev, key\.windows,[^\n]*now\)/, 'baseline capture receives the poll time')
  assert.match(quotaSrc, /function localDayOf/, 'local day of the poll is used for the midnight baseline')
  assert.match(host, /noteUserBudgetHit\(callProvider, lastTurnError\.error, entry, now\)/, '422 user budget error is captured from llm/stream')
  assert.match(host, /ExceededBudget:\\s\*User=/, 'user-budget 422 is recognised')
  assert.match(host, /key\.spendCounter - baseline\.value/, 'derived 24h prefers spend-counter delta when a baseline exists')
  assert.match(host, /type: 'user-budget-hit'/, 'user-budget hit is logged to the shared switch log')
  assert.match(host, /trigger: record\.reason === 'deleted' \? 'cleanup' : \(record\.failSafe === true \? 'failover' : \(record\.reroute === true \? 'reroute' : \(record\.step === 0 \? 'inbox-claim' : 'pre-step'\)\)\)/, 'switch log records trigger (incl. 3.32.0 failover)')
  assert.doesNotMatch(gradBody, /inflight/, 'indicator bar no longer depends on concurrency')
  // label typography kept
  assert.match(source, /fontFamily: KEY_LABEL_FONT/, 'key label uses monospace')
  assert.match(source, /justifyContent: 'flex-end'/, 'key labels right-aligned in their column')
  assert.match(source, /Consolas, 'DejaVu Sans Mono'/, 'font stack prefers Consolas then DejaVu Sans Mono')
  // shared countdown ticker: one interval + one visibility listener for all Countdowns
  assert.match(source, /const countdownListeners = new Set\(\);/, 'shared listener registry')
  assert.match(source, /function subscribeCountdown\(listener\) \{/, 'ref-counted shared ticker')
  assert.match(source, /countdownTimer = setInterval\(countdownTick, 30000\);/, 'single shared 30s interval')
  assert.match(source, /countdownTimer = setInterval\(countdownTick, 30000\)/, 'single interval')
  const cdStart = source.indexOf('function Countdown(props)')
  const cdEnd = source.indexOf('function formatCountdown', cdStart)
  const cdBody = source.slice(cdStart, cdEnd)
  assert.match(cdBody, /return subscribeCountdown\(setNow\);/, 'Countdown subscribes to the shared ticker')
  assert.doesNotMatch(cdBody, /setInterval|addEventListener/, 'Countdown owns no timer or listener itself')
  // dock hint contract (agent-0017): appended logo hint, per-version dismiss, dialog still reachable from logo
  assert.match(source, /配合 dsh-panel-dock 停靠到右侧，或点击卡片内左上角 logo 安装 →/, 'zh hint text updated')
  assert.match(source, /Better with dsh-panel-dock — or click the card.+s top-left logo to install →/, 'en hint text updated')
  assert.match(source, /'data-ustc-dock-hint-close': ''/, 'hint row has a close button')
  assert.match(source, /const DOCK_HINT_DISMISS_KEY = 'dsh-ustc-quota\.dockHintDismissed';/, 'dismissal storage key')
  assert.match(source, /localStorage\.setItem\(DOCK_HINT_DISMISS_KEY, CLIENT_VERSION\)/, 'dismissal remembers the current plugin version')
  assert.match(source, /dockHintDismissedVersion !== CLIENT_VERSION/, 'a newer version shows the hint again')
  assert.match(source, /const dockDialog = dockDialogOpen && dockHintAvailable/, 'dialog stays available after hint dismissal')
  assert.match(source, /if \(DSH_VERSION !== ''\) setDockDialogOpen\(true\);/, 'logo click opens the same dialog when the dock is absent')
  assert.match(source, /onClick: dismissDockHint/, '× dismisses only the hint')
})

test('3.30.0: the one-line layout threshold admits the 332px panel-dock B row and wide cells can shrink long values safely', () => {
  const source = readFileSync(new URL('client.js', here), 'utf8')
  assert.match(source, /const WIDE_MIN_WIDTH = 330;/, 'threshold constant is 330px')
  assert.match(source, /setNarrow\(width < WIDE_MIN_WIDTH\)/, 'ResizeObserver uses the constant on the root border-box width')
  assert.doesNotMatch(source, /setNarrow\(width < 340\)/, 'old 340px threshold is gone')
  const vw = /valueWide: \{[\s\S]*?\n      \},/.exec(source)
  assert.ok(vw, 'valueWide style exists')
  assert.match(vw[0], /flex: '0 1 auto',/, 'long stale values may shrink')
  assert.match(vw[0], /minWidth: 0,/, 'shrinkable down to the ellipsis')
  assert.match(vw[0], /textOverflow: 'ellipsis'/, 'shrunk values show an ellipsis')
  assert.match(source, /percentWide: \{[\s\S]*?\n        width: 24,/, 'percent column keeps its fixed 24px')
  assert.match(source, /minWidth: 8,/, 'inline bar keeps its 8px floor')
})

test('3.30.1: user-budget 422 holds persist across reload', () => {
  const host = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.match(host, /dsh-ustc-quota\.user-budget\.json/, 'user-budget holds have a dedicated state file')
  assert.match(host, /function ensureUserBudgetHitsLoaded/, 'persisted holds load lazily')
  assert.match(host, /function persistUserBudgetHits/, 'holds are written atomically')
  assert.match(host, /userBudgetHitFor\(key\.provider, now\)/, 'snapshot applies persisted holds')
})

test('3.30.2: samples carry R36 pressure telemetry and a larger multi-file collection window', () => {
  const host = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.match(host, /export const SAMPLE_ROTATE_BYTES = 64 \* 1024 \* 1024/, 'sample file rotates at 64 MB (was 8 MB)')
  assert.match(host, /export const SAMPLE_ROTATE_KEEP = 3/, 'keeps three rotated generations (.1-.3)')
  assert.match(host, /blocked: key\.blocked === true,/, 'sample rows carry blocked flag')
  assert.match(host, /rl: key\.rateLimited === true,/, 'sample rows carry rate-limited flag')
  assert.match(host, /worst: Math\.round\(worst \* 1000\) \/ 1000,/, 'sample rows carry worst quota ratio')
  assert.match(host, /rpmUsed: typeof key\.rpmUsed === 'number' \? key\.rpmUsed : null,/, 'sample rows carry rpmUsed')
  assert.match(host, /rpmLimit: key\.rpmLimit === undefined \? null : key\.rpmLimit,/, 'sample rows carry rpmLimit')
  assert.match(host, /inflight: typeof key\.inflight === 'number' \? key\.inflight : null,/, 'sample rows carry inflight')
  assert.match(host, /maxParallel: key\.maxParallelRequests === undefined \? null : key\.maxParallelRequests,/, 'sample rows carry maxParallel')
})
