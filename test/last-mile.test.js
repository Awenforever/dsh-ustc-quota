import test from 'node:test'
import assert from 'node:assert/strict'
import { DRAINED_REMAINING_UNITS, poolInLastMile, isLastMileTarget, chooseLastMileTarget, nextSelectionFor, budgetHealth, lastMileLeases, forgetStickyMemory, forgetRequestStarts } from '../index.js'

const win = (id, limit, used, extra = {}) => ({ id, limit, used, ratio: used / limit, ...extra })
const row = (name, used24, extra = {}) => ({ provider: 'ustc-' + name, enabled: true, ok: true, blocked: false, windows: [win('3h', 30, 2), win('12h', 70, 10), win('24h', 100, used24)], ...extra })
const NOW = 1_800_000_000_000
const allowedOf = (rows) => new Set(rows.map((r) => r.provider))

test('last-mile mode is entered only when no usable measured key has more than $5 remaining', () => {
  assert.equal(DRAINED_REMAINING_UNITS, 1.0)
  const roomy = [row('a', 80), row('b', 97)]
  assert.equal(poolInLastMile(roomy, NOW, allowedOf(roomy)), false, '$20 > $5 keeps normal mode')
  const near = [row('a', 95), row('b', 97)]
  assert.equal(poolInLastMile(near, NOW, allowedOf(near)), true, 'all <= $5 enters last-mile')
  const legacy = [row('a', 0, { windows: [{ id: '12h', ratio: 0.95 }] })]
  assert.equal(poolInLastMile(legacy, NOW, allowedOf(legacy)), false, 'legacy ratio-only rows stay on the old rule')
})

test('last-mile targets: > $1 remaining, free first, largest remaining wins', () => {
  lastMileLeases.clear()
  const rows = [row('a', 99.1), row('b', 97.2), row('c', 96.5), row('d', 97.9)]
  rows[3].inflight = 2 // busy synthetic row: free targets must win even though its remaining is largest
  assert.equal(isLastMileTarget(rows[0], NOW), false, '$0.90 is already drained')
  assert.equal(isLastMileTarget(rows[1], NOW), true)
  const pick = chooseLastMileTarget(rows, 'ustc-z', allowedOf(rows), NOW, false)
  assert.equal(pick.provider, 'ustc-c', 'largest free >$1 key')
  lastMileLeases.set('ustc-c', { until: NOW + 60_000, owner: 'other' })
  const pick2 = chooseLastMileTarget(rows, 'ustc-z', allowedOf(rows), NOW, false)
  assert.equal(pick2.provider, 'ustc-b', 'leased free-priority key is skipped')
  lastMileLeases.clear()
})

test('last-mile migration drains current down to <$1 and then moves to the largest remaining >$1 key', () => {
  lastMileLeases.clear(); forgetStickyMemory(); forgetRequestStarts()
  const keys = [row('a', 98.7), row('b', 97.2), row('c', 96.8)]
  const d1 = nextSelectionFor({ provider: 'ustc-a', model: 'm' }, keys, 'lm-stay-' + Date.now(), { allowed: allowedOf(keys), now: NOW })
  assert.equal(d1.changed, false, 'at $1.30 remaining the current key is still squeezed, not abandoned')
  const drained = [row('a', 99.3), row('b', 97.2), row('c', 96.8)]
  const d2 = nextSelectionFor({ provider: 'ustc-a', model: 'm' }, drained, 'lm-move-' + Date.now(), { allowed: allowedOf(drained), now: NOW })
  assert.equal(d2.changed, true, JSON.stringify(d2))
  assert.equal(d2.provider, 'ustc-c', 'largest remaining >$1 target')
  assert.equal(d2.reason, 'last-mile')
  assert.ok(budgetHealth(drained[1], NOW).headroom > DRAINED_REMAINING_UNITS)
})

test('last-mile stability: an undrained current key stays even when another stream/lease briefly makes it busy', () => {
  lastMileLeases.clear(); forgetStickyMemory(); forgetRequestStarts()
  const keys = [row('a', 98.4), row('b', 97.9)] // a has $1.60, b $2.10; both > $1, pool in last-mile
  keys[0].inflight = 2
  lastMileLeases.set('ustc-a', { until: NOW + 10_000, owner: 'other-session' })
  const d = nextSelectionFor({ provider: 'ustc-a', model: 'm' }, keys, 'lm-no-pingpong-' + Date.now(), { allowed: allowedOf(keys), now: NOW })
  assert.equal(d.changed, false, 'current still has >$1 headroom: wait for the gate instead of hopping to the free key: ' + JSON.stringify(d))
  assert.equal(d.provider, 'ustc-a')
  lastMileLeases.clear()
})
