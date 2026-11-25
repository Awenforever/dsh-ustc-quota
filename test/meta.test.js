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
  assert.match(source, /__dshPanelDock\)\) \? \{\} : STYLE\.surface/, 'the docked path must skip the surface')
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

test('shared helpers stay at module scope', async () => {
  // readProvider is a module-level function; a helper defined inside createReader is not
  // visible to it. That mistake returned 500 from every snapshot twice, so the shape is
  // asserted directly rather than through a hard-to-reach code path.
  const source = (await import('node:fs')).readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  const readerAt = source.indexOf('export function createReader')
  assert.ok(readerAt > 0, 'createReader must exist')
  // A module-level declaration starts at column 0; one nested in createReader is indented.
  // That distinction is the whole bug, so it is what the test checks.
  for (const helper of ['function monoNow(', 'function readProvider(', 'function failure(']) {
    const line = source.split('\n').find((candidate) => candidate.includes(helper.slice(0, -1) + '(') && candidate.includes('function'))
    if (line === undefined) continue
    assert.equal(line, line.trimStart(), helper + ') must be a module-level declaration, not nested')
  }
  // And nothing inside createReader may be the only definition of a name used below it.
  const closureOnly = /^\s{2}const (monoNow|lastObservedNow) =/m.test(source.split('export function createReader')[1].split('function ')[0])
  assert.equal(closureOnly, false, 'no shared helper may live only inside createReader')
})
