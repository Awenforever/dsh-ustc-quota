import test from 'node:test'
import assert from 'node:assert/strict'
import { desiredProviderRow, normalizeLabel, refFor, POOL_REF_PREFIX, PROVIDER } from '../pool-config.js'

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
