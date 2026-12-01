import test from 'node:test'
import assert from 'node:assert/strict'
import { stripManifest, stripPatchEntry } from '../retire.js'

test('the manifest drops the manager bundle and dependency', () => {
  const text = JSON.stringify({ dsh: { profile: { bundles: ['a', 'dsh-ustc-provider-manager', 'b'], dependencies: { 'dsh-ustc-provider-manager': 'file:x', keep: '1' } } } })
  const next = stripManifest(text)
  assert.ok(next !== null)
  const parsed = JSON.parse(next)
  assert.deepEqual(parsed.dsh.profile.bundles, ['a', 'b'])
  assert.equal(parsed.dsh.profile.dependencies['dsh-ustc-provider-manager'], undefined)
  assert.equal(parsed.dsh.profile.dependencies.keep, '1')
})

test('a manifest without the manager is left untouched', () => {
  assert.equal(stripManifest(JSON.stringify({ dsh: { profile: { bundles: ['a'] } } })), null)
})

test('the patch entry and its block are removed', () => {
  const text = '- id: other\n  config:\n    x: 1\n- id: ustc-provider-manager\n  config:\n    keys:\n      - id: wmw\n- id: after\n  config: {}\n'
  const next = stripPatchEntry(text)
  assert.ok(next.includes('- id: other'))
  assert.ok(next.includes('- id: after'))
  assert.ok(!next.includes('ustc-provider-manager'))
})
