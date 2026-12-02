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

test('the patch entry is removed in the shapes the profile actually uses', () => {
  const cases = [
    '- id: ustc-provider-manager\n  config:\n    keys: []\n- id: after\n',
    'x\n- id: ustc-provider-manager',
    '- id: "ustc-provider-manager"\n  config: {}\n',
    '-   id: ustc-provider-manager\n    config: {}\n',
    '- name: dsh-ustc-provider-manager\n  config: {}\n',
    '- id: ustc-provider-manager # legacy\n  config: {}\n',
    '- id: ustc-provider-manager\n\n  config:\n    keys: []\n',
  ]
  for (const text of cases) {
    const out = stripPatchEntry(text)
    assert.ok(out !== null, 'must detect: ' + JSON.stringify(text))
    assert.ok(!out.includes('ustc-provider-manager'), 'must remove: ' + JSON.stringify(out))
  }
  assert.equal(stripPatchEntry('- id: other\n  config: {}\n'), null)

test('a manager entry nested in an insert list keeps its siblings', () => {
  const text = '- insert:\n    - id: plugin-a\n      config: {}\n    - id: ustc-provider-manager\n      config: {}\n    - id: plugin-b\n      config: {}\n'
  const out = stripPatchEntry(text)
  assert.ok(out !== null)
  assert.ok(out.includes('plugin-a'), 'sibling before must survive')
  assert.ok(out.includes('plugin-b'), 'sibling after must survive')
  assert.ok(!out.includes('ustc-provider-manager'), 'the manager entry must be gone')
})
})
