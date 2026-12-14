import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const host = readFileSync(new URL('../index.js', import.meta.url), 'utf8')

test('the client never selects a model: the host persists that as the global default', () => {
  // session.selectModel saves the selection as the agent default, so a client-side auto picker
  // silently redirects every new conversation. Selection belongs to the host pre-step hook.
  assert.equal(/selectModel\s*\(/.test(client), false, 'client must not call selectModel')
  assert.equal(/PoolAutoSelect/.test(client), false, 'the client picker must not come back')
})

test('the host assigns keys without touching the default model', () => {
  const hook = host.slice(host.indexOf("ctx.on('agent/pre-step'"), host.indexOf('pool snapshot cache'))
  assert.ok(hook.length > 0, 'the pre-step hook must exist')
  assert.equal(/saveSelection\s*\(/.test(hook), false, 'the per-step hook must not write the default selection')
  assert.equal(/configEditor/.test(hook), false, 'the per-step hook must not write profile config')
  assert.ok(/agent\.model\.select|model\.select\(/.test(hook), 'the hook assigns through the agent model cursor')
})

test('migration restores the default it may have overwritten', () => {
  const i = host.indexOf("path: '/plugins/dsh-ustc-quota/pool/migrate'")
  const body = host.slice(i, i + 6000)
  assert.ok(/saveSelection\(savedDefaultForRestore\)/.test(body), 'migrate must put the default back')
})

test('the session envelope accepts the shape the host actually returns', async () => {
  const mod = await import('../index.js')
  // Indirect: the helper is internal, so check the source keeps the {items} branch next to the
  // array fallback; dropping it once broke every session-consuming route.
  assert.ok(/Array\.isArray\(listed\.items\)/.test(host), 'the {items} envelope must be handled')
  assert.ok(/Array\.isArray\(listed\)/.test(host), 'a bare array must still be handled')
  assert.equal(typeof mod.apply, 'function')
})

test('a write without the host fence is refused, even from loopback without an Origin', () => {
  // Loopback is not authentication: any local process reaches the port with no Origin header.
  assert.ok(/requestRejection\(request\)/.test(host), 'guarded() must consult the host connection fence')
  assert.ok(/isDesktopHost\(ctx\)/.test(host), 'the desktop host is exempted explicitly, not implicitly')
})

test('every write route requires a real JSON content type', () => {
  assert.ok(/\^application\\\/json/.test(host), 'the strict JSON gate lives in guarded()')
})

test('the forced provider-row sync is a POST, never a GET', () => {
  const syncAt = host.indexOf("path: '/plugins/dsh-ustc-quota/pool/sync'")
  assert.ok(syncAt > 0, 'the sync route must exist')
  const block = host.slice(syncAt, syncAt + 900)
  assert.ok(/\['POST'\]/.test(block), 'sync must be POST-only')
  const rowsAt = host.indexOf('path: POOL_ROWS_PATH')
  const rowsBlock = host.slice(rowsAt, rowsAt + 900)
  assert.equal(/ensureRows\(true\)/.test(rowsBlock), false, 'the rows GET must not write')
})
