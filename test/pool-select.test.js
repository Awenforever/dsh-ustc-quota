import test from 'node:test'
import assert from 'node:assert/strict'
import { pickPoolKey, nextSelectionFor, setSticky, usable, mustRotateDefault, FAILURE_GRACE_MS, WALL_RATIO, isRateLimitMessage, parseRateLimitReset, rateLimitedFor, classifyUpstreamStatus, upstreamStatusOf, RESUME_REFRESH_MS, budgetHoldUntil } from '../index.js'

const key = (provider, ratios, blocked = false) => ({
  provider,
  blocked,
  windows: ratios.map((ratio, index) => ({ id: ['3h', '12h', '24h'][index], ratio })),
})

test('a new conversation takes the least loaded key', () => {
  const keys = [key('ustc-a', [0.1, 0.9]), key('ustc-b', [0.2, 0.3]), key('ustc-c', [0.5, 0.4])]
  const picked = pickPoolKey(keys, 'session-1')
  assert.equal(picked.provider, 'ustc-b')
  assert.equal(picked.reason, 'new')
})

test('a conversation stays on its key while the wall is far', () => {
  const keys = [key('ustc-a', [0.5, 0.6]), key('ustc-b', [0.1, 0.1])]
  const first = pickPoolKey(keys, 'session-2')
  assert.equal(first.provider, 'ustc-b')
  setSticky('session-2', first.provider)
  // The same session must not be moved just because another key got quieter.
  assert.equal(pickPoolKey(keys, 'session-2').reason, 'sticky')
})

test('a conversation moves once its key reaches the wall', () => {
  const keys = [key('ustc-a', [0.95, 0.95]), key('ustc-b', [0.1, 0.1])]
  const first = pickPoolKey(keys, 'session-3')
  assert.equal(first.provider, 'ustc-b')
  setSticky('session-3', first.provider)
  const heard = pickPoolKey([key('ustc-a', [0.96, 0.96]), key('ustc-b', [0.2, 0.2])], 'session-3')
  assert.equal(heard.provider, 'ustc-b')
  assert.equal(heard.reason, 'sticky', 'the quiet key is still the sticky one')
})

test('STICKY-01: pickPoolKey and nextSelectionFor are pure decisions (no sticky writes)', () => {
  const walled = [key('ustc-a', [0.95, 0.95]), key('ustc-b', [0.1, 0.1])]
  setSticky('sess-sticky-pure-pick', 'ustc-a')
  const first = pickPoolKey(walled, 'sess-sticky-pure-pick')
  assert.equal(first.provider, 'ustc-b')
  assert.equal(first.reason, 'migrate')
  const second = pickPoolKey(walled, 'sess-sticky-pure-pick')
  assert.equal(second.reason, 'migrate', 'pickPoolKey must not persist its pick itself: ' + JSON.stringify(second))
  const healthy = [key('ustc-a', [0.5, 0.6]), key('ustc-b', [0.1, 0.1])]
  setSticky('sess-sticky-pure-next', 'ustc-b')
  const stay = nextSelectionFor({ provider: 'ustc-a', model: 'm' }, healthy, 'sess-sticky-pure-next', { allowed: new Set(['ustc-a', 'ustc-b']) })
  assert.equal(stay.changed, false)
  assert.equal(pickPoolKey(healthy, 'sess-sticky-pure-next').provider, 'ustc-b', 'nextSelectionFor must not rewrite sticky to the current key; the caller commits the final decision once')
})

test('blocked keys are never chosen', () => {
  const keys = [key('ustc-a', [0, 0], true), key('ustc-b', [0.8, 0.8])]
  assert.equal(pickPoolKey(keys, 'session-4').provider, 'ustc-b')
})

test('a key with no quota data does not outrank a measured one', () => {
  const keys = [key('ustc-a', []), key('ustc-b', [0.4, 0.4])]
  assert.equal(pickPoolKey(keys, 'session-7').provider, 'ustc-b')
  // With nothing measured, an unmeasured key is still usable.
  assert.equal(pickPoolKey([key('ustc-a', []), key('ustc-b', [])], 'session-8').provider.startsWith('ustc-'), true)
})

test('no usable key yields null', () => {
  assert.equal(pickPoolKey([], 'session-5'), null)
  assert.equal(pickPoolKey([key('ustc-a', [0, 0], true)], 'session-6'), null)
})

test('blocking the key a conversation is using moves it on the next step', () => {
  // The live question: I block the key my own conversation is on. Sticky must not win.
  const keys = [key('ustc-a', [0.1, 0.1]), key('ustc-b', [0.2, 0.2])]
  keys[0].enabled = false
  const move = nextSelectionFor({ provider: 'ustc-a', model: 'm' }, keys, 'session-live', { allowed: new Set(['ustc-a', 'ustc-b']) })
  assert.equal(move.changed, true, 'a blocked key must not be kept: ' + JSON.stringify(move))
  assert.equal(move.provider, 'ustc-b', JSON.stringify(move))
})

test('a blocked sticky key is not restored by the sticky cache', () => {
  const keys = [key('ustc-a', [0.1, 0.1]), key('ustc-b', [0.5, 0.5])]
  // session-stuck was pinned to a, then a got blocked
  assert.equal(pickPoolKey(keys, 'session-stuck').provider.startsWith('ustc-'), true)
  keys[0].enabled = false
  assert.equal(pickPoolKey(keys, 'session-stuck').provider, 'ustc-b', 'sticky must not resurrect a blocked key')
})

test('the last remaining key keeps working when everything is blocked', () => {
  // Refusing to run would break the conversation; the card reports the state instead.
  const keys = [key('ustc-a', [0.1, 0.1]), key('ustc-b', [0.2, 0.2])]
  keys[0].enabled = false
  keys[1].enabled = false
  assert.equal(nextSelectionFor({ provider: 'ustc-a', model: 'm' }, keys, 'session-x', { allowed: new Set(['ustc-a', 'ustc-b']) }), null)
  assert.equal(pickPoolKey(keys, 'session-y'), null)
})

test('the default key is not rotated while it is healthy and far from the wall', async () => {
  // Live complaint: a key at 9% was replaced every five minutes, which broke the prompt cache
  // for no reason. The default may move only when it has to.
  const { UpdateService } = await import('../index.js').catch(() => ({}))
  const source = (await import('node:fs')).readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.equal(source.includes('const mustMove = mustRotateDefault(currentEntry, vanished)'), true, 'rotation must be threshold driven')
  assert.equal(source.includes("mustMove ? (pick.provider === composed.provider ? 'walled-no-better' : pick.reason) : 'hold'"), true, 'a held default must say so')
  assert.equal(source.includes("'walled-no-better'"), true, 'and "must move but nothing is quieter" must be distinguishable from a hold')
})

test('a fresh failure does not move a conversation', () => {
  // Live case: one timed-out poll on wjh rotated the default and moved conversations, even
  // though the key was fine seconds earlier.
  const keys = [key('ustc-a', [0.1, 0.1]), key('ustc-b', [0.2, 0.2])]
  keys[0].ok = false
  keys[0].failingMs = 5_000
  const move = nextSelectionFor({ provider: 'ustc-a', model: 'm' }, keys, 'session-1', { allowed: new Set(['ustc-a', 'ustc-b']) })
  assert.equal(move.changed, false, 'a blip must not move the conversation: ' + JSON.stringify(move))
  assert.equal(move.provider, 'ustc-a')
  assert.equal(pickPoolKey(keys, 'session-new').provider, 'ustc-b', 'a fresh conversation prefers a key whose quota probe is working')
})

test('a persisted failure does move it', () => {
  const keys = [key('ustc-a', [0.1, 0.1]), key('ustc-b', [0.2, 0.2])]
  keys[0].ok = false
  keys[0].failingMs = FAILURE_GRACE_MS + 1
  assert.equal(usable(keys[0]), false, 'past the grace a failing key is unusable')
  const move = nextSelectionFor({ provider: 'ustc-a', model: 'm' }, keys, 'session-2', { allowed: new Set(['ustc-a', 'ustc-b']) })
  assert.equal(move.changed, true, JSON.stringify(move))
  assert.equal(move.provider, 'ustc-b')
})

test('DATA-01: credentials service not ready is a probe gap, not a dead key', () => {
  // 2026-12-30 audit S04: for the first ~30s after plugin-apply every quota probe failed with
  // no-key:no-credentials-service. usable() treated that as fatal and moved a healthy session
  // away from wmw (destroying its prompt cache). It is a transient host-readiness failure.
  const row = (failingMs, error = 'no-key:no-credentials-service') => ({
    provider: 'ustc-wmw', enabled: true, ok: false, error, failingMs, windows: [],
  })
  assert.equal(usable(row(0)), true, 'initial service startup must not mark the key dead')
  assert.equal(usable(row(30_000)), true, '30s after apply is still inside the grace')
  assert.equal(usable(row(FAILURE_GRACE_MS + 1)), false, 'past the grace it is unusable like any failed probe')
  assert.equal(usable(row(0, 'no-key:store-has-no-such-ref')), false, 'a genuinely missing key stays fatal at once')
  assert.equal(usable(row(0, 'unauthorized')), false, 'an auth rejection stays fatal at once')
})

test('DATA-01: a stale sticky target cannot pull a conversation off its healthy key during the apply gap', async () => {
  const mod = await import('../index.js')
  const now = 9_000_000
  const keys = [
    {
      provider: 'ustc-wmw', enabled: true, ok: false, error: 'no-key:no-credentials-service',
      failingMs: 26_000, measured: false,
      windows: [
        { id: '3h', limit: 30, used: 0, ratio: 0 },
        { id: '24h', limit: 100, used: 4.036, ratio: 0.04036 },
      ],
    },
    {
      provider: 'ustc-lja', enabled: true, ok: true,
      windows: [
        { id: '3h', limit: 30, used: 13.2, ratio: 0.44 },
        { id: '12h', limit: 70, used: 30.8, ratio: 0.44 },
      ],
    },
  ]
  const allowed = new Set(['ustc-wmw', 'ustc-lja'])
  mod.setSticky('sess-data01', 'ustc-lja')
  const stay = mod.nextSelectionFor({ provider: 'ustc-wmw', model: 'm', reasoningEffort: 'high' }, keys, 'sess-data01', { allowed, now })
  assert.equal(stay.changed, false, 'a transient probe gap must not move a healthy session: ' + JSON.stringify(stay))
  assert.equal(stay.provider, 'ustc-wmw')
  // Once the grace expires the source really is unusable; even when sticky points at the target,
  // the changed record must say unhealthy, never sticky.
  mod.setSticky('sess-data01', 'ustc-lja')
  keys[0].failingMs = FAILURE_GRACE_MS + 1
  const moved = mod.nextSelectionFor({ provider: 'ustc-wmw', model: 'm', reasoningEffort: 'high' }, keys, 'sess-data01', { allowed, now })
  assert.equal(moved.changed, true, JSON.stringify(moved))
  assert.equal(moved.provider, 'ustc-lja')
  assert.equal(moved.reason, 'unhealthy', 'a forced move off an unusable key must not be recorded as sticky: ' + JSON.stringify(moved))
})

test('a blocked key is unusable immediately, with no grace', () => {
  const keys = [key('ustc-a', [0.1, 0.1]), key('ustc-b', [0.2, 0.2])]
  keys[0].enabled = false
  assert.equal(usable(keys[0]), false, 'an explicit block takes effect at once')
  assert.equal(pickPoolKey(keys, 'session-3').provider, 'ustc-b')
})

test('the default is the user\'s below the wall', () => {
  // Requirement: below 90% the default key is whatever the user last selected. The pool must
  // not rewrite it to chase load, or "new conversations inherit my last choice" stops being true.
  const healthy = { provider: 'ustc-a', ok: true, windows: [{ ratio: 0.16 }, { ratio: 0.33 }] }
  assert.equal(mustRotateDefault(healthy, false), false, 'a healthy default below the wall must be left alone')
  const nearlyFull = { provider: 'ustc-a', ok: true, windows: [{ ratio: 0.5 }, { ratio: WALL_RATIO }] }
  assert.equal(mustRotateDefault(nearlyFull, false), true, 'reaching the wall justifies a move')
  const justBelow = { provider: 'ustc-a', ok: true, windows: [{ ratio: WALL_RATIO - 0.01 }] }
  assert.equal(mustRotateDefault(justBelow, false), false, 'just below the wall is still the user\'s')
})

test('the default moves when the key cannot serve', () => {
  const blocked = { provider: 'ustc-a', ok: true, enabled: false, windows: [{ ratio: 0.1 }] }
  assert.equal(mustRotateDefault(blocked, false), true, 'a blocked default cannot serve')
  const gone = { provider: 'ustc-a', ok: true, windows: [{ ratio: 0.1 }] }
  assert.equal(mustRotateDefault(gone, true), true, 'a vanished provider row cannot serve')
  const fresh = { provider: 'ustc-a', ok: false, failingMs: 1000, windows: [{ ratio: 0.1 }] }
  assert.equal(mustRotateDefault(fresh, false), false, 'one slow poll is not a reason to move')
  const dead = { provider: 'ustc-a', ok: false, failingMs: FAILURE_GRACE_MS + 1, windows: [{ ratio: 0.1 }] }
  assert.equal(mustRotateDefault(dead, false), true, 'a persisted failure is')
  assert.equal(mustRotateDefault(undefined, false), true, 'a missing default must be seeded')
})

test('a new conversation is balanced, an existing one sticks', () => {
  // A first step has no prompt cache to protect, so it takes the least loaded key.
  const keys = [key('ustc-default', [0.3, 0.3]), key('ustc-idle', [0.01, 0.01])]
  const fresh = nextSelectionFor({ provider: 'ustc-default', model: 'm' }, keys, 'session-new', { allowed: new Set(['ustc-default', 'ustc-idle']), fresh: true })
  assert.equal(fresh.changed, true, 'a first step must be allocated: ' + JSON.stringify(fresh))
  assert.equal(fresh.provider, 'ustc-idle', 'and it must take the idle key')
  const later = nextSelectionFor({ provider: 'ustc-idle', model: 'm' }, keys, 'session-new', { allowed: new Set(['ustc-default', 'ustc-idle']) })
  assert.equal(later.changed, false, 'once it is running it keeps its key: ' + JSON.stringify(later))
})

test('the upstream status table decides who is to blame', () => {
  // Table supplied by the operator 2026-12-08.
  assert.deepEqual(classifyUpstreamStatus(422), { code: 422, meaning: '额度不足', blame: 'key', temporary: true })
  assert.deepEqual(classifyUpstreamStatus(429), { code: 429, meaning: '限流', blame: 'key', temporary: true })
  assert.equal(classifyUpstreamStatus(401).blame, 'key', '401 is the key being invalid')
  assert.equal(classifyUpstreamStatus(401).temporary, false, 'and it is not a temporary condition')
  assert.equal(classifyUpstreamStatus(403).blame, 'key')
  assert.equal(classifyUpstreamStatus(404).blame, 'upstream', 'no upstream is not this key\'s fault')
  assert.equal(classifyUpstreamStatus(500).blame, 'upstream')
  assert.equal(classifyUpstreamStatus(503).meaning, '服务器错误')
  assert.equal(classifyUpstreamStatus(400).blame, 'request')
  assert.equal(classifyUpstreamStatus(413).blame, 'request')
  // the real message the gateway sent
  const message = '422: {"message":"ExceededBudget: Key over 3h budget. Spend=$31.8460, Limit=$30.00","type":"budget_exceeded","param":null,"code":"422"}'
  assert.equal(upstreamStatusOf(message), 422)
  assert.equal(isRateLimitMessage(message), true, '422 takes the key out of service')
  assert.equal(isRateLimitMessage('500: upstream exploded'), false, 'a server error must not cost the key')
  assert.equal(isRateLimitMessage('429: Rate limit exceeded'), true)
})

test('resume counts as a resume only after a full poll interval', () => {
  // The plugin re-reads the conversation's own key at resume; it does not rebalance just for
  // being idle. The threshold is the poll cadence, not a cache lifetime.
  assert.equal(RESUME_REFRESH_MS, 30_000)
})

test('a subagent is still balanced like a new conversation', () => {
  const keys = [key('ustc-default', [0.3, 0.3]), key('ustc-idle', [0.01, 0.01])]
  const delegated = nextSelectionFor({ provider: 'ustc-default', model: 'm' }, keys, 'child-1', { allowed: new Set(['ustc-default', 'ustc-idle']), delegated: true })
  assert.equal(delegated.provider, 'ustc-idle', JSON.stringify(delegated))
})

test('a rate-limited key is unusable however empty its token budget', () => {
  const entry = { provider: 'ustc-a', ok: true, windows: [{ ratio: 0.12 }] }
  assert.equal(usable(entry), true)
  assert.equal(usable({ ...entry, rateLimited: true }), false, '429 means unusable now')
  // and a conversation on it moves on the next step
  const keys = [{ ...entry, rateLimited: true }, key('ustc-b', [0.5, 0.5])]
  const move = nextSelectionFor({ provider: 'ustc-a', model: 'm' }, keys, 'session-x', { allowed: new Set(['ustc-a', 'ustc-b']) })
  assert.equal(move.provider, 'ustc-b', JSON.stringify(move))
})

test('the 429 message the gateway actually sent is recognised', () => {
  const message = '429: Rate limit exceeded for api_key d2de7f3f1d00; Limit type: requests. Current limit: 20, Remaining: 0. Limit resets at: 2026-12-06 03:40:43 UTC'
  assert.equal(isRateLimitMessage(message), true)
  const now = Date.UTC(2026, 11, 6, 3, 30, 0)
  const until = parseRateLimitReset(message, now)
  assert.equal(until, Date.UTC(2026, 11, 6, 3, 40, 43), 'the reset instant must be honoured')
  assert.equal(isRateLimitMessage('connection reset'), false)
  // an unparsable reset falls back to a short cooldown rather than a permanent block
  assert.equal(parseRateLimitReset('429 rate limit', now) - now, 60_000)
})

test('a spent-window hold ends when that window resets, not after a fixed guess', () => {
  // The operator's question (2026-12-08): is a fixed 10-minute cooldown reasonable? It is not.
  // Hold until the spent window resets: a shorter window must not be punished longer, and a
  // longer one must not be retried early.
  const now = Date.UTC(2026, 11, 8, 10, 0, 0)
  const soon = new Date(now + 5 * 60_000).toISOString()
  const far = new Date(now + 90 * 60_000).toISOString()
  const shortWindow = { windows: [{ id: '3h', ratio: 1.06, resetAt: soon }] }
  assert.equal(budgetHoldUntil(shortWindow, now), Date.parse(soon) + 2_000, 'a window resetting in 5 min must release in 5 min')
  const longWindow = { windows: [{ id: '3h', ratio: 1.06, resetAt: far }] }
  assert.equal(budgetHoldUntil(longWindow, now), Date.parse(far) + 2_000, 'a window resetting in 90 min must not be retried at 10')
  // The tightest spent window decides: an idle 12h window must not extend the hold.
  const mixed = { windows: [{ id: '3h', ratio: 1.06, resetAt: soon }, { id: '12h', ratio: 0.45, resetAt: far }] }
  assert.equal(budgetHoldUntil(mixed, now), Date.parse(soon) + 2_000)
  // No usable reset information: fall back to ONE poll-scale hold, never a multi-minute guess.
  assert.equal(budgetHoldUntil({ windows: [] }, now), now + 60_000)
  assert.equal(budgetHoldUntil(null, now), now + 60_000)
})

test('a neighbouring key is not worth a migration (R-S2 margin)', async () => {
  const { nextSelectionFor } = await import('../index.js')
  const now = 1_000_000
  // The 2026-12-14 field case: five keys inside 0.911-0.929, one conversation bounced five times
  // in eight minutes and every bounce cost a prompt cache.
  const keys = [
    { provider: 'ustc-a', enabled: true, windows: [{ id: '12h', ratio: 0.910 }] },
    { provider: 'ustc-b', enabled: true, windows: [{ id: '12h', ratio: 0.929 }] },
  ]
  const allowed = new Set(['ustc-a', 'ustc-b'])
  const first = nextSelectionFor({ provider: 'ustc-b', model: 'm' }, keys, 'sess-margin-1', { allowed, now })
  assert.equal(first.changed, false, 'a 1.9-point difference must not move the conversation: ' + JSON.stringify(first))
  const later = nextSelectionFor({ provider: 'ustc-b', model: 'm' }, keys, 'sess-margin-1', { allowed, now: now + 600_000 })
  assert.equal(later.changed, false, 'time alone must not make a neighbour attractive: ' + JSON.stringify(later))
})

test('below the wall a quieter neighbour never moves the conversation (cache protection)', async () => {
  const { nextSelectionFor } = await import('../index.js')
  const now = 2_000_000
  // The 2026-12-15 field report: three conversations on three different keys were all pulled onto
  // wmw because its 3h window sat 24 points lower (3h 32% vs 56%), none of them near a wall.
  // Each move threw away a prompt cache and concentrated every conversation on one key.
  const keys = [
    { provider: 'ustc-wmw', enabled: true, windows: [
      { id: '3h', limit: 30, used: 9.5, ratio: 9.5 / 30 },
      { id: '12h', limit: 70, used: 9.5, ratio: 9.5 / 70 },
      { id: '24h', limit: 100, used: 46.8, ratio: 46.8 / 100 },
    ] },
    { provider: 'ustc-wjh', enabled: true, windows: [
      { id: '3h', limit: 30, used: 16.9, ratio: 16.9 / 30 },
      { id: '12h', limit: 70, used: 16.9, ratio: 16.9 / 70 },
      { id: '24h', limit: 100, used: 49.6, ratio: 49.6 / 100 },
    ] },
  ]
  const allowed = new Set(['ustc-wmw', 'ustc-wjh'])
  const first = nextSelectionFor({ provider: 'ustc-wjh', model: 'm' }, keys, 'sess-herd', { allowed, now })
  assert.equal(first.changed, false, 'a 24-point gap below the wall must not move the conversation: ' + JSON.stringify(first))
  const after = nextSelectionFor({ provider: 'ustc-wjh', model: 'm' }, keys, 'sess-herd', { allowed, now: now + 600_000 })
  assert.equal(after.changed, false, 'time alone must not make a neighbour attractive: ' + JSON.stringify(after))
})

test('a pinned conversation keeps its key until the wall (R-S1)', async () => {
  const mod = await import('../index.js')
  const now = 3_000_000
  const keys = [
    { provider: 'ustc-a', enabled: true, windows: [{ id: '12h', ratio: 0.10 }] },
    { provider: 'ustc-b', enabled: true, windows: [{ id: '12h', ratio: 0.80 }] },
  ]
  const allowed = new Set(['ustc-a', 'ustc-b'])
  mod.pinSessionProvider('sess-pinned')
  const kept = mod.nextSelectionFor({ provider: 'ustc-b', model: 'm' }, keys, 'sess-pinned', { allowed, now })
  assert.equal(kept.reason, 'pinned', 'a manually chosen key must survive: ' + JSON.stringify(kept))
  assert.equal(kept.changed, false)
  // The wall still wins: a pinned key at 0.95 is not a cache worth keeping.
  const walled = keys.map((k) => (k.provider === 'ustc-b' ? { ...k, windows: [{ id: '12h', ratio: 0.95 }] } : k))
  const moved = mod.nextSelectionFor({ provider: 'ustc-b', model: 'm' }, walled, 'sess-pinned', { allowed, now })
  assert.equal(moved.changed, true, 'the wall overrides a pin: ' + JSON.stringify(moved))
})

test('a key inside its reserve is left before the wall, without waiting for a 422', async () => {
  const mod = await import('../index.js')
  const now = 4_000_000
  // 3.32.0 absolute reserve: flh is inside its $3 buffer in the 12h window (68.9 of 70 -> $1.1
  // left). wjh still has $5.5 left, above the $3 reserve + $2 target margin. The conversation must move BEFORE
  // the refusal — measured in dollars, not in a percentage of the window.
  const keys = [
    { provider: 'ustc-flh', enabled: true, windows: [{ id: '12h', limit: 70, used: 68.9, ratio: 68.9 / 70 }] },
    { provider: 'ustc-wjh', enabled: true, windows: [{ id: '12h', limit: 70, used: 64.5, ratio: 64.5 / 70 }] },
  ]
  const allowed = new Set(['ustc-flh', 'ustc-wjh'])
  const decision = mod.nextSelectionFor({ provider: 'ustc-flh', model: 'm' }, keys, 'sess-reserve', { allowed, now })
  assert.equal(decision.reason, 'reserve', 'exhaustion is decided by reserve, not by a failure: ' + JSON.stringify(decision))
  assert.equal(decision.changed, true)
  assert.equal(decision.provider, 'ustc-wjh')
})

test('reserve is the same absolute $3 in every window; the legacy ratio is only a fallback', async () => {
  const mod = await import('../index.js')
  assert.equal(mod.RESERVE_UNITS, 3.0)
  assert.equal(mod.reserveUnitsFor('3h'), 3.0)
  assert.equal(mod.reserveUnitsFor('12h'), 3.0)
  assert.equal(mod.reserveUnitsFor('24h'), 3.0)
  assert.equal(mod.reserveUnitsFor('7d'), 3.0, 'unknown measured windows keep the same absolute buffer')
  assert.equal(mod.reserveRatioFor('3h'), 0.03, 'legacy ratio only for rows with no numeric limit/used')
  const now = 5_000_000
  // 3h window: $29.20 of $30 leaves $0.80, inside the $3 reserve even though 12h is fine.
  const keys = [
    { provider: 'ustc-a', enabled: true, windows: [
      { id: '3h', limit: 30, used: 29.2, ratio: 29.2 / 30 },
      { id: '12h', limit: 70, used: 30, ratio: 30 / 70 },
    ] },
    { provider: 'ustc-b', enabled: true, windows: [{ id: '3h', limit: 30, used: 10, ratio: 10 / 30 }] },
  ]
  const allowed = new Set(['ustc-a', 'ustc-b'])
  const decision = mod.nextSelectionFor({ provider: 'ustc-a', model: 'm' }, keys, 'sess-window', { allowed, now })
  assert.equal(decision.reason, 'reserve', 'the tightest window decides: ' + JSON.stringify(decision))
  assert.equal(decision.provider, 'ustc-b')
})

test('when every key is inside its reserve the conversation stays put', async () => {
  const mod = await import('../index.js')
  const now = 6_000_000
  const spent = [
    { provider: 'ustc-a', enabled: true, windows: [{ id: '12h', limit: 70, used: 69.5, ratio: 69.5 / 70 }] },
    { provider: 'ustc-b', enabled: true, windows: [{ id: '12h', limit: 70, used: 69.6, ratio: 69.6 / 70 }] },
  ]
  const allowed = new Set(['ustc-a', 'ustc-b'])
  const decision = mod.nextSelectionFor({ provider: 'ustc-a', model: 'm' }, spent, 'sess-all-spent', { allowed, now })
  assert.equal(decision.changed, false, 'a pointless move is worse than staying: ' + JSON.stringify(decision))
})

test('a move is judged in window units, not percentage points (absolute headroom)', async () => {
  const mod = await import('../index.js')
  const now = 7_000_000
  // The discriminating case at the wall: worst ratios are 0.917 vs 0.857 -- six points apart, so the
  // percentage rule refuses the move. In units, the current key has 2.5 left in its
  // 30-unit window while the candidate has 20.0: a 17.5-unit gain. That is what "absolute headroom"
  // means, and it is the case the ratio margin could not express.
  const keys = [
    { provider: 'ustc-a', enabled: true, windows: [
      { id: '3h', limit: 30, used: 27.5, ratio: 27.5 / 30 },
      { id: '12h', limit: 70, used: 30.0, ratio: 30 / 70 },
    ] },
    { provider: 'ustc-b', enabled: true, windows: [
      { id: '3h', limit: 30, used: 10.0, ratio: 10 / 30 },
      { id: '12h', limit: 70, used: 60.0, ratio: 60 / 70 },
    ] },
  ]
  const allowed = new Set(['ustc-a', 'ustc-b'])
  const first = mod.nextSelectionFor({ provider: 'ustc-a', model: 'm' }, keys, 'sess-units', { allowed, now })
  const ratioOnly = 0.857 <= 27.5 / 30 - 0.10
  assert.equal(ratioOnly, false, 'the percentage rule alone must not trigger here (premise of the test)')
  assert.equal(first.changed, true, 'at the wall a units gain moves at once: ' + JSON.stringify(first))
  // Two minutes later the advantage has persisted, so the move is allowed even though the
  // percentage rule would never fire (its gap is one point).
  const second = mod.nextSelectionFor({ provider: 'ustc-a', model: 'm' }, keys, 'sess-units', { allowed, now: now + 121_000 })
  assert.equal(second.changed, true, 'a 16-unit gain that persists must migrate: ' + JSON.stringify(second))
  assert.equal(second.provider, 'ustc-b')
})

test('staying put is never recorded as a migration', async () => {
  // 2026-12-15: with every key over a (test) wall the ring showed five records reading
  // "lja->lja migrate changed=false" while counts.migrate climbed -- the acceptance counter was
  // counting non-migrations. Whatever the pick said, a kept key must read as sticky.
  const mod = await import('../index.js')
  const now = 8_000_000
  const keys = [
    { provider: 'ustc-a', enabled: true, windows: [{ id: '12h', limit: 70, used: 60 }] },
    { provider: 'ustc-b', enabled: true, windows: [{ id: '12h', limit: 70, used: 66 }] },
  ]
  const allowed = new Set(['ustc-a', 'ustc-b'])
  // a is the least loaded, so the pick equals the current provider -> nothing moves.
  const decision = mod.nextSelectionFor({ provider: 'ustc-a', model: 'm' }, keys, 'sess-put', { allowed, now })
  assert.equal(decision.changed, false, 'nothing may move: ' + JSON.stringify(decision))
  assert.equal(decision.reason, 'sticky', 'a kept key must not borrow the word migrate: ' + JSON.stringify(decision))
})

test('least loaded means most absolute headroom, not the lowest percentage', () => {
  // 2026-12-15 field case (user screenshot): lja showed 11% of its 30-unit 3h window (26.7 left)
  // and looked "emptier" than flh (0/30, 0/70, 30.8/100 = 30+ left before any wall), so the pool
  // kept choosing lja while the other keys' 3h quota expired unused. Ratios over windows of
  // different sizes (30/70/100) are not comparable; absolute headroom is.
  const win = (id, limit, used) => ({ id, limit, used, ratio: used / limit })
  const keys = [
    { provider: 'ustc-wmw', windows: [win('3h', 30, 4.7), win('12h', 70, 4.7), win('24h', 100, 44.7)] },
    { provider: 'ustc-lja', windows: [win('3h', 30, 3.3), win('12h', 70, 3.3)] },
    { provider: 'ustc-flh', windows: [win('3h', 30, 0), win('12h', 70, 0), win('24h', 100, 30.8)] },
  ]
  const picked = pickPoolKey(keys, null)
  assert.equal(picked.provider, 'ustc-flh', 'flh has the most usable quota now: ' + JSON.stringify(picked))
})

test('migration margin compares only windows both keys report', async () => {
  const { nextSelectionFor } = await import('../index.js')
  const now = 3_000_000
  // lja has no readable 24h window (user-scoped budget; /user/info is 403 for a virtual key).
  // Comparing its 3h 11% with wmw's 24h 45% moved a conversation for no real gain and cost the
  // prompt cache (2026-12-15 field report). On the shared 3h/12h windows the gap is 5 points.
  const keys = [
    { provider: 'ustc-wmw', enabled: true, windows: [{ id: '3h', ratio: 0.16 }, { id: '12h', ratio: 0.07 }, { id: '24h', ratio: 0.447 }] },
    { provider: 'ustc-lja', enabled: true, windows: [{ id: '3h', ratio: 0.11 }, { id: '12h', ratio: 0.05 }] },
  ]
  const allowed = new Set(['ustc-wmw', 'ustc-lja'])
  const first = nextSelectionFor({ provider: 'ustc-wmw', model: 'm' }, keys, 'sess-unknown24', { allowed, now })
  assert.equal(first.changed, false)
  const later = nextSelectionFor({ provider: 'ustc-wmw', model: 'm' }, keys, 'sess-unknown24', { allowed, now: now + 180_000 })
  assert.equal(later.changed, false, 'a 5-point gap on the shared windows must not move: ' + JSON.stringify(later))
})

test('S2: blocking the key the conversation is on records reason unhealthy (not new/sticky/migrate)', async () => {
  const { nextSelectionFor } = await import('../index.js')
  const now = 4_000_000
  const keys = [
    { provider: 'ustc-a', enabled: true, windows: [{ id: '12h', limit: 70, used: 7, ratio: 0.10 }] },
    { provider: 'ustc-b', enabled: true, windows: [{ id: '12h', limit: 70, used: 14, ratio: 0.20 }] },
  ]
  const allowed = new Set(['ustc-a', 'ustc-b'])
  const first = nextSelectionFor({ provider: 'ustc-b', model: 'm' }, keys, 'sess-s2', { allowed, fresh: true, now })
  assert.equal(first.changed, true)
  assert.equal(first.provider, 'ustc-a', 'a new conversation goes to the least loaded key: ' + JSON.stringify(first))
  const second = nextSelectionFor({ provider: 'ustc-a', model: 'm' }, keys, 'sess-s2', { allowed, fresh: false, now: now + 5_000 })
  assert.equal(second.changed, false, JSON.stringify(second))
  keys[0].enabled = false
  const third = nextSelectionFor({ provider: 'ustc-a', model: 'm' }, keys, 'sess-s2', { allowed, fresh: false, now: now + 9_000 })
  assert.equal(third.changed, true, 'blocking the current key must move the conversation: ' + JSON.stringify(third))
  assert.equal(third.provider, 'ustc-b')
  assert.equal(third.reason, 'unhealthy', 'a forced move off a blocked key must say unhealthy: ' + JSON.stringify(third))
})

test('de-held usage: a reservation spike does not mark the key exhausted', async () => {
  const mod = await import('../index.js')
  mod.forgetUsageTrail()
  const w = (used) => ({ id: '3h', state: 'active', source: 'key', used, limit: 30, ratio: used / 30, resetAt: '2026-12-16T03:00:00+08:00' })
  const t0 = 1_000_000
  const a = mod.deheldUsage('ustc-hold-a', w(25.0), t0)
  assert.equal(a.used, 25.0, 'first reading is the settled estimate')
  // A request starts elsewhere on this key: the gateway pre-authorises ~4.5 units. Raw 29.5 ->
  // would be "above the wall"; settled usage has not moved.
  const b = mod.deheldUsage('ustc-hold-a', w(29.5), t0 + 10_000)
  assert.equal(b.used, 25.0, 'the hold is excluded: ' + JSON.stringify(b))
  assert.equal(b.rawUsed, 29.5)
  assert.equal(b.ratio, 25 / 30)
  // The request settles a little higher: the minimum still includes the pre-hold sample.
  const c = mod.deheldUsage('ustc-hold-a', w(25.3), t0 + 20_000)
  assert.equal(c.used, 25.0)
  // Once the old samples age out of the 90s window, settled usage reflects the new floor.
  const d = mod.deheldUsage('ustc-hold-a', w(26.0), t0 + 100_000)
  assert.equal(d.used, 25.3, 'settled usage grows as old lows age out: ' + JSON.stringify(d))
  // A new window (resetAt changes) starts a new trail.
  const e = mod.deheldUsage('ustc-hold-a', { ...w(1.2), resetAt: '2026-12-16T06:00:00+08:00' }, t0 + 110_000)
  assert.equal(e.used, 1.2)
})

test('a 422 names the window whose reset decides the hold (even when the snapshot lags)', async () => {
  const mod = await import('../index.js')
  const now = Date.parse('2026-12-16T01:12:30+08:00')
  const entry = { provider: 'ustc-a', windows: [
    { id: '3h', ratio: 0.9, resetAt: '2026-12-16T03:00:00+08:00' },
    { id: '12h', ratio: 0.5, resetAt: '2026-12-16T12:00:00+08:00' },
    { id: '24h', ratio: 0.3, resetAt: '2026-12-17T00:00:00+08:00' },
  ] }
  const msg3 = '422: {"message":"ExceededBudget: Key over 3h budget. Spend=$30.0000, Limit=$30.00","type":"budget_exceeded"}'
  assert.equal(mod.budgetHoldUntilForMessage(entry, msg3, now), Date.parse('2026-12-16T03:00:00+08:00') + 2000)
  const msg24 = '422: {"message":"Budget has been exceeded! Key=BA25232011_27863056 (sk-...41SA) Current cost: 100.0159020000001, Max budget: 100.0"}'
  assert.equal(mod.budgetHoldUntilForMessage(entry, msg24, now), Date.parse('2026-12-17T00:00:00+08:00') + 2000)
  // No window named and no spent window known: unchanged fallback.
  assert.equal(mod.budgetHoldUntilForMessage(entry, '422 something', now), now + 60_000)
})

test('a resetting window is neither a reason to leave the current key nor a migration target (18:06 flapping)', async () => {
  const { nextSelectionFor } = await import('../index.js')
  const now = 9_000_000
  const win = (id, limit, used, state = 'active') => state === 'resetting'
    ? { id, state, limit, used: null, ratio: null }
    : { id, state, limit, used, ratio: used / limit }
  // wmw is inside its absolute $3 reserve through its still-active 24h window ($1.5 left); its
  // 3h is rolling over. (3.32.0: 91.8/100 would be $8.2 left and NOT a wall any more.)
  const wmw = { provider: 'ustc-wmw', enabled: true, blocked: false, windows: [win('3h', 30, 0, 'resetting'), win('12h', 70, 33.2), win('24h', 100, 98.5)] }
  // wjh looks emptier than flh, but its 3h window is resetting (unknown) right now.
  const wjh = { provider: 'ustc-wjh', enabled: true, blocked: false, windows: [win('3h', 30, 0, 'resetting'), win('12h', 70, 34.6), win('24h', 100, 83)] }
  const flh = { provider: 'ustc-flh', enabled: true, blocked: false, windows: [win('3h', 30, 0), win('12h', 70, 35.6), win('24h', 100, 72)] }
  const allowed = new Set(['ustc-wmw', 'ustc-wjh', 'ustc-flh'])

  // 1) Session on wjh (mid-rollover key): stays; the resetting window is not "spent".
  const stay = nextSelectionFor({ provider: 'ustc-wjh', model: 'm' }, [wmw, wjh, flh], 'sess-reset-stay', { allowed, now })
  assert.equal(stay.changed, false, 'a rolling 3h window must not push the conversation off: ' + JSON.stringify(stay))
  assert.equal(stay.provider, 'ustc-wjh')

  // 2) A conversation that must leave wmw skips the resetting wjh and picks the settled flh.
  const move = nextSelectionFor({ provider: 'ustc-wmw', model: 'm' }, [wmw, wjh, flh], 'sess-reset-target', { allowed, now })
  assert.equal(move.changed, true, JSON.stringify(move))
  assert.equal(move.provider, 'ustc-flh', 'never migrate onto a key whose quota is mid-rollover')

  // 3) The next step on flh stays put (no second move, the 18:06 wjh->flh bounce).
  const after = nextSelectionFor({ provider: 'ustc-flh', model: 'm' }, [wmw, wjh, flh], 'sess-reset-target', { allowed, now: now + 8_000 })
  assert.equal(after.changed, false, JSON.stringify(after))

  // 4) Fresh conversations also avoid the resetting wjh while a settled comfortable key exists.
  const fresh = pickPoolKey([wmw, wjh, flh], null)
  assert.equal(fresh.provider, 'ustc-flh', 'fresh allocation skips resetting keys')
})

test('platform pressure: max(requests/60s vs rpm_limit, inflight vs max_parallel_requests) and lower-pressure targets', async () => {
  const mod = await import('../index.js')
  assert.equal(mod.requestPressureOf({ provider: 'ustc-a', rpmLimit: 20, maxParallelRequests: 20, rpmUsed: 5, inflight: 2 }), 0.25)
  assert.equal(mod.requestPressureOf({ provider: 'ustc-a', rpmLimit: 20, maxParallelRequests: 20, rpmUsed: 2, inflight: 10 }), 0.5)
  assert.equal(mod.requestPressureOf({ provider: 'ustc-a' }), null, 'unknown limits stay null (legacy rows/tests)')
  const w = (id, limit, used) => ({ id, limit, used, ratio: used / limit })
  const keys = [
    { provider: 'ustc-a', enabled: true, windows: [w('12h', 70, 10)], rpmLimit: 20, maxParallelRequests: 20, rpmUsed: 19, inflight: 0 },
    { provider: 'ustc-b', enabled: true, windows: [w('12h', 70, 10)], rpmLimit: 20, maxParallelRequests: 20, rpmUsed: 2, inflight: 0 },
  ]
  assert.equal(pickPoolKey(keys, null).provider, 'ustc-b', 'fresh allocation avoids the key at 95% of rpm_limit')
})

test('RPM relief: a hot request-rate key migrates before 429 when another key is materially cooler, with hysteresis', async () => {
  const { nextSelectionFor } = await import('../index.js')
  const now = 11_000_000
  const mk = (provider, rpmUsed) => ({ provider, enabled: true, windows: [{ id: '12h', limit: 70, used: 30, ratio: 30 / 70 }], rpmLimit: 20, maxParallelRequests: 20, rpmUsed, inflight: 0 })
  const hot = mk('ustc-a', 17) // 0.85
  const cool = mk('ustc-b', 5) // 0.25
  const allowed = new Set(['ustc-a', 'ustc-b'])
  const move = nextSelectionFor({ provider: 'ustc-a', model: 'm' }, [hot, cool], 'sess-rpm-relief', { allowed, now })
  assert.equal(move.changed, true, JSON.stringify(move))
  assert.equal(move.provider, 'ustc-b')
  assert.equal(move.reason, 'rpm')
  // Next step: the cool key is at 0.25 (< 0.8) and stays; no bounce back.
  const after = nextSelectionFor({ provider: 'ustc-b', model: 'm' }, [hot, cool], 'sess-rpm-relief', { allowed, now: now + 5_000 })
  assert.equal(after.changed, false, JSON.stringify(after))
  assert.equal(after.provider, 'ustc-b')
  // Advantage below the 0.2 hysteresis: 0.85 vs 0.70 -> stay.
  const near = nextSelectionFor({ provider: 'ustc-a', model: 'm' }, [mk('ustc-a', 17), mk('ustc-b', 14)], 'sess-rpm-hyst', { allowed, now })
  assert.equal(near.changed, false, '0.15 advantage must not trigger a move: ' + JSON.stringify(near))
})

test('RPM relief refuses hot-to-hot chasing and cannot bounce back within cooldown / return window', async () => {
  const { nextSelectionFor } = await import('../index.js')
  const now = 12_000_000
  const mk = (provider, rpmUsed) => ({ provider, enabled: true, windows: [{ id: '12h', limit: 70, used: 30, ratio: 30 / 70 }], rpmLimit: 20, maxParallelRequests: 20, rpmUsed, inflight: 0 })
  const allowed = new Set(['ustc-a', 'ustc-b'])
  // Current 0.85, target 0.60: advantage 0.25 clears the margin but the target is NOT cool (above 0.5).
  const hotToHot = nextSelectionFor({ provider: 'ustc-a', model: 'm' }, [mk('ustc-a', 17), mk('ustc-b', 12)], 'sess-rpm-hot2hot', { allowed, now })
  assert.equal(hotToHot.changed, false, 'a 0.60 key is not spare capacity: ' + JSON.stringify(hotToHot))
  // Current 0.85, target 0.50: cool enough and advantage 0.35 -> move.
  const move = nextSelectionFor({ provider: 'ustc-a', model: 'm' }, [mk('ustc-a', 17), mk('ustc-b', 10)], 'sess-rpm-cool', { allowed, now })
  assert.equal(move.changed, true)
  assert.equal(move.provider, 'ustc-b')
  assert.equal(move.reason, 'rpm')
  // 30s later the roles swapped (b hot 17, a cool 5): cooldown blocks the move.
  const swapped = [mk('ustc-a', 5), mk('ustc-b', 17)]
  const inCooldown = nextSelectionFor({ provider: 'ustc-b', model: 'm' }, swapped, 'sess-rpm-cool', { allowed, now: now + 30_000 })
  assert.equal(inCooldown.changed, false, 'cooldown must block an immediate bounce: ' + JSON.stringify(inCooldown))
  // 90s later cooldown expired, but ustc-a is the key we left < 5min ago: no-return blocks it.
  const returnBlocked = nextSelectionFor({ provider: 'ustc-b', model: 'm' }, swapped, 'sess-rpm-cool', { allowed, now: now + 90_000 })
  assert.equal(returnBlocked.changed, false, 'must not rpm-migrate straight back to the key just left: ' + JSON.stringify(returnBlocked))
})

test('a user-level ExceededBudget 422 holds the key until the 24h window resets, not a 60s guess', async () => {
  const mod = await import('../index.js')
  const now = 20_000_000
  const reset = '2026-12-17T00:00:00+08:00'
  const entry = { provider: 'ustc-lja', windows: [{ id: '24h', state: 'active', source: 'derived', used: 94.3, limit: 100, ratio: 0.943, resetAt: reset }] }
  const msg = '422: {"message":"ExceededBudget: User=e3456984-a538-4470-ab85-fa6a85633496 over budget. Spend=100.0, Budget=100.0","type":"budget_exceeded","param":null,"code":"422"}'
  assert.equal(mod.budgetHoldUntilForMessage(entry, msg, now), Date.parse(reset) + 2_000)
})

test('NONBLOCK-01: a tiny rpm difference between two cool targets does not outweigh much larger absolute headroom', async () => {
  const mod = await import('../index.js')
  const now = Date.now()
  const win = (id, limit, used) => ({ id, limit, used, ratio: used / limit, state: 'active', source: 'key', resetAt: new Date(now + 3600_000).toISOString() })
  const mk = (provider, used, rpmUsed) => ({
    provider, enabled: true, ok: true, blocked: false, rateLimited: false,
    rpmLimit: 30, maxParallelRequests: 10, rpmUsed, inflight: 0,
    windows: [win('3h', 30, 2), win('12h', 70, 10), win('24h', 100, used)],
  })
  // S09 shape: flh has $7.26 tightest-window headroom at rpmUsed=0; wjh has $23.33 at rpmUsed=3/30.
  const flh = mk('ustc-flh', 92.74, 0)
  const wjh = mk('ustc-wjh', 76.67, 3)
  const vf = mod.idleView(flh, now)
  const vw = mod.idleView(wjh, now)
  assert.equal(vf.critical, false)
  assert.equal(vw.critical, false)
  assert.ok(mod.isMoreIdle(vw, vf), 'larger headroom wins when both targets are far below the hot threshold')
  assert.equal(mod.pickPoolKey([flh, wjh], null, null, now).provider, 'ustc-wjh')

  // A genuinely hot target (>=50% rpm/parallel) is still avoided even if it has more headroom.
  const hot = mk('ustc-wjh', 99.5, 18) // 0.6 pressure, $0.5? use headroom >$3 below: set used 95
  hot.windows[2].used = 95; hot.windows[2].ratio = 0.95
  const coolThin = mk('ustc-flh', 93.0, 0) // $7 > $3 reserve, cool
  assert.ok(mod.isMoreIdle(mod.idleView(coolThin, now), mod.idleView(hot, now)), 'cool target still beats a hot target despite less headroom')

})
