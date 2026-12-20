import test from 'node:test'
import assert from 'node:assert/strict'

const win = (id, limit, used, extra = {}) => ({ id, limit, used, ratio: used / limit, ...extra })

// 2026-12-20 17:22:46 +0800 snapshot from ~/.dsh/dsh-ustc-quota.samples.jsonl, right before four
// sessions on wmw hit 422 'Key over 3h budget. Spend=$30.0287, Limit=$30.00'.
const incidentKeys = () => [
  { provider: 'ustc-wmw', enabled: true, ok: true, windows: [win('3h', 30, 28.9138), win('12h', 70, 31.3298), win('24h', 100, 95.2182)] },
  { provider: 'ustc-wjh', enabled: true, ok: true, blocked: true, windows: [win('3h', 30, 11.38), win('12h', 70, 41.39), win('24h', 100, 100)] },
  { provider: 'ustc-lja', enabled: true, ok: true, windows: [win('3h', 30, 28.58), win('12h', 70, 30.66), win('24h', 100, 88.53)] },
  { provider: 'ustc-lxy', enabled: true, ok: true, windows: [win('3h', 30, 12.50), win('12h', 70, 31.72), win('24h', 100, 93.11)] },
  { provider: 'ustc-flh', enabled: true, ok: true, windows: [win('3h', 30, 24.90), win('12h', 70, 29.52), win('24h', 100, 91.03)] },
]

test('3.32.0 first incident: wmw with $1.09 left in 3h is inside the $3 reserve and moves to lxy, not left to hit 422', async () => {
  const mod = await import('../index.js')
  const keys = incidentKeys()
  const allowed = new Set(keys.map((k) => k.provider))
  const h = mod.budgetHealth(keys[0])
  assert.equal(h.atWall, true, '3h $28.9138/$30 leaves $1.0862, inside the $3 absolute reserve')
  assert.ok(h.surplus < 0 && h.surplus > -2, 'surplus is measured in dollars: ' + h.surplus)
  // lxy's 24h ratio is 93.11% (above the old 90% ratio wall) yet it still has $6.89 left there,
  // $17.50 in 3h and $38.28 in 12h -> comfortably above reserve, so it is a valid target.
  assert.equal(mod.budgetHealth(keys[3]).atWall, false, 'lxy is not at wall in absolute units')
  const decision = mod.nextSelectionFor({ provider: 'ustc-wmw', model: 'm' }, keys, 'session-wmw-3h', { allowed, now: 1797758566573 })
  assert.equal(decision.changed, true, JSON.stringify(decision))
  assert.equal(decision.reason, 'reserve', JSON.stringify(decision))
  assert.equal(decision.provider, 'ustc-lxy', 'lxy has the largest tightest-window headroom ($6.89): ' + JSON.stringify(decision))
})

test('3.32.0 hot refresh: a key outside the $3 reserve but within $1 above it is flagged near', async () => {
  const mod = await import('../index.js')
  const wmw = { provider: 'ustc-wmw', enabled: true, ok: true, windows: [win('3h', 30, 26.60), win('12h', 70, 29.8298), win('24h', 100, 93.7182)] }
  const h = mod.budgetHealth(wmw)
  assert.equal(h.atWall, false)
  assert.ok(h.surplus > 0 && h.surplus <= mod.NEAR_RESERVE_UNITS, 'within $1 above the $3 reserve -> hot refresh: ' + h.surplus)
  assert.equal(h.near, true)
  const w = mod.windowBudget(win('3h', 30, 28.9138))
  assert.ok(Math.abs(w.remaining - 1.0862) < 1e-9, 'remaining is absolute dollars, not 100% normalized')
})

test('3.32.0 second incident: flh keeps the conversation — it has the most absolute headroom; lja/lxy are genuinely at wall', async () => {
  const mod = await import('../index.js')
  // 2026-12-20 18:32:22 +0800 snapshot: all usable keys above 90% in 24h, but absolute dollars differ.
  const keys = [
    { provider: 'ustc-flh', enabled: true, ok: true, windows: [win('3h', 30, 0.41), win('12h', 70, 30.21), win('24h', 100, 91.72)] },
    { provider: 'ustc-wmw', enabled: true, ok: true, windows: [win('3h', 30, 0), win('12h', 70, 32.44), win('24h', 100, 96.46)] },
    { provider: 'ustc-wjh', enabled: true, ok: true, blocked: true, windows: [win('3h', 30, 0), win('12h', 70, 41.39), win('24h', 100, 100)] },
    { provider: 'ustc-lja', enabled: true, ok: true, windows: [win('3h', 30, 9.97), win('12h', 70, 41.96), win('24h', 100, 99.77)] },
    { provider: 'ustc-lxy', enabled: true, ok: true, windows: [win('3h', 30, 0.58), win('12h', 70, 37.03), win('24h', 100, 98.80)] },
  ]
  const allowed = new Set(keys.map((k) => k.provider))
  const health = Object.fromEntries(keys.map((k) => [k.provider.replace('ustc-', ''), mod.budgetHealth(k)]))
  assert.equal(health.flh.atWall, false, 'flh: 24h leaves $8.28 > $3')
  assert.equal(health.wmw.atWall, false, 'wmw: 24h leaves $3.54 > $3')
  assert.equal(health.lja.atWall, true, 'lja: 24h leaves $0.23 < $3 -> critical')
  assert.equal(health.lxy.atWall, true, 'lxy: 24h leaves $1.20 < $3 -> critical')
  assert.ok(health.flh.headroom > health.wmw.headroom && health.flh.headroom > health.lxy.headroom && health.flh.headroom > health.lja.headroom, 'flh has the largest tightest-window absolute headroom')
  const stay = mod.nextSelectionFor({ provider: 'ustc-flh', model: 'm' }, keys, 'session-flh', { allowed, now: 1797762742696 })
  assert.equal(stay.changed, false, 'a healthy flh must NOT be moved onto a near-exhausted key: ' + JSON.stringify(stay))
  assert.equal(stay.provider, 'ustc-flh')
  assert.equal(stay.reason, 'sticky')
  const fresh = mod.pickPoolKey(keys, null, allowed)
  assert.equal(fresh.provider, 'ustc-flh', 'the key with the most absolute headroom wins a fresh allocation: ' + JSON.stringify(fresh))
})

test('3.32.1 rawUsed: pre-authorisations count toward the wall because the gateway pre-locks them', async () => {
  const mod = await import('../index.js')
  const w = win('3h', 30, 25.0, { rawUsed: 28.5 })
  const h = mod.budgetHealth({ provider: 'ustc-a', enabled: true, ok: true, windows: [w] })
  assert.equal(h.atWall, true, 'raw holds $28.5 leave $1.50 < $3: the next request can be pre-locked')
  assert.ok(Math.abs(h.surplus - (30 - 28.5 - 3)) < 1e-9, 'surplus uses max(settled, rawUsed): ' + h.surplus)
  assert.equal(h.near, true)
  const keys = [
    { provider: 'ustc-a', enabled: true, ok: true, windows: [win('3h', 30, 25.0, { rawUsed: 28.5 })] },
    { provider: 'ustc-b', enabled: true, ok: true, windows: [win('3h', 30, 10)] },
  ]
  const d = mod.nextSelectionFor({ provider: 'ustc-a', model: 'm' }, keys, 's-raw', { allowed: new Set(['ustc-a', 'ustc-b']), now: 1 })
  assert.equal(d.changed, true, 'a pre-authorisation inside the reserve is a wall: ' + JSON.stringify(d))
  assert.equal(d.provider, 'ustc-b')
  // Once the hold has consumed the whole window the next request is pre-locked: this IS a wall.
  const locked = { provider: 'ustc-c', enabled: true, ok: true, windows: [win('3h', 30, 25.0, { rawUsed: 30.1 })] }
  assert.equal(mod.budgetHealth(locked, 1).atWall, true, 'rawUsed >= limit means the window is pre-locked')
})

test('3.32.1 expired cached windows are ignored instead of triggering a reset-boundary migration', async () => {
  const mod = await import('../index.js')
  const now = Date.parse('2026-12-21T03:00:02+08:00')
  const future = new Date(now + 6 * 3600e3).toISOString()
  const stalePreReset = { provider: 'ustc-a', enabled: true, ok: true, windows: [
    win('3h', 30, 29.2, { resetAt: new Date(now - 2000).toISOString(), state: 'active' }),
    win('12h', 70, 10, { resetAt: future }),
    win('24h', 100, 20, { resetAt: future }),
  ] }
  const other = { provider: 'ustc-b', enabled: true, ok: true, windows: [win('3h', 30, 5, { resetAt: future }), win('12h', 70, 5, { resetAt: future }), win('24h', 100, 5, { resetAt: future })] }
  assert.equal(mod.budgetHealth(stalePreReset, now).atWall, false, 'the expired 3h figure must not count')
  assert.equal(mod.budgetHealth(stalePreReset, now).resetting, true)
  const d = mod.nextSelectionFor({ provider: 'ustc-a', model: 'm' }, [stalePreReset, other], 's-reset', { allowed: new Set(['ustc-a', 'ustc-b']), now })
  assert.equal(d.changed, false, 'do not leave a key just because its old window reset: ' + JSON.stringify(d))
  const freshRolling = { id: '3h', limit: 30, used: null, ratio: null, state: 'resetting', resetAt: future }
  assert.equal(mod.windowBudget(freshRolling, now), null)
  // A resetting/pre-locked window is critical as a migration target, but healthy keys still win.
  const rollingTarget = { provider: 'ustc-c', enabled: true, ok: true, windows: [{ ...freshRolling }] }
  const view = mod.idleView(rollingTarget, now)
  assert.equal(view.resetting, true)
  assert.equal(view.critical, true)
})

test('3.32.1 transient quota-probe failures do not make a key unusable; auth failures do', async () => {
  const mod = await import('../index.js')
  for (const error of ['timeout', 'network', 'server-error', 'rate-limited', 'invalid-response', 'key-resolve-timeout', 'http-error']) {
    const row = { provider: 'ustc-a', enabled: true, ok: false, error, failingMs: mod.FAILURE_GRACE_MS + 1, windows: [win('3h', 30, 5)] }
    assert.equal(mod.usable(row), true, error + ' is a probe failure, not a dead key')
  }
  assert.equal(mod.usable({ provider: 'ustc-a', enabled: true, ok: false, error: 'unauthorized', failingMs: 1, windows: [] }), false)
  assert.equal(mod.usable({ provider: 'ustc-a', enabled: true, ok: false, error: 'no-key:unresolved', failingMs: 1, windows: [] }), false)
  // Existing conversation sticks to its key through a probe timeout; a fresh allocation prefers probes that work.
  const keys = [
    { provider: 'ustc-a', enabled: true, ok: false, error: 'timeout', failingMs: mod.FAILURE_GRACE_MS + 1, windows: [win('3h', 30, 5)] },
    { provider: 'ustc-b', enabled: true, ok: true, windows: [win('3h', 30, 10)] },
  ]
  const stay = mod.nextSelectionFor({ provider: 'ustc-a', model: 'm' }, keys, 's-probe', { allowed: new Set(['ustc-a', 'ustc-b']), now: 1 })
  assert.equal(stay.changed, false, JSON.stringify(stay))
  assert.equal(mod.pickPoolKey(keys, 's-fresh').provider, 'ustc-b', 'fresh allocation prefers a key with a working quota probe')
})

test('3.32.2 voluntary reserve migrations avoid returning to recently left keys for 2h', async () => {
  const mod = await import('../index.js')
  const now = 100_000_000
  const reserve = mod.MIGRATE_RETURN_COOLDOWN_MS
  assert.equal(reserve, 2 * 3600_000)
  const mk = (id, used) => ({ provider: 'ustc-' + id, enabled: true, ok: true, windows: [win('3h', 30, used)] })
  const allowed = new Set(['ustc-a', 'ustc-b', 'ustc-c', 'ustc-d'])
  const first = mod.nextSelectionFor({ provider: 'ustc-a', model: 'm' }, [mk('a', 28.4), mk('b', 10), mk('c', 15)], 'session-cooldown', { allowed, now })
  assert.equal(first.changed, true)
  assert.equal(first.reason, 'reserve')
  assert.equal(first.provider, 'ustc-b', 'b has the most headroom: ' + JSON.stringify(first))
  const second = mod.nextSelectionFor({ provider: 'ustc-b', model: 'm' }, [mk('a', 5), mk('b', 28.4), mk('c', 15)], 'session-cooldown', { allowed, now: now + 60_000 })
  assert.equal(second.changed, true)
  assert.equal(second.provider, 'ustc-c', 'a was just left voluntarily and is cooling; choose c: ' + JSON.stringify(second))
  // After 2h the cooling key may be used again (and b/c still within their own cooldowns).
  const third = mod.nextSelectionFor({ provider: 'ustc-c', model: 'm' }, [mk('a', 4), mk('b', 10), mk('c', 28.4)], 'session-cooldown', { allowed, now: now + reserve + 1 })
  assert.equal(third.changed, true)
  assert.equal(third.provider, 'ustc-a', 'a is off cooldown and idlest: ' + JSON.stringify(third))
})

test('3.33.0 dispatch safety: a transient probe failure with known healthy windows does not force a reroute', async () => {
  const mod = await import('../index.js')
  const now = 100_000_000
  const probeTimeout = { provider: 'ustc-probe-a', enabled: true, ok: false, error: 'timeout', failingMs: mod.FAILURE_GRACE_MS + 1, windows: [win('3h', 30, 4)] }
  assert.equal(mod.usable(probeTimeout), true)
  assert.equal(mod.dispatchUnsafe(probeTimeout, now), false, 'known $26 headroom and transient probe failure: dispatch stays')
  const probeNoData = { provider: 'ustc-probe-b', enabled: true, ok: false, error: 'timeout', windows: [] }
  assert.equal(mod.dispatchUnsafe(probeNoData, now), true, 'no quota data: refresh/reroute before dispatch')
  const wall = { provider: 'ustc-probe-c', enabled: true, ok: true, windows: [win('3h', 30, 28)] }
  assert.equal(mod.dispatchUnsafe(wall, now), true)
  const healthy = { provider: 'ustc-probe-d', enabled: true, ok: true, windows: [win('3h', 30, 5)] }
  assert.equal(mod.dispatchUnsafe(healthy, now), false)
})

test('3.33.0 reviveBlockedRow clears a cached blocked flag once its window reset passed', async () => {
  const mod = await import('../index.js')
  const now = 120_000_000
  const expired = { provider: 'ustc-revive-a', enabled: true, ok: false, error: 'timeout', blocked: true, windows: [win('3h', 30, 30, { resetAt: new Date(now - 1000).toISOString(), state: 'active' })] }
  const revived = mod.reviveBlockedRow(expired, now)
  assert.equal(revived.blocked, false, 'expired window no longer justifies blocked')
  assert.equal(mod.usable(revived), true)
  const active = { provider: 'ustc-revive-b', enabled: true, ok: true, blocked: true, windows: [win('3h', 30, 30, { resetAt: new Date(now + 3600e3).toISOString(), state: 'active' })] }
  assert.equal(mod.reviveBlockedRow(active, now).blocked, true, 'still-active exhausted window keeps blocked')
})

test('3.32.0 legacy rows without numeric units keep the ratio fallback', async () => {
  const mod = await import('../index.js')
  const a = { provider: 'ustc-a', enabled: true, ok: true, windows: [{ id: '12h', ratio: 0.95 }] }
  const b = { provider: 'ustc-b', enabled: true, ok: true, windows: [{ id: '12h', ratio: 0.10 }] }
  assert.equal(mod.budgetHealth(a).measured, false)
  assert.equal(mod.budgetHealth(a).atWall, true)
  assert.equal(mod.budgetHealth(b).atWall, false)
  const d = mod.nextSelectionFor({ provider: 'ustc-a', model: 'm' }, [a, b], 's-legacy', { allowed: new Set(['ustc-a', 'ustc-b']), now: 1 })
  assert.equal(d.changed, true, JSON.stringify(d))
  assert.equal(d.provider, 'ustc-b')
})

test('3.32.1 a budget 422 is released early when a fresh row proves pre-authorisation fell back', async () => {
  const mod = await import('../index.js')
  const now = 50_000_000
  const resetAt = new Date(now + 3600e3).toISOString()
  mod.noteRateLimit('ustc-recover-a', '422: {"message":"ExceededBudget: Key over 3h budget. Spend=$30.2, Limit=$30.00","code":"422"}', now, now + 3600e3)
  assert.ok(mod.rateLimitedFor('ustc-recover-a', now) > 0)
  const fetchedAt = new Date(now + 1000).toISOString()
  const stillHeld = { provider: 'ustc-recover-a', ok: true, rateLimited: true, fetchedAt, windows: [win('3h', 30, 28.8, { resetAt, rawUsed: 29.2 })] }
  assert.equal(mod.clearRecoveredBudgetHold(stillHeld, now), false, 'still inside reserve: keep the hold')
  assert.ok(mod.rateLimitedFor('ustc-recover-a', now) > 0)
  const staleRow = { provider: 'ustc-recover-a', ok: true, rateLimited: true, fetchedAt: new Date(now - 1000).toISOString(), windows: [win('3h', 30, 22.0, { resetAt })] }
  assert.equal(mod.clearRecoveredBudgetHold(staleRow, now), false, 'a row fetched before the 422 cannot prove recovery')
  const recovered = { provider: 'ustc-recover-a', ok: true, rateLimited: true, fetchedAt, windows: [win('3h', 30, 22.0, { resetAt })] }
  assert.equal(mod.clearRecoveredBudgetHold(recovered, now), true, 'fresh row has $8 headroom: hold releases')
  assert.equal(mod.rateLimitedFor('ustc-recover-a', now), 0)
  assert.equal(mod.clearRecoveredBudgetHold(recovered, now), false, 'nothing left to clear')
  // A real 429 request-rate limit is not released by quota headroom.
  mod.noteRateLimit('ustc-recover-b', '429: Limit type: requests. Current limit: 20', now, now + 3600e3)
  const rpmRow = { provider: 'ustc-recover-b', ok: true, rateLimited: true, fetchedAt, windows: [win('3h', 30, 2, { resetAt })] }
  assert.equal(mod.clearRecoveredBudgetHold(rpmRow, now), false)
  assert.ok(mod.rateLimitedFor('ustc-recover-b', now) > 0)
})

test('3.32.0 each window is judged in its own dollars with the same $3 buffer', async () => {
  const mod = await import('../index.js')
  const w12 = mod.windowBudget(win('12h', 70, 66.5))
  const w24 = mod.windowBudget(win('24h', 100, 96.5))
  assert.ok(Math.abs(w12.remaining - 3.5) < 1e-9 && Math.abs(w12.surplus - 0.5) < 1e-9)
  assert.ok(Math.abs(w24.remaining - 3.5) < 1e-9 && Math.abs(w24.surplus - 0.5) < 1e-9)
  const w3 = mod.windowBudget(win('3h', 30, 26.5))
  assert.ok(Math.abs(w3.remaining - 3.5) < 1e-9 && Math.abs(w3.surplus - 0.5) < 1e-9)
  // Same left-over dollars -> same surplus, regardless of the window's percentage.
  assert.equal(w3.surplus, w12.surplus)
  assert.equal(w12.surplus, w24.surplus)
})
