import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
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

test('a key deleted from the canonical file is never resurrected from a legacy file', async () => {
  // The live bug: a per-profile file from an older build kept being adopted on every read, so
  // deleting the last key brought it back with its credential still resolvable.
  const home = mkdtempSync(join(tmpdir(), 'ustc-quota-resurrect-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    writeFileSync(join(home, 'dsh-ustc-quota.desktop.keys.json'),
      JSON.stringify({ version: 1, keys: [{ id: 'old', label: 'old', credential: 'USTC_POOL_OLD_API_KEY' }] }), 'utf8')
    const first = readKeys()
    assert.deepEqual(first.keys.map((key) => key.id), ['old'], 'a legacy file is still readable: ' + JSON.stringify(first))
    const saved = await persistKeys({}, (keys) => keys.filter((key) => key.id !== 'old'))
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const after = readKeys()
    assert.deepEqual(after.keys, [], 'the empty canonical file is authoritative: ' + JSON.stringify(after))
    // And again: repeated reads must not re-adopt.
    assert.deepEqual(readKeys().keys, [])
  } finally {
    process.env.DSH_HOME = previous
  }
})
