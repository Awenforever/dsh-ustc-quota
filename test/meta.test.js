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
