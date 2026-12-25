import test from 'node:test'
import assert from 'node:assert/strict'
import { pickPoolKey, nextSelectionFor, budgetHealth, idleView, budgetHoldUntilForMessage, clearRecoveredBudgetHold, noteRateLimit, forgetStickyMemory, forgetRequestStarts, isHardWalled, hasEmergencyTargetRoom } from '../index.js'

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

test('last-mile: a conversation leaves its drained key for lxy when every key is inside the old $3 reserve', () => {
  const keys = incidentKeys()
  const allowed = new Set(keys.map((k) => k.provider))
  for (const key of keys) assert.equal(budgetHealth(key, INCIDENT_NOW).atWall, true, key.provider + ' is at its wall')
  const lxy = budgetHealth(keys.find((k) => k.provider === 'ustc-lxy'), INCIDENT_NOW)
  assert.ok(lxy.headroom > 0 && lxy.atWall === true && lxy.surplus < 0,
    'lxy has positive raw headroom but is inside the $3 reserve: ' + JSON.stringify(lxy))
  assert.equal(idleView(keys.find((k) => k.provider === 'ustc-lxy'), INCIDENT_NOW).critical, true)
  const decision = nextSelectionFor({ provider: 'ustc-wmw', model: 'm' }, keys, 'sess-all-wall-wmw', { allowed, now: INCIDENT_NOW })
  assert.equal(decision.changed, true, 'last-mile drains lxy down to <$1 instead of stranding it at $2.61: ' + JSON.stringify(decision))
  assert.equal(decision.provider, 'ustc-lxy')
  assert.equal(decision.reason, 'last-mile')
})

test('last-mile: fresh allocations and subagents use the remaining >$1 key when the old $3 reserve is all that is left', () => {
  const keys = incidentKeys()
  const allowed = incidentAllowed
  const fresh = nextSelectionFor({ provider: 'ustc-wmw', model: 'm' }, keys, 'sess-all-wall-fresh', { allowed, now: INCIDENT_NOW, fresh: true })
  assert.equal(fresh.provider, 'ustc-lxy', 'fresh allocation uses the last >$1 key: ' + JSON.stringify(fresh))
  assert.equal(fresh.reason, 'last-mile')
  const delegated = nextSelectionFor({ provider: 'ustc-wmw', model: 'm' }, keys, 'sess-all-wall-child', { allowed, now: INCIDENT_NOW, delegated: true })
  assert.equal(delegated.provider, 'ustc-lxy', 'delegated child also uses the last >$1 key: ' + JSON.stringify(delegated))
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
    { provider: 'ustc-epsilon', enabled: true, ok: true, rpmLimit: 20, maxParallelRequests: 20, rpmUsed: 11, inflight: 1, windows: [win('24h', 100, 81.0)] }, // hot (0.55) so default cool-choice prefers alpha
  ]
  const allowed = new Set(keys.map((k) => k.provider))
  const dDefault = nextSelectionFor({ provider: 'ustc-beta', model: 'm' }, keys, 'sess-claim-default', { allowed, now })
  assert.equal(dDefault.provider, 'ustc-alpha', 'default $2 margin can use alpha when it is the idle choice: ' + JSON.stringify(dDefault))
  const dSync = nextSelectionFor({ provider: 'ustc-beta', model: 'm' }, keys, 'sess-claim-sync', { allowed, now, reserveTargetMargin: 4 })
  assert.equal(dSync.provider, 'ustc-epsilon', 'sync inbox-claim reserves extra room instead of thin alpha: ' + JSON.stringify(dSync))
})

test('post-wall rule: hard-walled wjh may move to zero-pressure wmw with $3 raw remaining inside reserve', () => {
  forgetStickyMemory(); forgetRequestStarts()
  const now = Date.parse('2026-12-21T20:15:00+08:00')
  const zero = { rpmLimit: 20, maxParallelRequests: 20, rpmUsed: 0, inflight: 0 }
  const wjh = { provider: 'ustc-wjh', enabled: true, ok: true, blocked: true, windows: [win('3h', 30, 21.4), win('12h', 70, 63.9), win('24h', 100, 100.2)] }
  const wmw = { provider: 'ustc-wmw', enabled: true, ok: true, blocked: false, windows: [win('3h', 30, 4.2), win('12h', 70, 39.8), win('24h', 100, 97.0)], ...zero }
  const allowed = new Set(['ustc-wmw', 'ustc-wjh'])
  assert.equal(isHardWalled(wjh, now), true, 'wjh 24h 100.2/100 is hard-walled')
  assert.equal(budgetHealth(wmw, now).atWall, true, 'wmw $3 raw remaining is inside the soft $3 reserve')
  assert.equal(budgetHealth(wmw, now).headroom, 3)
  assert.equal(hasEmergencyTargetRoom(wmw, now), true, 'wmw has positive raw room and zero pressure')
  const d = nextSelectionFor({ provider: 'ustc-wjh', model: 'm' }, [wjh, wmw], 'sess-post-wall-ok', { allowed, now })
  assert.equal(d.changed, true, 'post-wall migration is allowed: ' + JSON.stringify(d))
  assert.equal(d.provider, 'ustc-wmw')
  assert.equal(d.reason, 'last-mile')
  const busy = { ...wmw, provider: 'ustc-wmw', inflight: 1 }
  const thin = { ...wmw, windows: [win('3h', 30, 4.2), win('12h', 70, 39.8), win('24h', 100, 98.0)] }
  assert.equal(hasEmergencyTargetRoom(thin, now), false, 'remaining $2 is below the emergency $3 cushion')
  assert.equal(hasEmergencyTargetRoom(busy, now), false, 'inflight > 0 is not zero pressure')
  const rpmBusy = { ...wmw, rpmUsed: 1 }
  assert.equal(hasEmergencyTargetRoom(rpmBusy, now), false, 'rpmUsed > 0 is not zero pressure')
  const d2 = nextSelectionFor({ provider: 'ustc-wjh', model: 'm' }, [wjh, busy], 'sess-post-wall-busy', { allowed, now })
  assert.equal(d2.changed, false, 'do not move to a busy target: ' + JSON.stringify(d2))
})

test('soft-wall before proven zero/422 does not move to an inside-reserve target', () => {
  forgetStickyMemory(); forgetRequestStarts()
  const now = Date.parse('2026-12-21T20:15:00+08:00')
  const zero = { rpmLimit: 20, maxParallelRequests: 20, rpmUsed: 0, inflight: 0 }
  const wjh = { provider: 'ustc-wjh', enabled: true, ok: true, blocked: false, windows: [win('3h', 30, 21.4), win('12h', 70, 63.9), win('24h', 100, 98.0)] }
  const wmw = { provider: 'ustc-wmw', enabled: true, ok: true, blocked: false, windows: [win('3h', 30, 4.2), win('12h', 70, 39.8), win('24h', 100, 97.0)], ...zero }
  const allowed = new Set(['ustc-wmw', 'ustc-wjh'])
  assert.equal(isHardWalled(wjh, now), false, 'wjh still has $2 raw remaining: soft wall only')
  assert.equal(hasEmergencyTargetRoom(wmw, now), true)
  const d = nextSelectionFor({ provider: 'ustc-wjh', model: 'm' }, [wjh, wmw], 'sess-soft-no-emergency', { allowed, now })
  assert.equal(d.changed, false, 'wait for actual zero/422 before using inside-reserve target: ' + JSON.stringify(d))
})

test('pre-deduction rawUsed is not a proven wall: emergency migration waits for settled zero or a real 422', () => {
  forgetStickyMemory(); forgetRequestStarts()
  const now = Date.parse('2026-12-21T20:15:00+08:00')
  const zero = { rpmLimit: 20, maxParallelRequests: 20, rpmUsed: 0, inflight: 0 }
  // settled used=99.5 leaves only $0.50 (below the $1 drained floor); a temporary pre-authorisation hold rawUsed=100 makes headroom 0.
  const current = { provider: 'ustc-wjh', enabled: true, ok: true, blocked: false, windows: [win('3h', 30, 21.4), win('12h', 70, 63.9), win('24h', 100, 99.5, { rawUsed: 100 })] }
  const target = { provider: 'ustc-wmw', enabled: true, ok: true, blocked: false, windows: [win('3h', 30, 4.2), win('12h', 70, 39.8), win('24h', 100, 99.5)], ...zero }
  const allowed = new Set(['ustc-wmw', 'ustc-wjh'])
  assert.equal(isHardWalled(current, now), false, 'rawUsed pre-deduction alone is not settled zero')
  assert.equal(hasEmergencyTargetRoom(target, now), false)
  const d = nextSelectionFor({ provider: 'ustc-wjh', model: 'm' }, [current, target], 'sess-raw-used-not-wall', { allowed, now })
  assert.equal(d.changed, false, 'a truly drained target (<$1) is never selected: ' + JSON.stringify(d))
})
