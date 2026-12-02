import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { idForLabel, persistKeys } from '../pool-api.js'
import { readKeys } from '../pool-store.js'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'ustc-quota-test-'))

test('a label becomes a stable, non-reserved key id', () => {
  assert.equal(idForLabel('wmw'), 'wmw')
  assert.equal(idForLabel('  W M W  '), 'w-m-w')
  assert.equal(idForLabel('lb'), '', 'reserved ids are refused')
  assert.notEqual(idForLabel('王某某'), '', 'a non-ascii label still gets an id')
  assert.equal(idForLabel('王某某'), idForLabel('王某某'))
})

test('persisting a key survives a fresh read', async () => {
  const result = await persistKeys({}, (keys) => keys.concat([{ id: 'new', label: 'new', credential: 'USTC_POOL_NEW_API_KEY' }]))
  assert.equal(result.ok, true)
  assert.deepEqual(readKeys().keys.map((key) => key.id), ['new'])
})

test('a second write replaces the first without leaving duplicates', async () => {
  await persistKeys({}, (keys) => keys.concat([{ id: 'second', label: 'second', credential: 'USTC_POOL_SECOND_API_KEY' }]))
  assert.deepEqual(readKeys().keys.map((key) => key.id), ['new', 'second'])
})
