import test from 'node:test'
import assert from 'node:assert/strict'
import { idForLabel, persistKeys } from '../pool-api.js'

test('a label becomes a stable, non-reserved key id', () => {
  assert.equal(idForLabel('wmw'), 'wmw')
  assert.equal(idForLabel('  W M W  '), 'w-m-w')
  assert.equal(idForLabel('lb'), '', 'reserved ids are refused')
  assert.notEqual(idForLabel('王某某'), '', 'a non-ascii label still gets an id')
  assert.equal(idForLabel('王某某'), idForLabel('王某某'))
})

test('persisting a key mutates the plugin config inside the editor', async () => {
  const entry = { id: 'dsh-ustc-quota' }
  let saved = null
  const ctx = {
    fiber: { entry },
    get: (name) => (name === 'configEditor' ? {
      edit: async (target, mutate) => { saved = mutate({ keys: [{ id: 'old', label: 'old', credential: 'USTC_OLD_API_KEY' }] }) },
    } : null),
  }
  const result = await persistKeys(ctx, (keys) => keys.concat([{ id: 'new', label: 'new', credential: 'USTC_POOL_NEW_API_KEY' }]))
  assert.equal(result.ok, true)
  assert.deepEqual(saved.keys.map((key) => key.id), ['old', 'new'])
})

test('a missing editor is reported, not thrown', async () => {
  const result = await persistKeys({ fiber: {}, get: () => null }, (keys) => keys)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'no-config-editor')
})
