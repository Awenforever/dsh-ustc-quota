import test from 'node:test'
import assert from 'node:assert/strict'
import { pickPoolKey, nextSelectionFor, budgetHealth, idleView, budgetHoldUntilForMessage, clearRecoveredBudgetHold, noteRateLimit, forgetStickyMemory, forgetRequestStarts } from '../index.js'

const win = (id, limit, used, extra = {}) => ({ id, limit, used, ratio: used / limit, ...extra })

// 2026-12-21 17:05:42 +0800 live snapshot (samples log): wmw/wjh/lxy are the only keys not yet
// marked blocked; each has one window inside its $3 reserve. wmw had just been 422'd.
const incidentKeys = () => [
  { provider: 'ustc-wmw', enabled: true, ok: true, blocked: true, rateLimited: true, windows: [
    win('3h', 30, 30.3301), win('12h', 70, 35.6162), win('24h', 100, 92.8304716),
  ] },
  { provider: 'ustc-wjh', enabled: true, ok: true, blocked: false, windows: [
    win('3h', 30, 29.9064), win('12h', 70, 42.3419), win('24h', 100, 78.6456956),
  ] },
  { provider: 'ustc-lja', enabled: true, ok: true, blocked: true, windows: [
    win('3h', 30, 9.5187), win('12h', 70, 32.629), win('24h', 100, 100.1287936),
  ] },
  { provider: 'ustc-lxy', enabled: true, ok: true, blocked: false, windows: [
    win('3h', 30, 4.8691), win('12h', 70, 29.9665), win('24h', 100, 97.3926156),
  ] },
  { provider: 'ustc-flh', enabled: true, ok: true, blocked: true, windows: [
    win('3h', 30, 1.3707), win('12h', 70, 30.8007), win('24h', 100, 100.9749968),
  ] },
]

const incidentAllowed = new Set(['ustc-wmw', 'ustc-wjh', 'ustc-lja', 'ustc-lxy', 'ustc-flh'])
const INCIDENT_NOW = Date.parse('2026-12-21T17:05:42+08:00')

test('all keys at wall: a rate-limited conversation stays put instead of hopping to lxy', () => {
  const keys = incidentKeys()
  const allowed = new Set(keys.map((k) => k.provider))
  for (const key of keys) assert.equal(budgetHealth(key, INCIDENT_NOW).atWall, true, key.provider + ' is at its wall')
  const lxy = budgetHealth(keys.find((k) => k.provider === 'ustc-lxy'), INCIDENT_NOW)
  assert.ok(lxy.headroom > 0 && lxy.atWall === true && lxy.surplus < 0,
    'lxy has positive raw headroom but is inside the $3 reserve: ' + JSON.stringify(lxy))
  assert.equal(idleView(keys.find((k) => k.provider === 'ustc-lxy'), INCIDENT_NOW).critical, true)
  const decision = nextSelectionFor({ provider: 'ustc-wmw', model: 'm' }, keys, 'sess-all-wall-wmw', { allowed, now: INCIDENT_NOW })
  assert.equal(decision.changed, false, 'no migration when every candidate is exhausted: ' + JSON.stringify(decision))
  assert.equal(decision.provider, 'ustc-wmw', 'keep the conversation on its own (failed) key and let it hit the wall')
  assert.equal(decision.reason, 'sticky', 'a kept key must not be recorded as migrate/new: ' + JSON.stringify(decision))
})

test('all keys at wall: fresh allocations and subagents do not land on another exhausted key', () => {
  const keys = incidentKeys()
  const allowed = incidentAllowed
  const fresh = nextSelectionFor({ provider: 'ustc-wmw', model: 'm' }, keys, 'sess-all-wall-fresh', { allowed, now: INCIDENT_NOW, fresh: true })
  assert.equal(fresh, null, 'a new conversation inherits the current provider rather than chasing lxy: ' + JSON.stringify(fresh))
  const delegated = nextSelectionFor({ provider: 'ustc-wmw', model: 'm' }, keys, 'sess-all-wall-child', { allowed, now: INCIDENT_NOW, delegated: true })
  assert.equal(delegated, null, 'a delegated child inherits its parent provider instead of moving to a walled key: ' + JSON.stringify(delegated))
})

test('an exhausted current key still moves when a genuinely comfortable key exists', () => {
  forgetStickyMemory(); forgetRequestStarts()
  const keys = [
    { provider: 'ustc-wmw', enabled: true, ok: true, blocked: true, rateLimited: true, windows: [win('3h', 30, 30.1)] },
    { provider: 'ustc-wjh', enabled: true, ok: true, blocked: false, windows: [win('3h', 30, 6), win('12h', 70, 20), win('24h', 100, 35)] },
    { provider: 'ustc-lxy', enabled: true, ok: true, blocked: false, windows: [win('24h', 100, 97.4)] },
  ]
  const allowed = new Set(keys.map((k) => k.provider))
  const decision = nextSelectionFor({ provider: 'ustc-wmw', model: 'm' }, keys, 'sess-wall-with-room', { allowed, now: INCIDENT_NOW })
  assert.equal(decision.changed, true, JSON.stringify(decision))
  assert.equal(decision.provider, 'ustc-wjh', 'only the key above its reserve is a valid recovery target: ' + JSON.stringify(decision))
})

test('all keys at wall: pickPoolKey is not used to justify moving a live agent (source guard)', () => {
  for (const key of incidentKeys()) assert.equal(idleView(key, INCIDENT_NOW).critical, true)
  // The direct picker may still return a least-bad candidate for manual/fresh fallbacks, but
  // nextSelectionFor must gate it behind idleView().critical === false.
  const picked = pickPoolKey(incidentKeys(), null, incidentAllowed, INCIDENT_NOW)
  assert.equal(picked === null || picked.provider === 'ustc-wjh' || picked.provider === 'ustc-lxy', true)
})


test('reset-boundary 422: a named window whose resetAt is already past gets a fallback hold, not 1 second', () => {
  const now = Date.parse('2026-12-21T18:00:01+08:00')
  const future = new Date(now + 4 * 3600e3).toISOString()
  const entry = { provider: 'ustc-wjh', ok: true, blocked: false, windows: [
    win('3h', 30, 30.0551, { resetAt: '2026-12-21T18:00:00+08:00' }),
    win('12h', 70, 42.4907, { resetAt: future }),
    win('24h', 100, 78.7944, { resetAt: future }),
  ] }
  const msg = '422: {"message":"ExceededBudget: Key over 3h budget. Spend=$30.0551, Limit=$30.00","type":"budget_exceeded","code":"422"}'
  assert.equal(budgetHoldUntilForMessage(entry, msg, now), now + 60_000, 'stale resetAt must not collapse the hold to 1 second')
  assert.equal(budgetHoldUntilForMessage(entry, msg, now - 10_000), Date.parse('2026-12-21T18:00:00+08:00') + 2_000, 'a future resetAt is still honoured exactly')
  // A fresh poll whose 3h window is resetting/null cannot clear the hold early.
  noteRateLimit('ustc-wjh-boundary', msg, now, now + 60_000)
  const fetchedAt = new Date(now + 6_000).toISOString()
  const resettingRow = { provider: 'ustc-wjh-boundary', ok: true, blocked: false, rateLimited: true, fetchedAt, windows: [
    { id: '3h', limit: 30, used: null, ratio: null, state: 'resetting', resetAt: '2026-12-21T18:00:00+08:00' },
    win('12h', 70, 42.4907, { resetAt: future }), win('24h', 100, 78.7944, { resetAt: future }),
  ] }
  assert.equal(clearRecoveredBudgetHold(resettingRow, now + 6_000), false, 'resetting window must keep the 422 hold')
  const freshRow = { ...resettingRow, windows: [win('3h', 30, 0, { resetAt: future }), resettingRow.windows[1], resettingRow.windows[2]] }
  assert.equal(clearRecoveredBudgetHold(freshRow, now + 6_000), true, 'a genuinely fresh non-resetting poll may release it')
})


test('sync inbox-claim reserve asks for extra margin; default/pre-step keeps $2 margin', () => {
  forgetStickyMemory(); forgetRequestStarts()
  const now = Date.parse('2027-01-05T15:29:09+08:00')
  const keys = [
    { provider: 'ustc-beta', enabled: true, ok: true, windows: [win('24h', 100, 98.0)] },
    { provider: 'ustc-alpha', enabled: true, ok: true, windows: [win('24h', 100, 93.7)] },
    { provider: 'ustc-epsilon', enabled: true, ok: true, rpmLimit: 20, maxParallelRequests: 20, rpmUsed: 1, inflight: 1, windows: [win('24h', 100, 81.0)] },
  ]
  const allowed = new Set(keys.map((k) => k.provider))
  const dDefault = nextSelectionFor({ provider: 'ustc-beta', model: 'm' }, keys, 'sess-claim-default', { allowed, now })
  assert.equal(dDefault.provider, 'ustc-alpha', 'default $2 margin can use alpha when it is the idle choice: ' + JSON.stringify(dDefault))
  const dSync = nextSelectionFor({ provider: 'ustc-beta', model: 'm' }, keys, 'sess-claim-sync', { allowed, now, reserveTargetMargin: 4 })
  assert.equal(dSync.provider, 'ustc-epsilon', 'sync inbox-claim reserves extra room instead of thin alpha: ' + JSON.stringify(dSync))
})
