import test from 'node:test'
import assert from 'node:assert/strict'
import { desiredProviderRow, normalizeLabel, refFor, syncKeyRow, keysFromConfig, PI_AI_PLUGIN, POOL_REF_PREFIX, PROVIDER } from '../pool-config.js'

function editorFor(rows) {
  return {
    configuration: () => rows,
    edit: async (entry, mutate) => { entry.options.config = mutate(entry.options.config) },
  }
}

test('a pool key becomes a native provider row with model metadata', () => {
  const action = { id: 'wmw', label: 'wmw', ref: POOL_REF_PREFIX + 'WMW_API_KEY' }
  const out = desiredProviderRow(undefined, action)
  assert.equal(out.skip, null)
  assert.equal(out.row.apiKeyEnv, action.ref)
  assert.ok(Array.isArray(out.row.models) && out.row.models.length > 0, 'the row must declare models')
  const model = out.row.models[0]
  assert.ok(typeof model.contextWindow === 'number', 'models carry contextWindow')
  assert.ok(model.input && Array.isArray(model.input), 'models carry input modes')
  assert.ok(model.reasoningEfforts, 'models carry reasoning efforts')
})

test('a reserved or user-owned route is never taken over', () => {
  assert.equal(desiredProviderRow(undefined, { id: 'lb', ref: 'x' }).skip, 'provider-id-reserved')
  assert.equal(desiredProviderRow(undefined, { id: 'llm', ref: 'x' }).skip, 'provider-id-reserved')
  const theirs = { apiKeyEnv: 'USTC_FLH_API_KEY' }
  assert.equal(desiredProviderRow(theirs, { id: 'wmw', ref: POOL_REF_PREFIX + 'WMW_API_KEY' }).skip, 'provider-route-owned-by-user')
  const ours = { apiKeyEnv: POOL_REF_PREFIX + 'WMW_API_KEY' }
  assert.equal(desiredProviderRow(ours, { id: 'wmw', ref: POOL_REF_PREFIX + 'WMW_API_KEY' }).remove, false)
})

test('labels and refs are stable and namespaced', () => {
  assert.equal(normalizeLabel('  w\u0000mw  '), 'wmw')
  assert.equal(refFor('wmw'), POOL_REF_PREFIX + 'WMW_API_KEY')
  assert.equal(refFor('王 某某'), refFor('王 某某'))
  assert.notEqual(refFor('a'), refFor('b'))
  assert.equal(PROVIDER, 'ustc-lb', 'the retired pool id is still reserved')
})

test('a key is written into the pi-ai provider table exactly once', async () => {
  const rows = [{ entry: { options: { name: PI_AI_PLUGIN, config: { providers: {} } } }, override: {} }]
  const editor = editorFor(rows)
  const ctx = { get: (name) => (name === 'configEditor' ? editor : null) }
  const action = { id: 'wmw', label: 'wmw', ref: POOL_REF_PREFIX + 'WMW_API_KEY' }
  const first = await syncKeyRow(ctx, action)
  assert.equal(first.ok, true)
  assert.equal(first.unchanged, false)
  assert.ok(rows[0].entry.options.config.providers['ustc-wmw'], 'the row must be present')
  const second = await syncKeyRow(ctx, action)
  assert.equal(second.unchanged, true, 'an identical row must not be rewritten')
  const removed = await syncKeyRow(ctx, { ...action, remove: true })
  assert.equal(removed.ok, true)
  assert.equal(rows[0].entry.options.config.providers['ustc-wmw'], undefined)
})

test('the configured key list is normalized, deduped and never adopts reserved ids', () => {
  const keys = keysFromConfig({ keys: [
    { id: 'wmw', label: ' wmw ' },
    { id: 'wmw', label: 'dup' },
    { id: 'lb', label: 'reserved' },
    { label: '王 某某' },
  ] })
  assert.deepEqual(keys.map((k) => k.id).slice(0, 1), ['wmw'])
  assert.equal(keys.length, 2, 'duplicates and reserved ids are dropped: ' + JSON.stringify(keys.map((k) => k.id)))
  assert.equal(keys[0].credential, POOL_REF_PREFIX + 'WMW_API_KEY')
  assert.equal(keys[1].label, '王 某某')
  assert.ok(keys[1].credential.startsWith(POOL_REF_PREFIX))
})
