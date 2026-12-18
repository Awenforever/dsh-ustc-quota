import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'ustc-quota-user-budget-'))
process.env.DSH_HOME = home
const mod = await import('../index.js')
const stateFile = join(home, 'dsh-ustc-quota.user-budget.json')
const reset = '2026-12-19T00:00:00+08:00'
const now = Date.parse('2026-12-18T20:00:00+08:00')
const msg = (spend, budget) => `422: {"message":"ExceededBudget: User=e3456984-a538-4470-ab85-fa6a85633496 over budget. Spend=${spend}, Budget=${budget}","type":"budget_exceeded","param":null,"code":"422"}`
const entryFor = (provider) => ({ provider, windows: [{ id: '24h', state: 'active', source: 'derived', used: 95, limit: 100, ratio: 0.95, resetAt: reset }] })
const clearState = () => { rmSync(stateFile, { force: true }); rmSync(stateFile + '.tmp', { force: true }); mod.forgetUserBudgetMemory() }

test('a user-level 422 hold persists across a plugin reload and multiple providers do not clobber each other', () => {
  clearState()
  mod.noteUserBudgetHit('ustc-lja', msg('100.4258604', '100.0'), entryFor('ustc-lja'), now)
  const saved = JSON.parse(readFileSync(stateFile, 'utf8'))
  assert.equal(saved.version, 1)
  assert.deepEqual(saved.hits['ustc-lja'], { until: Date.parse(reset) + 2_000, spend: 100.4258604, budget: 100, at: now })
  mod.forgetUserBudgetMemory()
  const loaded = mod.userBudgetHitFor('ustc-lja', now + 1000)
  assert.ok(loaded)
  assert.equal(loaded.spend, 100.4258604)
  assert.equal(loaded.budget, 100)
  assert.equal(loaded.until, Date.parse(reset) + 2_000)
  mod.noteUserBudgetHit('ustc-lxy', msg('100.5', '100'), entryFor('ustc-lxy'), now + 2000)
  mod.forgetUserBudgetMemory()
  assert.ok(mod.userBudgetHitFor('ustc-lja', now + 3000), 'first persisted hold is still loaded')
  assert.ok(mod.userBudgetHitFor('ustc-lxy', now + 3000), 'second provider hold is persisted too')
  assert.equal(mod.userBudgetHitFor('ustc-wmw', now + 3000), null)
})

test('an expired persisted hold is ignored, dropped from disk, and corrupt state starts empty', () => {
  clearState()
  mod.noteUserBudgetHit('ustc-lja', msg('100.0', '100.0'), entryFor('ustc-lja'), now)
  mod.forgetUserBudgetMemory()
  const afterReset = Date.parse(reset) + 2001
  assert.equal(mod.userBudgetHitFor('ustc-lja', now + 1000)?.spend, 100)
  assert.equal(mod.userBudgetHitFor('ustc-lja', afterReset), null)
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).hits['ustc-lja'], undefined)
  writeFileSync(stateFile, '{not json', 'utf8')
  mod.forgetUserBudgetMemory()
  assert.equal(mod.userBudgetHitFor('ustc-lja', now), null)
  mod.noteUserBudgetHit('ustc-lja', msg('100.0', '100.0'), entryFor('ustc-lja'), now)
  mod.forgetUserBudgetMemory()
  assert.equal(mod.userBudgetHitFor('ustc-lja', now + 1000)?.spend, 100)
})

test.after(() => { rmSync(home, { recursive: true, force: true }) })
