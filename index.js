/**
 * Host half of dsh-ustc-quota.
 *
 * It discovers the USTC providers from the effective llm-pi-ai config, resolves
 * each provider's key through the credentials service, queries the USTC
 * LiteLLM key/user quota endpoints, and exposes one read-only JSON snapshot to
 * the Client half. Keys never leave this process.
 */

import { networkInterfaces, homedir } from 'node:os'
import { randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';

import {
  WINDOW_IDS,
  derived24Used,
  nextDerivationState,
  discoverProvidersFromRows,
  poolKeysToRows,
  mapTokenworksSnapshot,
  pickEffectiveConfig,
  mergeQuota,
  normalizeConfig,
  siteBaseURL,
} from './quota.js';
import { UpdateService } from './update.js';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { keysFromConfig, modelChannelOrder, removeProviderRow, syncKeyRow } from './pool-config.js';
import { readKeys as readStoredKeys, readOwnedProviders, readRemovedIds, writeOwnedProviders } from './pool-store.js';
import { persistKeys, registerPoolApi } from './pool-api.js';
import { profileDirFor, retireManager } from './retire.js';
import { normalizeTerminalFinish, parseUpstreamStatus } from './signal-normalize.js';

const ROUTE_PATH = '/plugins/dsh-ustc-quota/snapshot'
const POOL_ROWS_PATH = '/plugins/dsh-ustc-quota/pool/rows'

/** session -> key provider, so a conversation stays on the same key until it must move. */
const poolSticky = new Map()
/** provider -> last near-wall forced refresh, so a hot key is re-polled at most every 10s. */
const lastNearWallRefreshAt = new Map()
let lastLastMileRefreshAt = 0
/** Pool-wide single-flight gate for last-mile dispatch. Only one last-mile stream is dispatched/streaming at a time. */
let lastMileGate = null
/** Monotonic gate generation: an owner that lost its gate (e.g. after a long await) can never renew or dispatch with a stale claim. */
let lastMileGateSeq = 0
/** How long a non-streaming gate survives without being renewed by its active pre-step owner. */
const LAST_MILE_GATE_PENDING_TTL_MS = 60_000
/** A queued waiter that stops looping (crashed/stuck) is dropped after this age; live waiters refresh their entry each loop. */
const LAST_MILE_GATE_QUEUE_STALE_MS = 120_000
/** FIFO waiters for the last-mile gate, so 8 conversations over 5 keys cannot starve one indefinitely. */
const lastMileGateQueue = []
function expireLastMileGate(now = Date.now()) {
  if (lastMileGate !== null && !lastMileGate.streaming && lastMileGate.until <= now) {
    lastMileGate = null
    return true
  }
  return false
}
function lastMileGateHeldByOther(sessionId, now = Date.now()) {
  // Once a last-mile stream has started, the gate is owned until that stream ends (noteStreamEnd).
  // The waiting TTL only recovers an abandoned pre-step; it must never expire a live long stream
  // and let another conversation overlap on the last dollars.
  expireLastMileGate(now)
  if (lastMileGate === null) return false
  return lastMileGate.owner !== sessionId
}
function ownsLastMileGate(sessionId) {
  return lastMileGate !== null && lastMileGate.owner === sessionId
}
/** Extend an owned, non-streaming gate across an await. Returns false once ownership was lost. */
function renewLastMileGate(sessionId, now = Date.now(), ttlMs = LAST_MILE_GATE_PENDING_TTL_MS) {
  if (lastMileGate === null || lastMileGate.owner !== sessionId || lastMileGate.streaming) return false
  const until = now + ttlMs
  if (!(lastMileGate.until >= until)) lastMileGate.until = until
  return true
}
function assignLastMileGate(sessionId, provider, now = Date.now(), ttlMs = LAST_MILE_GATE_PENDING_TTL_MS) {
  if (lastMileGate === null || lastMileGate.owner !== sessionId) {
    lastMileGate = {
      owner: sessionId, provider: provider || null, until: now + ttlMs,
      streaming: false, streamCount: 0, generation: ++lastMileGateSeq,
    }
  } else if (!lastMileGate.streaming) {
    if (typeof provider === 'string' && provider !== '') lastMileGate.provider = provider
    const until = now + ttlMs
    if (!(lastMileGate.until >= until)) lastMileGate.until = until
  }
  return lastMileGate
}
/**
 * Acquire the pool-wide last-mile gate as a FIFO waiter. The gate is only taken when it is free
 * (or already owned by this session); a streaming owner keeps it until noteStreamEnd. Active
 * waiters refresh their queue timestamp so a stream longer than the stale-waiter window cannot
 * cause the next waiter's entry to be discarded.
 */
async function waitForLastMileGate(sessionId, provider, isLastMile, waiterId = String(sessionId || ('anonymous-' + provider))) {
  if (!lastMileGateQueue.some((q) => q.sessionId === waiterId)) lastMileGateQueue.push({ sessionId: waiterId, at: Date.now() })
  for (;;) {
    const now = Date.now()
    expireLastMileGate(now)
    const mine = lastMileGateQueue.find((q) => q.sessionId === waiterId)
    if (mine) mine.at = now
    while (lastMileGateQueue.length > 0 && now - lastMileGateQueue[0].at > LAST_MILE_GATE_QUEUE_STALE_MS) lastMileGateQueue.shift()
    if (typeof isLastMile === 'function' && !isLastMile()) {
      const ix = lastMileGateQueue.findIndex((q) => q.sessionId === waiterId)
      if (ix >= 0) lastMileGateQueue.splice(ix, 1)
      return 'not-last-mile'
    }
    const front = lastMileGateQueue[0]
    if (front && front.sessionId === waiterId && (lastMileGate === null || lastMileGate.owner === sessionId)) {
      lastMileGateQueue.shift()
      assignLastMileGate(sessionId, provider, now)
      // Drop other waiters' spreading leases once the gate holder starts its serialized decision.
      for (const [prov, lease] of lastMileLeases) {
        if (!lease || lease.owner !== sessionId) lastMileLeases.delete(prov)
      }
      return 'owned'
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
const STICKY_LIMIT = 512
// Affinity must survive a plugin reload. The plugin is reloaded whenever it is updated or toggled
// in Settings -> Plugins, which rebuilds module state; with an in-memory-only map every existing
// conversation then looked like a new one and was re-allocated to the single least-loaded key
// (2026-12-15 field report: four running conversations all jumped onto wmw right after a reload).
let stickyLoadedFrom = null
let stickyPersistTimer = null
const stickyFilePath = () => join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dsh-ustc-quota.sticky.json')
function ensureStickyLoaded() {
  const file = stickyFilePath()
  if (stickyLoadedFrom === file) return
  stickyLoadedFrom = file
  poolSticky.clear()
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const map = parsed && parsed.sticky && typeof parsed.sticky === 'object' ? parsed.sticky : null
    if (map !== null) {
      for (const [sid, provider] of Object.entries(map)) {
        if (typeof sid === 'string' && typeof provider === 'string') poolSticky.set(sid, provider)
      }
    }
  } catch { /* first run or unreadable: start empty */ }
  // LOG-GAP-01: record what a reload restored, so a later sticky decision can be traced back to
  // the persisted snapshot or to a later change. Best effort, never part of the decision.
  logStickyAudit('load', { count: poolSticky.size, sticky: Object.fromEntries(poolSticky) })
}
function persistStickySoon() {
  if (stickyPersistTimer !== null) return
  // Capture the target now: DSH_HOME can change (or a temporary test profile can be removed)
  // before the debounce fires. Recomputing the path inside the timer wrote test affinity into the
  // user's real sticky file when a transient DSH_HOME had already been cleared.
  const targetFile = stickyFilePath()
  if (process.env.NODE_TEST_CONTEXT && !process.env.DSH_HOME) return
  stickyPersistTimer = setTimeout(() => {
    stickyPersistTimer = null
    try {
      const payload = JSON.stringify({ version: 1, sticky: Object.fromEntries(poolSticky) })
      writeFileSync(targetFile + '.tmp', payload, 'utf8')
      renameSync(targetFile + '.tmp', targetFile)
    } catch { /* affinity is advisory; losing it must never break a step */ }
  }, 1500)
  if (typeof stickyPersistTimer.unref === 'function') stickyPersistTimer.unref()
}
/** Test helper: simulate a plugin reload by dropping the in-memory map. */
export function forgetStickyMemory() {
  poolSticky.clear()
  stickyLoadedFrom = null
}
/** The conversation a probe reuses, so repeated acceptance runs do not pile up sessions. */
let probeSessionId = null
/** Providers this process has confirmed as pool-owned, so a removed one can still be migrated. */
const poolOwnedEver = readOwnedProviders()
let ownedPersistTimer = null
/** Remember pool-owned providers across restarts, without writing on every step. */
function rememberOwned(providers) {
  let added = false
  for (const provider of providers) {
    if (poolOwnedEver.has(provider)) continue
    poolOwnedEver.add(provider)
    added = true
  }
  if (added !== true || ownedPersistTimer !== null) return
  ownedPersistTimer = setTimeout(() => {
    ownedPersistTimer = null
    void writeOwnedProviders(poolOwnedEver).catch(() => { /* retried on the next change */ })
  }, 2000)
}

/** Remember a conversation's key without letting the map grow forever. */
export function setSticky(sessionId, provider, options = {}) {
  const at = options && typeof options.at === 'number' && Number.isFinite(options.at) ? options.at : Date.now()
  const previous = poolSticky.get(sessionId)
  const unchanged = previous === provider
  poolSticky.delete(sessionId)
  poolSticky.set(sessionId, provider)
  while (poolSticky.size > STICKY_LIMIT) {
    const oldest = poolSticky.keys().next()
    if (oldest.done === true) break
    const evictedProvider = poolSticky.get(oldest.value)
    poolSticky.delete(oldest.value)
    logStickyAudit('evict', {
      sessionId: typeof oldest.value === 'string' ? oldest.value : null,
      from: typeof evictedProvider === 'string' ? evictedProvider : null,
      to: null,
      limit: STICKY_LIMIT,
    }, at)
  }
  if (!unchanged) {
    persistStickySoon()
    logStickyAudit('set', {
      sessionId: typeof sessionId === 'string' ? sessionId : null,
      from: typeof previous === 'string' ? previous : null,
      to: typeof provider === 'string' ? provider : null,
    }, at)
  }
}
let poolLastCall = null

/**
 * Decide whether the step about to run should switch keys.
 *
 * Returns the selection to apply, or null when the agent must stay where it is. Only pool
 * providers are managed: a conversation the user pointed at a non-pool provider is left alone.
 * Pure decision: it reads the current sticky affinity but never writes it; the caller commits
 * the final selection once with setSticky() (STICKY-01: intermediate flips corrupted the audit
 * log and produced spurious provider-change observations).
 */
/** Sessions whose user pinned a key by hand; the pool must not move them until the wall. */
const pinnedByUser = new Set()
/** Per session: which candidate has been clearly better, and since when. */
const migrateWatch = new Map()

/** Pin a conversation to its current key because the user chose it explicitly. */
export function pinSessionProvider(sessionId) {
  if (typeof sessionId === 'string' && sessionId !== '') pinnedByUser.add(sessionId)
}

/** True when the user pinned this conversation's key. */
export function isSessionPinned(sessionId) {
  return typeof sessionId === 'string' && pinnedByUser.has(sessionId)
}

export function nextSelectionFor(current, keys, sessionId, options = {}) {
  if (current === null || typeof current !== 'object') return null
  const allowed = options.allowed === undefined ? null : options.allowed
  const delegated = options.delegated === true
  // A conversation's first step is a fresh allocation: there is no prompt cache to protect yet,
  // so it must go to the least loaded key instead of inheriting whatever default the host set.
  const fresh = options.fresh === true
  // A provider this process confirmed as pool-owned stays migratable after its row disappears:
  // otherwise deleting a key strands every conversation still selected on it.
  const previouslyPooled = options.previouslyPooled instanceof Set && options.previouslyPooled.has(current.provider)
  const owned = typeof current.provider === 'string'
    && current.provider.startsWith('ustc-')
    && current.provider !== PROVIDER
    && ((allowed === null || allowed === undefined || allowed.has(current.provider)) || previouslyPooled)
  if (!owned) return null
  const now = typeof options.now === 'number' ? options.now : Date.now()
  // Pool-level last-mile mode: no usable key has more than $5 remaining in every window.
  // Normal $3 reserve / $5 target rules are kept intact outside this mode.
  const lastMile = poolInLastMile(keys, now, allowed)
  const pick = pickPoolKey(keys, sessionId, allowed, now)
  // Outside last-mile, 'no usable / no comfortable target' keeps the historic null result
  // (caller leaves the inherited provider untouched). In last-mile we keep evaluating so the
  // pre-step waiting loop can wait for a free $1+ target instead of dispatching into a drained key.
  if (pick === null && !lastMile) return null
  // Keep the stay shape available outside the healthy-current branch: a conversation whose
  // key is already blocked/rate-limited still has to stay put when every alternative is at
  // the wall. Moving it to another exhausted key only destroys affinity and chains a 422.
  const stay = () => ({ provider: current.provider, model: current.model, reasoningEffort: current.reasoningEffort, changed: false, reason: 'sticky' })
  const emergencyPick = () => {
    const candidates = (Array.isArray(keys) ? keys : []).filter((entry) => entry && typeof entry.provider === 'string'
      && entry.provider.startsWith('ustc-') && entry.provider !== PROVIDER
      && (allowed === null || allowed === undefined || allowed.has(entry.provider))
      && entry.provider !== current.provider && usable(entry) && hasEmergencyTargetRoom(entry, now))
    let best = null
    for (const entry of candidates) {
      const view = idleView(entry, now)
      if (best === null || isMoreIdle(view, best)) best = view
    }
    return best
  }
  const pickEntry = pick === null ? null : ((Array.isArray(keys) ? keys : []).find((entry) => entry && entry.provider === pick.provider) || null)
  const pickIsComfortable = pickEntry !== null && hasMigrationRoom(pickEntry, now)
  const pickLastMileHeadroom = pickEntry === null ? null : lastMileHeadroom(pickEntry, now)
  const pickIsLastMile = pickLastMileHeadroom !== null && pickLastMileHeadroom > DRAINED_REMAINING_UNITS
  // A conversation the user pointed at a healthy key stays there; only a delegated child is
  // allocated immediately, and any agent moves once its key reaches the wall.
  const worst = (Array.isArray(keys) ? keys : [])
    .filter((entry) => entry && entry.provider === current.provider)
    .map((entry) => Math.max(0, ...(Array.isArray(entry.windows) ? entry.windows : []).map((window) => (window && typeof window.ratio === 'number' ? window.ratio : 0)), 0))
    .reduce((a, b) => Math.max(a, b), 0)
  const held = (Array.isArray(keys) ? keys : []).find((entry) => entry && entry.provider === current.provider)
  // A key that is blocked, failing its quota probe or disabled must never be kept: sticky is a
  // cache-affinity preference, not a promise to keep using a broken key.
  // `usable` tolerates a fresh failure: one slow poll must not move a conversation.
  const healthy = held !== undefined && usable(held)
  // Per-window headroom. Any single window can refuse the next request, so each one is compared
  // with its own reserve; a key counts as exhausted when its closest window is inside it.
  const windowsOf = (id) => {
    const entry = (Array.isArray(keys) ? keys : []).find((k) => k && k.provider === id)
    return entry && Array.isArray(entry.windows) ? entry.windows : []
  }
  if (!delegated && !fresh && healthy) {
    // Respect the key this conversation is already on: a manual choice must survive, and a
    // healthy key must not be abandoned just because another one is quieter.
    // 3.32.0: absolute-unit wall when the row has numeric limits/used; ratio only for legacy rows.
    const heldHealth = budgetHealth(held, now)
    const atWall = heldHealth.atWall
    // Last-mile: the wall moves from the $3 soft reserve to the user's drained definition
    // (remaining < $1, i.e. >99% used). Keep using the current key down to that floor so the
    // final dollars are actually consumed, not stranded per key.
    const atWallNow = lastMile
      ? ((heldHealth.headroom !== null && heldHealth.headroom <= DRAINED_REMAINING_UNITS) || isHardWalled(held, now))
      : atWall
    // A key the user picked by hand stays until it reaches the wall (R-S1, user 2026-12-14).
    if (!atWallNow && isSessionPinned(sessionId)) {
      migrateWatch.delete(sessionId)
      return { provider: current.provider, model: current.model, reasoningEffort: current.reasoningEffort, changed: false, reason: 'pinned' }
    }
    const others = (Array.isArray(keys) ? keys : []).filter((entry) => entry && typeof entry.provider === 'string'
      && entry.provider.startsWith('ustc-') && entry.provider !== PROVIDER
      && (allowed === null || allowed === undefined || allowed.has(entry.provider))
      && usable(entry) && entry.provider !== current.provider)
    // Per-window headroom in absolute units (3h/12h/24h are $30/$70/$100 on USTC): each window
    // keeps its own flat $RESERVE_UNITS buffer, and the tightest margin decides. No percentage of
    // a mixed-size window is used when numeric limits/used are present. A resetting window has no
    // settled number and is skipped here; idleView marks it critical so it is not a target.
    const surplusOf = (id) => {
      const entry = (Array.isArray(keys) ? keys : []).find((k) => k && k.provider === id)
      return budgetHealth(entry, now).surplus
    }
    // Most idle candidate by the layered view: live requests first, then absolute headroom, then
    // quota ratio, then time pressure. Only ever called for FRESH allocations or for choosing
    // where a conversation that must leave its key goes — never to disturb a healthy one.
    const mostIdle = (list) => {
      let best = null
      for (const entry of list) {
        const view = idleView(entry, now)
        if (best === null || isMoreIdle(view, best)) best = view
      }
      return best
    }
    // Last-mile: no RPM-pressure migrations and no reserve-wall jump; stay until this key is
    // drained below $1, then move to the free key with the largest remaining headroom.
    if (lastMile) {
      if (!atWallNow) {
        // Current key still has >$1 remaining. Stay even if another stream/lease briefly marks it
        // busy: the pool-wide single-flight gate serializes dispatch and will make this step wait.
        // Hopping to another free key here made concurrent conversations ping-pong wjh<->lxy
        // every time a long stream occupied their key (2026-12-25 live incident).
        migrateWatch.delete(sessionId)
        return stay()
      }
      const target = chooseLastMileTarget(others, current.provider, allowed, now, false)
      migrateWatch.delete(sessionId)
      if (target === null) return stay()
      return { provider: target.provider, model: current.model, ...(current.reasoningEffort === undefined ? {} : { reasoningEffort: current.reasoningEffort }), changed: true, reason: 'last-mile' }
    }
    const heldNow = (Array.isArray(keys) ? keys : []).find((k) => k && k.provider === current.provider) || null
    const currentPressure = heldNow === null ? null : requestPressureOf(heldNow, typeof options.now === 'number' ? options.now : Date.now())
    // 1a) Platform request-rate pressure: when THIS key is heading for its rpm_limit / parallel
    // cap while another usable key has materially lower pressure, real spare capacity, and we did
    // not just leave that key, move before the 429 instead of after.
    //   - current >= 0.8 (16/20 requests per minute)
    //   - target  <= current - 0.2 and <= 0.5 (target must be genuinely cool, <= half the limit):
    //     if every key is already above half pressure NO rpm migration happens, so sessions do not
    //     chase each other between hot keys when the pool as a whole is near its request-rate limit.
    //   - per-session cooldown 60s and no return to the key just left for 5 minutes.
    // The 24h quota wall does not block this: RPM relief is orthogonal to budget ratios, but
    // reserve/blocked checks inside surplusOf/usable still apply.
    if (currentPressure !== null && currentPressure >= RPM_RELIEF_PRESSURE) {
      const reliefNow = typeof options.now === 'number' ? options.now : Date.now()
      const lastReliefAt = typeof sessionId === 'string' ? (rpmReliefAt.get(sessionId) || 0) : 0
      const lastLeft = typeof sessionId === 'string' ? rpmLeftFrom.get(sessionId) : null
      const cooling = lastReliefAt > 0 && reliefNow - lastReliefAt < RPM_RELIEF_COOLDOWN_MS
      if (!cooling) {
        const relief = others.filter((entry) => {
          if (lastLeft && lastLeft.provider === entry.provider && reliefNow - lastLeft.at < RPM_RELIEF_RETURN_MS) return false
          if (surplusOf(entry.provider) <= 0) return false
          const p = requestPressureOf(entry, reliefNow)
          return p !== null && p <= RPM_RELIEF_TARGET_MAX && p <= currentPressure - RPM_RELIEF_MARGIN
        })
        if (relief.length > 0) {
          const target = mostIdle(relief)
          migrateWatch.delete(sessionId)
          if (typeof sessionId === 'string') {
            rpmReliefAt.set(sessionId, reliefNow)
            rpmLeftFrom.set(sessionId, { provider: current.provider, at: reliefNow })
            while (rpmReliefAt.size > 512) rpmReliefAt.delete(rpmReliefAt.keys().next().value)
            while (rpmLeftFrom.size > 512) rpmLeftFrom.delete(rpmLeftFrom.keys().next().value)
          }
          noteVoluntaryLeave(sessionId, current.provider, reliefNow)
          return { provider: target.provider, model: current.model, ...(current.reasoningEffort === undefined ? {} : { reasoningEffort: current.reasoningEffort }), changed: true, reason: 'rpm' }
        }
      }
    }

    // 1) Inside this key's absolute safety reserve in ANY window: leave BEFORE the refusal. This is
    // the predictive switch: decided in the pre-step of step N, it changes model.current() for
    // step N+1 of the SAME turn (step N itself already captured the old key, which is why the
    // buffer must cover one more step). Any other key with room above its reserve is a valid
    // destination; a comfortable one is preferred by idleView.
    const surplus = surplusOf(current.provider)
    if (surplus !== Number.POSITIVE_INFINITY && surplus <= 0) {
      // Inbox-claim runs synchronously inside the host's claim() and cannot re-poll a target before
      // selecting it. Ask for an extra $2 of surplus there (margin $4 instead of the default $2) so
      // a target whose cached reading is stale is less likely to have fallen inside its reserve by
      // dispatch time. Pre-step (async) uses the normal $2 margin and re-polls the chosen target
      // before committing a reserve/migrate move.
      const reserveTargetMargin = typeof options.reserveTargetMargin === 'number' && Number.isFinite(options.reserveTargetMargin)
        ? Math.max(MIGRATE_TARGET_MARGIN_UNITS, options.reserveTargetMargin)
        : MIGRATE_TARGET_MARGIN_UNITS
      const withRoom = others.filter((entry) => surplusOf(entry.provider) > reserveTargetMargin)
      if (withRoom.length === 0) {
        // No target outside its soft reserve. If THIS key has actually hit zero remaining, the
        // user-approved emergency rule allows a zero-pressure target that still has positive raw
        // room, even inside its $3 reserve. A merely soft-wall current key does NOT qualify.
        if (isHardWalled(held, now)) {
          const emergency = emergencyPick()
          if (emergency !== null) {
            migrateWatch.delete(sessionId)
            return { provider: emergency.provider, model: current.model, ...(current.reasoningEffort === undefined ? {} : { reasoningEffort: current.reasoningEffort }), changed: true, reason: 'wall' }
          }
        }
        // Every key is inside its reserve (or only busy/zero-room in-reserve keys remain): stay.
        migrateWatch.delete(sessionId)
        return stay()
      }
      // Avoid bouncing back to the key we voluntarily left less than 2h ago when another
      // key with room exists; if it is the only option, it is still a legitimate recovery.
      const cooled = withRoom.filter((entry) => !returnCooling(sessionId, entry.provider, now))
      const roomBase = cooled.length > 0 ? cooled : withRoom
      // Prefer keys whose quota probe is healthy; a transient probe failure must not make a
      // perfectly good roomy key lose to another key that is also failing its probe.
      const probed = roomBase.filter((entry) => entry.ok !== false)
      const roomPool = probed.length > 0 ? probed : roomBase
      const comfortable = roomPool.filter((entry) => idleView(entry, now).critical === false)
      const target = mostIdle(comfortable.length > 0 ? comfortable : roomPool)
      migrateWatch.delete(sessionId)
      noteVoluntaryLeave(sessionId, current.provider, now)
      return { provider: target.provider, model: current.model, ...(current.reasoningEffort === undefined ? {} : { reasoningEffort: current.reasoningEffort }), changed: true, reason: 'reserve' }
    }

    // 2) Below the wall there is nothing to fix: moving for a quieter neighbour would throw away
    // this conversation's prompt cache for no safety gain (R-S2 margin, then 3.15.0 "never move
    // below the wall", user 2026-12-15). Concurrency pressure is NOT a reason to move a running
    // conversation either (2026-12-16 field report: after midnight, all keys ~5-30%, a session
    // was still bounced flh -> wjh -> lxy several times because 3.18.0 shed below the wall).
    if (!atWall) {
      migrateWatch.delete(sessionId)
      return stay()
    }

    // 3) Legacy ratio-only rows: above the ratio wall but not inside a unit reserve. Move only to a
    // genuinely COMFORTABLE key (not critical, usable). Measured rows never reach here above their
    // reserve because atWall is now the absolute reserve itself. When every key is at the wall the
    // conversation stays on this key and drains it to the reserve first instead of ping-ponging.
    const comfortable = others.filter((entry) => idleView(entry, now).critical === false)
    if (comfortable.length === 0) {
      migrateWatch.delete(sessionId)
      return stay()
    }
    const target = mostIdle(comfortable)
    migrateWatch.delete(sessionId)
    return { provider: target.provider, model: current.model, ...(current.reasoningEffort === undefined ? {} : { reasoningEffort: current.reasoningEffort }), changed: true, reason: 'migrate' }
  }
  // Outside the healthy-current branch (a fresh allocation, a delegated child, or a current key
  // that is blocked/rate-limited/probe-failed): only move onto a key that is genuinely
  // comfortable. When every key is at the wall (2026-12-21 live incident: wmw/wjh/lxy each had
  // <= $3 left, yet pre-step and the 422 fallback kept hopping wmw -> wjh -> lxy), do not pick
  // the least-bad exhausted key. Existing conversations stay on their key and hit the wall at
  // most once; fresh/delegated agents keep the inherited provider instead of a new walled one.
  // Last-mile fresh/delegated allocation or recovery from an unhealthy current key: keep the
  // normal path untouched unless the pool is actually in last-mile mode.
  if (lastMile) {
    if (fresh || delegated) {
      let target = null
      if (pickEntry !== null && pickLastMileHeadroom !== null && pickLastMileHeadroom > DRAINED_REMAINING_UNITS) target = pickEntry
      if (target === null) target = chooseLastMileTarget(keys, current.provider, allowed, now, false)
      if (target === null) return null
      if (target.provider === current.provider) {
        // Same provider as the inherited default is still a fresh allocation: the caller must
        // record the allocation lease so a burst cannot pile every new conversation onto it.
        return { provider: current.provider, model: current.model, reasoningEffort: current.reasoningEffort, changed: false, reason: 'last-mile' }
      }
      return { provider: target.provider, model: current.model, ...(current.reasoningEffort === undefined ? {} : { reasoningEffort: current.reasoningEffort }), changed: true, reason: 'last-mile' }
    }
    const target = chooseLastMileTarget(keys, current.provider, allowed, now, false)
    if (target !== null) {
      return { provider: target.provider, model: current.model, ...(current.reasoningEffort === undefined ? {} : { reasoningEffort: current.reasoningEffort }), changed: true, reason: 'last-mile' }
    }
    const emergency = emergencyPick()
    if (emergency !== null) {
      return { provider: emergency.provider, model: current.model, ...(current.reasoningEffort === undefined ? {} : { reasoningEffort: current.reasoningEffort }), changed: true, reason: 'wall' }
    }
    return stay()
  }
  if (pick === null) {
    if (fresh || delegated) return null
    return stay()
  }
  if (!pickIsComfortable) {
    if (fresh || delegated) return null
    // Current key is blocked/rate-limited/probe-failed/removed (or hard-walled): after that proven
    // failure an existing conversation may move to a zero-pressure target with positive raw room.
    const emergency = emergencyPick()
    if (emergency !== null) {
      return { provider: emergency.provider, model: current.model, ...(current.reasoningEffort === undefined ? {} : { reasoningEffort: current.reasoningEffort }), changed: true, reason: 'wall' }
    }
    return stay()
  }
  if (pick.provider === current.provider) {
    // Nothing moved, so the record must not borrow pickPoolKey's word for it. pickPoolKey says
    // 'migrate' when the sticky key was not the best candidate; when that candidate happens to BE
    // the current key the pool stayed put, and reporting 'migrate' inflated the migrate counter
    // and made the acceptance evidence read as a migration that never happened (2026-12-15).
    return { provider: current.provider, model: current.model, reasoningEffort: current.reasoningEffort, changed: false, reason: 'sticky' }
  }
  return {
    provider: pick.provider,
    model: current.model,
    ...(current.reasoningEffort === undefined ? {} : { reasoningEffort: current.reasoningEffort }),
    changed: true,
    // DATA-01: a changed move is never caused by sticky affinity. When an established
    // conversation is forced off a key that is no longer usable (blocked, rate-limited,
    // probe-failed, unauthorized or removed), say so instead of borrowing pickPoolKey's
    // 'sticky' (or 'new') label. Fresh allocations and delegated children keep the pick reason.
    reason: (!fresh && !delegated && !healthy) ? 'unhealthy' : pick.reason,
  }
}

/** The retired edge-pool provider id: never a per-key row, never chosen again. */
const PROVIDER = 'ustc-lb'

/**
 * The derivation state lives beside the key store so a restart does not lose the noon boundary
 * sample: the user-scoped 24h budget is not readable through the key API, but it is the same
 * 12h accumulation split at noon.
 */
const deriveFilePath = () => join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dsh-ustc-quota.derive.json')
const sampleFilePath = () => join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dsh-ustc-quota.samples.jsonl')
/** Shared, persistent host-wide log of every key switch (and rate-limit failure), for debugging across sessions. */
const switchLogFilePath = () => join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dsh-ustc-quota.switches.jsonl')
/** Persisted 422 user-budget holds, so a plugin reload or restart keeps the key blocked until reset. */
const userBudgetFilePath = () => join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dsh-ustc-quota.user-budget.json')
function safeLogText(text) {
  return String(text || '')
    .replace(/api_key:\s*[A-Za-z0-9_-]+/gi, 'api_key:[redacted]')
    .slice(0, 260)
}
export const SWITCH_ROTATE_BYTES = 16 * 1024 * 1024
export const SWITCH_ROTATE_KEEP = 8
/** Rotate a JSONL log by size, keeping `.1`..`.keep` generations (oldest pruned first). */
export function rotateLogBySize(file, maxBytes, keep) {
  if (!existsSync(file) || statSync(file).size < maxBytes) return false
  if (keep <= 0) { try { unlinkSync(file) } catch {} return true }
  try { unlinkSync(file + '.' + keep) } catch { /* oldest absent */ }
  for (let i = keep; i >= 2; i -= 1) {
    const from = file + '.' + (i - 1)
    if (existsSync(from)) renameSync(from, file + '.' + i)
  }
  renameSync(file, file + '.1')
  return true
}
/** Append one JSONL line and fsync it so switch/audit evidence survives a crash or restart. */
export function appendJsonLineDurable(file, line) {
  const fd = openSync(file, 'a')
  try {
    writeSync(fd, Buffer.from(line.endsWith('\n') ? line : line + '\n', 'utf8'))
    try { fsyncSync(fd) } catch { /* filesystem may not support fsync */ }
  } finally { closeSync(fd) }
}
export function appendSwitchLog(record) {
  if (process.env.NODE_TEST_CONTEXT) return
  try {
    const file = switchLogFilePath()
    try { rotateLogBySize(file, SWITCH_ROTATE_BYTES, SWITCH_ROTATE_KEEP) } catch { /* rotation is best effort */ }
    appendJsonLineDurable(file, JSON.stringify(record))
  } catch { /* never break a turn for telemetry */ }
}
/** LOG-GAP-01: lightweight affinity audit (load/set/evict) in the same durable log as switches. */
function logStickyAudit(action, detail = {}, at = Date.now()) {
  try {
    appendSwitchLog({
      type: 'sticky', action, logSchema: 2, pluginVersion: PLUGIN_VERSION,
      instanceId: currentInstanceId, at, iso: new Date(at).toISOString(),
      ...detail,
    })
  } catch { /* affinity audit must never break a step */ }
}
let deriveState = null

function loadDeriveState() {
  if (deriveState !== null) return deriveState
  deriveState = {}
  try {
    const parsed = JSON.parse(readFileSync(deriveFilePath(), 'utf8'))
    if (parsed && typeof parsed === 'object' && parsed.keys && typeof parsed.keys === 'object') deriveState = parsed.keys
    if (parsed && typeof parsed === 'object' && typeof parsed.limit24 === 'number') deriveState.__limit24 = parsed.limit24
  } catch { /* absent or corrupt: start empty */ }
  return deriveState
}

let lastDeriveSaveAt = 0
function saveDeriveState(force = false) {
  if (deriveState === null) return
  const now = Date.now()
  if (!force && now - lastDeriveSaveAt < 30000) return
  lastDeriveSaveAt = now
  try {
    const file = deriveFilePath()
    const payload = { version: 1, limit24: typeof deriveState.__limit24 === 'number' ? deriveState.__limit24 : null, keys: deriveState }
    writeFileSync(file + '.tmp', JSON.stringify(payload, null, 2), 'utf8')
    renameSync(file + '.tmp', file)
  } catch { /* advisory only: derivation is an approximation */ }
}

/**
 * One JSON line per snapshot so the derivation can be checked against keys that do expose 24h.
 * Identical readings are skipped (a snapshot is built far more often than the 30s poll). Rows also
 * carry the live pressure snapshot (rpmUsed/rpmLimit, inflight/maxParallel, worst, blocked, rl) so
 * R36 threshold reviews can be done offline even when no switch happened. Kept across 4 rotated
 * files of up to 64 MB each, which is several weeks at the normal poll rate.
 */
export const SAMPLE_ROTATE_BYTES = 64 * 1024 * 1024
export const SAMPLE_ROTATE_KEEP = 3
let lastSampleSig = null
let lastSampleAt = 0
function appendQuotaSample(now, keys) {
  // Unit tests must not write fixture keys into the real quota sample log.
  if (process.env.NODE_TEST_CONTEXT) return
  try {
    const rows = keys.map((key) => {
      const worst = Math.max(0, ...(Array.isArray(key.windows) ? key.windows : []).map((w) => (w && typeof w.ratio === 'number' ? w.ratio : 0)))
      return {
        p: key.provider,
        ok: key.ok !== false,
        error: key.error || null,
        failingMs: typeof key.failingMs === 'number' ? key.failingMs : null,
        scope: key.budgetScope || null,
        blocked: key.blocked === true,
        rl: key.rateLimited === true,
        worst: Math.round(worst * 1000) / 1000,
        rpmUsed: typeof key.rpmUsed === 'number' ? key.rpmUsed : null,
        rpmLimit: key.rpmLimit === undefined ? null : key.rpmLimit,
        inflight: typeof key.inflight === 'number' ? key.inflight : null,
        maxParallel: key.maxParallelRequests === undefined ? null : key.maxParallelRequests,
        w: (Array.isArray(key.windows) ? key.windows : []).map((w) => [w.id, w.used, w.limit, w.state, w.source, w.resetAt]),
      }
    })
    const sig = JSON.stringify(rows)
    if (sig === lastSampleSig && now - lastSampleAt < 1000) return
    lastSampleSig = sig
    lastSampleAt = now
    const file = sampleFilePath()
    try { rotateLogBySize(file, SAMPLE_ROTATE_BYTES, SAMPLE_ROTATE_KEEP) } catch { /* rotation is best effort */ }
    appendFileSync(file, JSON.stringify({ t: now, keys: rows }) + '\n', 'utf8')
  } catch { /* never break a snapshot for a telemetry line */ }
}

/** Load ratio above which a key must hand the conversation to another one. */
export const WALL_RATIO = 0.9

/**
 * How much better (in load ratio) a candidate key must be before a conversation is moved.
 *
 * Without this the pool migrated on fractions of a percent: with every key at 0.911-0.929 it
 * moved one conversation five times in eight minutes and destroyed the prompt cache each time
 * (2026-12-14 field report). Ten points is "clearly quieter", not "noise".
 */
export const MIGRATE_MARGIN = 0.10

/**
 * The same idea as MIGRATE_MARGIN, in units of the budget window rather than percentage points.
 *
 * A point is 0.7 units of a 70-point window and 0.3 of a 30-point one, so a percentage margin
 * means different things on different windows. A move must buy at least this much extra work in
 * the window that is tightest for the current key.
 */
export const MIGRATE_UNITS = 3

/**
 * How long a candidate must stay clearly better before the conversation is moved.
 *
 * A single poll is a snapshot of a moving number; two minutes of agreement is evidence.
 */
export const MIGRATE_STABLE_MS = 120_000

/**
 * Safety reserve per budget window, in that window's own units (US$ on the USTC gateway).
 *
 * 3.32.0 (2026-12-20 field incidents): the reserve used to be a fraction of each limit
 * (3% of 30 = $0.90, 2% of 70 = $1.40, 1% of 100 = $1.00). That compares percentages of
 * windows with different totals, and $0.90 did not survive one busy minute: at 17:22 +0800
 * wmw had $1.09 left in its 3h window (above the $0.90 reserve), four sessions were running on
 * it, and its next steps pushed it to Spend=$30.0287 -> four 422s. A request costs the same
 * dollars whichever window it is charged to, so the buffer is now the same absolute amount in
 * every window: $3.00. It must cover the requests already on the wire when the decision is made
 * plus the one-step delay of a pre-step selection (the host captures a step's selection BEFORE
 * agent/pre-step runs).
 */
export const RESERVE_UNITS = 3.0

/**
 * Absolute reserve per window id. The map exists for clarity and future tuning; every window
 * keeps the same $3 buffer because the cost of the next request does not depend on the window.
 */
export const RESERVE_UNITS_BY_WINDOW = { '3h': RESERVE_UNITS, '12h': RESERVE_UNITS, '24h': RESERVE_UNITS }

/** Extra $2 headroom a proactive reserve migration target must have beyond its $3 reserve.
 * Picking a key with only cents above reserve led to immediate 422s and wasted migrations
 * when concurrent requests settled; if no target clears this bar, stay and let transparent
 * 422 retry use last-resort positive headroom. */
export const MIGRATE_TARGET_MARGIN_UNITS = 2.0

/**
 * 3.33.0 dispatch-time safety reserve. It stays equal to the $3 pre-step reserve: raising the
 * threshold merely starts rerouting earlier and increases prompt-cache churn. A gateway
 * pre-authorisation hold can be larger than $3 (stress observed up to ~$4.50), so a target
 * chosen for a proactive reserve move or a same-step 422 retry must clear BOTH the $3 reserve
 * and the $2 MIGRATE_TARGET_MARGIN_UNITS (i.e. > $5 remaining), not just have positive headroom.
 */
export const DISPATCH_SAFETY_UNITS = RESERVE_UNITS

/** Absolute safety reserve for one window id, in that window's units. */
export function reserveUnitsFor(windowId) {
  return Object.prototype.hasOwnProperty.call(RESERVE_UNITS_BY_WINDOW, windowId)
    ? RESERVE_UNITS_BY_WINDOW[windowId]
    : RESERVE_UNITS
}

/**
 * Legacy ratio reserve, used ONLY when a reading carries no numeric limit/used in units
 * (synthetic probes and unknown windows). Any measured window is judged in absolute units.
 */
export const RESERVE_RATIO = 0.01
export const RESERVE_BY_WINDOW = { '3h': 0.03, '12h': 0.02, '24h': 0.01 }
/**
 * User-defined definition of 'squeezed dry': every key above 99% used, i.e. less than $1 remains.
 * In last-mile mode the old per-key $3 wall / $5 target bar would strand up to $3 on every key.
 */
export const DRAINED_REMAINING_UNITS = 1.0
/** If no usable key has more than $5 remaining in every window, enter pool-level last-mile mode. */
export const LAST_MILE_ENTER_UNITS = 5.0
/** A selected last-mile target is reserved until its stream starts (then live in-flight guards it). */
export const LAST_MILE_LEASE_MS = 10_000
/** In last-mile mode refresh all pool rows on this cadence so settled usage/holds are fresh. */
export const LAST_MILE_REFRESH_MS = 1500
export function reserveRatioFor(windowId) {
  return Object.prototype.hasOwnProperty.call(RESERVE_BY_WINDOW, windowId)
    ? RESERVE_BY_WINDOW[windowId]
    : RESERVE_RATIO
}

/** How close (in units above the reserve) counts as "near the reserve" for an extra fresh poll. */
export const NEAR_RESERVE_UNITS = 1.0

/**
 * Evaluate one quota window in its own units.
 *
 * - settled `used` is what the card shows and what upstream asks us to trust once reservations
 *   settle;
 * - `rawUsed`, when deheldUsage recorded it, includes temporary pre-authorisations for requests
 *   already in flight. It is never used for `blocked`, but for the safety decision we take the
 *   larger of the two: money already reserved by an in-flight request may be gone in the next
 *   second, and the gateway's settled reading can lag a failure by nearly a dollar (17:23:46
 *   sample still said 29.44 spent after the gateway had already answered 422 at 30.0287).
 *
 * Returns null for a window with no usable ratio/used. `measured` is true when limit and used
 * are numeric in units; only then is the absolute reserve applied.
 */
export function windowBudget(window, now = null) {
  if (!window || typeof window !== 'object') return null
  // A window whose resetAt is already in the past, or which upstream marks resetting, is
  // pre-locked/rolling over: its old used figure must not trigger a wall decision. Otherwise
  // a cached pre-reset snapshot made conversations leave just after 00:00/03:00/12:00 even
  // though upstream had already reset the window to zero.
  if (window.state === 'resetting') return null
  if (now !== null && typeof window.resetAt === 'string') {
    const resetMs = Date.parse(window.resetAt)
    if (Number.isFinite(resetMs) && resetMs <= now) return null
  }
  const hasLimit = typeof window.limit === 'number' && Number.isFinite(window.limit) && window.limit > 0
  const reportedRatio = typeof window.ratio === 'number' && Number.isFinite(window.ratio) ? window.ratio : null
  const settledUsed = typeof window.used === 'number' && Number.isFinite(window.used) ? window.used : null
  const rawUsed = typeof window.rawUsed === 'number' && Number.isFinite(window.rawUsed) ? window.rawUsed : null
  if (hasLimit && (settledUsed !== null || reportedRatio !== null)) {
    const used = settledUsed !== null ? settledUsed : reportedRatio * window.limit
    // Pre-authorisations (rawUsed) lock real capacity on the gateway: admission checks
    // settled + active holds + the new request's hold against the limit. Guarding with the
    // larger of settled and reported usage is therefore protective, especially under
    // concurrency. Expired/resetting windows are handled above so a cached pre-reset spike
    // does not masquerade as a live hold.
    const lockedOut = rawUsed !== null && rawUsed >= window.limit - 1e-9
    const guardUsed = rawUsed !== null ? Math.max(used, rawUsed) : used
    const remaining = window.limit - guardUsed
    const reserve = Math.min(reserveUnitsFor(window.id), window.limit / 2)
    const ratio = reportedRatio !== null ? reportedRatio : used / window.limit
    const reportedRemaining = rawUsed !== null ? window.limit - rawUsed : remaining
    const holdNear = rawUsed !== null && (reportedRemaining - reserve) <= NEAR_RESERVE_UNITS
    return { measured: true, ratio, headroom: remaining, remaining, reserve, surplus: remaining - reserve, lockedOut, reportedRemaining, holdNear }
  }
  const ratio = reportedRatio !== null ? reportedRatio : (hasLimit && settledUsed !== null ? settledUsed / window.limit : null)
  if (ratio === null) return null
  const remaining = hasLimit && settledUsed !== null ? window.limit - settledUsed : null
  const surplus = remaining !== null ? remaining - window.limit * reserveRatioFor(window.id) : null
  return { measured: false, ratio, headroom: remaining, remaining, reserve: surplus === null ? null : (remaining - surplus), surplus }
}

/**
 * Whole-key budget health in absolute units when measured, ratio only as the legacy fallback.
 * `atWall`: some window has $RESERVE_UNITS or less left (or, unmeasured, ratio >= WALL_RATIO).
 * `near`: any window is at wall or within NEAR_RESERVE_UNITS above its reserve.
 * `surplus`: smallest remaining-above-reserve across windows, in units (Infinity when unknown).
 */
export function budgetHealth(entry, now = null) {
  const views = []
  for (const window of Array.isArray(entry && entry.windows) ? entry.windows : []) {
    const b = windowBudget(window, now)
    if (b !== null) views.push({ ...b, id: window.id })
  }
  let atWall = false, near = false, surplus = null, headroom = null, worstRatio = 0, measured = false, resetting = false
  for (const window of Array.isArray(entry && entry.windows) ? entry.windows : []) {
    if (!window) continue
    if (window.state === 'resetting') { resetting = true; continue }
    if (now !== null && typeof window.resetAt === 'string') {
      const resetMs = Date.parse(window.resetAt)
      if (Number.isFinite(resetMs) && resetMs <= now) resetting = true
    }
  }
  for (const v of views) {
    if (v.measured) {
      measured = true
      if (v.surplus !== null) {
        if (surplus === null || v.surplus < surplus) surplus = v.surplus
        if (v.surplus <= 0) atWall = true
        if (v.surplus <= NEAR_RESERVE_UNITS) near = true
      }
      if (v.holdNear === true) near = true
    } else if (v.ratio >= WALL_RATIO) {
      atWall = true; near = true
    } else if (v.ratio >= WALL_RATIO - 0.05) {
      near = true
    }
    if (v.headroom !== null && (headroom === null || v.headroom < headroom)) headroom = v.headroom
    if (v.ratio > worstRatio) worstRatio = v.ratio
  }
  return { atWall, near, surplus: surplus === null ? Number.POSITIVE_INFINITY : surplus, headroom, worstRatio, measured, resetting }
}


/** Remaining headroom (min over measured windows, raw holds guarded) if the row is usable and healthy. */
export function lastMileHeadroom(entry, now = Date.now()) {
  if (!entry || typeof entry !== 'object' || !usable(entry)) return null
  const h = budgetHealth(entry, now)
  return h.measured && !h.resetting && h.headroom !== null ? h.headroom : null
}

/** Pool-level last-mile mode: no usable pool key has more than $5 remaining in every window. */
export function poolInLastMile(keys, now = Date.now(), allowed = null) {
  let measuredAny = false
  for (const entry of Array.isArray(keys) ? keys : []) {
    if (!entry || typeof entry.provider !== 'string' || !entry.provider.startsWith('ustc-') || entry.provider === PROVIDER) continue
    if (allowed !== null && allowed !== undefined && !allowed.has(entry.provider)) continue
    if (!usable(entry)) continue
    const h = budgetHealth(entry, now)
    if (!h.measured || h.resetting || h.headroom === null) continue
    measuredAny = true
    if (h.headroom > LAST_MILE_ENTER_UNITS) return false
  }
  return measuredAny
}

/** Whether a row is a free last-mile target: healthy, measured, > $1 left, not in-flight/leased. */
export function isLastMileTarget(entry, now = Date.now()) {
  if (!entry || typeof entry !== 'object' || !usable(entry)) return false
  if (lastMileBusy(entry.provider, now)) return false
  const h = budgetHealth(entry, now)
  return h.measured && !h.resetting && h.headroom !== null && h.headroom > DRAINED_REMAINING_UNITS
}

/** Own pending selection (made by pre-step): allowed while its lease is held, but never while a stream is in flight. */
export function isLastMileOwnTarget(entry, now = Date.now()) {
  if (!entry || typeof entry !== 'object' || !usable(entry)) return false
  if (inFlightOf(entry.provider) > 0) return false
  const h = budgetHealth(entry, now)
  return h.measured && !h.resetting && h.headroom !== null && h.headroom > DRAINED_REMAINING_UNITS
}

/** Deterministic last-mile target: largest remaining headroom first; prefer a free key, optionally fall back to busy. */
export function chooseLastMileTarget(rows, excludeProvider, allowed, now = Date.now(), allowBusy = false) {
  const free = [], busy = []
  for (const entry of Array.isArray(rows) ? rows : []) {
    if (!entry || typeof entry.provider !== 'string' || entry.provider === excludeProvider) continue
    if (!entry.provider.startsWith('ustc-') || entry.provider === PROVIDER) continue
    if (allowed !== null && allowed !== undefined && !allowed.has(entry.provider)) continue
    if (!usable(entry)) continue
    const h = budgetHealth(entry, now)
    if (!h.measured || h.resetting || h.headroom === null || h.headroom <= DRAINED_REMAINING_UNITS) continue
    const item = { entry, headroom: h.headroom }
    if (lastMileBusy(entry.provider, now) || (typeof entry.inflight === 'number' && entry.inflight > 0)) busy.push(item); else free.push(item)
  }
  const pool = free.length > 0 ? free : (allowBusy ? busy : [])
  if (pool.length === 0) return null
  pool.sort((a, b) => b.headroom - a.headroom
    || (inFlightOf(a.entry.provider) - inFlightOf(b.entry.provider))
    || ((a.entry.rpmUsed || 0) - (b.entry.rpmUsed || 0))
    || String(a.entry.provider).localeCompare(String(b.entry.provider)))
  return pool[0].entry
}

/**
 * How long a key must keep failing before the pool stops using it.
 *
 * One timed-out poll says nothing about a key: the USTC gateway occasionally answers slowly,
 * and treating that as death moved healthy conversations onto another key (breaking their
 * prompt cache) and rotated the default. Two minutes rides out a hiccup and still fails over
 * from a key that is really down.
 */
/** True when a key lacks enough headroom to safely dispatch one more request/hold right now. */
export function dispatchUnsafe(entry, now = Date.now()) {
  if (!entry || typeof entry !== 'object') return true
  if (!usable(entry)) return true
  const h = budgetHealth(entry, now)
  if (h.resetting) return true
  if (!h.measured) return true
  return h.headroom === null || h.headroom <= DISPATCH_SAFETY_UNITS
}

/**
 * A cached row's blocked flag can outlive the window that caused it (reset/midnight passed while
 * quota probes were failing). Re-evaluate it against the row's own windows and the active user
 * budget hit before selection, so an outage after reset does not leave every key blocked.
 */
export function reviveBlockedRow(entry, now = Date.now()) {
  if (!entry || entry.blocked !== true) return entry
  const provider = typeof entry.provider === 'string' ? entry.provider : null
  const hit = provider !== null ? userBudgetHitFor(provider, now) : null
  if (hit !== null) return entry
  const stillBlocked = (Array.isArray(entry.windows) ? entry.windows : []).some((w) => {
    if (!w || w.state === 'resetting' || typeof w.ratio !== 'number' || w.ratio < 1) return false
    if (typeof w.resetAt === 'string') {
      const at = Date.parse(w.resetAt)
      if (Number.isFinite(at) && at <= now) return false
    }
    return true
  })
  return stillBlocked ? entry : { ...entry, blocked: false }
}

export const FAILURE_GRACE_MS = 120_000

/**
 * Providers that recently answered 429 (request-rate limit).
 *
 * The card shows token budgets, but the gateway also caps requests per window (observed:
 * "Limit type: requests. Current limit: 20"). A key can sit at 12% of its budget and still be
 * unusable, so the pool has to learn this from a failed turn and steer away from that key.
 */
const rateLimitedUntil = new Map()
// Providers currently held because of a budget 422 (as opposed to a request-rate 429). A budget
// 422 can be caused by a pre-authorisation hold that later falls back after settlement; such a
// hold may be released early once a fresh quota row proves the key is again above its reserve.
const budgetRateLimited = new Map() // provider -> failure wall-clock ms; only a newer successful poll may release it

/**
 * How long without a step counts as "this conversation was not running".
 *
 * This is NOT a cache-retention rule and it does not rebalance by itself: on resume the plugin
 * only re-reads the ONE key the conversation sits on, then keeps it when it still has headroom.
 * The value is the pool cadence, so a conversation that was not running across at least one
 * poll cannot be trusted to have a current reading.
 */
export const RESUME_REFRESH_MS = 30_000

/** Last time each conversation took a step, used for the idle decision above. */
const lastActivityAt = new Map()

/** Record activity for a conversation and report how long it had been idle. */
export function noteActivity(sessionId, now) {
  if (typeof sessionId !== 'string' || sessionId === '') return 0
  const previous = lastActivityAt.get(sessionId)
  lastActivityAt.set(sessionId, now)
  while (lastActivityAt.size > 1024) {
    const oldest = lastActivityAt.keys().next()
    if (oldest.done === true) break
    lastActivityAt.delete(oldest.value)
  }
  return previous === undefined ? 0 : Math.max(0, now - previous)
}

/**
 * What an upstream status code means for the pool (table supplied by the operator 2026-12-08).
 *
 * The decisive question for each code is "is this key's fault, and is it temporary?":
 * a key-blaming temporary code (422 budget, 429 rate) must be taken out of service at once;
 * a server-side code must never cost the key its place.
 */
export const UPSTREAM_CODES = {
  400: { meaning: '请求无效', blame: 'request', temporary: false },
  401: { meaning: 'Key 无效', blame: 'key', temporary: false },
  403: { meaning: 'Key 无权限', blame: 'key', temporary: false },
  404: { meaning: '无可用上游', blame: 'upstream', temporary: true },
  413: { meaning: '请求体过大', blame: 'request', temporary: false },
  422: { meaning: '额度不足', blame: 'key', temporary: true },
  429: { meaning: '限流', blame: 'key', temporary: true },
}

/** Classify an upstream status; anything >=500 is a server error, unknown codes are neutral. */
export function classifyUpstreamStatus(status) {
  const code = Number(status)
  if (!Number.isFinite(code)) return { code: null, meaning: '', blame: 'unknown', temporary: true }
  if (code >= 500) return { code, meaning: '服务器错误', blame: 'upstream', temporary: true }
  const known = UPSTREAM_CODES[code]
  if (known) return { code, ...known }
  return { code, meaning: '', blame: 'unknown', temporary: true }
}

/** The status code carried by a failure message or error object, or null. */
export function upstreamStatusOf(failure) {
  return parseUpstreamStatus(failure)
}

/** How long one key+model channel stays demoted after a channel-specific failure. */
export const CHANNEL_FAILURE_TTL_MS = 60_000

/** Whether a stream failure is a channel/transport failure that another model channel can rescue. */
export function isChannelFallbackError(failure, modelId = '') {
  const text = typeof failure === 'string'
    ? failure
    : String(failure && failure.message ? failure.message : failure || '')
  if (text === '') return false
  const status = upstreamStatusOf(failure)
  if (status === 422 || status === 429) return false
  if (/\bExceededBudget\b|budget_exceeded/i.test(text)) return false
  if (/APIConnectionError|APITimeoutError|TransferEncodingError|Not enough data to satisfy transfer length header|Response payload is not completed|upstream connect error|connection error|connection reset|connection refused|socket hang up|fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|premature close|peer closed connection|incomplete chunked read|\bterminated\b/i.test(text)) return true
  const mentionsModel = (typeof modelId === 'string' && modelId !== '' && text.includes(modelId))
    || /model group\s+['"`]?[^'"`\s]+/i.test(text)
  if (mentionsModel && (status === null || status === 400 || status === 401 || status === 403 || status === 404)) return true
  if (status === 404) return true
  if (status !== null && status >= 500) return true
  return false
}

/** Format every attempted channel's error instead of hiding any behind one selected message. */
/** Whether a channel failure means this model group is unavailable for the key (not a transient blip). */
export function isChannelUnavailableError(failure, modelId = '') {
  const text = typeof failure === 'string'
    ? failure
    : String(failure && failure.message ? failure.message : failure || '');
  if (text === '') return false;
  const status = upstreamStatusOf(failure);
  if (/model group\s+['"`]?[^'"`\s]+['"`]?\s+(?:failed|not found)/i.test(text)) return true;
  const mentionsModel = (typeof modelId === 'string' && modelId !== '' && text.includes(modelId));
  if (status === 401 || status === 403 || status === 404) return mentionsModel;
  return false;
}

export function formatChannelFailures(provider, failures) {
  const lines = [`all model channels failed on ${provider}:`]
  for (const entry of Array.isArray(failures) ? failures : []) {
    const message = String(entry && entry.message !== undefined ? entry.message : '')
      .replace(/api_key:\s*[A-Za-z0-9_-]+/gi, 'api_key:[redacted]')
      .replace(/\s+/g, ' ')
      .trim()
    lines.push(`- ${entry && entry.model ? entry.model : 'unknown'}: ${message}`)
  }
  return lines.join('\n')
}

/** Whether a failure message is a request-rate rejection. */
export function isRateLimitMessage(message) {
  // 429 = rate limit, 422 = budget exhausted: both take the key out of service for a while,
  // even though its other windows may still look idle. Anything else is not the key's fault.
  const status = upstreamStatusOf(message)
  if (status !== null) {
    const info = classifyUpstreamStatus(status)
    return info.blame === 'key' && info.temporary === true
  }
  return /rate limit|ExceededBudget|budget_exceeded/i.test(String(message || ''))
}

/** Reset instant parsed from the gateway text, clamped to a sane window. */
export function parseRateLimitReset(message, now) {
  const m = /Limit resets at:\s*(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})\s*UTC/.exec(String(message || ''))
  if (m !== null) {
    const at = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]))
    if (Number.isFinite(at)) return Math.min(at, now + 15 * 60_000)
  }
  // No reset instant in the text. Hold for two poll cycles only: by then a fresh reading
  // exists and the quota windows take over the decision. Never a fixed multi-minute guess.
  return now + 60_000
}

/**
 * How long to hold a key whose window is spent.
 *
 * A 422 names no reset instant, so the honest answer comes from the quota reading we already
 * hold: the window that is at/over its limit says exactly when it resets. A blind fixed
 * cooldown either wastes a healthy key (window already reset) or retries too early and fails
 * another turn.
 */
export function budgetHoldUntil(entry, now, fallbackMs = 60_000) {
  const windows = Array.isArray(entry && entry.windows) ? entry.windows : []
  let latest = null
  for (const window of windows) {
    if (!window || typeof window !== 'object') continue
    const ratio = typeof window.ratio === 'number' ? window.ratio : null
    const spent = window.blocked === true || (ratio !== null && ratio >= 1)
    if (!spent || typeof window.resetAt !== 'string') continue
    const at = Date.parse(window.resetAt)
    if (!Number.isFinite(at)) continue
    if (latest === null || at > latest) latest = at
  }
  // +2s so the reset has actually taken effect upstream when we retry.
  return latest === null ? now + fallbackMs : Math.max(now + 1_000, latest + 2_000)
}

/**
 * 3.19.0 measured on real samples: the gateway's window usage includes temporary pre-authorisations
 * (reservations) placed while requests are in flight and released when they settle. So the raw
 * number rises and falls inside a window although real consumption only rises (00:00-01:47:
 * 301 upward jumps >= 0.8 units, 152 reversed within 60s, median 1.54, max 4.24). Treating a raw
 * spike as "exhausted" made sessions hop between keys as holds came and went.
 *
 * deheldUsage keeps a short trailing minimum per provider+window (reset-aware): reservations are
 * excluded while settled usage still grows once old samples age out of the window.
 */
export const USAGE_SETTLE_WINDOW_MS = 90_000
const usageTrail = new Map()
export function deheldUsage(providerId, window, now) {
  if (!window || typeof window.used !== 'number') return window
  const key = String(providerId) + '|' + String(window.id)
  let trail = usageTrail.get(key)
  if (!trail || trail.resetAt !== window.resetAt) { trail = { resetAt: window.resetAt, samples: [] }; usageTrail.set(key, trail) }
  trail.samples.push({ t: now, used: window.used })
  const cutoff = now - USAGE_SETTLE_WINDOW_MS
  while (trail.samples.length > 1 && trail.samples[0].t < cutoff) trail.samples.shift()
  let settled = trail.samples[0].used
  for (const sample of trail.samples) if (sample.used < settled) settled = sample.used
  if (settled === window.used) return window
  const limit = window.limit
  const ratio = typeof limit === 'number' && limit > 0 ? settled / limit : window.ratio
  return { ...window, used: settled, rawUsed: window.used, ratio }
}
/** Test helper: forget the trailing usage samples (e.g. between simulated providers). */
export function forgetUsageTrail() { usageTrail.clear() }

/**
 * A 422 names the window that refused ("Key over 3h budget", "Budget has been exceeded! ...
 * Max budget: 100.0" = the 24h key budget) or a user-level budget. The snapshot the handler holds
 * can be one poll old (ratio still < 1) -- budgetHoldUntil(entry) would then fall back to a
 * meaningless 60s hold and the key looked usable again while it was really spent. Prefer the
 * reset time of the window the message names; only then fall back to the old inference.
 */
function budgetWindowIdFromMessage(text) {
  const named = /(?:Key\s+)?over\s+(3h|12h|24h)\s+budget/i.exec(text) || /\b(3h|12h|24h)\b[^.]{0,24}budget/i.exec(text)
  if (named) return named[1]
  if (/ExceededBudget:\s*User=|User=\S+\s+over budget/i.test(text)) return '24h'
  if (/Budget has been exceeded|Max budget/i.test(text)) return '24h'
  return null
}

export const RESET_LAG_GRACE_MS = 30 * 60_000
/**
 * Detect the reset-buffer case: the gateway rejects with the OLD bucket's Spend > Limit while the
 * local quota row already shows the new bucket (state resetting, resetAt passed, or a freshly
 * reset window with near-zero local usage). A real exhausted window does NOT match: local used is
 * already at/over the limit. Returns the window id ('3h'/'12h'/'24h') or null.
 */
export function resetBufferWindowIdForMessage(entry, message, now = Date.now()) {
  const text = String(message || '')
  const id = budgetWindowIdFromMessage(text)
  if (id === null || !entry || !Array.isArray(entry.windows)) return null
  const window = entry.windows.find((w) => w && w.id === id)
  if (!window) return null
  if (window.state === 'resetting') return id
  const resetMs = typeof window.resetAt === 'string' ? Date.parse(window.resetAt) : NaN
  if (Number.isFinite(resetMs) && resetMs <= now) return id
  const spent = /Spend=\$?([0-9.]+)\s*,\s*(?:Limit|Budget)=\$?([0-9.]+)/i.exec(text)
  if (!spent) return null
  const spend = Number(spent[1]); const limit = Number(spent[2])
  if (!(Number.isFinite(spend) && Number.isFinite(limit) && spend > limit + 1e-9)) return null
  const localLimit = typeof window.limit === 'number' && Number.isFinite(window.limit) && window.limit > 0 ? window.limit : limit
  const localUsed = typeof window.used === 'number' && Number.isFinite(window.used) ? window.used : null
  if (localUsed !== null && localUsed >= localLimit - 1e-6) return null
  if (Number.isFinite(resetMs)) {
    const durationMs = id === '3h' ? 3 * 3600_000 : id === '12h' ? 12 * 3600_000 : 24 * 3600_000
    const startMs = resetMs - durationMs
    if (now >= startMs && now - startMs <= RESET_LAG_GRACE_MS) return id
  }
  return null
}

export function budgetHoldUntilForMessage(entry, message, now, fallbackMs = 60_000) {
  const text = String(message || '')
  let id = budgetWindowIdFromMessage(text)
  if (id && entry && Array.isArray(entry.windows)) {
    const window = entry.windows.find((w) => w && w.id === id && typeof w.resetAt === 'string')
    if (window) {
      const at = Date.parse(window.resetAt)
      // A resetAt already at/past now means the gateway is still refusing a window our snapshot
      // has marked resetting/expired (reset lag; observed 2026-12-21 18:00:01 wjh: 3h resetAt was
      // 18:00:00 but upstream still answered 'over 3h budget' until ~18:07). Returning at+2s
      // here produced a 1-second hold, so the key looked healthy again and the next scheduled
      // turn hit the same stale window. Hold for fallbackMs instead; a fresh non-resetting poll
      // can still clear it early via clearRecoveredBudgetHold.
      if (Number.isFinite(at) && at > now) return Math.max(now + 1_000, at + 2_000)
      if (Number.isFinite(at)) return now + fallbackMs
    }
  }
  return budgetHoldUntil(entry, now, fallbackMs)
}

/** Remember a rate limit for one provider (never shortens an existing window). */
/** Durable record of observed 422/429 events, so a natural one is provable later. */
const rateLimitEvents = []

export function noteRateLimit(providerId, message, now, explicitUntil = null) {
  if (typeof providerId !== 'string' || providerId === '') return
  if (!isRateLimitMessage(message)) return
  // S3 evidence: keep a small ring of every observed rate-limit rejection (provider, status, when,
  // how long). A real 422 only happens when a key is actually spent, so without this the event
  // leaves no trace after the cooldown expires.
  if (rateLimitEvents.length >= 50) rateLimitEvents.shift()
  rateLimitEvents.push({ provider: providerId, status: upstreamStatusOf(message), at: now, until: Number.isFinite(explicitUntil) ? explicitUntil : null })
  const until = Number.isFinite(explicitUntil) ? explicitUntil : parseRateLimitReset(message, now)
  const current = rateLimitedUntil.get(providerId) ?? 0
  if (until > current) rateLimitedUntil.set(providerId, until)
  const text = String(message || '')
  const status = upstreamStatusOf(message)
  if (status === 422 || /ExceededBudget|budget_exceeded|Budget has been exceeded|over budget/i.test(text)) {
    budgetRateLimited.set(providerId, Math.max(budgetRateLimited.get(providerId) || 0, now))
  }
}

/**
 * A budget 422 from the gateway may be a temporary pre-lock: current_spend includes in-flight
 * pre-authorisations and falls back when they settle. If the latest quota row shows the key is
 * not blocked and still has positive headroom outside its reserve, drop the in-memory hold so the
 * next step can use that recovered capacity instead of waiting hours for a window reset.
 */
export function clearRecoveredBudgetHold(entry, now = Date.now(), floorUnits = null) {
  if (!entry || typeof entry.provider !== 'string' || !budgetRateLimited.has(entry.provider)) return false
  if (entry.ok === false || entry.blocked === true) return false
  const heldAt = budgetRateLimited.get(entry.provider)
  const fetchedAt = typeof entry.fetchedAt === 'string' ? Date.parse(entry.fetchedAt) : NaN
  // The row that existed BEFORE the 422 cannot prove recovery: require a poll completed after it.
  if (!Number.isFinite(fetchedAt) || fetchedAt <= heldAt) return false
  const candidate = entry.rateLimited === true ? { ...entry, rateLimited: false } : entry
  const health = budgetHealth(candidate, now)
  // A row with any window still resetting cannot prove recovery: on 2026-12-21 18:00:07 wjh's
  // 3h window was resetting/null while 12h/24h looked fine, and health.headroom>0 let a 1-second
  // budget hold be cleared even though upstream kept refusing the stale 3h window for minutes.
  // Wait for a genuinely fresh (non-resetting) poll before releasing a 422 budget hold.
  if (typeof floorUnits === 'number' && Number.isFinite(floorUnits)) {
    // Last-mile: a pre-lock 422 on a key that still has > $1 settled room is not a spent wall.
    // Wait for a genuinely fresh poll and require more than the drained floor.
    if (!health.measured || health.resetting || health.headroom === null || health.headroom <= floorUnits) return false
  } else if (!health.measured || health.resetting || health.atWall || health.headroom === null || health.headroom <= 0) return false
  rateLimitedUntil.delete(entry.provider)
  budgetRateLimited.delete(entry.provider)
  return true
}

/**
 * Observed "ExceededBudget: User=<id> over budget. Spend=100.0, Budget=100.0": the user-scoped 24h
 * budget is spent even though our derived 24h estimate may still be below the limit. Remember the
 * platform's own numbers until the derived window resets (next local midnight) so the snapshot
 * shows 100/100 blocked and selection avoids the key.
 */
const userBudgetHits = new Map()
let userBudgetHitsLoadedFrom = null
function ensureUserBudgetHitsLoaded(now = Date.now()) {
  const file = userBudgetFilePath()
  if (userBudgetHitsLoadedFrom === file) return
  userBudgetHitsLoadedFrom = file
  userBudgetHits.clear()
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const hits = parsed && typeof parsed === 'object' && parsed.hits && typeof parsed.hits === 'object' ? parsed.hits : null
    if (hits !== null) {
      for (const [providerId, hit] of Object.entries(hits)) {
        if (typeof providerId !== 'string' || providerId === '' || !hit || typeof hit !== 'object') continue
        if (typeof hit.until !== 'number' || !Number.isFinite(hit.until) || hit.until <= now) continue
        const spend = typeof hit.spend === 'number' && Number.isFinite(hit.spend) ? hit.spend : null
        const budget = typeof hit.budget === 'number' && Number.isFinite(hit.budget) ? hit.budget : null
        const at = typeof hit.at === 'number' && Number.isFinite(hit.at) ? hit.at : null
        userBudgetHits.set(providerId, { until: hit.until, spend, budget, at })
      }
    }
  } catch { /* absent or corrupt: start empty */ }
}
function persistUserBudgetHits() {
  try {
    const file = userBudgetFilePath()
    const payload = JSON.stringify({ version: 1, hits: Object.fromEntries(userBudgetHits) }, null, 2)
    writeFileSync(file + '.tmp', payload, 'utf8')
    renameSync(file + '.tmp', file)
  } catch { /* the 422 response still blocks this process; persistence is best effort */ }
}
/** Test helper: simulate a plugin reload or restart by dropping the in-memory holds. */
export function forgetUserBudgetMemory() {
  userBudgetHits.clear()
  userBudgetHitsLoadedFrom = null
}
/** Active platform-proven user-budget hold for a provider; loads persisted holds on first use. */
export function userBudgetHitFor(providerId, now = Date.now()) {
  ensureUserBudgetHitsLoaded(now)
  const hit = userBudgetHits.get(providerId)
  if (!hit) return null
  if (now >= hit.until) {
    userBudgetHits.delete(providerId)
    persistUserBudgetHits()
    return null
  }
  return hit
}
export function noteUserBudgetHit(providerId, errorText, entry, now) {
  if (typeof providerId !== 'string' || providerId === '') return
  const text = String(errorText || '')
  if (!/ExceededBudget:\s*User=/.test(text) || !/over budget/i.test(text)) return
  ensureUserBudgetHitsLoaded(now)
  const m = /Spend=([0-9]+(?:\.[0-9]+)?),\s*Budget=([0-9]+(?:\.[0-9]+)?)/.exec(text)
  const spend = m ? Number(m[1]) : null
  const budget = m ? Number(m[2]) : null
  const w24 = entry && Array.isArray(entry.windows) ? entry.windows.find((w) => w && w.id === '24h') : null
  let until = null
  if (w24 && typeof w24.resetAt === 'string') {
    const at = Date.parse(w24.resetAt)
    if (Number.isFinite(at) && at > now) until = at + 2_000
  }
  if (until === null) {
    try {
      const d = new Date(now)
      until = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 2).getTime()
    } catch { until = now + 3_600_000 }
  }
  userBudgetHits.set(providerId, { until, spend, budget, at: now })
  persistUserBudgetHits()
  appendSwitchLog({
    type: 'user-budget-hit', at: now, iso: new Date(now).toISOString(), provider: providerId,
    spend, budget, until, message: safeLogText(text),
  })
}

function logRateLimitFailure(providerId, sessionId, errorText, now) {
  const ms = typeof providerId === 'string' ? rateLimitedFor(providerId, now) : 0
  const status = upstreamStatusOf(errorText)
  appendSwitchLog({
    type: 'rate-limit', at: now, iso: new Date(now).toISOString(), provider: providerId || null,
    sessionId: typeof sessionId === 'string' ? sessionId : null, status,
    until: ms > 0 ? now + ms : null, message: safeLogText(errorText),
  })
}

/** Audit events emitted when an upstream terminal signal is normalized for DSH. */
function logSignalNormalize(decision, provider, sessionId, options) {
  try {
    const at = Date.now();
    appendSwitchLog({
      type: 'signal-normalize', logSchema: 2, pluginVersion: PLUGIN_VERSION, instanceId: currentInstanceId,
      at, iso: new Date(at).toISOString(),
      provider: typeof provider === 'string' ? provider : null,
      sessionId: typeof sessionId === 'string' ? sessionId : null,
      turn: typeof sessionId === 'string' ? (sessionTurn.get(sessionId) ?? null) : null,
      purpose: options && typeof options.purpose === 'string' ? options.purpose : null,
      ...decision,
      message: safeLogText(decision && decision.message ? decision.message : '').slice(0, 260),
    });
  } catch { /* normalization audit must never break a stream */ }
}

/** Remaining cooldown for a provider, in ms (0 when it is not limited). */
export function rateLimitedFor(providerId, now) {
  const until = rateLimitedUntil.get(providerId)
  if (until === undefined) return 0
  if (now >= until) { rateLimitedUntil.delete(providerId); budgetRateLimited.delete(providerId); return 0 }
  return until - now
}

/** When each provider started failing, so a grace period can be measured. */
const firstFailureAt = new Map()

/** How long this provider has been failing, in milliseconds (0 when it is healthy). */
export function failingFor(providerId, now) {
  const since = firstFailureAt.get(providerId)
  return since === undefined ? 0 : Math.max(0, now - since)
}

/**
 * Whether the pool may move the agent default.
 *
 * Below the wall the default belongs to the user: it is whatever they last selected, and new
 * conversations inherit it. Rewriting it to chase load would break that, so only two safety
 * cases qualify -- the key reached the wall, or it can no longer serve at all.
 */
export function mustRotateDefault(currentEntry, vanished) {
  if (vanished === true) return true
  // No default at all (first run): the pool has to seed one, or new conversations have none.
  if (currentEntry === undefined || currentEntry === null) return true
  // 3.32.0: absolute reserve when the row has units; ratio is only the legacy fallback.
  if (budgetHealth(currentEntry, Date.now()).atWall) return true
  return !usable(currentEntry)
}

/** Whether a row may still be used: a fresh failure is tolerated, a persisted one is not. */
export function usable(entry) {
  if (!entry || typeof entry !== 'object') return false
  if (entry.blocked === true || entry.enabled === false) return false
  // A key the gateway is rejecting for request rate cannot serve, however empty its budget.
  if (entry.rateLimited === true) return false
  if (entry.ok !== false) return true
  // A failed quota PROBE is not a failed key. Network blips, gateway 5xx/timeouts and even a
  // short 429 on /key/info only mean the quota number is stale; kicking every conversation off
  // the key because of that destroys prompt caches (25-day stress: 861 healthy-source moves).
  // Only credential/auth failures are treated as fatal immediately; unknown error codes keep
  // the old grace-period behaviour for compatibility.
  const code = typeof entry.error === 'string' ? entry.error : ''
  // DATA-01: "no-credentials-service" means the host credentials service is not ready yet
  // (observed for ~6ms..30s right after plugin-apply), not that the key is invalid. Give it the
  // same short failure grace as a timed-out probe instead of declaring every key dead and moving
  // healthy conversations away from their prompt cache. Genuine missing/unresolved keys below
  // stay fatal immediately.
  if (code === 'no-key:no-credentials-service') return (entry.failingMs || 0) < FAILURE_GRACE_MS
  if (code === 'unauthorized' || code.startsWith('no-key') || code.startsWith('no-credentials')) return false
  if (code === 'timeout' || code === 'network' || code === 'server-error' || code === 'rate-limited'
    || code === 'invalid-response' || code === 'key-resolve-timeout' || code === 'http-error') return true
  return (entry.failingMs || 0) < FAILURE_GRACE_MS
}

/**
 * LLM streams currently being consumed, per provider. Quota numbers only move on the poll and
 * lag upstream, so within a burst (many new conversations, or one conversation spawning many
 * subagents) they all read the same snapshot. In-flight streams are the signal that changes
 * inside the burst itself, and the only one that lets fresh allocations spread out.
 */
const inFlightStreams = new Map()
const streamStarts = new Map()
let currentInstanceId = randomUUID()
const sessionTurn = new Map()
const LOG_INSTANCE_STATE_KEY = Symbol.for('dsh-ustc-quota.log-instance.v1')
function snapshotInFlightStreams() {
  const out = {}
  for (const [provider, count] of inFlightStreams.entries()) {
    if (typeof count === 'number' && count > 0) out[provider] = count
  }
  return out
}
function previousInstanceFromLog() {
  try {
    const text = readFileSync(switchLogFilePath(), 'utf8')
    const lines = text.split(/\r?\n/)
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim()
      if (!line) continue
      try {
        const record = JSON.parse(line)
        if (record && typeof record.instanceId === 'string' && record.instanceId) return record.instanceId
      } catch { /* skip a torn or unrelated line */ }
    }
  } catch { /* no prior log yet */ }
  return null
}
function previousLogInstanceState() {
  let state = null
  try { state = globalThis[LOG_INSTANCE_STATE_KEY] || null } catch { /* unavailable global */ }
  if (state && typeof state === 'object' && typeof state.instanceId === 'string') {
    let closedInflight = null
    if (typeof state.snapshotInflight === 'function') {
      try {
        const snapshot = state.snapshotInflight()
        if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)) closedInflight = snapshot
      } catch { /* unknown prior counts */ }
    }
    return { previousInstanceId: state.instanceId, closedInflight }
  }
  // Same-process module state is unavailable (for example after a full host restart or an
  // upgrade from a build that did not publish the registry). The log still names the last
  // instance, but its open-stream counts are genuinely unknown: say null, never a fake {}.
  return { previousInstanceId: previousInstanceFromLog(), closedInflight: null }
}
/** Start a new logged plugin instance: synthesize a stream/reset closing any previous instance's open streams and log the epoch. */
export function beginLogInstance(reason = 'plugin-apply') {
  const { previousInstanceId, closedInflight } = previousLogInstanceState()
  inFlightStreams.clear(); streamStarts.clear(); sessionTurn.clear()
  lastMileGate = null; lastMileGateQueue.length = 0; lastMileLeases.clear()
  currentInstanceId = randomUUID()
  try {
    const state = { instanceId: currentInstanceId, snapshotInflight: snapshotInFlightStreams }
    Object.defineProperty(globalThis, LOG_INSTANCE_STATE_KEY, { value: state, writable: true, configurable: true, enumerable: false })
  } catch { /* logging epoch still works without the shared registry */ }
  const at = Date.now()
  try {
    appendSwitchLog({
      type: 'stream', phase: 'reset', at, iso: new Date(at).toISOString(), logSchema: 2,
      pluginVersion: PLUGIN_VERSION, instanceId: currentInstanceId, previousInstanceId, reason,
      closedInflight, sessionId: null, provider: null, inflight: null, gate: null,
    })
  } catch { /* logging must never break activation */ }
  return currentInstanceId
}
const roundLog = (v) => typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 10000) / 10000 : null
/** Per-key decision-time evidence embedded in every switch record (schema 2, 2026-12-25). */
export function switchLogKeyEvidence(key, at = Date.now()) {
  if (!key || typeof key !== 'object' || typeof key.provider !== 'string') return null
  const worst = Math.max(0, ...(Array.isArray(key.windows) ? key.windows : []).map((w) => (w && typeof w.ratio === 'number' ? w.ratio : 0)))
  const health = budgetHealth(key, at)
  const lease = lastMileLeases.get(key.provider)
  return {
    p: key.provider.replace(/^ustc-/, ''), provider: key.provider,
    ok: key.ok !== false, blocked: key.blocked === true, rl: key.rateLimited === true, stale: key.stale === true,
    enabled: key.enabled !== false,
    error: key.error || null, fetchedAt: key.fetchedAt || null, scope: key.budgetScope || null,
    worst: Math.round(worst * 1000) / 1000, worstRatio: roundLog(health.worstRatio),
    headroom: roundLog(health.headroom), surplus: roundLog(Number.isFinite(health.surplus) ? health.surplus : null),
    atWall: health.atWall === true, near: health.near === true, measured: health.measured === true, resetting: health.resetting === true,
    rpmUsed: requestsLastMinute(key.provider, at), rpmLimit: key.rpmLimit === undefined ? null : key.rpmLimit,
    inflight: inFlightOf(key.provider), maxParallel: key.maxParallelRequests === undefined ? null : key.maxParallelRequests,
    busy: lastMileBusy(key.provider, at),
    lease: lease && lease.until > at ? { owner: lease.owner === undefined ? null : lease.owner, until: lease.until } : null,
    windows: (Array.isArray(key.windows) ? key.windows : []).map((w) => ({
      id: w.id, used: roundLog(w.used), limit: w.limit, ratio: roundLog(w.ratio), state: w.state, source: w.source || null,
      resetAt: w.resetAt || null, rawUsed: roundLog(w.rawUsed),
    })),
  }
}
function streamGateEvidence() {
  if (lastMileGate === null) return null
  return { owner: lastMileGate.owner === undefined ? null : lastMileGate.owner, provider: lastMileGate.provider || null, streaming: lastMileGate.streaming === true, streamCount: lastMileGate.streamCount || 0, until: lastMileGate.until || null, generation: lastMileGate.generation || null }
}
function logStreamLifecycle(phase, provider, owner, durationMs = null, gateOwned = undefined) {
  if (!provider.startsWith('ustc-')) return
  try {
    const at = Date.now()
    appendSwitchLog({
      type: 'stream', phase, at, iso: new Date(at).toISOString(), logSchema: 2,
      pluginVersion: PLUGIN_VERSION, instanceId: currentInstanceId,
      provider, sessionId: owner === null ? null : owner, inflight: inFlightOf(provider), gate: streamGateEvidence(),
      turn: owner === null ? null : (sessionTurn.get(owner) ?? null),
      ...(durationMs === null ? {} : { durationMs }),
      ...(gateOwned === undefined ? {} : { gateOwned }),
    })
  } catch { /* telemetry must never break a stream */ }
}
function noteStreamStart(provider, owner = null) {
  if (typeof provider !== 'string' || provider === '') return
  lastMileLeases.delete(provider)
  inFlightStreams.set(provider, (inFlightStreams.get(provider) || 0) + 1)
  // A live stream owns the last-mile gate for its full duration, regardless of wall-clock time.
  const ownsGate = lastMileGate !== null && owner !== null && lastMileGate.owner === owner
  if (ownsGate) {
    lastMileGate.streaming = true
    lastMileGate.streamCount = (lastMileGate.streamCount || 0) + 1
    lastMileGate.provider = provider
  }
  const sk = String(owner === null ? '' : owner) + '|' + provider
  const stack = streamStarts.get(sk) || []
  stack.push(Date.now()); streamStarts.set(sk, stack)
  // LM-01 audit: record whether this stream started while owning the pool-wide gate. In normal
  // mode gate is null so this is false; in last-mile it must be true for every started stream.
  logStreamLifecycle('start', provider, owner, null, ownsGate)
}
function noteStreamEnd(provider, owner = null) {
  if (typeof provider !== 'string' || provider === '') return
  const remaining = (inFlightStreams.get(provider) || 0) - 1
  if (remaining > 0) inFlightStreams.set(provider, remaining)
  else inFlightStreams.delete(provider)
  // Release the pool-wide last-mile gate only when the owning conversation's last stream ends.
  // An overlapping stream from another owner must never release someone else's gate.
  if (lastMileGate !== null) {
    if (owner !== null && lastMileGate.owner === owner) {
      lastMileGate.streamCount = Math.max(0, (lastMileGate.streamCount || 0) - 1)
      if (lastMileGate.streamCount <= 0) lastMileGate = null
    } else if (owner === null && lastMileGate.owner === null) {
      lastMileGate = null
    }
  }
  const sk = String(owner === null ? '' : owner) + '|' + provider
  const stack = streamStarts.get(sk) || []
  const startedAt = stack.pop()
  if (stack.length === 0) streamStarts.delete(sk); else streamStarts.set(sk, stack)
  logStreamLifecycle('end', provider, owner, typeof startedAt === 'number' ? Math.max(0, Date.now() - startedAt) : null)
}
/** In-flight LLM streams for one provider (0 when idle). */
export function inFlightOf(provider) {
  return inFlightStreams.get(provider) || 0
}

/**
 * Work just assigned to a key whose stream has not started yet. Without this a burst of fresh
 * allocations all read in-flight = 0 and choose the same key; the assignment marks that key as
 * busy for a short hold so the next allocation in the same burst moves on to the next key.
 */
const recentAllocations = new Map()
/** How long an assignment counts as live load. */
export const ALLOCATION_HOLD_MS = 20_000
export const lastMileLeases = new Map()
function lastMileBusy(provider, now = Date.now(), owner = null) {
  if (typeof provider !== 'string') return true
  if (inFlightOf(provider) > 0) return true
  const lease = lastMileLeases.get(provider)
  if (lease === undefined) return false
  if (lease.until <= now) { lastMileLeases.delete(provider); return false }
  if (owner !== null && lease.owner === owner) return false
  return true
}
function noteLastMileLease(provider, owner = null) {
  if (typeof provider === 'string' && provider !== '') lastMileLeases.set(provider, { until: Date.now() + LAST_MILE_LEASE_MS, owner })
}
function releaseLastMileLease(provider, owner = null) {
  const lease = lastMileLeases.get(provider)
  if (lease && (owner === null || lease.owner === owner)) lastMileLeases.delete(provider)
}
function noteAllocation(provider, owner = null) {
  if (typeof provider !== 'string' || provider === '') return
  const now = Date.now()
  const list = (recentAllocations.get(provider) || []).filter((t) => now - t < ALLOCATION_HOLD_MS)
  list.push(now)
  recentAllocations.set(provider, list)
  noteLastMileLease(provider, owner)
}
function recentAllocationsOf(provider) {
  if (typeof provider !== 'string') return 0
  const now = Date.now()
  const list = (recentAllocations.get(provider) || []).filter((t) => now - t < ALLOCATION_HOLD_MS)
  if (list.length === 0) recentAllocations.delete(provider)
  else recentAllocations.set(provider, list)
  return list.length
}

/** Rolling 60s window of LLM request starts per provider (the platform's rpm_limit is a requests rate). */
export const REQUEST_WINDOW_MS = 60_000
const requestStarts = new Map()
function noteRequestStart(provider, now = Date.now()) {
  if (typeof provider !== 'string' || provider === '') return
  const cutoff = now - REQUEST_WINDOW_MS
  const list = (requestStarts.get(provider) || []).filter((t) => t > cutoff)
  list.push(now)
  requestStarts.set(provider, list)
}
/** Requests sent through this host for one provider during the last 60s. */
export function requestsLastMinute(provider, now = Date.now()) {
  if (typeof provider !== 'string') return 0
  const list = requestStarts.get(provider)
  if (!Array.isArray(list)) return 0
  const cutoff = now - REQUEST_WINDOW_MS
  const kept = list.filter((t) => t > cutoff)
  if (kept.length === 0) requestStarts.delete(provider)
  else requestStarts.set(provider, kept)
  return kept.length
}
/** Test helper: clear the rolling request counter. */
export function forgetRequestStarts() { requestStarts.clear() }

/**
 * Platform-aligned pressure of one key: the worse of
 *   - requests in the last 60s / rpm_limit      (what the 429 "Limit type: requests, Current limit: 20" is)
 *   - active streams / max_parallel_requests    (the platform's parallel-request cap)
 * Returns null when the platform limits are unknown (older rows, tests); callers then keep their old heuristic.
 */
export function requestPressureOf(entry, now = Date.now()) {
  if (!entry || typeof entry !== 'object') return null
  const parts = []
  const rpmLimit = typeof entry.rpmLimit === 'number' && entry.rpmLimit > 0 ? entry.rpmLimit : null
  const rpmUsed = typeof entry.rpmUsed === 'number' ? entry.rpmUsed : (typeof entry.provider === 'string' ? requestsLastMinute(entry.provider, now) : null)
  if (rpmLimit !== null && rpmUsed !== null) parts.push(rpmUsed / rpmLimit)
  const maxParallel = typeof entry.maxParallelRequests === 'number' && entry.maxParallelRequests > 0 ? entry.maxParallelRequests : null
  const inflight = typeof entry.inflight === 'number' ? entry.inflight : (typeof entry.provider === 'string' ? inFlightOf(entry.provider) : null)
  if (maxParallel !== null && inflight !== null) parts.push(inflight / maxParallel)
  return parts.length > 0 ? Math.max(...parts) : null
}

const WINDOW_LENGTH_MS = { '3h': 3 * 3600_000, '12h': 12 * 3600_000, '24h': 24 * 3600_000 }

/** What one window says about its key's pressure (units and ratios, never raw fractions across sizes). */
function windowsForIdle(entry, now) {
  const views = []
  for (const window of Array.isArray(entry && entry.windows) ? entry.windows : []) {
    if (!window) continue
    const budget = windowBudget(window, now)
    if (budget === null) continue
    const length = WINDOW_LENGTH_MS[window.id]
    let projected = null
    if (budget.measured && typeof window.resetAt === 'string' && typeof length === 'number') {
      const resetAt = Date.parse(window.resetAt)
      if (Number.isFinite(resetAt)) {
        // Fraction of the window already spent; clamp so a just-reset window does not divide by ~0.
        const elapsed = Math.min(1, Math.max(0.02, 1 - (resetAt - now) / length))
        projected = budget.ratio / elapsed
      }
    }
    views.push({
      id: window.id,
      ratio: budget.ratio === null ? 0 : budget.ratio,
      headroom: budget.headroom,
      surplus: budget.surplus,
      measured: budget.measured,
      projected,
    })
  }
  return views
}

/**
 * Layered idleness of one key for fresh allocations and voluntary migrations.
 *  0 quota wall     - at the wall or inside any window's reserve -> not a comfortable target
 *  1 high request pressure (>=50% of RPM/parallel limit) is avoided before comparing capacity;
 *                     between two high-pressure keys lower pressure wins. When both targets are
 *                     comfortable (<50%), a 1-3 request/min difference is transient noise and must
 *                     not beat $15+ of absolute headroom (2026-12-26 daily audit NONBLOCK-01)
 *  2 concurrency    - live requests: streams in flight + assignments still inside their hold
 *  3 absolute headroom - units left in the tightest window (30/70/100 are not comparable in %)
 *  4 small rpm difference / quota pressure - lower pressure then lower worst used/limit ratio
 *  5 time pressure  - worst projected ratio at current pace (a soon-resetting window has less pressure)
 */
export function idleView(entry, now = Date.now()) {
  const views = windowsForIdle(entry, now)
  let worstRatio = 0
  let headroom = null
  let surplus = null
  let projected = null
  let atWall = false
  for (const view of views) {
    worstRatio = Math.max(worstRatio, view.ratio)
    if (view.headroom !== null && (headroom === null || view.headroom < headroom)) headroom = view.headroom
    if (view.surplus !== null && (surplus === null || view.surplus < surplus)) surplus = view.surplus
    if (view.projected !== null && (projected === null || view.projected > projected)) projected = view.projected
    // 3.32.0: a measured window is at the wall when its absolute headroom is inside the $3
    // reserve, not when its percentage crosses 90%. A ratio is only a fallback for readings
    // that carry no numeric limit/used in units.
    if (view.measured ? (view.surplus !== null && view.surplus <= 0) : view.ratio >= WALL_RATIO) atWall = true
  }
  // A key with a window mid-rollover has unknown quota for a few seconds. It is not a
  // comfortable target for a fresh allocation or a migration until fresh numbers arrive.
  const resetting = (Array.isArray(entry && entry.windows) ? entry.windows : [])
    .some((window) => window && (window.state === 'resetting'
      || (typeof window.resetAt === 'string' && Number.isFinite(Date.parse(window.resetAt)) && Date.parse(window.resetAt) <= now)))
  const probeDown = !!(entry && entry.ok === false)
  const inFlight = inFlightOf(entry && entry.provider)
  const recent = recentAllocationsOf(entry && entry.provider)
  const pressure = requestPressureOf(entry, now)
  return {
    provider: entry && entry.provider,
    resetting,
    probeDown,
    pressure,
    inFlight,
    critical: !!(entry && entry.blocked === true) || resetting || probeDown || atWall
      || (pressure !== null && pressure >= RPM_CRITICAL_PRESSURE),
    load: inFlight + recent,
    inFlight,
    recent,
    headroom,
    surplus,
    worstRatio,
    atWall,
    projected: projected === null ? 0 : projected,
  }
}

/** True when idleView `a` is more idle than `b` (the layered order above). */
export function isMoreIdle(a, b) {
  if (a.critical !== b.critical) return !a.critical
  const ap = typeof a.pressure === 'number' ? a.pressure : 0
  const bp = typeof b.pressure === 'number' ? b.pressure : 0
  // Above the cool-target bar (RPM_RELIEF_TARGET_MAX = 0.5), pressure still outranks capacity:
  // keep avoiding request-rate/parallel-limit risk. Below it, small rpm differences (0 vs 2-3 of 30)
  // are transient and must not beat concurrency load or large absolute headroom advantages.
  const aCool = ap <= RPM_RELIEF_TARGET_MAX
  const bCool = bp <= RPM_RELIEF_TARGET_MAX
  if (aCool !== bCool) return aCool
  if (!aCool && ap !== bp) return ap < bp
  if (a.load !== b.load) return a.load < b.load
  const ah = a.headroom === null ? Number.NEGATIVE_INFINITY : a.headroom
  const bh = b.headroom === null ? Number.NEGATIVE_INFINITY : b.headroom
  if (ah !== bh) return ah > bh
  if (ap !== bp) return ap < bp
  if (a.worstRatio !== b.worstRatio) return a.worstRatio < b.worstRatio
  if (a.projected !== b.projected) return a.projected < b.projected
  return false
}

/**
 * Whether a key is a safe destination for a move, failover, retry or a fresh pool allocation.
 *
 * Measured keys must have positive surplus above the $3 reserve in every window (i.e. are not
 * atWall), be usable, and not be critical for any other reason (blocked, rate-limited, probe
 * down, resetting, or request-pressure critical). A key inside its reserve (like lxy with
 * $2.61 left on 2026-12-21) is never a valid target. Proactive reserve migrations additionally
 * use MIGRATE_TARGET_MARGIN_UNITS ($2 above reserve) in the healthy branch; recovery moves
 * after the current key is already dead use this lower "above wall" bar so that a genuinely
 * usable key with $4 left is not rejected (the strict $5 bar caused 1,548 avoidable failures
 * in the first patched overload run). Legacy ratio-only rows keep their !critical rule.
 */
export function hasMigrationRoom(entry, now = Date.now()) {
  return !!(entry && typeof entry === 'object' && usable(entry) && idleView(entry, now).critical === false)
}

/**
 * Hard wall (user rule 2026-12-21): a key whose closest window has literally no remaining quota
 * (headroom <= 0, or a legacy ratio >= 1). This is deliberately narrower than budgetHealth.atWall,
 * which also fires inside the $3 soft reserve. Platform pre-authorisation holds can bounce after
 * a migration, so we only enter the emergency path after the reading proves zero remaining or
 * after the upstream has actually rejected a request (422/429 failover).
 */
export function isHardWalled(entry, now = Date.now()) {
  if (!entry || typeof entry !== 'object') return false
  // Use SETTLED usage only. rawUsed includes temporary pre-authorisation holds that can fall
  // back after a request settles (user 2026-12-21 warning): treating rawUsed<=0 as "proven zero"
  // caused 263 invalid emergency moves in overload v8. Only real settled exhaustion, or an actual
  // upstream 422/429 (handled in the blocked/rate-limited failover paths), proves the wall.
  let anyMeasured = false
  let worstRatio = 0
  for (const w of Array.isArray(entry.windows) ? entry.windows : []) {
    if (!w || typeof w !== 'object' || w.state === 'resetting') continue
    if (typeof w.resetAt === 'string') { const resetMs = Date.parse(w.resetAt); if (Number.isFinite(resetMs) && resetMs <= now) continue }
    const limit = typeof w.limit === 'number' && Number.isFinite(w.limit) && w.limit > 0 ? w.limit : null
    const used = typeof w.used === 'number' && Number.isFinite(w.used) ? w.used : null
    const ratio = typeof w.ratio === 'number' && Number.isFinite(w.ratio) ? w.ratio : null
    if (limit !== null && (used !== null || ratio !== null)) {
      anyMeasured = true
      const u = used !== null ? used : ratio * limit
      if (limit - u <= 0) return true
      worstRatio = Math.max(worstRatio, ratio !== null ? ratio : u / limit)
    } else if (ratio !== null) {
      worstRatio = Math.max(worstRatio, ratio)
    }
  }
  return !anyMeasured && worstRatio >= 1
}

/**
 * Emergency destination after a proven wall: the target may be inside its $3 soft reserve, but
 * MUST still have positive raw remaining quota and ZERO concurrency pressure (no rpm requests,
 * no in-flight stream, no local pending allocation). Unknown pressure (null) is not accepted:
 * "pressure is zero" is a hard requirement, not a guess. Blocked/rate-limited/resetting/probe-
 * failed rows are rejected by usable()/budgetHealth.
 */
export function hasEmergencyTargetRoom(entry, now = Date.now()) {
  if (!entry || typeof entry !== 'object' || !usable(entry)) return false
  const h = budgetHealth(entry, now)
  // Hard-wall emergency is deliberately narrow: the target must still cover at least one full
  // $3 safety reserve of raw room. In practice this admits the user's exact wmw case (24h 97/100,
  // remaining $3, pressure 0) while rejecting thinner inside-reserve targets (remaining $0.50-$2.99)
  // that were immediately pre-locked again in overload v9 (191 retries / 115 bad retry targets
  // before the analyzer's pressure/evidence corrections).
  if (!h.measured || h.resetting || h.headroom === null || h.headroom < RESERVE_UNITS - 1e-9) return false
  if (typeof entry.inflight === 'number' && entry.inflight > 0) return false
  if (typeof entry.rpmUsed === 'number' && entry.rpmUsed > 0) return false
  const pressure = requestPressureOf(entry, now)
  if (pressure !== 0) return false
  if (inFlightOf(entry.provider) !== 0) return false
  if (recentAllocationsOf(entry.provider) !== 0) return false
  return true
}


/** Pressure at/above which a key is not a "comfortable" target (platform-aligned, 0..1). */
export const RPM_CRITICAL_PRESSURE = 0.9
/** Pressure at/above which a healthy conversation looks for a materially lower-pressure key. */
export const RPM_RELIEF_PRESSURE = 0.8
/** Required pressure advantage (hysteresis) before an RPM-motivated migration happens. */
export const RPM_RELIEF_MARGIN = 0.2
/** An RPM-relief target must be genuinely cool: at most half the platform limit (10/20 requests). */
export const RPM_RELIEF_TARGET_MAX = 0.5
/** At most one RPM-motivated migration per session per minute. */
export const RPM_RELIEF_COOLDOWN_MS = 60_000
/** Never RPM-migrate a session straight back to the key it just left for this long. */
export const RPM_RELIEF_RETURN_MS = 5 * 60_000
const rpmReliefAt = new Map()
const rpmLeftFrom = new Map()
// 3.32.2: after a voluntary reserve/RPM migration, do not bounce this conversation back to
// the key it just left for two virtual hours unless no other candidate exists. Returns after a
// key reset/failover are still allowed when there is genuinely no alternative.
export const MIGRATE_RETURN_COOLDOWN_MS = 2 * 3600_000
const voluntaryLeftAt = new Map() // session -> Map(provider -> leftAt)
function noteVoluntaryLeave(sessionId, provider, now) {
  if (typeof sessionId !== 'string' || typeof provider !== 'string') return
  let left = voluntaryLeftAt.get(sessionId)
  if (!left) { left = new Map(); voluntaryLeftAt.set(sessionId, left) }
  left.set(provider, now)
  for (const [p, at] of left) if (now - at >= MIGRATE_RETURN_COOLDOWN_MS) left.delete(p)
  if (left.size === 0) voluntaryLeftAt.delete(sessionId)
  while (voluntaryLeftAt.size > 512) voluntaryLeftAt.delete(voluntaryLeftAt.keys().next().value)
}
function returnCooling(sessionId, provider, now) {
  if (typeof sessionId !== 'string') return false
  const left = voluntaryLeftAt.get(sessionId)
  if (!left) return false
  const at = left.get(provider)
  if (at === undefined) return false
  if (now - at >= MIGRATE_RETURN_COOLDOWN_MS) { left.delete(provider); return false }
  return true
}

/**
 * Pick the key for one model call: sticky first, then the least-loaded healthy one.
 * Pure read of the sticky map (STICKY-01): callers persist the chosen provider once at commit.
 */
export function pickPoolKey(keys, sessionId, allowed = null, now = Date.now()) {
  // Only providers the pool owns take part: a user-declared ustc-<name> row is theirs, and
  // the retired 'ustc-lb' must never be chosen again.
  const owned = (provider) => typeof provider === 'string'
    && provider.startsWith('ustc-')
    && provider !== PROVIDER
    && (allowed === null || allowed === undefined || allowed.has(provider))
  const all = (Array.isArray(keys) ? keys : []).filter((entry) => entry && owned(entry.provider) && usable(entry))
  if (all.length === 0) return null
  // A key with no quota data is not "empty": treating an unmeasured key as 0% load moves
  // traffic onto a key nobody has verified. Measured keys win; unmeasured ones are the
  // fallback only when nothing has data yet.
  const worstOf = (entry) => {
    let worst = null
    for (const window of Array.isArray(entry.windows) ? entry.windows : []) {
      if (window && typeof window.ratio === 'number' && (worst === null || window.ratio > worst)) worst = window.ratio
    }
    return worst
  }
  const measured = all.filter((entry) => worstOf(entry) !== null)
  const entries = measured.length > 0 ? measured : all
  const stickyProvider = typeof sessionId === 'string' ? poolSticky.get(sessionId) : undefined
  const lastMile = poolInLastMile(entries, now)
  if (typeof stickyProvider === 'string') {
    const held = entries.find((entry) => entry.provider === stickyProvider)
    // Keep the conversation on its key until it reaches the wall. For measured rows the wall is
    // the absolute reserve ($RESERVE_UNITS left in any window), not a 90% ratio; a key with
    // $8.28 or more absolute headroom is not abandoned for a neighbour with less (3.32.0).
    // In last-mile mode keep it until drained below $1 (user definition: >99% used is dry).
    if (held && worstOf(held) !== null) {
      const h = budgetHealth(held, now)
      const heldUsable = lastMile
        ? (h.measured && !h.resetting && h.headroom !== null && h.headroom > DRAINED_REMAINING_UNITS)
        : !h.atWall
      if (heldUsable) return { provider: held.provider, reason: 'sticky' }
    }
  }
  if (lastMile) {
    // Fresh allocation in last-mile: largest remaining headroom, free target first. This lets new
    // conversations use the remaining dollars instead of inheriting an exhausted default key.
    const picked = chooseLastMileTarget(entries, stickyProvider, null, now, false)
    if (picked === null) return null
    return { provider: picked.provider, reason: stickyProvider === undefined ? 'new' : 'migrate' }
  }
  // Fresh allocations (a new conversation, a subagent's first step, or a conversation that must
  // leave a broken key) use the full layered idleness view: not critical (quota wall / reserve),
  // then concurrency load (in-flight streams + just-assigned work), then absolute headroom, then
  // quota ratio, then time pressure. Picking by headroom alone sent every new conversation and
  // every sibling subagent to the same single key until the next poll or a 429; picking by
  // one dimension alone was the bug either way.
  const views = entries.map((entry) => idleView(entry, now))
  const comfortable = views.filter((view) => !view.critical)
  const probed = views.filter((view) => !view.probeDown)
  let pool = comfortable.length > 0 ? comfortable : (probed.length > 0 ? probed : views)
  if (typeof sessionId === 'string') {
    const cooled = pool.filter((view) => !returnCooling(sessionId, view.provider, now))
    if (cooled.length > 0) pool = cooled
  }
  let best = pool[0]
  for (const view of pool) if (isMoreIdle(view, best)) best = view
  return { provider: best.provider, reason: stickyProvider === undefined ? 'new' : 'migrate' }
};
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * The host does not authenticate plugin routes, so this one does: a browser page on the
 * loopback interface must not read the snapshot or trigger an update (DNS rebinding), and
 * another machine must not borrow the loopback Host name.
 */
/**
 * Whether a request came from a page served by this very origin.
 *
 * Comparing only the host let any other loopback page (another port) drive the destructive
 * routes; the port is part of the origin, so it must match too.
 */

export function guardRequest(request) {
  const raw = request && request.headers ? request.headers.host : ''
  if (typeof raw !== 'string' || raw === '') return 'untrusted-host'
  const host = (raw.startsWith('[') ? raw.slice(0, raw.indexOf(']') + 1) : raw.split(':')[0]).toLowerCase()
  // The socket peer decides whether the caller is local. Accepting the machine's own
  // addresses lets this plugin serve its sibling over the bind address (DSH listens on
  // exactly one address, so a LAN-bound host has no loopback listener at all) while still
  // refusing a remote LAN client, whose source address is a different machine's.
  const address = request.socket && typeof request.socket.remoteAddress === 'string' ? request.socket.remoteAddress : ''
  const local = isLocalPeer(address)
  const bareHost = bareAddress(host)
  if (!LOOPBACK_HOSTS.has(host) && !(local && ownAddresses().has(bareHost))) return 'untrusted-host'
  if (!local) return 'untrusted-peer'
  // A remote page can make a no-cors GET from the local browser process: that request has
  // a local peer and no Origin. Sec-Fetch-Site still says who started it.
  const site = String(request.headers['sec-fetch-site'] || '').toLowerCase()
  if (site === 'cross-site') return 'cross-origin'
  // Another port on this machine is a different origin, so comparing hosts alone let any
  // local dev server drive the destructive routes. The whole origin must match the Host header.
  if (site === 'same-site') return 'cross-origin'
  const origin = request.headers.origin
  if (origin === 'null') return 'null-origin'
  if (origin !== undefined && origin !== null && origin !== '') {
    // A non-string Origin (an array from a Headers-like source) must never be read as "absent":
    // that would skip the whole check.
    if (typeof origin !== 'string') return 'bad-origin'
    let parsed = null
    try { parsed = new URL(origin) } catch { return 'bad-origin' }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'bad-origin'
    const originHost = (parsed.host.startsWith('[') ? parsed.host.slice(0, parsed.host.indexOf(']') + 1) : parsed.host.split(':')[0]).toLowerCase()
    if (!LOOPBACK_HOSTS.has(originHost) && !ownAddresses().has(bareAddress(originHost))) return 'cross-origin'
    if (parsed.host.toLowerCase() !== raw.toLowerCase()) return 'cross-origin'
    // Require the whole origin, scheme included, and reject userinfo or a path.
    if (parsed.username !== '' || parsed.password !== '') return 'bad-origin'
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'bad-origin'
    if (parsed.origin !== parsed.protocol + '//' + parsed.host) return 'bad-origin'
  }
  return null
}

const ROUTE_HEADERS = Object.freeze({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })

/**
 * Run an async route body without ever letting it reject.
 *
 * The host treats an unhandled rejection as fatal, so a broken session store or a full disk
 * would take the whole app down instead of failing one request.
 */
/**
 * Read the session list out of whatever envelope the controller returns.
 *
 * Returns null when the shape is unknown: treating an unknown shape as an empty list is how the
 * retirement gate would silently pass with conversations still on the old provider.
 */
function unpackSessions(listed) {
  if (Array.isArray(listed)) return listed
  if (listed === null || typeof listed !== 'object') return null
  // A failed envelope is an unknown answer, not an empty list.
  if (listed.ok === false) return null
  // The controller answers { items: [...] }; dropping this branch made every consumer throw.
  if (Array.isArray(listed.items)) return listed.items
  if (listed.ok !== undefined || listed.value !== undefined) {
    const value = listed.value
    if (Array.isArray(value)) return value
    if (value && Array.isArray(value.items)) return value.items
    if (value && Array.isArray(value.sessions)) return value.sessions
    return null
  }
  if (Array.isArray(listed.sessions)) return listed.sessions
  return null
}

function runRoute(response, task) {
  Promise.resolve()
    .then(task)
    .catch((error) => {
      try {
        // Ending a finished response emits an async error that would surface as an
        // uncaughtException, which is the very failure this helper exists to prevent.
        if (response.writableEnded || response.destroyed) return
        if (!response.headersSent) response.writeHead(500, ROUTE_HEADERS)
        response.end(JSON.stringify({ ok: false, reason: 'internal', detail: String(error && (error.message || error)).slice(0, 160) }))
      } catch { /* the socket is gone */ }
    })
}

function rejectGuard(response, reason) {
  const body = JSON.stringify({ ok: false, reason })
  response.writeHead(403, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
  response.end(body)
}
const UPDATE_PATH = '/plugins/dsh-ustc-quota/update';
const UPDATE_APPLY_PATH = '/plugins/dsh-ustc-quota/update/apply';
const UPDATE_TOKEN_TTL_MS = 30 * 60 * 1000;
const PLUGIN_VERSION = '3.40.1';
const KEY_INFO_PATH = 'key/info';
const USER_INFO_PATH = 'user/info';
const DISCOVERY_TTL_MS = 10_000;
// Keep the last known quota windows across transient probe outages (network blips can last
// several minutes). Empty windows make routing blind and previously caused failover/reroute onto
// arbitrary keys; stale-but-known data is safer and is marked stale:true on the row.
const LAST_SUCCESS_TTL_MS = 60 * 60 * 1000;
const JSON_HEADERS = Object.freeze({
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
});

export const inject = ['webServer'];

export function apply(ctx, config) {
  beginLogInstance('plugin-apply')
  const settings = normalizeConfig(config);
  // Only providers whose row was confirmed written may be selected: choosing a key the host
  // does not list as a provider makes the next model call fail.
  let providerCache = null
  const providerCacheAt = { value: 0 }
  const poolProviders = () => {
    // configuration() reloads and re-parses the whole profile, so doing it on every agent step is
    // far too expensive; a short TTL keeps a new key usable within a second or two.
    const now = Date.now()
    if (providerCache !== null && now - providerCacheAt.value >= 0 && now - providerCacheAt.value < 1500) return providerCache
    const keyList = keysFromConfig({ keys: ownKeys() })
    const credentials = new Map(keyList.map((key) => ['ustc-' + key.id, key.credential]))
    let live = null
    try {
      const editor = ctx.get('configEditor')
      const rows = editor && typeof editor.configuration === 'function' ? editor.configuration() : null
      if (Array.isArray(rows)) {
        for (const row of rows) {
          if (!row || !row.entry || !row.entry.options || row.entry.options.name !== '@deepseek-ai/dsh-llm-pi-ai') continue
          const providers = row.entry.options.config && row.entry.options.config.providers
          if (!providers || typeof providers !== 'object') continue
          // A provider id is only ours when its row points at this key's own credential: the same
          // id can exist with a user's ref, and selecting it would spend their quota.
          live = new Map(Object.entries(providers).map(([id, definition]) => [
            id,
            definition && typeof definition.apiKeyEnv === 'string' ? definition.apiKeyEnv : '',
          ]))
          break
        }
      }
    } catch { live = null }
    const result = live === null
      // No readable table (editor not ready): trust what the last sync confirmed, never an
      // unverified id, or a step would switch to a provider the host cannot resolve.
      ? new Set(poolRowResults
        .filter((entry) => (entry.ok === true || entry.unchanged === true) && entry.keep !== true)
        .map((entry) => 'ustc-' + entry.id)
        .filter((provider) => credentials.has(provider)))
      : new Set([...credentials.keys()].filter((provider) => live.get(provider) === credentials.get(provider)))
    rememberOwned(result)
    providerCache = result
    providerCacheAt.value = Date.now()
    return result
  }
  // The file is authoritative once it exists: an explicitly empty list means "no keys", and
  // falling back to the plugin config would resurrect keys the user just deleted.
  // Once the file exists it is authoritative: an explicitly empty list means "no keys", and
  // falling back to the plugin config would resurrect keys the user deleted. A file that cannot
  // be read is reported, never silently replaced by the config.
  const ownKeys = () => {
    const stored = readStoredKeys()
    if (stored.reason === 'absent') return config && Array.isArray(config.keys) ? config.keys : []
    return stored.keys
  }
  // The list route must not report "no keys" when the file is simply unreadable: that sends the
  // user to add a key, which then fails with store-malformed.
  const ownKeysState = () => readStoredKeys()
  const storeBroken = () => {
    const stored = readStoredKeys()
    return stored.ok === false ? stored.reason : null
  }
  const poolKeySource = createPoolKeySource(ctx, ownKeys);
  const reader = createReader(ctx, settings, poolKeySource);
  const updates = new UpdateService(ctx, { currentVersion: PLUGIN_VERSION });
  // Every configured key gets its native provider row, so the host lists it like any other
  // provider and a conversation can simply select it.
  const poolRowResults = []
  // Ids the user deleted; auto-adoption must not resurrect them.
  let removedKeyIds = readRemovedIds()
  // Bumped whenever a key is removed, so a delayed row sync cannot resurrect the row.
  let keyGeneration = 0
  let poolSnapshot = null
  // Bumped whenever a local change (block / enable / delete) alters what the next step should see.
  // A snapshot build that started before the change must never overwrite the one taken after it:
  // the 60s timer joined a build from before the click and painted the just-blocked key as usable
  // again, so the pre-step hook kept selecting it (user report 2026-12-15, blocking keys did not
  // move conversations).
  let snapshotGeneration = 0
  // Generation of the newest snapshot that has actually been applied. A build only wins when
  // its generation is at least this high, so an older build can never paint a stale block state.
  let appliedSnapshotGeneration = -1
  // Local enable/disable decisions, applied on top of any snapshot row until a newer snapshot
  // reports the same state. Set synchronously on /key/enable so the next step sees it even if the
  // async rebuild has not finished yet.
  const enabledOverride = new Map()
  const guarded = (handler, methods) => (request, response) => {
    // Loopback alone is not authentication: any local process can reach this port without an
    // Origin header. The host's own API additionally requires its connection fence, so the pool
    // routes ask the same question when the host exposes it.
    const method0 = (request && request.method ? String(request.method) : 'GET').toUpperCase()
    const isWrite = method0 !== 'GET' && method0 !== 'HEAD'
    if (isWrite) {
      const type = String(request.headers['content-type'] || '').toLowerCase()
      if (!/^application\/json(?:\s*;|$)/.test(type)) {
        response.writeHead(415, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ ok: false, reason: 'json-required' }))
        return
      }
    }
    // The desktop build loads its page from the app protocol and does not carry the browser
    // session this fence checks, so the fence is skipped there. That is a real limitation: on
    // the desktop build a local process can drive these routes (the host offers no plugin auth),
    // and it is documented in the README rather than hidden behind a substring guess.
    let rejection = null
    if (!isDesktopHost(ctx)) {
      let fence = 'present'
      try {
        const connection = ctx.get('connection')
        if (connection && typeof connection.requestRejection === 'function') rejection = connection.requestRejection(request)
        else fence = 'absent'
      } catch { rejection = 403 }
      // A missing fence service must not silently open writes.
      if ((rejection === undefined || rejection === null) && fence === 'absent' && isWrite) rejection = 403
    }
    if (rejection !== null) {
      response.writeHead(rejection, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      response.end(JSON.stringify({ ok: false, reason: 'unauthorized' }))
      return
    }
    const reason = guardRequest(request)
    if (reason !== null) { rejectGuard(response, reason); return }
    const method = typeof request.method === 'string' ? request.method.toUpperCase() : 'GET'
    if (!methods.includes(method)) {
      response.writeHead(405, { 'content-type': 'application/json; charset=utf-8', allow: methods.join(', ') })
      response.end(JSON.stringify({ ok: false, reason: 'method-not-allowed' }))
      return
    }
    return handler(request, response)
  }

  let lastPoolMove = null
  const poolMoves = []
  // Lifetime-of-process totals. The ring above is evicted by ordinary traffic within minutes,
  // so acceptance has to read totals that cannot disappear.
  const moveCounts = { total: 0, changed: 0, sticky: 0, new: 0, migrate: 0, reserve: 0, rpm: 0, deleted: 0, unhealthy: 0, delegated: 0, firstStep: 0, sessions: 0 }
  const seenSessions = new Set()
  const noteMove = (record) => {
    moveCounts.total += 1
    if (record.changed === true) moveCounts.changed += 1
    if (record.reason === 'sticky') moveCounts.sticky += 1
    else if (record.reason === 'new') moveCounts.new += 1
    else if (record.reason === 'migrate') moveCounts.migrate += 1
    else if (record.reason === 'reserve') moveCounts.reserve += 1
    else if (record.reason === 'rpm') moveCounts.rpm += 1
    else if (record.reason === 'deleted') moveCounts.deleted += 1
    else if (record.reason === 'unhealthy') moveCounts.unhealthy += 1
    if (record.delegated === true) moveCounts.delegated += 1
    if (record.step === 1) moveCounts.firstStep += 1
    if (typeof record.sessionId === 'string' && !seenSessions.has(record.sessionId)) {
      seenSessions.add(record.sessionId)
      moveCounts.sessions = seenSessions.size
    }
    poolMoves.unshift(record)
    while (poolMoves.length > 40) poolMoves.pop()
    // Persistent host-wide switch log: every real key change gets one JSON line with its
    // motivation and the snapshot (quota ratios, rpmUsed/rpmLimit, inflight/maxParallel, flags)
    // that produced it, so interrupted sessions can be debugged after the in-memory ring is gone.
    if (record.changed === true) {
      try {
        const at = typeof record.at === 'number' ? record.at : Date.now()
        const snapshotKeys = poolSnapshot !== null && Array.isArray(poolSnapshot.keys) ? poolSnapshot.keys : []
        const rows = snapshotKeys.map((k) => {
          const row = switchLogKeyEvidence(k, at)
          if (row) row.enabledOverride = enabledOverride.has(k.provider) ? enabledOverride.get(k.provider) === true : null
          return row
        }).filter(Boolean)
        const leases = [...lastMileLeases.entries()].filter(([, l]) => l && l.until > at).map(([provider, l]) => ({ provider, owner: l.owner === undefined ? null : l.owner, until: l.until }))
        const sessionId = record.sessionId || null
        const turn = typeof record.turn === 'number' ? record.turn : (sessionId !== null ? (sessionTurn.get(sessionId) ?? null) : null)
        appendSwitchLog({
          type: 'switch', logSchema: 2, pluginVersion: PLUGIN_VERSION, instanceId: currentInstanceId,
          at, iso: new Date(at).toISOString(), turn,
          trigger: record.reason === 'deleted' ? 'cleanup' : (record.failSafe === true ? 'failover' : (record.reroute === true ? 'reroute' : (record.step === 0 ? 'inbox-claim' : 'pre-step'))),
          sessionId: record.sessionId || null, from: record.from || null, to: record.to || null,
          reason: record.reason || null, step: typeof record.step === 'number' ? record.step : null,
          delegated: record.delegated === true, depth: typeof record.depth === 'number' ? record.depth : null,
          failSafe: record.failSafe === true, reroute: record.reroute === true, changed: true, result: 'selected',
          mode: snapshotKeys.length > 0 && poolInLastMile(snapshotKeys, at) ? 'last-mile' : 'normal',
          gate: streamGateEvidence(), leases, keys: rows,
        })
      } catch { /* logging must never break selection */ }
    }
  }
  // LOG-02: provider selection can move outside the pool (user picker, host restore/default, lost
  // affinity). Detect it when start hooks next observe a pool provider different from the stored
  // affinity and write a separate audit event. This is observation only: moveCounts, the policy
  // switch ring and all routing decisions stay untouched.
  const observeExternalProvider = (sessionId, provider, meta = {}) => {
    try {
      if (typeof sessionId !== 'string' || sessionId === '') return
      if (typeof provider !== 'string' || !provider.startsWith('ustc-') || provider === PROVIDER) return
      const previous = poolSticky.get(sessionId)
      if (typeof previous !== 'string' || previous === provider || !previous.startsWith('ustc-') || previous === PROVIDER) return
      const at = Date.now()
      setSticky(sessionId, provider, { at })
      let recorded = null
      try {
        recorded = meta.agent && meta.agent.model && typeof meta.agent.model.recordedSelection === 'function'
          ? meta.agent.model.recordedSelection() : null
      } catch { /* context only */ }
      let defaultProvider = null
      try {
        const defaults = ctx.get('agentDefaultModel')
        const chosen = defaults && typeof defaults.currentSelection === 'function' ? defaults.currentSelection() : null
        if (chosen && typeof chosen.provider === 'string') defaultProvider = chosen.provider
      } catch { /* context only */ }
      const snapshotKeys = poolSnapshot !== null && Array.isArray(poolSnapshot.keys) ? poolSnapshot.keys : []
      const turn = typeof meta.turn === 'number' && Number.isFinite(meta.turn) ? meta.turn : (sessionTurn.get(sessionId) ?? null)
      appendSwitchLog({
        type: 'provider-change', logSchema: 2, pluginVersion: PLUGIN_VERSION, instanceId: currentInstanceId,
        at, iso: new Date(at).toISOString(), turn,
        sessionId, from: previous, to: provider, source: 'unknown',
        trigger: 'external', reason: 'external-provider-change', result: 'observed',
        step: typeof meta.step === 'number' && Number.isFinite(meta.step) ? meta.step : null,
        recordedProvider: recorded && typeof recorded.provider === 'string' ? recorded.provider : null,
        defaultProvider,
        mode: snapshotKeys.length > 0 && poolInLastMile(snapshotKeys, at) ? 'last-mile' : 'normal',
        gate: streamGateEvidence(),
      })
    } catch { /* observation must never break a step */ }
  }
  // Observation only: the waterfall hands us the frozen options and the next() chain, so we
  // record and pass through. Rewriting here is impossible (the host's fallback keeps the
  // original options), which is why selection happens through selectModel instead.
  // Per-session state: a single global slot made a probe read another conversation's call.
  const lastCallBySession = new Map()
  const lastTurnErrorBySession = new Map()
  let lastCall = null
  let lastTurnError = null
  const probeTextSeen = new Set()
  /**
   * 3.32.0 fail-safe: as soon as a key is observed exhausted/rate-limited/blocked in this process,
   * push every live agent still pointing at it onto another usable key NOW instead of waiting for
   * its next pre-step. A pre-step selection is captured by the host before the handler runs, so
   * it can only take effect on the FOLLOWING step; for a key that is already refused that next
   * step would hit one more 422 first (18:23/18:24 wmw: switch logged, 422 0.47-0.57 s later).
   * agent.model.select() from here mutates the same model cursor preStep reads, so the very next
   * step captures the new provider. Mirrors the existing delete-key live migration path.
   */
  const scheduleMoveLiveAgentsOff = (failedProvider, reason) => {
    // Do not append model/selection from inside the llm/stream iterator that is still settling its
    // assistant/attempt; run on a microtask, still long before any sibling's next step is prepared.
    Promise.resolve().then(() => { try { moveLiveAgentsOff(failedProvider, reason) } catch { /* fail-safe is best effort */ } })
  }
  const moveLiveAgentsOff = (failedProvider, reason) => {
    if (typeof failedProvider !== 'string' || failedProvider === '') return 0
    try {
      const registry = ctx.get('agents')
      const live = registry && typeof registry.list === 'function' ? registry.list() : []
      if (!Array.isArray(live) || live.length === 0) return 0
      const now = Date.now()
      const wasRemoved = (provider) => typeof provider === 'string' && removedKeyIds.has(provider.replace(/^ustc-/, ''))
      const snapshotKeys = (poolSnapshot === null ? [] : (poolSnapshot.keys || []))
        .filter((entry) => entry === null || entry === undefined || !wasRemoved(entry.provider))
        .map((entry) => {
          if (!entry) return entry
          const recoveredHold = clearRecoveredBudgetHold(entry, now, poolInLastMile(poolSnapshot && poolSnapshot.keys, now) ? DRAINED_REMAINING_UNITS : null)
          let row = recoveredHold && entry.rateLimited === true ? { ...entry, rateLimited: false } : entry
          row = reviveBlockedRow(row, typeof now === 'number' ? now : Date.now())
          if (enabledOverride.has(entry.provider) && row.enabled !== enabledOverride.get(entry.provider)) row = { ...row, enabled: enabledOverride.get(entry.provider) }
          row = { ...row, rpmUsed: requestsLastMinute(entry.provider, now), inflight: inFlightOf(entry.provider) }
          if (rateLimitedFor(entry.provider, now) <= 0) return row.rateLimited === true ? { ...row, rateLimited: false } : row
          return row.rateLimited === true ? row : { ...row, rateLimited: true }
        })
      const rawAllowed = poolProviders()
      const allowed = removedKeyIds.size === 0 ? rawAllowed : new Set([...rawAllowed].filter((provider) => !wasRemoved(provider)))
      let moved = 0
      for (const agent of live) {
        try {
          const current = agent && agent.model && typeof agent.model.current === 'function' ? agent.model.current() : null
          if (!current || current.provider !== failedProvider) continue
          if (!agent.model || typeof agent.model.select !== 'function') continue
          const sessionId = agent.session && typeof agent.session.id === 'string' ? agent.session.id : null
          // Prefer a comfortable target outside its reserve. If none exists, this provider has
          // just actually failed (422/429/blocked), so the user-approved emergency path allows a
          // zero-pressure target with positive raw room even inside its $3 reserve.
          const eligible = (snapshotKeys || []).filter((row) => row && row.provider !== failedProvider && allowed.has(row.provider) && usable(row))
          const comfortable = eligible.filter((row) => hasMigrationRoom(row, now))
          const inLastMile = poolInLastMile(snapshotKeys || [], now, allowed)
          const lastMileRow = comfortable.length === 0 && inLastMile ? chooseLastMileTarget(snapshotKeys || [], failedProvider, allowed, now, false) : null
          const emergency = comfortable.length === 0 && lastMileRow === null ? eligible.filter((row) => hasEmergencyTargetRoom(row, now)) : []
          const candidatePool = comfortable.length > 0 ? comfortable : (lastMileRow !== null ? [lastMileRow] : emergency)
          let targetRow = null
          let bestView = null
          for (const row of candidatePool) {
            const view = idleView(row, now)
            if (bestView === null || isMoreIdle(view, bestView)) { bestView = view; targetRow = row }
          }
          if (!targetRow) continue
          const pick = { provider: targetRow.provider }
          agent.model.select({
            provider: pick.provider,
            model: current.model,
            ...(current.reasoningEffort === undefined ? {} : { reasoningEffort: current.reasoningEffort }),
          })
          if (sessionId !== null) setSticky(sessionId, pick.provider, { at: now })
          noteAllocation(pick.provider, sessionId)
          const depth = agent.options && Number.isFinite(agent.options.subagentDepth) ? agent.options.subagentDepth : 0
          const moveReason = comfortable.length > 0 ? reason : (lastMileRow !== null ? 'last-mile' : 'wall')
          lastPoolMove = { sessionId, from: current.provider, to: pick.provider, reason: moveReason, changed: true, delegated: depth > 0, depth, step: 0, at: now, failSafe: true }
          noteMove(lastPoolMove)
          moved += 1
        } catch { /* one bad agent must not stop the fail-safe */ }
      }
      return moved
    } catch { return 0 }
  }

  // 3.32.2: a pre-step selection only applies to the NEXT step because the host freezes the
  // step's modelSelection before pre-step runs. At actual dispatch time we can still reroute the
  // current call through the llm service: if the conversation's model cursor already points at a
  // healthy new key (pre-step or failover selected it), or the frozen provider has become
  // walled/unusable, call ctx.llm.stream with provider replaced. The inner call passes through
  // this hook again and is marked in reroutedStreamOptions so it is observed but never rerouted twice.
  const reroutedStreamOptions = new WeakSet()
const streamRetryDepth = new WeakMap()
  const streamAgentFor = (sessionId) => {
    try {
      const registry = ctx.get('agents')
      if (!registry) return null
      if (typeof registry.get === 'function') {
        const one = registry.get(sessionId)
        if (one && one.model) return one
      }
      const list = typeof registry.list === 'function' ? registry.list() : []
      if (Array.isArray(list)) return list.find((a) => a && a.model && a.session && a.session.id === sessionId) || null
    } catch { /* registry unavailable */ }
    return null
  }
  const chooseStreamReroute = (sessionId, dispatchProvider, options, now, allowReserveFallback = false) => {
    if (typeof dispatchProvider !== 'string' || !dispatchProvider.startsWith('ustc-') || dispatchProvider === PROVIDER) return null
    const agent = streamAgentFor(sessionId)
    if (!agent || !agent.model || typeof agent.model.current !== 'function' || typeof agent.model.select !== 'function') return null
    if (poolSnapshot === null || !Array.isArray(poolSnapshot.keys)) return null
    const allowed = poolProviders()
    if (allowed && !allowed.has(dispatchProvider)) return null
    const wasRemoved = (provider) => typeof provider === 'string' && removedKeyIds.has(provider.replace(/^ustc-/, ''))
    const rows = (poolSnapshot.keys || []).filter((entry) => entry === null || entry === undefined || !wasRemoved(entry.provider)).map((entry) => {
      if (!entry) return entry
      const recoveredHold = clearRecoveredBudgetHold(entry, now, poolInLastMile(poolSnapshot && poolSnapshot.keys, now) ? DRAINED_REMAINING_UNITS : null)
      let row = recoveredHold && entry.rateLimited === true ? { ...entry, rateLimited: false } : entry
      row = reviveBlockedRow(row, typeof now === 'number' ? now : Date.now())
      if (enabledOverride.has(entry.provider) && row.enabled !== enabledOverride.get(entry.provider)) row = { ...row, enabled: enabledOverride.get(entry.provider) }
      row = { ...row, rpmUsed: requestsLastMinute(entry.provider, now), inflight: inFlightOf(entry.provider) }
      if (rateLimitedFor(entry.provider, now) <= 0) return row.rateLimited === true ? { ...row, rateLimited: false } : row
      return row.rateLimited === true ? row : { ...row, rateLimited: true }
    })
    const rowOf = (provider) => rows.find((entry) => entry && entry.provider === provider) || null
    const lastMile = poolInLastMile(rows, now, allowed)
    const pending = agent.model.current()
    let target = null
    if (pending && typeof pending.provider === 'string' && pending.provider !== dispatchProvider
      && pending.provider.startsWith('ustc-') && pending.provider !== PROVIDER) {
      const prow = rowOf(pending.provider)
      // In last-mile mode the normal dispatch safety ($3) rejects every valid target. Use the
      // drained floor ($1) instead, and allow our own pending lease (but never a concurrent stream).
      const pendingOk = prow !== null && (lastMile ? isLastMileOwnTarget(prow, now) : !dispatchUnsafe(prow, now))
      if (pendingOk) {
        target = { provider: pending.provider, model: pending.model || options.model, ...(pending.reasoningEffort === undefined ? {} : { reasoningEffort: pending.reasoningEffort }) }
      }
    }
    let chosenReason = null
    if (target === null) {
      const oldRow = rowOf(dispatchProvider)
      // A failed/unmeasured quota probe is not evidence of a wall: do not reroute on it from the
      // synchronous path. A real 422 retry (allowReserveFallback=true) still proceeds because the
      // upstream just proved the provider failed.
      const oldEvidence = oldRow && (oldRow.ok !== false || allowReserveFallback)
      // User rule 2026-12-21: a proactive dispatch-time reroute is only allowed to a comfortable
      // target while the current key is NOT yet proven dead. Merely being inside the $3 soft reserve
      // (rawUsed/pre-deduction) is not a wall: wait for an actual 422/429 or a settled hard-zero
      // reading before entering the emergency path. v10 overload had 4 stale-target moves here
      // (stream/reroute/migrate) when both source and target were merely soft-walled.
      const oldHealth = oldRow ? budgetHealth(oldRow, now) : null
      const oldDead = oldRow && (!usable(oldRow) || oldRow.blocked === true || oldRow.rateLimited === true || isHardWalled(oldRow, now)
        || (lastMile && oldHealth !== null && oldHealth.headroom !== null && oldHealth.headroom <= DRAINED_REMAINING_UNITS))
      if (oldEvidence && oldDead && dispatchUnsafe(oldRow, now)) {
        if (lastMile) {
          const lm = chooseLastMileTarget(rows, dispatchProvider, allowed, now, false)
          if (lm !== null) {
            const fromP = pending && pending.provider !== dispatchProvider ? pending.provider : dispatchProvider
            return applyReroute(fromP, lm.provider, options.model, pending && pending.reasoningEffort, 'last-mile')
          }
        }
        const decisionFrom = pending && pending.provider !== dispatchProvider ? pending : { provider: dispatchProvider, model: options.model }
        const rowsForChoice = rows.map((row) => (row && dispatchUnsafe(row, now) ? { ...row, blocked: true } : row))
        const decision = nextSelectionFor(decisionFrom, rowsForChoice, sessionId, { allowed, now })
        if (decision !== null && decision.changed === true && decision.provider !== dispatchProvider) {
          // fall through to shared apply below
          return applyReroute(decisionFrom.provider, decision.provider, decision.model || options.model, decision.reasoningEffort, decision.reason)
        }
      }
      // Last resort after a real 422 only: retry on another usable key that clears the same
      // reserve + $2 target margin as a proactive reserve migration (> $5 remaining). Never
      // fall through to merely-positive headroom: 2026-12-21 lxy had $2.61 left in 24h (inside
      // the $3 reserve) and was chosen anyway only to answer 422 again; a key with $4 left is
      // still inside the range where a pre-authorisation hold can pre-lock it. If no key clears
      // the margin, surface the original failure instead of hopping.
      if (allowReserveFallback) {
        if (lastMile) {
          const lm = chooseLastMileTarget(rows, dispatchProvider, allowed, now, false)
          if (lm !== null) {
            const fromProvider = pending && pending.provider !== dispatchProvider ? pending.provider : dispatchProvider
            return applyReroute(fromProvider, lm.provider, options.model, pending && pending.reasoningEffort, 'last-mile')
          }
        }
        const candidates = rows.filter((row) => row && row.provider !== dispatchProvider && hasMigrationRoom(row, now))
          .map((row) => ({ row, h: budgetHealth(row, now) }))
          .filter((x) => x.h.measured && !x.h.resetting && !x.h.atWall && x.h.surplus !== null && x.h.surplus > 0)
          .sort((a, b) => b.h.surplus - a.h.surplus || b.h.headroom - a.h.headroom)
        if (candidates.length > 0) {
          const best = candidates[0].row
          const fromProvider = pending && pending.provider !== dispatchProvider ? pending.provider : dispatchProvider
          return applyReroute(fromProvider, best.provider, options.model, pending && pending.reasoningEffort, 'migrate')
        }
        // Proven 422/429 wall but no comfortable target: allow a zero-pressure target with
        // positive raw room even inside its $3 reserve (user rule 2026-12-21). Unknown pressure
        // or any inflight/rpm load stays disallowed; truly exhausted targets are never chosen.
        const emergency = rows.filter((row) => row && row.provider !== dispatchProvider && hasEmergencyTargetRoom(row, now))
          .map((row) => ({ row, h: budgetHealth(row, now) }))
          .sort((a, b) => b.h.headroom - a.h.headroom || b.h.surplus - a.h.surplus)
        if (emergency.length > 0) {
          const best = emergency[0].row
          const fromProvider = pending && pending.provider !== dispatchProvider ? pending.provider : dispatchProvider
          return applyReroute(fromProvider, best.provider, options.model, pending && pending.reasoningEffort, 'wall')
        }
      }
    }
    function applyReroute(fromProvider, toProvider, model, reasoningEffort, reason) {
      // A retry on the provider the model cursor already points at is not a key switch: do not
      // re-select it or log a bogus "lxy -> lxy migrate" move.
      if (toProvider !== fromProvider) {
        agent.model.select({ provider: toProvider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) })
        setSticky(sessionId, toProvider, { at: now })
        appliedByPool.set(sessionId, toProvider)
        releaseLastMileLease(fromProvider, sessionId)
        noteAllocation(toProvider, sessionId)
        lastPoolMove = { sessionId, from: fromProvider, to: toProvider, reason, changed: true, delegated: false, depth: 0, step: 0, at: now, reroute: true }
        noteMove(lastPoolMove)
      }
      return { provider: toProvider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
    }
    return target
  }
  const RESET_WAIT_MAX_MS = 15 * 60_000
  const resetWaitPollMs = Math.max(1000, Math.min(10_000, settings.resettingRefreshIntervalMs || 8000))
  const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  /**
   * Suspend one in-flight model step until a resetting/expired budget window has genuinely rolled
   * over to the new active bucket. Polls this ONE key (refreshProvider forces a fresh upstream
   * read), releases the provisional 422 hold only after a non-resetting positive-headroom row is
   * seen, and gives up after RESET_WAIT_MAX_MS so a permanently broken row cannot hang a turn.
   */
  const waitForResetReady = async (providerId, windowId = null, signal = null) => {
    if (typeof providerId !== 'string' || providerId === '') return null
    const deadline = Date.now() + RESET_WAIT_MAX_MS
    // A user-scoped 24h reset-lag 422 may have installed a user-budget hold that decorateKeys
    // would keep overriding the fresh 0-usage row with blocked 100/100. Temporarily lift only
    // that old hold while polling; restore it if the row never proves a genuinely fresh bucket.
    const savedHit = windowId === '24h' ? (userBudgetHits.get(providerId) || null) : null
    if (savedHit !== null) { userBudgetHits.delete(providerId); persistUserBudgetHits() }
    let readyFound = false
    try {
      for (;;) {
        if (signal && signal.aborted === true) return null
        if (Date.now() >= deadline) return null
        let fresh = null
        try { fresh = await reader.refreshProvider(providerId) } catch { fresh = null }
        if (fresh && fresh.ok !== false && fresh.blocked !== true) {
          replaceSnapshotRow(fresh)
          const clean = { ...fresh, rateLimited: false }
          const health = budgetHealth(clean, Date.now())
          if (!health.resetting) {
            if (!health.measured || health.headroom === null || health.headroom <= 0) return null
            rateLimitedUntil.delete(providerId)
            budgetRateLimited.delete(providerId)
            if (windowId === '24h') { userBudgetHits.delete(providerId); persistUserBudgetHits() }
            replaceSnapshotRow(clean)
            readyFound = true
            return clean
          }
        }
        const remaining = deadline - Date.now()
        if (remaining <= 0) return null
        await sleepMs(Math.min(resetWaitPollMs, remaining))
      }
    } finally {
      if (!readyFound && savedHit !== null) { userBudgetHits.set(providerId, savedHit); persistUserBudgetHits() }
    }
  }

  // 3.38.4 model channel pool: within one key, deepseek-flash / deepseek-flash-2 /
  // deepseek-flash-3 are channels of the same model. Keep per-instance health per provider+model,
  // retry pre-content channel/transport failures on the next channel of the same key, and stay
  // inside the existing key-level quota/rate-limit path for 422/429.
  const channelFailures = new Map()
  const channelRecoveries = new Map()
  const MAX_CHANNEL_RECOVERIES = 2
  const CHANNEL_RECOVERY_WINDOW_MS = 5 * 60_000
  const channelHealthKey = (provider, model) => provider + '|' + model
  const logChannelFallback = (phase, provider, sessionId, detail) => {
    try {
      const at = Date.now()
      appendSwitchLog({
        type: 'channel-fallback', phase, logSchema: 2, pluginVersion: PLUGIN_VERSION,
        instanceId: currentInstanceId, at, iso: new Date(at).toISOString(),
        provider, sessionId: typeof sessionId === 'string' ? sessionId : null,
        turn: typeof sessionId === 'string' ? (sessionTurn.get(sessionId) ?? null) : null,
        ...detail,
      })
    } catch { /* telemetry only */ }
  }
  const noteChannelFailure = (provider, model, failure) => {
    const at = Date.now()
    const message = String(failure && typeof failure === 'object' && failure.message !== undefined ? failure.message : failure || '')
    const unavailable = isChannelUnavailableError(failure || message, model)
    const ttl = unavailable ? settings.channelUnavailableTtlMs : settings.channelFailureTtlMs
    channelFailures.set(channelHealthKey(provider, model), {
      until: at + ttl,
      at,
      kind: unavailable ? 'unavailable' : 'transient',
      error: safeLogText(message).slice(0, 180),
    })
    if (channelFailures.size > 128) {
      for (const [key, value] of channelFailures) {
        if (value && value.until <= at) channelFailures.delete(key)
      }
    }
  }
  const deepFreezeValue = (value) => {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
      Object.freeze(value)
      for (const child of Object.values(value)) deepFreezeValue(child)
    }
    return value
  }
  const logChannelRecovery = (action, provider, sessionId, detail) => {
    try {
      const at = Date.now()
      appendSwitchLog({
        type: 'channel-recovery', action, logSchema: 2, pluginVersion: PLUGIN_VERSION,
        instanceId: currentInstanceId, at, iso: new Date(at).toISOString(),
        provider, sessionId: typeof sessionId === 'string' ? sessionId : null,
        turn: typeof sessionId === 'string' ? (sessionTurn.get(sessionId) ?? null) : null,
        ...detail,
      })
    } catch { /* telemetry only */ }
  }
  // DSH native continuation: steer() queues a source-attributed context message at the next
  // step boundary and wakes the driver. The UI renders non-user sources through the ordinary
  // ContextInjectionRow (form: notice gives the short collapsed line).
  const injectChannelRecovery = (sessionId, provider, model, failure, at, signal) => {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    if (signal && signal.aborted === true) return false
    const agent = streamAgentFor(sessionId)
    if (!agent || typeof agent.steer !== 'function') return false
    const previous = channelRecoveries.get(sessionId)
    const count = previous && at - previous.lastAt <= CHANNEL_RECOVERY_WINDOW_MS ? previous.count : 0
    if (count >= MAX_CHANNEL_RECOVERIES) {
      logChannelRecovery('exhausted', provider, sessionId, {
        model, count, error: safeLogText(failure).slice(0, 220),
      })
      return false
    }
    const iso = new Date(at).toISOString()
    const errorText = safeLogText(String(failure || '').replace(/\s+/g, ' ')).slice(0, 140)
    const summaryRaw = `输出中断 ${iso.slice(11, 19)}Z，继续原任务（勿排查错误）`
    const summary = summaryRaw.length <= 120 ? summaryRaw : `${summaryRaw.slice(0, 119)}…`
    const text = `<system-reminder>\n请求于 ${iso} 输出中途中断（${provider}/${model}）：${errorText}\n不要排查该错误，直接继续原任务；不要重复已输出内容。\n</system-reminder>`
    const message = deepFreezeValue({
      id: randomUUID(), role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'ustc-channel-auto-fallback', form: 'notice', summary },
    })
    try {
      agent.steer(message)
    } catch { return false }
    channelRecoveries.set(sessionId, { count: count + 1, lastAt: at })
    logChannelRecovery('steer', provider, sessionId, {
      model, count: count + 1, messageId: message.id, source: message.source.kind,
      summary, error: errorText,
    })
    return true
  }
  const withModelChannelFallback = (provider, sessionId, options, firstChained) => {
    const requested = options && typeof options.model === 'string' ? options.model : null
    const declared = providerModelIds(provider)
    const order = requested === null || declared === null ? [] : modelChannelOrder([...declared], requested)
    if (order.length === 0) return firstChained
    return (async function* channelFallbackStream() {
      const started = Date.now()
      const budgetMs = settings.channelRetryBudgetMs
      const deadline = started + budgetMs
      const signal = options && options.signal ? options.signal : null
      const failures = []
      let round = 0
      let attempted = new Set()
      let lastModel = null
      let previousModel = null
      let lastError = ''
      let firstChainedUsed = false
      const recordFailure = (model, message, chunk, error) => {
        const entry = { model, message, chunk, error }
        const at = failures.findIndex((f) => f.model === model)
        if (at >= 0) failures[at] = entry
        else failures.push(entry)
      }
      const channelEntryOf = (candidate, now) => {
        const key = channelHealthKey(provider, candidate)
        const entry = channelFailures.get(key)
        if (entry === undefined) return null
        if (entry.until <= now) { channelFailures.delete(key); return null }
        return entry
      }
      const unavailableCooling = (candidate, now) => {
        const entry = channelEntryOf(candidate, now)
        return entry !== null && entry.kind === 'unavailable'
      }
      const earliestTransientRecovery = (now) => {
        let earliest = null
        for (const candidate of order) {
          const entry = channelFailures.get(channelHealthKey(provider, candidate))
          if (entry === undefined || entry.until <= now || entry.kind === 'unavailable') continue
          if (earliest === null || entry.until < earliest) earliest = entry.until
        }
        return earliest
      }
      const sleepAbortable = (ms) => new Promise((resolve) => {
        if (signal && signal.aborted === true) { resolve(false); return }
        let settled = false
        let timer = null
        const onAbort = () => finish(false)
        const finish = (ok) => {
          if (settled) return
          settled = true
          if (timer !== null) clearTimeout(timer)
          if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort)
          resolve(ok)
        }
        timer = setTimeout(() => finish(true), ms)
        if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true })
      })
      const outcomeFrom = (list, fallbackChunk, fallbackError) => {
        if (list.length === 0) return { chunk: fallbackChunk, error: fallbackError }
        if (list.length === 1) {
          const one = list[0]
          return {
            chunk: one.chunk !== null ? one.chunk : fallbackChunk,
            error: one.error !== null ? one.error : fallbackError,
          }
        }
        const message = formatChannelFailures(provider, list)
        const first = list[0]
        if (first.chunk !== null) {
          const reason = first.chunk.reason || {}
          const failureObject = reason.failure && typeof reason.failure === 'object' ? reason.failure : null
          return {
            chunk: { ...first.chunk, reason: { ...reason, failure: failureObject ? { ...failureObject, message } : { message } } },
            error: null,
          }
        }
        const error = new Error(message)
        if (first.error && typeof first.error === 'object') {
          for (const field of ['name', 'code', 'status', 'statusCode']) {
            if (first.error[field] === undefined) continue
            try { error[field] = field === 'name' ? String(first.error.name) : first.error[field] } catch { /* metadata only */ }
          }
        }
        return { chunk: null, error }
      }
      const markRetryExhausted = (outcome) => {
        if (budgetMs <= 0) return outcome
        if (outcome.chunk !== null && outcome.chunk.reason && outcome.chunk.reason.failure && typeof outcome.chunk.reason.failure === 'object') {
          return { ...outcome, chunk: { ...outcome.chunk, reason: { ...outcome.chunk.reason, failure: { ...outcome.chunk.reason.failure, code: 'CHANNEL_RETRY_EXHAUSTED' } } } }
        }
        if (outcome.error && typeof outcome.error === 'object') {
          try { outcome.error.code = 'CHANNEL_RETRY_EXHAUSTED' } catch { /* metadata only */ }
        }
        return outcome
      }
      const startGenerator = (model) => {
        if (model === requested && !firstChainedUsed) {
          firstChainedUsed = true
          return firstChained
        }
        const llm = ctx.get('llm') || ctx.llm || null
        if (!llm || typeof llm.stream !== 'function') return null
        const alternate = { ...options, provider, model }
        reroutedStreamOptions.add(alternate)
        streamRetryDepth.set(alternate, (streamRetryDepth.get(options) || 0) + 1)
        return llm.stream(alternate)
      }
      while (true) {
        if (signal && signal.aborted === true) break
        const now = Date.now()
        const model = order.find((candidate) => {
          if (attempted.has(candidate)) return false
          const entry = channelEntryOf(candidate, now)
          if (entry === null) return true
          if (entry.kind === 'unavailable') return false
          return round > 0
        })
        if (model === undefined) {
          const hadAttemptInRound = attempted.size > 0
          const anyCandidate = order.some((candidate) => !unavailableCooling(candidate, now))
          const recoveryAt = earliestTransientRecovery(now)
          if (budgetMs > 0 && anyCandidate) {
            const exponential = Math.min(settings.channelRetryMaxDelayMs, settings.channelRetryBaseMs * 2 ** Math.min(round, 10))
            const backoff = Math.max(0, Math.round(exponential * (1 + (Math.random() - 0.5) * 0.2)))
            let waitMs = backoff
            if (round === 0 && !hadAttemptInRound && recoveryAt !== null) waitMs = Math.max(waitMs, recoveryAt - now + 50)
            const remaining = deadline - now
            if (remaining <= 0) break
            if (round === 0 && !hadAttemptInRound && recoveryAt !== null && recoveryAt > deadline) break
            waitMs = Math.min(waitMs, remaining)
            logChannelFallback('suspend', provider, sessionId, {
              round: round + 1, waitMs, until: new Date(now + waitMs).toISOString(),
              from: lastModel, error: safeLogText(lastError).slice(0, 220),
            })
            const slept = await sleepAbortable(waitMs)
            if (!slept) break
            round += 1
            attempted = new Set()
            continue
          }
          break
        }
        attempted.add(model)
        lastModel = model
        const generator = startGenerator(model)
        if (generator === null || typeof generator[Symbol.asyncIterator] !== 'function') {
          recordFailure(model, 'channel stream unavailable', null, new Error('channel stream unavailable'))
          lastError = 'channel stream unavailable'
          previousModel = model
          break
        }
        if (lastError !== '') {
          logChannelFallback('retry', provider, sessionId, { from: previousModel, to: model, error: safeLogText(lastError).slice(0, 220) })
        }
        let sawContent = false
        let failure = null
        try {
          for await (const chunk of generator) {
            const isContent = chunk && (chunk.type === 'text-delta' || chunk.type === 'block-end')
            if (isContent) sawContent = true
            const errorFinish = chunk && chunk.type === 'finish' && chunk.reason && chunk.reason.kind === 'error'
            if (errorFinish) {
              const message = String((chunk.reason.failure && chunk.reason.failure.message) || chunk.reason.kind)
              if (isChannelFallbackError(chunk.reason.failure || message, model)) {
                noteChannelFailure(provider, model, chunk.reason.failure || message)
                if (!sawContent) {
                  failure = message
                  recordFailure(model, message, chunk, null)
                  lastError = message
                  previousModel = model
                  break
                }
                if (injectChannelRecovery(sessionId, provider, model, message, Date.now(), options && options.signal)) {
                  yield { type: 'finish', reason: { kind: 'stop' } }
                  return
                }
              }
            }
            if (chunk && chunk.type === 'finish') {
              if (!chunk.reason || chunk.reason.kind !== 'error') {
                channelFailures.delete(channelHealthKey(provider, model))
                if (typeof sessionId === 'string') channelRecoveries.delete(sessionId)
              }
              yield chunk
              return
            }
            yield chunk
          }
        } catch (error) {
          const message = String((error && error.message) || error || '')
          if (isChannelFallbackError(error || message, model)) {
            noteChannelFailure(provider, model, error || message)
            if (!sawContent) {
              failure = message
              recordFailure(model, message, null, error)
              lastError = message
              previousModel = model
            } else if (injectChannelRecovery(sessionId, provider, model, message, Date.now(), options && options.signal)) {
              yield { type: 'finish', reason: { kind: 'stop' } }
              return
            } else {
              throw error
            }
          } else {
            throw error
          }
        }
        if (failure === null) {
          channelFailures.delete(channelHealthKey(provider, model))
          if (typeof sessionId === 'string') channelRecoveries.delete(sessionId)
          return
        }
      }
      let finalFailures = failures
      if (finalFailures.length === 0) {
        const cached = []
        for (const candidate of order) {
          const entry = channelFailures.get(channelHealthKey(provider, candidate))
          if (entry === undefined) continue
          const message = String(entry.error || 'channel unavailable')
          cached.push({ model: candidate, message, chunk: null, error: new Error(message) })
        }
        finalFailures = cached
      }
      if (finalFailures.length === 0) {
        const message = 'all model channels failed on ' + provider + ': no channel attempt was possible'
        finalFailures = [{ model: requested || 'unknown', message, chunk: null, error: new Error(message) }]
      }
      const attempts = finalFailures.map((entry) => ({ model: entry.model, error: safeLogText(entry.message).slice(0, 500) }))
      logChannelFallback('exhausted', provider, sessionId, { model: lastModel, error: safeLogText(lastError).slice(0, 220), attempts, rounds: round + 1 })
      const outcome = markRetryExhausted(outcomeFrom(finalFailures, null, null))
      if (outcome.chunk !== null) yield outcome.chunk
      else if (outcome.error !== null) throw outcome.error
    })()
  }

  ctx.on('llm/stream', (options, next) => {
    // Declared in the handler scope on purpose: the generator returned below is created outside
    // the try block, so a `const` declared inside it would be invisible there (ReferenceError).
    let callSession = null
    let callProvider = null
    try {
      callProvider = options && typeof options.provider === 'string' ? options.provider : null
      // A failed call is remembered per session: the probe must not read "a call happened" as
      // "the call succeeded".
      callSession = options && typeof options.sessionId === 'string' ? options.sessionId : null
      lastTurnErrorBySession.delete(callSession)
      lastTurnError = null
      lastCall = {
        provider: options && typeof options.provider === 'string' ? options.provider : null,
        model: options && typeof options.model === 'string' ? options.model : null,
        sessionId: options && typeof options.sessionId === 'string' ? options.sessionId : null,
        at: Date.now(),
      }
      if (callSession !== null) {
        lastCallBySession.set(callSession, lastCall)
        while (lastCallBySession.size > 256) {
          const oldest = lastCallBySession.keys().next()
          if (oldest.done === true) break
          lastCallBySession.delete(oldest.value)
        }
      }
    } catch { /* never break a call */ }
    try {
      const llm = ctx.get('llm') || ctx.llm || null
      if (llm && typeof llm.stream === 'function' && callProvider !== null && callSession !== null && !reroutedStreamOptions.has(options)) {
        const target = chooseStreamReroute(callSession, callProvider, options, Date.now())
        if (target !== null && target.provider !== callProvider) {
          const rerouted = { ...options, provider: target.provider, model: target.model || options.model }
          reroutedStreamOptions.add(rerouted)
          return llm.stream(rerouted)
        }
      }
    } catch { /* reroute is best effort; fall through to the frozen provider */ }
    let chained = next()
    try {
      if (callProvider !== null && chained && typeof chained[Symbol.asyncIterator] === 'function' && !reroutedStreamOptions.has(options)) {
        chained = withModelChannelFallback(callProvider, callSession, options, chained)
      }
    } catch { /* keep raw stream if channel discovery is unavailable */ }
    // The waterfall hands back a stream; watch it for a terminal failure without consuming it.
    try {
      if (chained && typeof chained[Symbol.asyncIterator] === 'function') {
        return (async function* observed() {
          // for-await forwards return() to the upstream generator, so a cancelled turn still runs
          // its cleanup; it does not forward throw(), which is why the catch below is explicit.
          const session = callSession
          const trackedProvider = typeof callProvider === 'string' ? callProvider : null
          // Just before dispatch, a near-wall frozen key may have acquired more in-flight holds
          // since the last poll. Refresh that one key asynchronously; if it is now at the wall and
          // another key is available, reroute this still-unstarted stream instead of sending it.
          let confirmedResetting = false
          if (trackedProvider !== null && session !== null && !reroutedStreamOptions.has(options)) {
            try {
              const row = poolSnapshot === null ? null : (poolSnapshot.keys || []).find((entry) => entry && entry.provider === trackedProvider)
              const preHealth = row === undefined || row === null ? null : budgetHealth(row, Date.now())
              const mustRefresh = row === undefined || row === null || row.ok === false || preHealth.resetting || !preHealth.measured
                || preHealth.headroom === null || preHealth.headroom <= DISPATCH_SAFETY_UNITS + 1
              if (mustRefresh) {
                const fresh = await reader.refreshProvider(trackedProvider)
                // A failed quota probe is not evidence that the key is unusable. Never replace a
                // known row with an ok:false/empty one and reroute because of a probe outage.
                if (fresh && fresh.ok !== false) {
                  replaceSnapshotRow(fresh)
                  confirmedResetting = budgetHealth(fresh, Date.now()).resetting
                  const target = chooseStreamReroute(session, trackedProvider, options, Date.now())
                  if (target !== null && target.provider !== trackedProvider) {
                  const llm = ctx.get('llm') || ctx.llm || null
                  if (llm && typeof llm.stream === 'function') {
                    const rerouted = { ...options, provider: target.provider, model: target.model || options.model }
                    reroutedStreamOptions.add(rerouted)
                    for await (const chunk of llm.stream(rerouted)) yield chunk
                    return
                  }
                  }
                }
              }
            } catch { /* fall through to the frozen key */ }
          }
          // Reset-buffer boundary: the quota row is still rolling over (old gateway bucket can reject
          // for minutes). If no healthy alternative can take this step, suspend BEFORE dispatch until
          // the fresh poll proves the window active, instead of sending a request known to 422.
          if (confirmedResetting && trackedProvider !== null && session !== null && !reroutedStreamOptions.has(options)) {
            const target = chooseStreamReroute(session, trackedProvider, options, Date.now())
            const llm = ctx.get('llm') || ctx.llm || null
            if (target !== null && target.provider !== trackedProvider && llm && typeof llm.stream === 'function') {
              const rerouted = { ...options, provider: target.provider, model: target.model || options.model }
              reroutedStreamOptions.add(rerouted)
              for await (const chunk of llm.stream(rerouted)) yield chunk
              return
            }
            await waitForResetReady(trackedProvider, null, options && options.signal ? options.signal : null)
          }
          // LM-01: strict single-flight at dispatch as well as in pre-step. If last-mile mode is
          // active and this conversation does not own the gate (for example the gate expired
          // during a slow pre-step refresh), wait to acquire it before starting the stream.
          if (trackedProvider !== null && trackedProvider.startsWith('ustc-') && trackedProvider !== PROVIDER && poolSnapshot !== null && Array.isArray(poolSnapshot.keys) && poolInLastMile(poolSnapshot.keys, Date.now())) {
            const lastMileNowAtDispatch = () => poolSnapshot !== null && Array.isArray(poolSnapshot.keys) && poolInLastMile(poolSnapshot.keys, Date.now())
            if (!ownsLastMileGate(session)) {
              await waitForLastMileGate(session, trackedProvider, lastMileNowAtDispatch)
            }
            if (ownsLastMileGate(session) && lastMileGate !== null && !lastMileGate.streaming) {
              lastMileGate.provider = trackedProvider
              renewLastMileGate(session, Date.now())
            }
          }
          if (trackedProvider !== null) {
            noteStreamStart(trackedProvider, session)
            noteRequestStart(trackedProvider)
          }
          let sawContent = false
          let lastUsage = null
          let sawVisibleContent = false
          try {
            for await (const chunk of chained) {
              if (chunk && chunk.type === 'usage' && chunk.usage && typeof chunk.usage === 'object') lastUsage = chunk.usage
              if (chunk && (chunk.type === 'text-delta' || chunk.type === 'tool-call-delta'
                || (chunk.type === 'block-end' && !(chunk.block && chunk.block.type === 'reasoning')))) {
                sawVisibleContent = true
              }
              if (chunk && (chunk.type === 'text-delta' || chunk.type === 'block-end')) sawContent = true
              if (chunk && (chunk.type === 'text-delta' || chunk.type === 'block-end') && typeof session === 'string') {
                probeTextSeen.add(session)
              }
              if (chunk && chunk.type === 'finish' && chunk.reason
                && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) {
                lastTurnError = {
                  sessionId: session,
                  error: String((chunk.reason.failure && chunk.reason.failure.message) || chunk.reason.kind).slice(0, 120),
                }
                // Auto review sends one extra request per tool call, so a key can be rejected for
                // request rate while its token budget still looks empty. Learn it from the failure,
                // and for a spent window take the recovery instant from that window's own reset.
                {
                  const now = Date.now()
                  const entry = poolSnapshot === null ? null
                    : (poolSnapshot.keys || []).find((row) => row && row.provider === callProvider) || null
                  const status = upstreamStatusOf(lastTurnError.error)
                  const hold = status === 422 ? budgetHoldUntilForMessage(entry, lastTurnError.error, now) : null
                  noteRateLimit(callProvider, lastTurnError.error, now, hold)
                  logRateLimitFailure(callProvider, session, lastTurnError.error, now)
                  noteUserBudgetHit(callProvider, lastTurnError.error, entry, now)
                  if (typeof callProvider === 'string' && (rateLimitedFor(callProvider, now) > 0 || userBudgetHitFor(callProvider, now) !== null)) {
                    scheduleMoveLiveAgentsOff(callProvider, 'failover')
                  }
                  // 3.33.0: if the upstream refused BEFORE emitting any content (422 budget /
                  // pre-lock or 429), transparently retry this same step on another healthy key.
                  // The host never sees the transient error, so one-step lag/pre-lock no longer
                  // turns into a failed turn. Only the final outcome (or a mid-stream error after
                  // content) is yielded to the host.
                  const retryDepth = streamRetryDepth.get(options) || 0
                  if (!sawContent && typeof trackedProvider === 'string' && session !== null
                    && retryDepth < 5
                    && (status === 422 || status === 429)) {
                    try {
                      const llm = ctx.get('llm') || ctx.llm || null
                      if (llm && typeof llm.stream === 'function') {
                        const target = chooseStreamReroute(session, trackedProvider, options, now, true)
                        let retryTarget = target !== null && target.provider !== trackedProvider ? target : null
                        // Reset-buffer 422: local row has the new bucket but upstream refused using the old
                        // one. If no other key can take the step, wait for the window to finish rolling over
                        // and retry the same key transparently.
                        if (retryTarget === null && status === 422) {
                          const resetId = resetBufferWindowIdForMessage(entry, lastTurnError.error, now)
                          if (resetId !== null) {
                            const ready = await waitForResetReady(trackedProvider, resetId, options && options.signal ? options.signal : null)
                            if (ready !== null) retryTarget = { provider: trackedProvider, model: options.model }
                          }
                        }
                        // Last-mile: a 422 may be only a pre-authorisation hold that did not fit the
                        // last few dollars. A fresh poll can prove the key still has > $1 settled room;
                        // retry the SAME key once with its new (usually smaller) hold. This is the
                        // difference between leaving $1-3 stranded and actually crossing 99%.
                        if (retryTarget === null && status === 422 && poolSnapshot !== null && poolInLastMile(poolSnapshot.keys, now)) {
                          try {
                            const fresh = await reader.refreshProvider(trackedProvider)
                            if (fresh && fresh.ok !== false) {
                              const clean = { ...fresh, rateLimited: false }
                              const fh = budgetHealth(clean, Date.now())
                              // This poll was explicitly issued AFTER the 422, so it is authoritative
                              // even if both events share the same millisecond timestamp. A settled
                              // headroom above $1 proves the rejection was only a pre-lock hold.
                              if (usable(clean) && fh.measured && !fh.resetting && fh.headroom !== null && fh.headroom > DRAINED_REMAINING_UNITS && inFlightOf(trackedProvider) <= 1) { // own failed stream still counts 1 until finally
                                rateLimitedUntil.delete(trackedProvider)
                                budgetRateLimited.delete(trackedProvider)
                                userBudgetHits.delete(trackedProvider)
                                // Re-decorate once after deleting the provisional holds so blocked/user-window
                                // overrides from the first (pre-clear) poll are not left on the row.
                                let retryRow = clean
                                try {
                                  const again = await reader.refreshProvider(trackedProvider)
                                  if (again && again.ok !== false) retryRow = { ...again, rateLimited: false, blocked: false }
                                } catch { /* keep clean */ }
                                replaceSnapshotRow(retryRow)
                                retryTarget = { provider: trackedProvider, model: options.model }
                              }
                            }
                          } catch { /* fall through to the original failure */ }
                        }
                        if (retryTarget !== null) {
                          const retried = { ...options, provider: retryTarget.provider, model: retryTarget.model || options.model }
                          reroutedStreamOptions.add(retried)
                          streamRetryDepth.set(retried, retryDepth + 1)
                          for await (const retryChunk of llm.stream(retried)) yield retryChunk
                          return
                        }
                      }
                    } catch { /* propagate the original failure chunk below */ }
                  }
                }
              }
              // The plugin has finished its own pool/rate-limit decisions above.
              // Translate only USTC terminal signals that DSH cannot otherwise
              // recognize, immediately before the chunk reaches the host.
              const normalized = normalizeTerminalFinish({
                provider: callProvider,
                options,
                purpose: options && typeof options.purpose === 'string' ? options.purpose : null,
                chunk,
                outputTokens: lastUsage && typeof lastUsage.outputTokens === 'number' ? lastUsage.outputTokens : null,
                sawVisibleContent,
                settings,
              })
              if (normalized.decision !== null) logSignalNormalize(normalized.decision, callProvider, session, options)
              yield normalized.chunk
            }
          } catch (error) {
            lastTurnError = { sessionId: session, error: String(error && (error.message || error)).slice(0, 120) }
            {
              const now = Date.now()
              const entry = poolSnapshot === null ? null
                : (poolSnapshot.keys || []).find((row) => row && row.provider === callProvider) || null
              const status = upstreamStatusOf(lastTurnError.error)
              const hold = status === 422 ? budgetHoldUntilForMessage(entry, lastTurnError.error, now) : null
              noteRateLimit(callProvider, lastTurnError.error, now, hold)
              logRateLimitFailure(callProvider, session, lastTurnError.error, now)
              noteUserBudgetHit(callProvider, lastTurnError.error, entry, now)
              if (typeof callProvider === 'string' && (rateLimitedFor(callProvider, now) > 0 || userBudgetHitFor(callProvider, now) !== null)) {
                scheduleMoveLiveAgentsOff(callProvider, 'failover')
              }
            }
            // A provider can surface its 422 by throwing instead of yielding a finish:error chunk.
            // Apply the same transparent retry here: healthy alternative first, otherwise suspend
            // this step until a resetting budget window completes its rollover.
            const thrownStatus = upstreamStatusOf(lastTurnError.error)
            const retryNow = Date.now()
            const catchRetryDepth = streamRetryDepth.get(options) || 0
            if (!sawContent && typeof trackedProvider === 'string' && session !== null
              && catchRetryDepth < 5 && (thrownStatus === 422 || thrownStatus === 429)) {
              try {
                const llm = ctx.get('llm') || ctx.llm || null
                if (llm && typeof llm.stream === 'function') {
                  const target = chooseStreamReroute(session, trackedProvider, options, retryNow, true)
                  let retryTarget = target !== null && target.provider !== trackedProvider ? target : null
                  if (retryTarget === null && thrownStatus === 422) {
                    const row = poolSnapshot === null ? null
                      : (poolSnapshot.keys || []).find((entry) => entry && entry.provider === trackedProvider) || null
                    const resetId = resetBufferWindowIdForMessage(row, lastTurnError.error, retryNow)
                    if (resetId !== null) {
                      const ready = await waitForResetReady(trackedProvider, resetId, options && options.signal ? options.signal : null)
                      if (ready !== null) retryTarget = { provider: trackedProvider, model: options.model }
                    }
                  }
                  if (retryTarget !== null) {
                    const retried = { ...options, provider: retryTarget.provider, model: retryTarget.model || options.model }
                    reroutedStreamOptions.add(retried)
                    streamRetryDepth.set(retried, catchRetryDepth + 1)
                    for await (const retryChunk of llm.stream(retried)) yield retryChunk
                    return
                  }
                }
              } catch { /* propagate the original failure below */ }
            }
            if (typeof session === 'string') lastTurnErrorBySession.set(session, lastTurnError)
            throw error
          } finally {
            if (trackedProvider !== null) noteStreamEnd(trackedProvider, session)
          }
        })()
      }
    } catch { /* fall through to the raw stream */ }
    return chained
  })
  // Row sync must never run inside the apply/HMR transaction: every edit is rejected with
  // "HMR transactions cannot be nested", and retrying on a timer inside that window keeps
  // failing. So the sync is lazy (first pre-step, first route call) and the throttle only
  // counts a pass that actually succeeded.
  let rowsSyncedAt = 0
  let rowsSyncing = false
  const ROW_RETRY_MS = 30_000
  // 3.38.4: the gateway's /v1/models is the source of truth for channel variants such as
  // deepseek-flash-3. Keep discovery best-effort and cached; provider rows merge what it finds.
  const MODEL_CATALOG_TTL_MS = 10 * 60_000
  const MODEL_CATALOG_RETRY_MS = 60_000
  let upstreamModelIds = []
  let upstreamModelIdsAt = 0
  let upstreamModelIdsAttemptAt = 0
  const discoverUpstreamModelIds = async (force = false) => {
    if (process.env.NODE_TEST_CONTEXT) return upstreamModelIds
    const now = Date.now()
    if (!force && now - upstreamModelIdsAttemptAt < MODEL_CATALOG_RETRY_MS) return upstreamModelIds
    if (!force && upstreamModelIdsAt !== 0 && now - upstreamModelIdsAt < MODEL_CATALOG_TTL_MS) return upstreamModelIds
    upstreamModelIdsAttemptAt = now
    try {
      const store = ctx.get('credentials')
      if (!store || typeof store.resolve !== 'function') return upstreamModelIds
      const rawBase = Array.isArray(settings.baseURLs) && settings.baseURLs.length > 0
        ? settings.baseURLs[0] : 'https://api.llm.ustc.edu.cn'
      const base = siteBaseURL(rawBase)
      if (base === null) return upstreamModelIds
      const timeout = Number.isFinite(settings.requestTimeoutMs) && settings.requestTimeoutMs > 0
        ? settings.requestTimeoutMs : 15_000
      for (const key of keysFromConfig({ keys: ownKeys() })) {
        if (key.enabled === false) continue
        let secret = ''
        try {
          const resolved = await store.resolve(key.credential)
          secret = resolved && typeof resolved.value === 'string' ? resolved.value.trim() : ''
        } catch { secret = '' }
        if (secret === '') continue
        try {
          const body = await fetchJson(buildEndpoint(base, 'v1/models'), secret, timeout)
          const ids = Array.isArray(body && body.data)
            ? body.data.map((item) => (item && typeof item.id === 'string' ? item.id.trim() : '')).filter((id) => id !== '')
            : []
          if (ids.length > 0) {
            upstreamModelIds = [...new Set(ids)]
            upstreamModelIdsAt = Date.now()
            return upstreamModelIds
          }
        } catch { /* try the next key; discovery is optional */ }
      }
    } catch { /* discovery must never break row sync */ }
    return upstreamModelIds
  }
  /**
   * Adopt the USTC provider rows a profile already has.
   *
   * Without this the pool only knew the keys someone added through its own card: a profile that
   * already had five `ustc-*` rows kept them visible but never scheduled them, so "quota runs
   * out, switch keys" silently did nothing. Rows the user deleted stay deleted (removed list).
   */
  const autoAdoptRows = async () => {
    let rows = []
    try {
      const editor = ctx.get('configEditor')
      rows = editor && typeof editor.configuration === 'function' ? editor.configuration() : []
    } catch { return 0 }
    const existing = new Set(keysFromConfig({ keys: ownKeys() }).map((key) => String(key.id)))
    const store = ctx.get('credentials')
    const additions = []
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || !row.entry || !row.entry.options || row.entry.options.name !== '@deepseek-ai/dsh-llm-pi-ai') continue
      const providers = row.entry.options.config && row.entry.options.config.providers
      if (!providers || typeof providers !== 'object') continue
      for (const [providerId, definition] of Object.entries(providers)) {
        if (typeof providerId !== 'string' || !providerId.startsWith('ustc-')) continue
        // The legacy bridge row is not a key; its ref belongs to the retired manager.
        if (providerId === PROVIDER) continue
        const ref = definition && typeof definition.apiKeyEnv === 'string' ? definition.apiKeyEnv.trim() : ''
        if (ref === '' || ref === 'USTC_POOL_LB_EDGE_TOKEN') continue
        const base = definition && typeof definition.baseURL === 'string' ? definition.baseURL.trim() : ''
        let parsed = null
        try { parsed = new URL(base) } catch { continue }
        if (parsed.protocol !== 'https:' || parsed.hostname !== 'api.llm.ustc.edu.cn') continue
        const id = providerId.slice('ustc-'.length)
        if (id === '' || existing.has(id) || removedKeyIds.has(id)) continue
        // Only adopt a row whose credential actually resolves: a row pointing at a missing
        // secret would become another phantom key.
        let usable = false
        try {
          const resolved = store && typeof store.resolve === 'function' ? await store.resolve(ref) : null
          usable = resolved !== null && resolved !== undefined
            && typeof resolved.value === 'string' && resolved.value.trim() !== ''
        } catch { usable = false }
        if (usable !== true) continue
        const label = typeof definition.displayName === 'string' && definition.displayName !== ''
          ? definition.displayName
          : id
        additions.push({ id, label, credential: ref })
        existing.add(id)
      }
    }
    if (additions.length === 0) return 0
    let added = 0
    try {
      const persisted = await persistKeys(ctx, (keys) => keys.concat(additions), config && Array.isArray(config.keys) ? config.keys : [])
      if (persisted.ok === true) added = additions.length
    } catch { added = 0 }
    return added
  }

  const ensureRows = async (force = false) => {
    if (rowsSyncing) return
    const nowRows = Date.now()
    const catalogDue = force === true || (upstreamModelIdsAt === 0
      ? nowRows - upstreamModelIdsAttemptAt >= MODEL_CATALOG_RETRY_MS
      : nowRows - upstreamModelIdsAt >= MODEL_CATALOG_TTL_MS)
    if (force !== true && rowsSyncedAt !== 0 && nowRows - rowsSyncedAt < ROW_RETRY_MS && !catalogDue) return
    rowsSyncing = true
    const startedAt = keyGeneration
    try { await autoAdoptRows() } catch { /* adoption is best effort */ }
    if (catalogDue || upstreamModelIds.length === 0) {
      try { await discoverUpstreamModelIds(catalogDue) } catch { /* kept previous catalog */ }
    }
    let allOk = true
    try {
      for (const key of keysFromConfig({ keys: ownKeys() })) {
        let result
        try {
          result = await syncKeyRow(ctx, { id: key.id, label: key.label, ref: key.credential, models: upstreamModelIds })
        } catch (error) {
          result = { ok: false, reason: String(error && (error.message || error)).slice(0, 120) }
        }
        if (keyGeneration !== startedAt) return
        if (result.ok !== true && result.unchanged !== true) allOk = false
        const record = { id: key.id, credential: key.credential, ...result, at: Date.now() }
        const at = poolRowResults.findIndex((entry) => entry.id === key.id)
        if (at >= 0) poolRowResults[at] = record
        else poolRowResults.push(record)
      }
      // A pass that hit the transaction window must be retried, so it does not count as done.
      rowsSyncedAt = allOk ? Date.now() : 0
    } finally {
      rowsSyncing = false
    }
  }
  // One late attempt covers a plugin that was loaded outside any transaction.
  ctx.effect(() => {
    const timer = setTimeout(() => { void ensureRows(true) }, 3000)
    return () => clearTimeout(timer)
  }, 'dsh-ustc-quota: pool provider rows')
  /**
   * Whether the legacy `ustc-lb` row already resolves to a real pool credential.
   *
   * A retired manager leaves sessions selecting a provider whose adapter is gone. Re-pointing
   * that row at a live key (the compat bridge) keeps those sessions working, which is what makes
   * retiring safe even when a cold conversation's selection cannot be read.
   */
  const legacyAliased = () => {
    try {
      const editor = ctx.get('configEditor')
      const rows = editor && typeof editor.configuration === 'function' ? editor.configuration() : null
      if (!Array.isArray(rows)) return null
      for (const row of rows) {
        if (!row || !row.entry || !row.entry.options || row.entry.options.name !== '@deepseek-ai/dsh-llm-pi-ai') continue
        const providers = row.entry.options.config && row.entry.options.config.providers
        if (!providers || typeof providers !== 'object') continue
        const definition = providers[PROVIDER]
        // Keep looking: the alias may live in a later pi-ai row.
        if (definition === undefined || definition === null) continue
        const ref = typeof definition.apiKeyEnv === 'string' ? definition.apiKeyEnv : ''
        if (!ref.startsWith('USTC_POOL_')) return false
        let host = ''
        try {
          const parsed = new URL(typeof definition.baseURL === 'string' ? definition.baseURL : '')
          if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') return false
          host = parsed.hostname
        } catch { return false }
        // Compare the parsed host: a startsWith test accepted a look-alike domain.
        if (host !== 'api.llm.ustc.edu.cn') return false
        return { ok: true, ref, models: new Set((Array.isArray(definition.models) ? definition.models : []).map((m) => m && m.id)) }
      }
      return false
    } catch { return null }
  }

  /** Model ids declared by one provider row, so a rotation cannot point at a missing model. */
  const providerModelIds = (providerId) => {
    try {
      const editor = ctx.get('configEditor')
      const rows = editor && typeof editor.configuration === 'function' ? editor.configuration() : null
      if (!Array.isArray(rows)) return null
      for (const row of rows) {
        if (!row || !row.entry || !row.entry.options || row.entry.options.name !== '@deepseek-ai/dsh-llm-pi-ai') continue
        const providers = row.entry.options.config && row.entry.options.config.providers
        if (!providers || typeof providers !== 'object') continue
        const definition = providers[providerId]
        if (!definition || typeof definition !== 'object') continue
        const ids = new Set()
        for (const model of Array.isArray(definition.models) ? definition.models : []) {
          if (model && typeof model.id === 'string') ids.add(model.id)
        }
        return ids
      }
      return null
    } catch { return null }
  }
  const dropCache = () => { providerCache = null; providerCacheAt.value = 0 }
  registerPoolApi(ctx, {
    routeBase: '/plugins/dsh-ustc-quota',
    readKeys: ownKeys,
    readKeysState: ownKeysState,
    isDesktop: () => isDesktopHost(ctx),
    seedKeys: () => (config && Array.isArray(config.keys) ? config.keys : []),
    // Any change invalidates the cached provider set; otherwise a freshly added key stays
    // unselectable and a deleted one stays selectable for the TTL.
    onChange: (kind, detail) => {
      if (kind === 'delete') {
        keyGeneration += 1
        removedKeyIds = readRemovedIds()
        // Move live conversations off the deleted key NOW. The host captures a step's model
        // selection before agent/pre-step runs, so a migration decided in pre-step only takes
        // effect on the following step -- the next request after a delete would still be sent to
        // the provider row that was just removed and fail (R-S6-1, 2026-12-15). Selecting the new
        // provider here, before the next step is prepared, is the only point where the host will
        // actually use it.
        const deletedId = detail && typeof detail.id === 'string' ? detail.id : null
        if (deletedId !== null) {
          try {
            const registry = ctx.get('agents')
            const live = registry && typeof registry.list === 'function' ? registry.list() : []
            const deletedProvider = 'ustc-' + deletedId
            const snapshotKeys = poolSnapshot === null ? [] : (poolSnapshot.keys || [])
            const allowedNow = poolProviders()
            for (const agent of Array.isArray(live) ? live : []) {
              try {
                const current = agent && agent.model && typeof agent.model.current === 'function' ? agent.model.current() : null
                if (!current || current.provider !== deletedProvider) continue
                if (!agent.model || typeof agent.model.select !== 'function') continue
                const pick = pickPoolKey(snapshotKeys, null, allowedNow)
                if (pick === null || pick.provider === deletedProvider) continue
                const sessionId = agent.session && typeof agent.session.id === 'string' ? agent.session.id : null
                agent.model.select({
                  provider: pick.provider,
                  model: current.model,
                  ...(current.reasoningEffort === undefined ? {} : { reasoningEffort: current.reasoningEffort }),
                })
                const moveAt = Date.now()
                if (sessionId !== null) setSticky(sessionId, pick.provider, { at: moveAt })
                lastPoolMove = { sessionId, from: deletedProvider, to: pick.provider, reason: 'deleted', changed: true, delegated: false, depth: 0, step: 0, at: moveAt }
                noteMove(lastPoolMove)
              } catch { /* one bad agent must not stop the delete */ }
            }
          } catch { /* no agent registry available */ }
        }
      }
      dropCache()
      // Apply the local change at once: the pre-step hook runs on the very next step, possibly
      // before the async rebuild below finishes. Without this the hook still saw the key as
      // enabled for one step and kept selecting it (2026-12-15 field report).
      if (kind === 'enable' && detail && typeof detail.id === 'string' && typeof detail.enabled === 'boolean') {
        enabledOverride.set('ustc-' + detail.id, detail.enabled === true)
        const providerId = 'ustc-' + detail.id
        try {
          const at = Date.now()
          appendSwitchLog({
            type: 'enable', phase: detail.enabled === true ? 'enable' : 'disable', enabled: detail.enabled === true,
            provider: providerId, local: true, at, iso: new Date(at).toISOString(), logSchema: 2,
            pluginVersion: PLUGIN_VERSION, instanceId: currentInstanceId, sessionId: null,
          })
        } catch { /* telemetry must never break toggle */ }
        if (poolSnapshot && Array.isArray(poolSnapshot.keys)) {
          poolSnapshot = {
            ...poolSnapshot,
            keys: poolSnapshot.keys.map((entry) => (entry && entry.provider === providerId
              ? { ...entry, enabled: detail.enabled === true }
              : entry)),
          }
        }
      }
      // The hook decides from poolSnapshot, which is refreshed on a timer. Rebuild it now so a
      // block/unblock applies to the very next step instead of the next poll cycle. Force it: a
      // plain call joins whatever build is already in flight (the 60s timer's), and that build
      // was started before this change, so it still says the key is enabled.
      snapshotGeneration += 1
      const wantGeneration = snapshotGeneration
      void reader.snapshot(true, 'zh')
        .then((snap) => {
          if (wantGeneration < appliedSnapshotGeneration) return
          if (snap && Array.isArray(snap.keys)) {
            poolSnapshot = snap
            appliedSnapshotGeneration = wantGeneration
          }
        })
        .catch(() => {})
      // Blocking a key must take effect at once: the rotation tick is 5 minutes away, and a
      // conversation created in between makes its first call on the key we just blocked
      // (the host fixes a step's selection before the pre-step hook can move it).
      if (kind === 'enable' && detail && detail.enabled === false) {
        // 3.32.0: a locally disabled key is unusable immediately; push live agents off it now, not
        // one step after their next pre-step (selection was already captured for the current step).
        moveLiveAgentsOff('ustc-' + detail.id, 'blocked')
        void rotateDefault().catch(() => {})
      }
    },
    guard: guardRequest,
    reject: rejectGuard,
  })
  // Every agent — top-level or delegated child — gets its key here.
  //
  // A subagent inherits the parent's provider at creation (dsh-subagent
  // parentAgentOptionsForDelegation) and the controller's selectModel refuses child sessions
  // with a subagent-ownership error, but the agent's own model cursor is writable: appending
  // a model/selection event is exactly what the model picker does. Doing it in pre-step means
  // the very step about to run already uses the chosen key.
  // Async: a near-wall key forces one extra quota poll before this step decides, so the pool
  // moves the conversation off a key that is already at its limit instead of after it errors.
  // R-A (2026-12-16 field report). The host captures a step's modelSelection right after the
  // inbox claim and BEFORE the agent/pre-step waterfall runs:
  //   const claimed = this.inbox.claim(target, position.turn); const selection = this.model.current();
  //   ... waterfall('agent/pre-step', { ... modelSelection: selection }, ...)
  // so an agent.model.select() made in pre-step only takes effect on the NEXT step. When a
  // conversation woke after a long idle with its recorded selection on a key that had since hit
  // its wall, the first request went to the exhausted key and failed with 422 (two sessions at
  // 23:48-23:49 on wmw/wjh). The inbox emits 'agent/inbox/claimed' synchronously inside claim(),
  // BEFORE the selection is captured, so selecting here takes effect on THIS very step. The
  // handler stays synchronous on purpose: it runs inside inbox.claim(); it decides from the
  // cached snapshot and never awaits.
  ctx.on('agent/inbox/claimed', (payload) => {
    try {
      const agent = payload && payload.agent ? payload.agent : null
      if (!agent || !agent.model || typeof agent.model.current !== 'function') return
      if (poolSnapshot === null) return
      ensureStickyLoaded()
      const current = agent.model.current()
      if (!current || typeof current.provider !== 'string' || !current.provider.startsWith('ustc-') || current.provider === PROVIDER) return
      const sessionId = agent.session && typeof agent.session.id === 'string' ? agent.session.id : null
      if (sessionId !== null && payload && typeof payload.turn === 'number' && Number.isFinite(payload.turn)) sessionTurn.set(sessionId, payload.turn)
      observeExternalProvider(sessionId, current.provider, { agent, turn: payload && payload.turn, step: 0 })
      let recorded = null
      try { recorded = typeof agent.model.recordedSelection === 'function' ? agent.model.recordedSelection() : null } catch { recorded = null }
      const firstStep = sessionId === null || (poolSticky.get(sessionId) === undefined && recorded === null)
      const now = Date.now()
      // Strict last-mile gate runs in pre-step; claim-time leases would block the gate holder's
      // target choices for 10s, so claims only choose a cursor here and never hold a lease in last-mile.
      const inLastMileNow = poolSnapshot !== null && poolInLastMile(poolSnapshot.keys, now)
      const wasRemoved = (provider) => typeof provider === 'string' && removedKeyIds.has(provider.replace(/^ustc-/, ''))
      const snapshotKeys = (poolSnapshot === null ? [] : (poolSnapshot.keys || []))
        .filter((entry) => entry === null || typeof entry === 'undefined' || !wasRemoved(entry.provider))
        .map((entry) => {
          if (!entry) return entry
          const recoveredHold = clearRecoveredBudgetHold(entry, Date.now(), poolInLastMile(poolSnapshot && poolSnapshot.keys, Date.now()) ? DRAINED_REMAINING_UNITS : null)
          let row = recoveredHold && entry.rateLimited === true ? { ...entry, rateLimited: false } : entry
          row = reviveBlockedRow(row, typeof now === 'number' ? now : Date.now())
          if (enabledOverride.has(entry.provider) && row.enabled !== enabledOverride.get(entry.provider)) {
            row = { ...row, enabled: enabledOverride.get(entry.provider) }
          }
          row = { ...row, rpmUsed: requestsLastMinute(entry.provider, now), inflight: inFlightOf(entry.provider) }
          if (rateLimitedFor(entry.provider, now) <= 0) return row.rateLimited === true ? { ...row, rateLimited: false } : row
          return row.rateLimited === true ? row : { ...row, rateLimited: true }
        })
      const allowed = (() => {
        const raw = poolProviders()
        if (removedKeyIds.size === 0) return raw
        const filtered = new Set()
        for (const provider of raw) if (!wasRemoved(provider)) filtered.add(provider)
        return filtered
      })()
      const depth = agent && agent.options && Number.isFinite(agent.options.subagentDepth) ? agent.options.subagentDepth : 0
      const decision = nextSelectionFor(current, snapshotKeys, sessionId, {
        allowed,
        delegated: depth > 0,
        fresh: firstStep,
        previouslyPooled: (() => {
          if (removedKeyIds.size === 0) return poolOwnedEver
          const union = new Set(poolOwnedEver)
          for (const id of removedKeyIds) union.add('ustc-' + id)
          return union
        })(),
        now,
        // Synchronous hook: the target cannot be re-polled before the next step.
        reserveTargetMargin: MIGRATE_TARGET_MARGIN_UNITS + 2,
      })
      if (decision === null) return
      // STICKY-01: commit the final affinity exactly once, with the same timestamp as the switch
      // record (a fresh allocation that happens to inherit its best key is a stay but still needs
      // its affinity persisted for subsequent steps).
      if (sessionId !== null) setSticky(sessionId, decision.provider, { at: now })
      if (decision.changed !== true) {
        // In last-mile, even staying on the inherited/current key takes the single-flight lease.
        if (decision.reason === 'last-mile' || inLastMileNow) {
          noteAllocation(decision.provider, sessionId)
        }
        return
      }
      if (sessionId !== null) {
        appliedByPool.set(sessionId, decision.provider)
        if (decision.reason === 'reserve' || decision.reason === 'rpm') noteVoluntaryLeave(sessionId, current.provider, now)
      }
      agent.model.select({
        provider: decision.provider,
        model: decision.model,
        ...(decision.reasoningEffort === undefined ? {} : { reasoningEffort: decision.reasoningEffort }),
      })
      noteAllocation(decision.provider, sessionId)
      lastPoolMove = { sessionId, from: current.provider, to: decision.provider, reason: decision.reason, changed: true, delegated: depth > 0, depth, step: 0, at: now }
      noteMove(lastPoolMove)
    } catch (error) {
      // Never break a claim, but never hide the failure either.
      lastStepError = { error: String(error && (error.message || error)).slice(0, 160), at: Date.now() }
    }
  })

  /**
   * Replace one provider row in poolSnapshot IN PLACE, preserving its order and every other row.
   * The fresh row comes from reader.refreshProvider(), which decorates it exactly like a full
   * snapshot (derived 24h, holds, pressure) since 3.32.0.
   */
  const replaceSnapshotRow = (fresh) => {
    if (fresh === null || fresh === undefined || typeof fresh.provider !== 'string') return
    const currentRows = poolSnapshot !== null && Array.isArray(poolSnapshot.keys) ? poolSnapshot.keys : []
    const at = currentRows.findIndex((entry) => entry && entry.provider === fresh.provider)
    const keys = at >= 0 ? currentRows.map((entry, i) => (i === at ? fresh : entry)) : [...currentRows, fresh]
    poolSnapshot = { ...(poolSnapshot || {}), keys }
  }

  ctx.on('agent/pre-step', async ({ agent, step, turn }, next) => {
    // Cheap no-op unless the last pass failed; this is what eventually repairs a row the HMR
    // transaction rejected during startup.
    void ensureRows()
    try {
      // Load persisted conversation affinity before anything reads poolSticky (the pin check below
      // reads it too). Without this a plugin reload made every live conversation look new.
      ensureStickyLoaded()
      let current = agent && agent.model && typeof agent.model.current === 'function' ? agent.model.current() : null
      // Declared before first use: referencing a const above its declaration throws a TDZ
      // ReferenceError, which the catch-all below would swallow -- and then the pool silently
      // makes no decision at all (2026-12-14: this is why valentines recorded zero moves).
      // Apply rate limits that were learned since the snapshot was built: a 422/429 one second
      // ago must not survive until the next poll.
      // A key deleted a moment ago is still in the cached snapshot and in the cached provider
      // discovery. Drop it here so the very next step moves off it instead of stranding the
      // conversation on a key whose row is gone.
      const wasRemoved = (provider) => typeof provider === 'string'
        && removedKeyIds.has(provider.replace(/^ustc-/, ''))
      let snapshotKeys = (poolSnapshot === null ? [] : (poolSnapshot.keys || []))
        .filter((entry) => entry === null || typeof entry === 'undefined' || !wasRemoved(entry.provider))
        .map((entry) => {
          if (!entry) return entry
          const recoveredHold = clearRecoveredBudgetHold(entry, Date.now(), poolInLastMile(poolSnapshot && poolSnapshot.keys, Date.now()) ? DRAINED_REMAINING_UNITS : null)
          let row = recoveredHold && entry.rateLimited === true ? { ...entry, rateLimited: false } : entry
          row = reviveBlockedRow(row, typeof now === 'number' ? now : Date.now())
          if (enabledOverride.has(entry.provider) && row.enabled !== enabledOverride.get(entry.provider)) {
            row = { ...row, enabled: enabledOverride.get(entry.provider) }
          }
          row = { ...row, rpmUsed: requestsLastMinute(entry.provider, Date.now()), inflight: inFlightOf(entry.provider) }
          if (rateLimitedFor(entry.provider, Date.now()) <= 0) return row.rateLimited === true ? { ...row, rateLimited: false } : row
          return row.rateLimited === true ? row : { ...row, rateLimited: true }
        })
      const sessionId = agent && agent.session && typeof agent.session.id === 'string' ? agent.session.id : null
      if (sessionId !== null && typeof turn === 'number' && Number.isFinite(turn)) sessionTurn.set(sessionId, turn)
      // The pool snapshot is polled on a timer, so a key that just crossed the wall still looks
      // fine for up to a minute -- which is how a conversation ended up failing with 422/429
      // before the pool noticed. When the key we are on is close to the wall, poll once more
      // (at most every 10s) and decide on the fresh numbers.
      const currentId = current && typeof current.provider === 'string' ? current.provider : null
      observeExternalProvider(sessionId, currentId, { agent, step, turn })
      // Pool-wide last-mile gate: acquire BEFORE any refresh/await/decision and hold it until
      // this step's stream ends (noteStreamEnd). Strict single-flight eliminates concurrent holds
      // on the last dollars, including 8-conversation bursts over 5 near-empty keys.
      // LM-01: the gate is renewed after every await below and re-verified before dispatch, so a
      // slow quota refresh can never let this step outlive its gate and dispatch concurrently.
      const isLastMileNow = () => poolSnapshot !== null && Array.isArray(poolSnapshot.keys) && poolInLastMile(poolSnapshot.keys, Date.now())
      if (currentId !== null && currentId.startsWith('ustc-') && currentId !== PROVIDER && isLastMileNow()) {
        await waitForLastMileGate(sessionId, currentId, isLastMileNow)
      }
      // Single-flight early lock in last-mile mode: take the current key's lease synchronously
      // before any await/refresh so two conversations cannot both decide to stay and race holds.
      if (currentId !== null && poolSnapshot !== null && poolInLastMile(poolSnapshot.keys, Date.now())) {
        const earlyRow = (poolSnapshot.keys || []).find((row) => row && row.provider === currentId)
        const earlyHealth = earlyRow ? budgetHealth(earlyRow, Date.now()) : null
        if (earlyHealth !== null && earlyHealth.measured && !earlyHealth.resetting && earlyHealth.headroom !== null
          && earlyHealth.headroom > DRAINED_REMAINING_UNITS && !lastMileBusy(currentId, Date.now(), sessionId)) {
          noteAllocation(currentId, sessionId)
        }
      }
      // R-S1: on a conversation's first step the pool would otherwise re-allocate and override the
      // key the user set as their default. If the conversation already sits on that key, it is the
      // user's choice, not an allocation: pin it (the wall still overrides, see nextSelectionFor).
      if (currentId !== null && currentId.startsWith('ustc-') && currentId !== PROVIDER
        && (sessionId === null ? false : poolSticky.get(sessionId) === undefined)) {
        try {
          const defaults = ctx.get('agentDefaultModel')
          const chosen = defaults && typeof defaults.currentSelection === 'function' ? defaults.currentSelection() : null
          if (chosen && chosen.provider === currentId) pinSessionProvider(sessionId)
        } catch { /* no default selection available */ }
      }
      const gapMs = noteActivity(sessionId, Date.now())
      // Resume means "this conversation was not running": its key may have been spent by
      // someone else in the meantime. Verify that one key, then decide -- if it still has
      // headroom the conversation keeps it, so the prompt cache is not disturbed.
      if (currentId !== null && (gapMs >= RESUME_REFRESH_MS || poolSnapshot === null)) {
        try {
          const fresh = await reader.refreshProvider(currentId)
          replaceSnapshotRow(fresh)
        } catch { /* keep the cached view */ }
        renewLastMileGate(sessionId, Date.now())
      }
      // Near-wall freshness: the cached snapshot can be up to a minute old. When the key we are on
      // is near its absolute reserve (or close to its legacy ratio wall), poll it once more (at
      // most every 10s) before deciding. The row is refreshed silently; a failed poll keeps the
      // previous reading. 3.32.0: measured rows use budgetHealth(row).near (surplus <= $1 above
      // the $3 reserve), not the old 85%-of-any-window trigger.
      const nearRow = poolSnapshot === null ? null : (poolSnapshot.keys || []).find((entry) => entry && entry.provider === currentId)
      const nearHealth = nearRow !== null && nearRow !== undefined ? budgetHealth(nearRow, Date.now()) : null
      const nearHeadroom = nearHealth && nearHealth.headroom !== null ? nearHealth.headroom : null
      const nearWallNow = nearHealth !== null && (nearHealth.near || (nearHeadroom !== null && nearHeadroom <= LAST_MILE_ENTER_UNITS))
      const nearInterval = nearHeadroom !== null && nearHeadroom <= LAST_MILE_ENTER_UNITS ? 1_000 : 10_000
      const lastNearRefresh = currentId === null ? undefined : lastNearWallRefreshAt.get(currentId)
      const nearRefreshNow = Date.now()
      if (currentId !== null && nearWallNow
        && (lastNearRefresh === undefined || nearRefreshNow - lastNearRefresh >= nearInterval)) {
        lastNearWallRefreshAt.set(currentId, nearRefreshNow)
        try {
          const fresh = await reader.refreshProvider(currentId)
          replaceSnapshotRow(fresh)
        } catch { /* keep the cached view */ }
        renewLastMileGate(sessionId, Date.now())
      }
      // Last-mile freshness: every call here is near the final dollars, so a stale settled/raw
      // reading is dangerous. Refresh the current key every step and the whole (tiny) pool at a bounded cadence.
      const snapshotNow = Date.now()
      const snapshotInLastMile = poolSnapshot !== null && poolInLastMile(poolSnapshot.keys, snapshotNow)
      if (currentId !== null && snapshotInLastMile) {
        try {
          const fresh = await reader.refreshProvider(currentId)
          if (fresh && fresh.ok !== false) replaceSnapshotRow(fresh)
        } catch { /* keep the cached row */ }
        renewLastMileGate(sessionId, Date.now())
      }
      if (snapshotInLastMile && snapshotNow - lastLastMileRefreshAt >= LAST_MILE_REFRESH_MS) {
        lastLastMileRefreshAt = snapshotNow
        const rowsToRefresh = (poolSnapshot.keys || []).filter((row) => row && typeof row.provider === 'string')
        await Promise.all(rowsToRefresh.map(async (row) => {
          try {
            const fresh = await reader.refreshProvider(row.provider)
            if (fresh && fresh.ok !== false) replaceSnapshotRow(fresh)
          } catch { /* keep the cached row */ }
        }))
        renewLastMileGate(sessionId, Date.now())
      }
      // A sibling's 422 can run the fail-safe microtask while this pre-step awaits the resume /
      // near-wall refresh above. Re-read the model cursor before deciding: using the captured
      // pre-await current made pre-step overwrite the failover choice and logged a stale 'from'
      // (3.32.0 25-day stress: 19 races).
      if (agent && agent.model && typeof agent.model.current === 'function') {
        const latest = agent.model.current()
        if (latest && typeof latest.provider === 'string') current = latest
      }
      observeExternalProvider(sessionId, current && current.provider, { agent, step, turn })
      // Rebuild the decision view from the (possibly just refreshed) snapshot: the first mapping
      // above was taken before the resume/near-wall polls and must not decide on stale numbers.
      snapshotKeys = (poolSnapshot === null ? [] : (poolSnapshot.keys || []))
        .filter((entry) => entry === null || typeof entry === 'undefined' || !wasRemoved(entry.provider))
        .map((entry) => {
          if (!entry) return entry
          const recoveredHold = clearRecoveredBudgetHold(entry, Date.now(), poolInLastMile(poolSnapshot && poolSnapshot.keys, Date.now()) ? DRAINED_REMAINING_UNITS : null)
          let row = recoveredHold && entry.rateLimited === true ? { ...entry, rateLimited: false } : entry
          row = reviveBlockedRow(row, typeof now === 'number' ? now : Date.now())
          if (enabledOverride.has(entry.provider) && row.enabled !== enabledOverride.get(entry.provider)) {
            row = { ...row, enabled: enabledOverride.get(entry.provider) }
          }
          row = { ...row, rpmUsed: requestsLastMinute(entry.provider, Date.now()), inflight: inFlightOf(entry.provider) }
          if (rateLimitedFor(entry.provider, Date.now()) <= 0) return row.rateLimited === true ? { ...row, rateLimited: false } : row
          return row.rateLimited === true ? row : { ...row, rateLimited: true }
        })
      const allowed = (() => {
        const raw = poolProviders()
        if (removedKeyIds.size === 0) return raw
        const filtered = new Set()
        for (const provider of raw) if (!wasRemoved(provider)) filtered.add(provider)
        return filtered
      })()
      const depth = agent && agent.options && Number.isFinite(agent.options.subagentDepth) ? agent.options.subagentDepth : 0
      // A conversation is new when the pool has never seen it: no sticky entry yet. `step` cannot
      // answer this -- dsh-agent-loop resets step to 0 whenever the driver wakes, so step <= 1
      // recurs after every idle pause, and treating that as "new" re-allocated the conversation on
      // every user message (2026-12-15 field report: a manual key kept being switched).
      // If affinity is missing (first run after an update, or a lost file), the host's own record
      // still tells an established conversation from a brand-new one: a session has a recorded
      // model selection only after someone (the pool or the user) selected a model on it. A new
      // conversation has none and inherits the agent default, so only it gets a fresh allocation.
      const recordedSelection = (() => {
        try {
          const model = agent && agent.model
          return model && typeof model.recordedSelection === 'function' ? model.recordedSelection() : null
        } catch { return null }
      })()
      const firstStep = sessionId === null || (poolSticky.get(sessionId) === undefined && recordedSelection === null)
      const previouslyPooledFn = () => {
        // Deleted-but-still-in-use counts as pool-owned: the row is gone, which is exactly why
        // this conversation has to move.
        if (removedKeyIds.size === 0) return poolOwnedEver
        const union = new Set(poolOwnedEver)
        for (const id of removedKeyIds) union.add('ustc-' + id)
        return union
      }
      const selectionOptions = { allowed, delegated: depth > 0, fresh: firstStep, previouslyPooled: previouslyPooledFn() }
      let decision = nextSelectionFor(current, snapshotKeys, sessionId, selectionOptions)
      // Last-mile waiting: with more conversations than tiny-remaining keys, never dispatch a
      // second concurrent hold onto an owned key or surface a predictable 422. Wait (bounded)
      // until a free last-mile slot appears, refreshing the tiny pool while waiting.
      if (snapshotInLastMile) {
        const deadline = Date.now() + 30_000
        let lastWaitRefresh = 0
        for (;;) {
          const nowCheck = Date.now()
          if (!isLastMileNow()) {
            // Last-mile ended while waiting (e.g. a window reset). Release a provisional gate we
            // still own so the next last-mile episode starts clean.
            if (lastMileGate !== null && lastMileGate.owner === sessionId && !lastMileGate.streaming) lastMileGate = null
            break
          }
          const decisionProvider = decision ? decision.provider : null
          const currentRowNow = snapshotKeys.find((row) => row && row.provider === current.provider) || null
          const currentHead = currentRowNow ? budgetHealth(currentRowNow, nowCheck).headroom : null
          const currentNeedsOut = currentRowNow === null || !usable(currentRowNow) || currentHead === null || currentHead <= DRAINED_REMAINING_UNITS || lastMileBusy(current.provider, nowCheck, sessionId)
          const targetRowNow = decisionProvider === null ? null : (snapshotKeys.find((row) => row && row.provider === decisionProvider) || null)
          const targetHead = targetRowNow ? budgetHealth(targetRowNow, nowCheck).headroom : null
          const decisionUsable = targetRowNow !== null && usable(targetRowNow) && targetHead !== null && targetHead > DRAINED_REMAINING_UNITS
          const targetBusy = decisionProvider !== null && decisionProvider !== current.provider && lastMileBusy(decisionProvider, nowCheck, sessionId)
          const stuck = decision === null ? true : ((decisionProvider === current.provider && currentNeedsOut)
            || !decisionUsable || targetBusy)
          const heldByOther = lastMileGateHeldByOther(sessionId, nowCheck)
          const haveGate = ownsLastMileGate(sessionId)
          if (!heldByOther && !stuck) {
            if (!haveGate) {
              // LM-01: the gate expired or was taken while we refreshed. Re-enter the FIFO queue
              // and wait; never dispatch on a stale claim. Re-evaluate after re-acquiring.
              await waitForLastMileGate(sessionId, current.provider, isLastMileNow)
              continue
            }
            if (lastMileGate !== null && lastMileGate.owner === sessionId && !lastMileGate.streaming) {
              lastMileGate.provider = decision.provider
              renewLastMileGate(sessionId, nowCheck)
            }
            break
          }
          if (!heldByOther && Date.now() >= deadline) {
            // Bounded wait for a free target: all keys drained/busy can still let this step try
            // after 30s (existing emergency behaviour), but it must hold the single-flight gate.
            if (!haveGate) {
              await waitForLastMileGate(sessionId, current.provider, isLastMileNow)
              continue
            }
            break
          }
          // Gate belongs to another session, or a free target has not appeared yet: keep waiting.
          // A deadline never lets this step bypass someone else's single-flight gate.
          await new Promise((resolve) => setTimeout(resolve, 45))
          renewLastMileGate(sessionId, Date.now())
          const refreshNow = Date.now()
          if (poolSnapshot !== null && refreshNow - lastWaitRefresh >= 180) {
            lastWaitRefresh = refreshNow
            await Promise.all((poolSnapshot.keys || []).filter((row) => row && typeof row.provider === 'string').map(async (row) => {
              try {
                const fresh = await reader.refreshProvider(row.provider)
                if (fresh && fresh.ok !== false) replaceSnapshotRow(fresh)
              } catch { /* keep row */ }
            }))
            renewLastMileGate(sessionId, Date.now())
          }
          snapshotKeys = (poolSnapshot === null ? [] : (poolSnapshot.keys || []))
            .filter((entry) => entry === null || typeof entry === 'undefined' || !wasRemoved(entry.provider))
            .map((entry) => {
              if (!entry) return entry
              const recoveredHold = clearRecoveredBudgetHold(entry, Date.now(), DRAINED_REMAINING_UNITS)
              let row = recoveredHold && entry.rateLimited === true ? { ...entry, rateLimited: false } : entry
              row = reviveBlockedRow(row, Date.now())
              if (enabledOverride.has(entry.provider) && row.enabled !== enabledOverride.get(entry.provider)) row = { ...row, enabled: enabledOverride.get(entry.provider) }
              row = { ...row, rpmUsed: requestsLastMinute(entry.provider, Date.now()), inflight: inFlightOf(entry.provider) }
              if (rateLimitedFor(entry.provider, Date.now()) <= 0) return row.rateLimited === true ? { ...row, rateLimited: false } : row
              return row.rateLimited === true ? row : { ...row, rateLimited: true }
            })
          const latestSel = agent && agent.model && typeof agent.model.current === 'function' ? agent.model.current() : null
          if (latestSel && typeof latestSel.provider === 'string') current = latestSel
          decision = nextSelectionFor(current, snapshotKeys, sessionId, { ...selectionOptions, now: Date.now(), fresh: firstStep, previouslyPooled: previouslyPooledFn() })
        }
      }
      if (decision !== null) {
        // A cached target snapshot can be up to one poll interval old. Reserve/migrate moves are
        // optional optimisations; re-poll the chosen target once before committing so a stale
        // reading cannot move a conversation onto a key that has meanwhile fallen inside its
        // reserve (overload v2: 2 such reserve moves out of 1,193). If the recheck says stay, the
        // target is no longer comfortable, or another hook changed the model cursor meanwhile,
        // do not apply the old decision.
        let finalDecision = decision
        if (decision.changed && decision.provider !== current.provider && (decision.reason === 'reserve' || decision.reason === 'migrate' || decision.reason === 'last-mile' || decision.reason === 'unhealthy')) {
          try {
            const fresh = await reader.refreshProvider(decision.provider)
            renewLastMileGate(sessionId, Date.now())
            if (fresh && fresh.ok !== false) {
              replaceSnapshotRow(fresh)
              const recheckedKeys = snapshotKeys.map((row) => (row && row.provider === decision.provider ? fresh : row))
              let latest = current
              try {
                const nowSel = agent && agent.model && typeof agent.model.current === 'function' ? agent.model.current() : null
                if (nowSel && typeof nowSel.provider === 'string') latest = nowSel
              } catch { /* keep current */ }
              if (latest.provider === current.provider) {
                finalDecision = nextSelectionFor(latest, recheckedKeys, sessionId, {
                  allowed, delegated: depth > 0, fresh: firstStep,
                  previouslyPooled: (() => {
                    if (removedKeyIds.size === 0) return poolOwnedEver
                    const union = new Set(poolOwnedEver)
                    for (const id of removedKeyIds) union.add('ustc-' + id)
                    return union
                  })(),
                  now: Date.now(),
                })
              } else {
                finalDecision = null
              }
            }
          } catch { /* keep original decision if the extra poll failed */
            renewLastMileGate(sessionId, Date.now())
          }
        }
        // LM-01 final guard: immediately before commit/dispatch, verify the gate again. If it was
        // lost while we rechecked the target (or expired during a long poll), wait to re-acquire
        // and re-evaluate against the latest snapshot; never call next() on a stale gate claim.
        if (poolSnapshot !== null && Array.isArray(poolSnapshot.keys) && poolInLastMile(poolSnapshot.keys, Date.now())
          && !ownsLastMileGate(sessionId)) {
          await waitForLastMileGate(sessionId, finalDecision ? finalDecision.provider : current.provider, isLastMileNow)
          renewLastMileGate(sessionId, Date.now())
          if (finalDecision !== null) {
            let latest = current
            try {
              const nowSel = agent && agent.model && typeof agent.model.current === 'function' ? agent.model.current() : null
              if (nowSel && typeof nowSel.provider === 'string') latest = nowSel
            } catch { /* keep current */ }
            if (latest.provider === current.provider) {
              const rowsAfterGate = (poolSnapshot === null ? [] : (poolSnapshot.keys || []))
                .filter((entry) => entry === null || typeof entry === 'undefined' || !wasRemoved(entry.provider))
                .map((entry) => {
                  if (!entry) return entry
                  const recoveredHold = clearRecoveredBudgetHold(entry, Date.now(), poolInLastMile(poolSnapshot && poolSnapshot.keys, Date.now()) ? DRAINED_REMAINING_UNITS : null)
                  let row = recoveredHold && entry.rateLimited === true ? { ...entry, rateLimited: false } : entry
                  row = reviveBlockedRow(row, Date.now())
                  if (enabledOverride.has(entry.provider) && row.enabled !== enabledOverride.get(entry.provider)) row = { ...row, enabled: enabledOverride.get(entry.provider) }
                  row = { ...row, rpmUsed: requestsLastMinute(entry.provider, Date.now()), inflight: inFlightOf(entry.provider) }
                  if (rateLimitedFor(entry.provider, Date.now()) <= 0) return row.rateLimited === true ? { ...row, rateLimited: false } : row
                  return row.rateLimited === true ? row : { ...row, rateLimited: true }
                })
              finalDecision = nextSelectionFor(latest, rowsAfterGate, sessionId, {
                allowed, delegated: depth > 0, fresh: firstStep,
                previouslyPooled: previouslyPooledFn(),
                now: Date.now(),
              })
            } else {
              finalDecision = null
            }
          }
        }
        if (finalDecision !== null) {
          if (lastMileGate !== null && lastMileGate.owner === sessionId && !lastMileGate.streaming) lastMileGate.provider = finalDecision.provider
          if (lastMileGate !== null && lastMileGate.owner === sessionId && !lastMileGate.streaming && poolSnapshot !== null && !poolInLastMile(poolSnapshot.keys, Date.now())) {
            lastMileGate = null
          }
          if (finalDecision.changed) {
            appliedByPool.set(sessionId, finalDecision.provider)
            if (sessionId !== null && (finalDecision.reason === 'reserve' || finalDecision.reason === 'rpm')) noteVoluntaryLeave(sessionId, current.provider, Date.now())
            agent.model.select({
              provider: finalDecision.provider,
              model: finalDecision.model,
              ...(finalDecision.reasoningEffort === undefined ? {} : { reasoningEffort: finalDecision.reasoningEffort }),
            })
            // The stream this decision starts is not visible in quota numbers yet: hold the target
            // as busy so the next fresh allocation in a burst goes to a different key.
            releaseLastMileLease(current.provider, sessionId)
            noteAllocation(finalDecision.provider, sessionId)
          } else if (finalDecision.reason === 'last-mile') {
            noteAllocation(finalDecision.provider, sessionId)
          } else if (isLastMileNow() && finalDecision.provider === current.provider) {
            // Staying on a tiny-remaining key also takes the single-flight lease so another
            // conversation cannot dispatch a concurrent hold onto the same last dollars.
            noteAllocation(finalDecision.provider, sessionId)
          }
          const moveAt = Date.now()
          // STICKY-01: the decision functions are pure; persist the final affinity once, with the
          // same timestamp as the switch record (or the retained stay).
          if (sessionId !== null) setSticky(sessionId, finalDecision.provider, { at: moveAt })
          lastPoolMove = { sessionId, from: current.provider, to: finalDecision.provider, reason: finalDecision.reason, changed: finalDecision.changed, delegated: depth > 0, depth, step, at: moveAt }
          noteMove(lastPoolMove)
        }
      }
    } catch (error) {
      // Never break a step, but never hide the failure either: a swallowed error here means the
      // pool silently stops balancing while the card still looks healthy.
      if (lastMileGate !== null && lastMileGate.owner === (agent && agent.session && agent.session.id) && !lastMileGate.streaming) lastMileGate = null
      try { const ix = lastMileGateQueue.findIndex((q) => q.sessionId === (agent && agent.session && agent.session.id)); if (ix >= 0) lastMileGateQueue.splice(ix, 1) } catch { /* ignore */ }
      lastStepError = { error: String(error && (error.message || error)).slice(0, 160), at: Date.now() }
    }
    return next()
  })
  // Keep a fresh snapshot for the pre-step hook without awaiting inside it.
  ctx.effect(() => {
    const refresh = () => {
      const wantGeneration = snapshotGeneration
      void reader.snapshot(false, 'zh').then((snap) => {
        // An older poll must not replace a snapshot taken after a local change.
        if (wantGeneration < appliedSnapshotGeneration) return
        poolSnapshot = snap && Array.isArray(snap.keys) ? snap : null
        appliedSnapshotGeneration = wantGeneration
      }).catch(() => {})
    }
    refresh()
    const timer = setInterval(refresh, 60_000)
    return () => clearInterval(timer)
  }, 'dsh-ustc-quota: pool snapshot cache')
  // New conversations inherit the agent default model, so that default is the only lever
  // the pool has over a conversation's FIRST call. Keep it on the least loaded key.
  let lastRotation = null
  // The last error thrown inside the pre-step hook; surfaced by /pool/last so a silent no-op
  // is visible instead of being mistaken for "nothing to do".
  let lastStepError = null
  // Which provider the pool itself last applied, per conversation: anything else on a pool key
  // came from the user, which is what R-S1's pin is for.
  const appliedByPool = new Map()
  const lastAppliedFor = (id) => (typeof id === 'string' ? appliedByPool.get(id) : undefined)
  const rotateDefault = async () => {
    try {
      lastRotation = null
      const snapshot = await reader.snapshot(false, 'zh')
      const pick = pickPoolKey(snapshot && snapshot.keys, null, poolProviders())
      if (pick === null) {
        lastRotation = { pick: null, reason: 'no-usable-key', changed: false, error: 'no-usable-key', at: Date.now() }
        return
      }
      const editor = ctx.get('configEditor')
      if (!editor || typeof editor.configuration !== 'function' || typeof editor.edit !== 'function') return
      const rows = editor.configuration()
      const target = (Array.isArray(rows) ? rows : []).find((row) => row && row.entry && row.entry.options
        && row.entry.options.name === '@deepseek-ai/dsh-agent-default-model')
      const entry = target && target.entry ? target.entry : null
      if (entry === null) return
      const composed = entry.options && entry.options.config && Object.keys(entry.options.config).length > 0
        ? entry.options.config
        : (target.override || {})
      // Only a default that already belongs to the pool (or the retired edge provider) may be
      // rotated: silently redirecting a user's own provider choice sends their traffic elsewhere.
      const currentProvider = typeof composed.provider === 'string' ? composed.provider : ''
      // A default still naming a pool provider whose row is gone (the user deleted that key) has
      // to move; leaving it means every new conversation starts on a provider the host cannot
      // resolve. A provider that was never ours is still left alone.
      const looksLikeOurs = currentProvider === PROVIDER
        || (currentProvider.startsWith('ustc-') && (poolOwnedEver.has(currentProvider) || poolProviders().has(currentProvider)))
      const vanished = currentProvider.startsWith('ustc-') && poolProviders().has(currentProvider) === false
      if (currentProvider !== '' && currentProvider !== PROVIDER && !looksLikeOurs && !vanished) {
        lastRotation = { pick: pick.provider, defaultProvider: currentProvider, reason: 'not-pool-managed', changed: false, error: null, at: Date.now() }
        return
      }
      // The target row must actually offer the model the default names, or every new conversation
      // fails at model resolution.
      const targetModels = providerModelIds(pick.provider)
      const wantedModel = typeof composed.model === 'string' ? composed.model : ''
      if (wantedModel !== '' && (targetModels === null || !targetModels.has(wantedModel))) {
        lastRotation = { pick: pick.provider, defaultProvider: currentProvider, reason: 'model-not-offered', changed: false, error: null, at: Date.now() }
        return
      }
      // Balance only when the default has to move.
      //
      // This used to jump to the least loaded key on every tick, which moved conversations that
      // were perfectly healthy onto another key every five minutes. That destroys the provider's
      // prompt cache for no benefit: a key at 9% does not need help from a key at 3%. Move only
      // when the current default is unusable -- blocked, failing, over the wall, or gone.
      const currentEntry = (Array.isArray(snapshot && snapshot.keys) ? snapshot.keys : [])
        .find((entry) => entry && entry.provider === currentProvider)
      const currentWorst = currentEntry === undefined
        ? null
        : Math.max(0, ...(Array.isArray(currentEntry.windows) ? currentEntry.windows : [])
          .map((window) => (window && typeof window.ratio === 'number' ? window.ratio : 0)), 0)
      const mustMove = mustRotateDefault(currentEntry, vanished)
      const pickEntry = (Array.isArray(snapshot && snapshot.keys) ? snapshot.keys : [])
        .find((entry) => entry && entry.provider === pick.provider) || null
      const pickHasRoom = pickEntry !== null && (hasMigrationRoom(pickEntry, Date.now())
        || (poolInLastMile(snapshot && snapshot.keys, Date.now()) && (lastMileHeadroom(pickEntry, Date.now()) || 0) > DRAINED_REMAINING_UNITS))
      if (mustMove && !pickHasRoom && !vanished && currentProvider.startsWith('ustc-') && currentProvider !== PROVIDER) {
        lastRotation = { pick: pick.provider, defaultProvider: composed.provider, reason: 'walled-no-better', changed: false, error: null, at: Date.now() }
        return
      }
      const changed = mustMove && composed.provider !== pick.provider
      let error = null
      if (changed) {
        try {
          await editor.edit(entry, (current) => Object.assign({}, current, { provider: pick.provider }))
        } catch (failure) {
          error = String(failure && (failure.message || failure)).slice(0, 160)
        }
      }
      lastRotation = {
        pick: pick.provider,
        defaultProvider: composed.provider,
        // `hold` means the default was left alone on purpose; the card shows it as "keeping".
        // `walled-no-better` is the different case where the default must move but every key is at
        // or over the wall, so the least-loaded pick is the one already in use. Reporting that as
        // pick.reason ("new"/"sticky") hid the reason behind an unrelated word.
        reason: mustMove ? (pick.provider === composed.provider ? 'walled-no-better' : pick.reason) : 'hold',
        changed,
        error,
        at: Date.now(),
      }
    } catch { /* rotation must never break the host */ }
  }
  ctx.effect(() => {
    // The provider rows are written a moment after apply, so rotating immediately always found
    // "no usable key" and then waited five minutes.
    const kick = [1500, 4000, 10000, 30000]
    const timers = kick.map((delay) => setTimeout(() => { void rotateDefault() }, delay))
    const interval = setInterval(() => { void rotateDefault() }, 5 * 60 * 1000)
    return () => { for (const t of timers) clearTimeout(t); clearInterval(interval) }
  }, 'dsh-ustc-quota: default model rotation')
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: POOL_ROWS_PATH,
    handler: guarded((request, response) => {
      runRoute(response, async () => {
        // Read-only on purpose: a GET may be triggered by a plain navigation, so it must not
        // write the profile. Use POST /pool/sync when a fresh pass is wanted.
        const body = JSON.stringify({ ok: true, rows: poolRowResults, configured: ownKeys().length, rotation: lastRotation })
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        response.end(body)
      })
    }, ['GET']),
  }), 'dsh-ustc-quota: pool rows')
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/plugins/dsh-ustc-quota/pool/sync',
    handler: guarded((request, response) => {
      runRoute(response, async () => {
        // Forcing a provider-row pass writes the profile, so it is a POST: never reachable by a
        // plain navigation or an image load.
        await ensureRows(true)
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ ok: true, rows: poolRowResults }))
      })
    }, ['POST']),
  }), 'dsh-ustc-quota: pool sync')
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/plugins/dsh-ustc-quota/pool/last',
    handler: guarded((request, response) => {
      const body = JSON.stringify({
        ok: true, last: lastCall, move: lastPoolMove, moves: poolMoves.slice(0, 25),
        // A silent no-op used to look exactly like "nothing to do": report the hook's own state.
        stepError: lastStepError, snapshotReady: poolSnapshot !== null, counts: moveCounts,
        rateLimits: rateLimitEvents.slice(0, 20),
        switchLog: switchLogFilePath(),
        // Diagnostics for the 2026-12-15 S6 report: a deleted key kept being kept as pinned on the
        // real host while the unit test migrated. Expose the removed set and the snapshot rows the
        // hook would see, so the next window can tell which side is stale.
        removedIds: Array.from(removedKeyIds),
        snapshotKeys: poolSnapshot === null || !Array.isArray(poolSnapshot.keys) ? null
          : poolSnapshot.keys.map((k) => ({ p: k.provider, e: k.enabled !== false, ok: k.ok !== false })),
      })
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      response.end(body)
    }, ['GET']),
  }), 'dsh-ustc-quota: pool last call')
  // Read the shared switch log (last N JSON lines) for fast debugging of key changes across sessions.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/plugins/dsh-ustc-quota/pool/switches',
    handler: guarded((request, response) => {
      let entries = []
      try {
        const file = switchLogFilePath()
        if (existsSync(file)) {
          const lines = readFileSync(file, 'utf8').trim().split('\n').slice(-200)
          for (const line of lines) { try { entries.push(JSON.parse(line)) } catch { /* skip partial line */ } }
        }
      } catch { /* empty tail */ }
      let limit = 50
      try { const v = new URL(request.url || '/', 'http://127.0.0.1').searchParams.get('limit'); if (v !== null && Number.isFinite(Number(v))) limit = Math.max(1, Math.min(200, Number(v))) } catch { /* default */ }
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      response.end(JSON.stringify({ ok: true, file: switchLogFilePath(), count: Math.min(entries.length, limit), entries: entries.slice(-limit) }))
    }, ['GET']),
  }), 'dsh-ustc-quota: pool switch log')
  // Migrate conversations that still point at the retired edge provider onto a real key.
  // This must run BEFORE that provider row is withdrawn, otherwise their next turn has no
  // adapter and fails outright.
  const agentSelection = (sessionId) => {
    try {
      const agents = ctx.get('agents')
      const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : null
      const model = agent && agent.model ? agent.model : null
      if (!model || typeof model.current !== 'function') return null
      const current = model.current()
      if (current === null || typeof current !== 'object' || typeof current.provider !== 'string') return null
      return {
        provider: current.provider,
        model: typeof current.model === 'string' ? current.model : null,
        reasoningEffort: typeof current.reasoningEffort === 'string' ? current.reasoningEffort : null,
      }
    } catch { return null }
  }
  const readSelection = (projections) => {
    if (projections === null || typeof projections !== 'object') return null
    // summaryFor returns { kind, asOfSeq, values } and the projection values live inside it.
    const bag = projections.values && typeof projections.values === 'object' ? projections.values : projections
    const raw = bag.modelSelection !== undefined ? bag.modelSelection : bag['modelSelection']
    if (raw === null || raw === undefined) return null
    const source = raw && typeof raw === 'object' && raw.value !== undefined && raw.ok !== undefined ? raw.value : raw
    // The projection's wire view is { lastUsed, next }; the internal fold is { lastUsed, pending }.
    const chosen = source && typeof source === 'object'
      ? (source.next ?? source.pending ?? source.lastUsed ?? source)
      : source
    if (chosen === null || typeof chosen !== 'object' || typeof chosen.provider !== 'string') return null
    return { provider: chosen.provider, model: typeof chosen.model === 'string' ? chosen.model : null, reasoningEffort: typeof chosen.reasoningEffort === 'string' ? chosen.reasoningEffort : null }
  }
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/plugins/dsh-ustc-quota/pool/sessions',
    handler: guarded((request, response) => {
      runRoute(response, async () => {
        const controller = ctx.get('sessionController')
        if (!controller || typeof controller.list !== 'function') {
          response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          response.end(JSON.stringify({ ok: false, reason: 'no-session-controller' }))
          return
        }
        const listed = await controller.list(undefined)
        const items = unpackSessions(listed)
        if (items === null) throw new Error('unexpected-session-list-shape')
        const body = JSON.stringify({
          ok: true,
          count: items.length,
          sessions: items.slice(0, 300).map((item) => ({
            id: item && item.sessionId ? item.sessionId : null,
            blank: item && item.blank === true,
            selection: agentSelection(item && item.sessionId ? item.sessionId : null) || readSelection(item && item.projections),
          })),
          palette: Object.fromEntries([...poolProviders()].map((provider, index) => [provider, index])),
        })
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        response.end(body)
      })
    }, ['GET']),
  }), 'dsh-ustc-quota: pool sessions')
  // Live concurrency for the card: tiny, read-only, local. The card polls it every few seconds
  // so key-label darkness follows in-flight streams without waiting for the 30s quota poll.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/plugins/dsh-ustc-quota/pool/inflight',
    handler: guarded((request, response) => {
      const keys = {}
      for (const provider of poolProviders()) keys[provider] = { inflight: inFlightOf(provider), allocating: recentAllocationsOf(provider), rpmUsed: requestsLastMinute(provider) }
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      response.end(JSON.stringify({ ok: true, at: Date.now(), keys }))
    }, ['GET']),
  }), 'dsh-ustc-quota: pool inflight')
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/plugins/dsh-ustc-quota/pool/migrate',
    handler: guarded((request, response) => {
      runRoute(response, async () => {
        const controller = ctx.get('sessionController')
        const migrated = []
        const failed = []
        const skipped = []
        let savedDefaultForRestore = null
        let defaultsForRestore = null
        let restoreError = null
        try {
          if (!controller || typeof controller.list !== 'function' || typeof controller.selectModel !== 'function') {
            throw new Error('no-session-controller')
          }
          const snapshot = await reader.snapshot(false, 'zh')
          const allowedProviders = poolProviders()
          // A migration must not depend on a successful quota poll: when the snapshot has no
          // usable row, fall back to a configured pool provider so old conversations can still
          // be moved off the retired one.
          let pick = pickPoolKey(snapshot && snapshot.keys, null, allowedProviders)
          // The fallback may only offer keys that are enabled and whose credential actually
          // resolves: migrating a conversation onto a disabled or credential-less key breaks it
          // just as surely as leaving it on the retired provider.
          const usableFallback = []
          {
            const store = ctx.get('credentials')
            for (const provider of [...allowedProviders].sort()) {
              const key = keysFromConfig({ keys: ownKeys() }).find((entry) => 'ustc-' + entry.id === provider)
              if (key === undefined || key.enabled === false) continue
              let resolves = false
              try {
                const resolved = store && typeof store.resolve === 'function' ? await store.resolve(key.credential) : null
                const value = resolved && typeof resolved.value === 'string' ? resolved.value.trim() : ''
                resolves = value !== ''
              } catch { resolves = false }
              if (!resolves) continue
              const models = providerModelIds(provider)
              if (models === null) continue
              usableFallback.push({ provider, models })
            }
          }
          if (pick === null) {
            // Same shape as pickPoolKey's return value: a bare string here made callers read
            // pick.provider as undefined, and every session then failed model resolution.
            const first = usableFallback[0]
            pick = first === undefined ? null : { provider: first.provider }
          }
          const pickProvider = pick !== null && typeof pick.provider === 'string' ? pick.provider : null
          if (pickProvider === null) throw new Error('no-usable-key')
          // The host saves every selectModel as the new global default. Migrating a conversation
          // must not redirect the user's own default, so snapshot it and put it back.
          const defaults = ctx.get('agentDefaultModel')
          defaultsForRestore = defaults
          try {
            if (defaults && typeof defaults.currentSelection === 'function') {
              const current = defaults.currentSelection()
              if (current && typeof current.provider === 'string') savedDefaultForRestore = current
            }
          } catch { savedDefaultForRestore = null }
          const listed = await controller.list(undefined)
          const items = unpackSessions(listed)
        if (items === null) throw new Error('unexpected-session-list-shape')
          for (const item of items) {
            const selection = agentSelection(item && item.sessionId ? item.sessionId : null) || readSelection(item && item.projections)
            const sessionId = item && item.sessionId ? item.sessionId : null
            if (sessionId === null) continue
            if (selection === null) {
              // A blank conversation has no selection at all and starts on the default model, so
              // it cannot be pointing at the retired provider; only content sessions are unknown.
              if (item && item.blank === true) continue
              skipped.push({ sessionId, reason: 'selection-unreadable' })
              continue
            }
            if (selection.provider !== 'ustc-lb') continue
            try {
              const wantedModel = selection.model || 'deepseek-flash'
              // The chosen key must actually declare this model, or the host rejects the
              // selection and the conversation stays on the retired provider.
              const matching = usableFallback.find((candidate) => candidate.models.has(wantedModel))
              const target = matching !== undefined ? matching.provider : pickProvider
              await controller.selectModel({
                sessionId,
                provider: target,
                model: wantedModel,
                ...(selection.reasoningEffort === null ? {} : { reasoningEffort: selection.reasoningEffort }),
              })
              migrated.push({ sessionId, provider: target })
            } catch (error) {
              failed.push({ sessionId, reason: String(error && (error.message || error)).slice(0, 120) })
            }
          }
        } catch (error) {
          failed.push({ reason: String(error && (error.message || error)).slice(0, 160) })
        }
        // The host saves every selectModel as the new global default and does it asynchronously,
        // so a value read here still looks unchanged. Restore unconditionally when anything was
        // migrated, then verify the write actually landed.
        let defaultRestored = null
        if (savedDefaultForRestore !== null && migrated.length > 0
          && defaultsForRestore && typeof defaultsForRestore.saveSelection === 'function') {
          try {
            await defaultsForRestore.saveSelection(savedDefaultForRestore)
            const after = typeof defaultsForRestore.currentSelection === 'function' ? defaultsForRestore.currentSelection() : null
            defaultRestored = after === null
              || (after.provider === savedDefaultForRestore.provider && after.model === savedDefaultForRestore.model)
            if (defaultRestored !== true) {
              // One retry: the previous save may still have been in flight.
              await defaultsForRestore.saveSelection(savedDefaultForRestore)
            }
          } catch (error) {
            defaultRestored = false
            restoreError = 'default-restore-failed:' + String(error && (error.message || error)).slice(0, 80)
          }
        }
        // Only a run that actually moved something proves anything; a later no-op must not erase
        // the proof of an earlier successful migration.
        // Proof requires a clean run: one unreadable conversation is exactly what the alias
        // gate would then mis-judge, so a partial migration must not authorise retirement.
        if (migrated.length > 0 && failed.length === 0 && skipped.length === 0 && defaultRestored !== false) {
          migrateProof = { at: Date.now(), migrated: migrated.length, failed: 0, skipped: 0 }
        }
        const body = JSON.stringify({
          ok: failed.length === 0 && skipped.length === 0 && defaultRestored !== false,
          migrated,
          failed,
          skipped,
          defaultRestored,
          restoreError,
        })
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        response.end(body)
      })
    }, ['POST']),
  }), 'dsh-ustc-quota: pool migrate')
  // Headless end-to-end probe: create a throwaway conversation and run one real turn, so the
  // pool can be verified without driving the UI.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/plugins/dsh-ustc-quota/pool/probe',
    handler: guarded((request, response) => {
      runRoute(response, async () => {
        const result = { ok: false }
        try {
          const controller = ctx.get('sessionController')
          if (!controller || typeof controller.create !== 'function' || typeof controller.prompt !== 'function') {
            throw new Error('no-session-controller')
          }
          // Callers may supply their own probe prompt (base64, because HTTP headers are
          // latin1): that is how a delegation can be triggered without driving the UI.
          const probeText = typeof request.headers['x-probe-b64'] === 'string' && request.headers['x-probe-b64'] !== ''
            ? Buffer.from(request.headers['x-probe-b64'], 'base64').toString('utf8')
            : '自动验收：请只回复 OK'
          // Reuse one conversation across probes: this host exposes no delete/archive, so a
          // fresh session per run would leave a trail in the sidebar forever.
          let sessionId = null
          if (probeSessionId !== null && typeof controller.list === 'function') {
            try {
              const listed = await controller.list(undefined)
              const items = Array.isArray(listed) ? listed : (listed && Array.isArray(listed.items) ? listed.items : [])
              if (items.some((item) => item && item.sessionId === probeSessionId)) sessionId = probeSessionId
            } catch { sessionId = null }
          }
          if (sessionId !== null) {
            result.reusedSession = true
          } else {
            const created = await controller.create({})
            sessionId = created && created.sessionId ? created.sessionId : null
            probeSessionId = sessionId
          }
          if (sessionId === null) throw new Error('create-returned-no-session')
          result.sessionId = sessionId
          const accepted = await controller.prompt({
            requestId: 'lb-probe-' + Date.now(),
            sessionId,
            mode: 'queue',
            content: [{ type: 'text', text: probeText }],
          }, new AbortController().signal)
          result.accepted = accepted !== null && accepted !== undefined
          // Accepted only means "queued". A probe that reports success before the turn runs is
          // exactly how a broken pool looks healthy, so wait for the agent to go idle and report
          // what actually happened.
          const agents = ctx.get('agents')
          const deadline = Date.now() + 90_000
          let state = 'unknown'
          while (Date.now() < deadline) {
            const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : null
            if (agent === null || agent === undefined) break
            state = typeof agent.status === 'string' ? agent.status : 'unknown'
            if (state !== 'running') break
            await new Promise((resolve) => setTimeout(resolve, 1000))
          }
          result.state = state
          const ownCall = lastCallBySession.get(sessionId)
          result.last = ownCall !== undefined ? ownCall : null
          // 'A call was started and the agent is idle' also describes a 401. Only a turn that
          // produced an assistant message without an error proves the pool serves traffic.
          const ownError = lastTurnErrorBySession.get(sessionId)
          const turnError = ownError !== undefined ? ownError.error : null
          // Whether the turn produced output is observed from the stream itself: the session
          // header carries no turn counter, so reading one always said "failed".
          const assistant = probeTextSeen.has(sessionId) === true
          probeTextSeen.delete(sessionId)
          const pool = poolProviders()
          result.turnError = turnError
          result.assistantTurns = assistant
          result.ok = result.accepted && state === 'idle' && turnError === null
            && result.last !== null && pool.has(result.last.provider) && assistant
        } catch (error) {
          result.reason = String(error && (error.message || error)).slice(0, 160)
        }
        // An acceptance run must not leave a conversation behind; deleting is best effort because
        // the host may not expose it, but leaving it silently is what filled the sidebar before.
        if (typeof result.sessionId === 'string') {
          try {
            const controller = ctx.get('sessionController')
            for (const method of ['delete', 'remove', 'archive', 'discard']) {
              if (controller && typeof controller[method] === 'function') {
                await controller[method](result.sessionId)
                result.sessionRemoved = method
                if (probeSessionId === result.sessionId) probeSessionId = null
                break
              }
            }
          } catch { result.sessionRemoved = false }
        }
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        response.end(JSON.stringify(result))
      })
    }, ['POST']),
  }), 'dsh-ustc-quota: pool probe')
  // Final retirement of the standalone pool plugin. Sessions must be migrated first; this
  // only strips the references and parks the old package under backups/.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/plugins/dsh-ustc-quota/pool/retire-legacy',
    handler: guarded((request, response) => {
      runRoute(response, async () => {
        // Retiring rewrites a profile manifest, so the caller must say which profile. Guessing
        // from the filesystem hit a different profile in practice (a link: install makes the
        // plugin directory ambiguous), which would damage an unrelated installation.
        let requested = null
        try { requested = new URL(request.url, 'http://127.0.0.1').searchParams.get('profile') } catch { requested = null }
        const profile = requested === null ? null : profileDirFor(requested)
        if (profile === null) {
          response.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          response.end(JSON.stringify({ ok: false, reason: 'profile-required', hint: 'append ?profile=<name>' }))
          return
        }
        // Retiring removes the adapter an unmigrated conversation still points at. The query
        // parameter alone is a claim; the proof is either a migration this process just ran, or
        // a legacy row that already resolves to a real key (so old conversations keep working).
        let confirmed = false
        try { confirmed = new URL(request.url, 'http://127.0.0.1').searchParams.get('migrated') === '1' } catch { confirmed = false }
        const proof = migrateProof !== null && Date.now() - migrateProof.at < MIGRATE_PROOF_TTL_MS
          && migrateProof.migrated > 0 && migrateProof.failed === 0 ? migrateProof : null
        const aliased = legacyAliased()
        // A scan that fails is not evidence that nothing is left: refusing is the only safe answer,
        // otherwise a broken session store silently authorises the retirement.
        let lingering = []
        let scanError = null
        const itemsForAlias = []
        try {
          const controller = ctx.get('sessionController')
          if (!controller || typeof controller.list !== 'function') throw new Error('no-session-controller')
          const listed = await controller.list(undefined)
          const items = unpackSessions(listed)
          if (items === null) throw new Error('unexpected-session-list-shape')
          for (const item of items) {
            const selection = agentSelection(item && item.sessionId ? item.sessionId : null) || readSelection(item && item.projections)
            // A blank conversation has no selection at all and will start on the default model,
            // so it cannot be pointing at the retired provider. Only an unreadable selection on a
            // conversation that has content is a reason to refuse.
            if (selection === null) {
              if (item && item.blank === true) continue
              lingering.push({ sessionId: item.sessionId, reason: 'unreadable' })
              continue
            }
            if (selection.provider === PROVIDER) {
              lingering.push({ sessionId: item.sessionId, reason: 'legacy-provider' })
              itemsForAlias.push({ sessionId: item.sessionId, selection })
            }
          }
        } catch (error) {
          scanError = String(error && (error.message || error)).slice(0, 120)
        }
        // A default model still naming the retired provider would hand it to every new
        // conversation, which the session scan cannot see.
        let defaultProvider = ''
        try {
          const editor = ctx.get('configEditor')
          const rows = editor && typeof editor.configuration === 'function' ? editor.configuration() : []
          for (const row of Array.isArray(rows) ? rows : []) {
            if (!row || !row.entry || !row.entry.options || row.entry.options.name !== '@deepseek-ai/dsh-agent-default-model') continue
            const config2 = row.entry.options.config && Object.keys(row.entry.options.config).length > 0 ? row.entry.options.config : (row.override || {})
            defaultProvider = typeof config2.provider === 'string' ? config2.provider : ''
            break
          }
        } catch { defaultProvider = '' }
        const defaultBlocking = defaultProvider === PROVIDER
        // An aliased legacy row keeps every conversation that still selects it working, so only
        // an unreadable scan or a default still pointing at it blocks the retirement.
        // An aliased row only keeps old conversations working if its credential still resolves and
        // it declares the models those conversations ask for; otherwise retirement is what breaks
        // them, and the check has to say so.
        let aliasModelsOk = false
        let aliasCredentialOk = false
        if (aliased !== null && aliased !== false && typeof aliased === 'object') {
          try {
            const store = ctx.get('credentials')
            const resolved = store && typeof store.resolve === 'function' ? await store.resolve(aliased.ref) : null
            const value = resolved && typeof resolved.value === 'string' ? resolved.value.trim() : ''
            aliasCredentialOk = value !== ''
          } catch { aliasCredentialOk = false }
          // Every lingering conversation must be read in full: an unknown model cannot be proven
          // covered, and an empty requirement set would make the check pass by accident.
          const wanted = new Set()
          let readable = true
          for (const item of itemsForAlias) {
            const model = item && item.selection && typeof item.selection.model === 'string' ? item.selection.model : ''
            if (model === '') { readable = false; continue }
            wanted.add(model)
          }
          aliasModelsOk = readable && wanted.size > 0 && aliased.models instanceof Set
            && [...wanted].every((id) => aliased.models.has(id))
        }
        const safeByAlias = aliasCredentialOk && aliasModelsOk
        // A query parameter is a claim, not proof: only a migration this process just performed
        // (or an aliased row, which keeps old conversations working) authorises retirement.
        const migrationProven = proof !== null
        if (scanError !== null || (lingering.length > 0 && !safeByAlias) || (!migrationProven && !safeByAlias) || defaultBlocking) {
          response.writeHead(409, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          response.end(JSON.stringify({
            ok: false,
            reason: scanError !== null ? 'scan-failed'
              : defaultBlocking ? 'default-model-uses-legacy-provider'
                : lingering.length > 0 && !safeByAlias ? 'legacy-sessions-remain'
                  : 'migration-not-confirmed',
            aliased,
            proof: proof === null ? null : { migrated: proof.migrated, ageMs: Date.now() - proof.at },
            scanError,
            lingering,
          }))
          return
        }
        // Retiring a profile this host is not running would edit a manifest whose sessions we
        // cannot see, so only the current one is verifiable.
        // The host knows which profile it loaded; deriving it from this file's path fails for
        // link:/junction installs, where the real file lives outside the profile tree.
        const running = (() => {
          try {
            const context = ctx.get('profileContext')
            if (context && typeof context.dir === 'string' && context.dir !== '') return context.dir
          } catch { /* fall through */ }
          try { return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..') } catch { return null }
        })()
        if (running !== null && profile.toLowerCase() !== running.toLowerCase()) {
          response.writeHead(409, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          response.end(JSON.stringify({ ok: false, reason: 'not-running-profile', running }))
          return
        }
        const result = retireManager(profile)
        const errors = Array.isArray(result.errors) ? result.errors : []
        const ok = errors.length === 0
        if (ok) migrateProof = null
        response.writeHead(ok ? 200 : 500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        response.end(JSON.stringify({ ok, ...result }))
      })
    }, ['POST']),
  }), 'dsh-ustc-quota: retire legacy pool')
  // One-shot clean-up of rows the pool no longer owns (renamed keys, the retired edge pool).
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/plugins/dsh-ustc-quota/pool/cleanup',
    handler: guarded((request, response) => {
      runRoute(response, async () => {
        await ensureRows(true)
        const broken = storeBroken()
        if (broken !== null) {
          response.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          response.end(JSON.stringify({ ok: false, reason: 'store-' + broken }))
          return
        }
        // Normalized ids match the rows that were actually written, and the legacy bridge row is
        // kept until every conversation has moved off it.
        const keep = new Set(keysFromConfig({ keys: ownKeys() }).map((key) => 'ustc-' + key.id))
        // The legacy bridge row is only worth keeping while a conversation still selects it.
        let legacyInUse = true
        try {
          const controller = ctx.get('sessionController')
          if (controller && typeof controller.list === 'function') {
            const items = unpackSessions(await controller.list(undefined))
            // An unreadable selection might still be the legacy provider, so it counts as "in
            // use"; the destructive path must never assume the safe answer.
            legacyInUse = items === null
              ? true
              : items.some((item) => {
                if (item && item.blank === true) return false
                const selection = agentSelection(item && item.sessionId ? item.sessionId : null) || readSelection(item && item.projections)
                return selection === null || selection.provider === PROVIDER
              })
          }
        } catch { legacyInUse = true }
        let defaultUsesLegacy = false
        try {
          const editor = ctx.get('configEditor')
          const rows = editor && typeof editor.configuration === 'function' ? editor.configuration() : []
          for (const row of Array.isArray(rows) ? rows : []) {
            if (!row || !row.entry || !row.entry.options || row.entry.options.name !== '@deepseek-ai/dsh-agent-default-model') continue
            const config3 = row.entry.options.config && Object.keys(row.entry.options.config).length > 0 ? row.entry.options.config : (row.override || {})
            defaultUsesLegacy = config3.provider === PROVIDER
            break
          }
        } catch { defaultUsesLegacy = true }
        // An aliased row is serving live traffic under the old name, so it must never be removed
        // just because no conversation selects it.
        const aliasInfo = legacyAliased()
        const aliasUsable = aliasInfo !== null && aliasInfo !== false && typeof aliasInfo === 'object'
        if (legacyInUse || defaultUsesLegacy || aliasUsable) keep.add(PROVIDER)
        const editor = ctx.get('configEditor')
        let rows = []
        try { rows = editor && typeof editor.configuration === 'function' ? editor.configuration() : [] } catch { rows = [] }
        const removed = []
        for (const row of Array.isArray(rows) ? rows : []) {
          if (!row || !row.entry || !row.entry.options || row.entry.options.name !== '@deepseek-ai/dsh-llm-pi-ai') continue
          const providers = row.entry.options.config && row.entry.options.config.providers
          if (!providers || typeof providers !== 'object') continue
          for (const [providerId, definition] of Object.entries(providers)) {
            if (!providerId.startsWith('ustc-') || keep.has(providerId)) continue
            // Only a row this installation has proven it wrote may be removed: a user-declared
            // ustc-<name> row is theirs, and a prefix test on the ref is not proof enough.
            const ref = definition && typeof definition.apiKeyEnv === 'string' ? definition.apiKeyEnv : ''
            const proven = ref.startsWith('USTC_POOL_') || poolOwnedEver.has(providerId)
            if (!proven) { removed.push({ providerId, ok: false, reason: 'not-pool-owned' }); continue }
            const result = await removeProviderRow(ctx, providerId)
            removed.push({ providerId, ...result })
          }
        }
        const failed = removed.filter((entry) => entry.ok !== true && entry.reason !== 'not-pool-owned')
        const body = JSON.stringify({ ok: failed.length === 0, removed })
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        response.end(body)
      })
    }, ['POST']),
  }), 'dsh-ustc-quota: pool cleanup')
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/plugins/dsh-ustc-quota/pool/rotate',
    handler: guarded((request, response) => {
      runRoute(response, async () => {
        await rotateDefault()
        const body = JSON.stringify({ ok: lastRotation !== null && lastRotation.error == null, rotation: lastRotation })
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        response.end(body)
      })
    }, ['POST']),
  }), 'dsh-ustc-quota: pool rotate')
  // Companion discovery: the fallback card offers a quiet row that opens a small dialog; its
  // primary button installs the OPTIONAL dsh-panel-dock bundle through the host plugin manager.
  // Nothing is installed unless the user presses that button (panel-dock contract, rule 3).
  // The spec is the npm package name, so the user gets npm's current release, not a pinned old tag.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/plugins/dsh-ustc-quota/install-panel-dock',
    handler: guarded((request, response) => {
      runRoute(response, async () => {
        const reply = (status, payload) => {
          response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          response.end(JSON.stringify(payload))
        }
        let manager = null
        try { manager = ctx.get('pluginManager') } catch { manager = null }
        if (!manager || typeof manager.installBundle !== 'function') {
          reply(409, {
            ok: false,
            code: 'PANEL_DOCK_INSTALL_UNAVAILABLE',
            message: '当前载体没有插件管理器；请在 设置 → 插件 → 安装 bundle 中手动安装 dsh-panel-dock',
            spec: 'dsh-panel-dock',
          })
          return
        }
        try {
          const result = await manager.installBundle('dsh-panel-dock', { enabled: true, saveExact: true })
          const ok = result && result.ok !== false && result.application !== 'failed'
          reply(ok ? 200 : 502, {
            ok: !!ok,
            spec: 'dsh-panel-dock',
            application: result && result.application ? result.application : (ok ? 'applied' : 'failed'),
            message: result && (result.message || (result.error && (result.error.message || result.error.code))) || null,
          })
        } catch (error) {
          reply(500, {
            ok: false,
            code: 'PANEL_DOCK_INSTALL_FAILED',
            message: String(error && (error.message || error)),
            spec: 'dsh-panel-dock',
          })
        }
      })
    }, ['POST']),
  }), 'dsh-ustc-quota: install panel dock')
  // Compatibility bridge: conversations created while the retired edge pool was the default
  // still select "ustc-lb". Until they are migrated, that id must resolve to a working row,
  // otherwise their next turn dies with a missing adapter.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/plugins/dsh-ustc-quota/pool/compat',
    handler: guarded((request, response) => {
      runRoute(response, async () => {
        const keys = keysFromConfig({ keys: ownKeys() })
        const key = keys[0]
        let result = { ok: false, reason: 'no-key' }
        if (key !== undefined) {
          result = await syncKeyRow(ctx, {
            id: key.id,
            label: key.label,
            ref: key.credential,
            rowId: PROVIDER,
            // Force the real gateway: the legacy row's baseURL points at the retired proxy.
            baseURL: 'https://api.llm.ustc.edu.cn/',
          })
        }
        const body = JSON.stringify({
          ok: result.ok === true || result.unchanged === true,
          aliased: legacyAliased(),
          row: result,
        })
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        response.end(body)
      })
    }, ['POST']),
  }), 'dsh-ustc-quota: legacy row bridge')
  const updateTokens = new Map()
  // A short-lived proof that this process actually ran a migration. A query parameter is only a
  // hint; the token is bound to the result the route itself observed.
  const MIGRATE_PROOF_TTL_MS = 10 * 60 * 1000
  let migrateProof = null;

  // All three go through the same guard as the pool routes. They used to call `guardRequest`
  // alone, which checked the origin but skipped the host's connection fence and the strict
  // JSON gate, so they were the weakest write surface in the plugin.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_PATH,
    handler: guarded((request, response) => handleSnapshot(ctx, reader, request, response), ['GET', 'HEAD']),
  }), 'dsh-ustc-quota: snapshot route');

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: UPDATE_PATH,
    handler: guarded((request, response) => handleUpdateCheck(ctx, updates, updateTokens, request, response), ['GET', 'HEAD']),
  }), 'dsh-ustc-quota: update check route');

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: UPDATE_APPLY_PATH,
    handler: guarded((request, response) => handleUpdateApply(ctx, updates, updateTokens, request, response), ['POST']),
  }), 'dsh-ustc-quota: update apply route');
}

/**
 * The pool plugin keeps the keys a user added through its settings page. Read them so
 * a key that exists only there still gets quota data. Best effort: no pool, no problem.
 */
/**
 * Addresses that belong to this machine. A self-call over the bind address arrives with one
 * of these as the socket source, while a remote client arrives with its own address.
 */
function ownAddresses() {
  const set = new Set()
  try {
    for (const list of Object.values(networkInterfaces())) {
      for (const entry of list || []) {
        if (entry && typeof entry.address === 'string') set.add(entry.address)
      }
    }
  } catch { /* fall through */ }
  return set
}

/** A host or address without brackets, lower-cased: "[fd7a::1]" and "fd7a::1" must match. */
function bareAddress(text) {
  if (typeof text !== 'string') return ''
  let value = text.trim().toLowerCase()
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1)
  return value
}

function isLocalPeer(address) {
  const plain = String(address || '').startsWith('::ffff:') ? String(address).slice(7) : String(address || '')
  if (plain === '::1' || plain.startsWith('127.')) return true
  return ownAddresses().has(bareAddress(plain))
}

function createPoolKeySource(ctx, readOwnKeys) {
  // The pool owns its key list; there is no second plugin to ask any more.
  return async function poolKeys() {
    try {
      const own = typeof readOwnKeys === 'function' ? readOwnKeys() : []
      return Array.isArray(own) ? own : []
    } catch {
      return []
    }
  }
}

/**
 * Monotonic milliseconds for anything that measures elapsed time (cache ages).
 *
 * Module scope on purpose: readProvider is module-level and used to call a closure
 * variable by mistake, which turned every snapshot into a 500.
 */
function monoNow() {
  return (typeof performance !== 'undefined' && performance && typeof performance.now === 'function')
    ? performance.now()
    : Date.now()
}

export function createReader(ctx, settings, poolKeySource = null) {
  const cache = new Map();
  const tokenworksInFlight = new Map();
  // Whether the build currently in flight for a language was requested with force.
  const tokenworksForced = new Map();
  let lastObservedNow = 0;
  // Whether the snapshot currently being built was requested with force=1: two forced
  // callers should share one build, not queue two.
  let inFlightForced = false;
  let discovery = null;
  let discoveryAt = 0;
  let inFlight = null;

  async function snapshot(force, language) {
    // A host service whose getter throws (or a service torn down mid-reload) must degrade
    // to "no tokenworks", not turn every snapshot into a 500.
    let tokenworks = null
    try {
      const candidate = ctx.get('tokenworksUsage')
      if (candidate && typeof candidate.snapshot === 'function') tokenworks = candidate
    } catch { tokenworks = null }
    if (tokenworks !== null) {
      const lang = language === 'en' ? 'en' : 'zh';
      const current = tokenworksInFlight.get(lang);
      // A plain poll joins the build in flight; a forced caller must not, or it would be
      // handed a snapshot taken before the change it is asking about.
      if (current && (!force || tokenworksForced.get(lang) === true)) return current
      // The tokenworks feed only describes its own provider. Returning it alone made the
      // pool see zero of its keys and lose every wall, so merge it with our own result.
      // Its snapshot() has no timeout of its own: bound it, or one hung call keeps the
      // cached promise pending forever and every later poll aborts.
      const promise = (async () => {
        const [nativeRaw, ownRaw] = await Promise.all([
          withTimeout(Promise.resolve(buildTokenworksSnapshot(tokenworks, lang, settings)), TOKENWORKS_TIMEOUT_MS,
            () => quotaError('tokenworks-timeout'))
            .catch((error) => ({ keys: [], warnings: ['tokenworks-error'], source: 'tokenworks', pollAfterMs: 5000, errors: [{ reason: String(error && error.code || 'tokenworks-error') }] })),
          buildSnapshot(force).catch((error) => ({ keys: [], warnings: ['discovery-error'], errors: [{ reason: String(error && error.message || error) }] })),
        ])
        const native = nativeRaw && typeof nativeRaw === 'object' ? nativeRaw : { keys: [] }
        const own = ownRaw && typeof ownRaw === 'object' ? ownRaw : { keys: [] }
        const nativeKeys = Array.isArray(native.keys) ? native.keys : []
        const ownKeys = Array.isArray(own.keys) ? own.keys : []
        // Merge by provider, preferring the row that actually has data: a failing
        // tokenworks row must not shadow a healthy row for the same provider.
        const byProvider = new Map()
        const healthy = (entry) => entry && entry.ok === true
        for (const entry of nativeKeys) {
          if (entry && typeof entry.provider === 'string') byProvider.set(entry.provider, entry)
        }
        for (const entry of ownKeys) {
          if (!entry || typeof entry.provider !== 'string') continue
          const existing = byProvider.get(entry.provider)
          // Our own row wins a tie: it describes the account the pool actually dispatches
          // to, while a tokenworks row describes that host's own account.
          if (existing === undefined || healthy(entry) || !healthy(existing)) byProvider.set(entry.provider, entry)
        }
        // Our own warnings and default row must survive the merge: taking the native
        // object wholesale would drop them exactly when our discovery had a problem.
        const ownWarnings = Array.isArray(own && own.warnings) ? own.warnings : []
        const nativeWarnings = Array.isArray(native && native.warnings) ? native.warnings : []
        const warnings = [...new Set([...nativeWarnings, ...ownWarnings])]
        const keys = [...byProvider.values()]
        // Inheriting the native poll cadence would slow our own recovery: a window that is
        // resetting needs a 5s revisit, and an error needs the shorter error cadence.
        const pollAfterMs = keys.some((entry) => entry && entry.ok === false)
          ? Math.min(...keys.filter((entry) => entry && entry.ok === false).map(() => 5_000), Number.isFinite(native.pollAfterMs) ? native.pollAfterMs : 5_000)
          : (own && Number.isFinite(own.pollAfterMs) ? own.pollAfterMs : (Number.isFinite(native.pollAfterMs) ? native.pollAfterMs : 15_000))
        const errors = [...(Array.isArray(native && native.errors) ? native.errors : []),
          ...(Array.isArray(own && own.errors) ? own.errors : [])]
        return Object.assign({}, native, {
          keys,
          warnings,
          errors,
          pollAfterMs,
          // Both sources contributed, so neither name alone is honest.
          source: 'merged',
          defaultProvider: (own && own.defaultProvider) || (native && native.defaultProvider) || null,
          generatedAt: (own && own.generatedAt) || (native && native.generatedAt) || null,
        })
      })().finally(() => {
      if (tokenworksInFlight.get(lang) === promise) {
        tokenworksInFlight.delete(lang)
        tokenworksForced.delete(lang)
      }
    });
      tokenworksInFlight.set(lang, promise);
      tokenworksForced.set(lang, force);
      return promise;
    }

    if (inFlight) {
      // Joining an in-flight build is right for a plain poll, but a forced caller asked for
      // fresh data: if that build began without a force (or before the services were up),
      // wait for it and rebuild rather than handing back its degraded answer.
      const joined = inFlight
      if (force && inFlightForced) return joined
      if (!force) return joined
      return joined.catch(() => null).then(() => {
        if (inFlight) return inFlight
        const retry = buildSnapshot(true).finally(() => { inFlight = null; })
        inFlight = retry
        return retry
      })
    }
    inFlightForced = force
    const promise = buildSnapshot(force).finally(() => { inFlight = null; inFlightForced = false; });
    inFlight = promise;
    return promise;
  }

    /**
     * 3.32.0: one decoration path for full snapshots AND single-provider refreshes.
     *
     * refreshProvider used to return the raw readProvider row and pre-step replaced that
     * provider's row in poolSnapshot with it. For user-scoped keys that dropped the derived 24h
     * window (and every policy flag) until the next full poll: at 18:32 lja's 24h was 99.9% but
     * its refreshed row showed only 3h/12h (worst 59.6%), so the pool moved a conversation from
     * flh onto a key about to hit its 24h limit (422 user budget Spend=100.12 at 18:33). Both
     * paths now apply rateLimited, pressure, derived24 and persisted user-budget holds.
     */
    // Last numeric 24h reading actually shown per provider (queried or derived). Used only as a
    // stale fallback when a probe failure / missing derive boundary would otherwise blank the 24h cell.
    const lastKnown24h = new Map();
    function decorateKeys(rawKeys, now) {
      let keys = rawKeys;
    // A rate-limited key serves nobody: mark it so selection skips it and the card explains why.
    const limitNow = Date.now();
    keys = keys.map((key) => {
      const remaining = rateLimitedFor(key.provider, limitNow);
      return remaining > 0 ? { ...key, rateLimited: true, rateLimitedMs: remaining } : key;
    });
    // Live concurrency per key for the card's pressure colour:
    keys = keys.map((key) => key && typeof key.provider === 'string'
      ? { ...key, inflight: inFlightOf(key.provider), allocating: recentAllocationsOf(key.provider), rpmUsed: requestsLastMinute(key.provider) }
      : key);

    // User-scoped 24h budgets are unreadable through the key API (/user/info is 403 for a virtual
    // key), but the gateway's 24h window starts at 00:00 and the 12h window at 00:00 and 12:00.
    // So the 24h usage equals the 12h usage in the morning and, after noon, the morning total
    // (captured when the 12h window rolls over at 12:00) plus the current 12h usage. Track the
    // boundary per key and expose the derived window, marked as source 'derived' so it is never
    // mistaken for an upstream reading.
    {
      let known24Limit = 0
      for (const key of keys) {
        const w24 = Array.isArray(key.windows) ? key.windows.find((w) => w && w.id === '24h') : null
        if (w24 && typeof w24.limit === 'number' && w24.limit > known24Limit) known24Limit = w24.limit
      }
      const state = loadDeriveState()
      if (known24Limit === 0 && typeof state.__limit24 === 'number') known24Limit = state.__limit24
      if (known24Limit > 0) state.__limit24 = known24Limit
      let dirty = false
      let boundaryChanged = false
      keys = keys.map((key) => {
        if (key.budgetScope !== 'user') return key
        const prev = state[key.provider] || null
        const next = nextDerivationState(prev, key.windows, typeof key.spendCounter === 'number' ? key.spendCounter : null, now)
        if (next !== null) {
          const prevMorning = prev && prev.morning ? prev.morning.day + ':' + prev.morning.value : null
          const nextMorning = next.morning ? next.morning.day + ':' + next.morning.value : null
          const prevBaseline = prev && prev.spendBaseline ? prev.spendBaseline.day + ':' + prev.spendBaseline.value : null
          const nextBaseline = next.spendBaseline ? next.spendBaseline.day + ':' + next.spendBaseline.value : null
          const prevStateDay = prev && typeof prev.day === 'string' ? prev.day : null
          if (prev === null || next.day !== prev.day || next.day !== prevStateDay || next.endIso !== prev.endIso || next.used !== prev.used || nextMorning !== prevMorning || nextBaseline !== prevBaseline) {
            state[key.provider] = next
            dirty = true
          }
          if (prev === null || next.day !== prev.day || next.endIso !== prev.endIso || nextMorning !== prevMorning || nextBaseline !== prevBaseline) boundaryChanged = true
        }
        const current = state[key.provider] || prev
        const w24 = Array.isArray(key.windows) ? key.windows.find((w) => w && w.id === '24h') : null
        // User-scoped keys have no upstream 24h window; a placeholder without a source must
        // always be replaced by the derived reading, even while a 3h/12h window is resetting.
        if (w24 && (w24.state === 'not-configured' || (w24.state === 'resetting' && w24.source == null))) {
          const derived = derived24Used(current, key.windows)
          if (derived !== null) {
            // Preferred reading once a midnight baseline exists: delta of the upstream spend counter
            // (the same counter the platform budget enforces). The old M + 12h formula is kept only
            // as a fallback for a day whose midnight baseline was never observed (first run/mid-day start).
            const baseline = current && current.spendBaseline
            if (baseline && typeof baseline.value === 'number' && typeof key.spendCounter === 'number' && Number.isFinite(key.spendCounter)) {
              const delta = key.spendCounter - baseline.value
              if (Number.isFinite(delta) && delta >= 0) derived.used = delta
            }
          }
          if (derived !== null && known24Limit > 0) {
            const ratio = derived.used / known24Limit
            return {
              ...key,
              derived24: true,
              ...(ratio >= 1 ? { blocked: true } : {}),
              windows: key.windows.map((w) => (w.id === '24h'
                ? { id: '24h', state: 'active', source: 'derived', used: derived.used, limit: known24Limit, ratio, resetAt: derived.resetAt }
                : w)),
            }
          }
        }
        return key
      })
      if (dirty) saveDeriveState(boundaryChanged)
    }
    // A platform 422 "ExceededBudget: User=... Spend=100.0, Budget=100.0" proves the user-scoped
    // 24h budget is spent even if our derived reading still shows 9x%. Override the 24h window
    // with the platform's numbers and mark the key blocked until that window resets.
    keys = keys.map((key) => {
      if (!key || typeof key.provider !== 'string') return key
      const hit = userBudgetHitFor(key.provider, now)
      if (!hit) return key
      if (!Array.isArray(key.windows)) return key
      // A user-level 422 may also be a temporary pre-authorisation pre-lock: if a poll completed
      // AFTER the hit shows the derived 24h window active with more than the $3 reserve left,
      // the hold fell back and the key is usable again. Do not keep overriding it as blocked.
      const fetchedAt = typeof key.fetchedAt === 'string' ? Date.parse(key.fetchedAt) : NaN
      const hitAt = typeof hit.at === 'number' ? hit.at : NaN
      if (key.ok !== false && Number.isFinite(fetchedAt) && Number.isFinite(hitAt) && fetchedAt > hitAt) {
        const w24 = key.windows.find((w) => w && w.id === '24h')
        const remaining24 = w24 && typeof w24.used === 'number' && typeof w24.limit === 'number' && w24.limit > 0 ? w24.limit - w24.used : null
        // Last-mile: a user-level 422 can be a temporary pre-lock; a fresh poll showing > $1
        // remaining proves the budget was not actually exhausted.
        if (w24 && w24.state === 'active' && remaining24 !== null
          && (remaining24 > RESERVE_UNITS || (poolInLastMile(keys, now) && remaining24 > DRAINED_REMAINING_UNITS))) {
          userBudgetHits.delete(key.provider)
          persistUserBudgetHits()
          return key
        }
      }
      let touched = false
      const windows = key.windows.map((w) => {
        if (!w || w.id !== '24h') return w
        touched = true
        const limit = typeof w.limit === 'number' && w.limit > 0 ? w.limit : hit.budget
        const used = Math.max(typeof w.used === 'number' ? w.used : 0, typeof hit.spend === 'number' ? hit.spend : 0, typeof limit === 'number' ? limit : 0)
        return { ...w, state: 'active', used, ...(typeof limit === 'number' && limit > 0 ? { limit, ratio: used / limit } : { ratio: 1 }) }
      })
      return touched ? { ...key, blocked: true, windows } : key
    })
      // Never blank an already-known 24h window: keep it as a stale (≈) cached value when this poll
      // could not produce a numeric 24h (probe timeout, missing derive boundary, resetting placeholder).
      keys = keys.map((key) => {
        if (!key || typeof key.provider !== 'string' || !Array.isArray(key.windows)) return key
        const w24 = key.windows.find((w) => w && w.id === '24h')
        const numeric24 = w24 && typeof w24.used === 'number' && Number.isFinite(w24.used)
          && typeof w24.limit === 'number' && w24.limit > 0
          && (w24.state === 'active' || w24.state === 'stale' || w24.source === 'derived')
        if (numeric24) {
          lastKnown24h.set(key.provider, { window: { ...w24 }, at: Date.now() })
          return key
        }
        const cached24 = lastKnown24h.get(key.provider)
        if (!cached24) return key
        const fallback = { ...cached24.window, state: 'stale' }
        return {
          ...key,
          windows: w24 ? key.windows.map((w) => (w && w.id === '24h' ? fallback : w)) : [...key.windows, fallback],
        }
      })
      return keys;
    }

  async function buildSnapshot(force) {
    // A backwards wall clock must not resurrect expired cache entries or hide a window
    // that has already reset. Clamp to the highest instant this process has observed.
    const now = Math.max(Date.now(), lastObservedNow);
    lastObservedNow = now;
    const discovered = await getDiscovery(force, now);
    const defaultProvider = readDefaultProvider(ctx);

    // `enabled` is local state, not an upstream fact, so it must never come from a cache: the
    // discovery cache and the per-key cache both outlive a click by minutes, which showed a
    // just-blocked key as usable. Re-apply it from the key file on every snapshot.
    let blockState = null;
    // The card must not reorder itself when a key is blocked: a duplicate profile row used to
    // be dropped, which pushed the pool row (appended last) to the end. Keep one stable order,
    // the pool key file's, and let non-pool providers follow in their own order.
    let poolOrder = null;
    if (poolKeySource !== null && typeof poolKeySource === 'function') {
      const live = await Promise.resolve(poolKeySource()).catch(() => null);
      if (Array.isArray(live)) {
        blockState = new Map();
        poolOrder = new Map();
        for (const entry of live) {
          if (entry && typeof entry.id === 'string') {
            const providerId = 'ustc-' + entry.id;
            blockState.set(providerId, entry.enabled !== false);
            if (!poolOrder.has(providerId)) poolOrder.set(providerId, poolOrder.size);
          }
        }
      }
    }
    const ordered = (providers) => {
      if (poolOrder === null) return providers;
      const rank = (provider) => (poolOrder.has(provider.provider) ? poolOrder.get(provider.provider) : Number.MAX_SAFE_INTEGER);
      // Array.prototype.sort is stable, so providers outside the pool keep their own order.
      return providers.slice().sort((a, b) => rank(a) - rank(b));
    };
    const providersNow = ordered(blockState === null
      ? discovered.providers
      : discovered.providers.map((provider) => (blockState.has(provider.provider)
        ? { ...provider, enabled: blockState.get(provider.provider) }
        : provider)));

    let keys = await Promise.all(providersNow.map((provider) =>
      readProvider(ctx, settings, provider, cache, force, now, defaultProvider)));
    keys = decorateKeys(keys, now);
    appendQuotaSample(now, keys);

    const anyResetting = keys.some((key) =>
      Array.isArray(key.windows) && key.windows.some((window) => window.state === 'resetting'));
    const anyError = keys.some((key) => key.ok === false);

    // Any key near its absolute reserve (or, legacy, its ratio wall) speeds the poll up: the
    // cached reading is then most likely to be stale at the moment a step picks its key.
    const anyHot = keys.some((key) => key && budgetHealth(key, Date.now()).near);
    const pollAfterMs = keys.length === 0
      ? 30000
      : anyResetting
        ? settings.resettingRefreshIntervalMs
        : anyHot
          ? settings.hotRefreshIntervalMs
          : anyError
            ? Math.max(settings.refreshIntervalMs, 15000)
            : settings.refreshIntervalMs;

    return {
      version: 1,
      generatedAt: new Date(now).toISOString(),
      pollAfterMs,
      source: discovered.source,
      // Acceptance has to prove which threshold is live, not assume it.
      wallRatio: WALL_RATIO,
      warnings: discovered.warnings,
      defaultProvider,
      keys,
    };
  }

  async function getDiscovery(force, now) {
    const discoveryAge = discovery !== null ? now - discoveryAt : 0
    if (!force && discovery !== null && discoveryAge >= 0 && discoveryAge < DISCOVERY_TTL_MS) {
      return discovery;
    }

    const warnings = [];
    let rows = [];
    const editor = ctx.get('configEditor');
    if (editor && typeof editor.configuration === 'function') {
      try {
        rows = editor.configuration();
      } catch {
        warnings.push('读取模型配置失败，使用兜底 provider');
      }
    } else {
      warnings.push('configEditor 不可用，使用兜底 provider');
    }

    let poolRows = [];
    // Credentials the pool reports as disabled: a profile provider row using the same ref
    // must stop being polled, or a switched-off key keeps hitting the upstream every few
    // seconds and still shows up in the card.
    const disabledRefs = new Set();
    if (poolKeySource !== null && typeof poolKeySource === 'function') {
      let poolKeys = null;
      try {
        poolKeys = await poolKeySource();
        poolRows = poolKeysToRows(poolKeys, settings.baseURLs[0]);
        for (const key of Array.isArray(poolKeys) ? poolKeys : []) {
          if (key && key.enabled === false && typeof key.credential === 'string') disabledRefs.add(key.credential)
        }
      } catch {
        warnings.push('读取号池 Key 失败，只显示 profile 中声明的 provider');
      }
      // Every key blocked: the conversation keeps its current key (refusing would break it),
      // so the card has to say that the block is not in force.
      if (Array.isArray(poolKeys) && poolKeys.length > 0 && poolKeys.every((key) => key && key.enabled === false)) {
        warnings.push('所有 Key 都被屏蔽，仍在沿用当前 Key');
      }
    }
    if (disabledRefs.size > 0) {
      let dropped = 0
      rows = (Array.isArray(rows) ? rows : []).map((row) => {
        // Profile rows carry their config in entry.options / override, not in effective.
        const providers = pickEffectiveConfig(row).providers
        if (!providers || typeof providers !== 'object') return row
        const kept = {}
        for (const [id, value] of Object.entries(providers)) {
          const ref = value && typeof value.apiKeyEnv === 'string' ? value.apiKeyEnv : null
          if (ref !== null && disabledRefs.has(ref)) { dropped += 1; continue }
          kept[id] = value
        }
        if (Object.keys(kept).length === Object.keys(providers).length) return row
        // Only this row changed; copy it and replace the provider table.
        const copy = Object.assign({}, row)
        copy.entry = row.entry ? Object.assign({}, row.entry) : row.entry
        if (copy.entry && copy.entry.options) {
          copy.entry.options = Object.assign({}, copy.entry.options)
          copy.entry.options.config = Object.assign({}, pickEffectiveConfig(row), { providers: kept })
        }
        if (row.override) copy.override = Object.assign({}, row.override, { providers: kept })
        return copy
      })
      // No warning here on purpose. Blocking a key is a deliberate, visible action (its row
      // greys out on the card), and dropping the profile row that shares its credential is
      // routine de-duplication -- polling one credential twice would double the upstream
      // traffic. Alerting on it put a "!" on the title during completely normal operation.
      void dropped
    }

    const result = discoverProvidersFromRows([...rows, ...poolRows], settings);
    discovery = {
      ...result,
      warnings: [...new Set([...warnings, ...result.warnings])],
    };
    // Do not cache "nothing found" while a service is still starting: that answer would
    // keep the pool's walls off for a whole TTL after the services become ready.
    const degraded = result.providers.length === 0
    discoveryAt = degraded ? 0 : now;
    return discovery;
  }

  /**
   * Re-poll one provider, ignoring its cache.
   *
   * A conversation that was not running has no guarantee that its key still has headroom:
   * another agent may have spent it minutes ago. Refreshing just this key costs two requests
   * and gives the pre-step hook a real number to decide on, instead of a reading that may be
   * a whole poll interval old.
   */
  async function refreshProvider(providerId) {
    if (typeof providerId !== 'string' || providerId === '') return null
    const now = Math.max(Date.now(), lastObservedNow)
    lastObservedNow = now
    const discovered = await getDiscovery(false, now)
    const provider = (discovered.providers || []).find((entry) => entry && entry.provider === providerId)
    if (provider === undefined) return null
    const raw = await readProvider(ctx, settings, provider, cache, true, now, readDefaultProvider(ctx))
    // Same decoration as a full snapshot (rate limit hold, pressure, derived24, user-budget hold):
    // a raw provider row must never overwrite a richer snapshot row with a poorer one.
    try { return decorateKeys([raw], now)[0] } catch { return raw }
  }

  /** Drop the discovery cache so the next build sees the current provider rows. */
  function invalidate() {
    discovery = null
    discoveryAt = 0
  }

  return { snapshot, refreshProvider, invalidate };
}

async function buildTokenworksSnapshot(service, language, settings) {
  let raw;
  try {
    raw = await service.snapshot(JSON.stringify({ language }));
  } catch {
    raw = { ready: true, state: 'error', error: null, windows: [] };
  }
  if (!raw || typeof raw !== 'object') raw = { ready: false };
  const mapped = mapTokenworksSnapshot(raw, Date.now());
  const ready = raw.ready !== false;
  const failed = raw.state === 'error';
  const fetchedAt = mapped.keys[0] && mapped.keys[0].fetchedAt;

  return {
    version: 1,
    generatedAt: fetchedAt || new Date().toISOString(),
    // The row is cached for errorCacheTtlMs when it failed; a shorter announced cadence
    // would promise a recovery rate the cache cannot deliver (a poll would hit the cache).
    pollAfterMs: !ready ? 30000 : failed ? Math.max(5000, settings.errorCacheTtlMs) : 15000,
    source: 'tokenworks',
    warnings: mapped.warnings,
    defaultProvider: 'ustc-llm',
    keys: mapped.keys,
  };
}

async function readProvider(ctx, settings, provider, cache, force, now, defaultProvider) {
  // A key the user blocked stays on the card (greyed) but is never polled: hitting the upstream
  // for a key we will not use only burns quota and slows the poll.
  if (provider && provider.enabled === false) {
    const windows = WINDOW_IDS.map((id) => ({ id, state: 'not-configured', source: null, used: null, limit: null, ratio: null, resetAt: null }));
    return {
      provider: provider.provider,
      label: provider.label,
      keyRef: typeof provider.keyRef === 'string' ? provider.keyRef : null,
      default: false,
      ok: true,
      stale: false,
      fetchedAt: new Date(now).toISOString(),
      blocked: false,
      // Blocked on purpose: shown greyed, never polled.
      enabled: false,
      error: null,
      quotaKnown: false,
      warnings: [],
      windows,
    };
  }
  const cached = cache.get(provider.provider) || null;
  const cachedIsError = cached !== null && cached.value && cached.value.ok === false;
  const ttl = cachedIsError ? settings.errorCacheTtlMs : settings.cacheTtlMs;

  // A negative age means the clock moved backwards; that entry may predate a window
  // reset, so it must not be served as current.
  // Age on a monotonic clock: a wall-clock rollback must not extend an entry's life
  // (a cached "blocked" row would then be re-sent until the clock caught up).
  const cachedAge = cached !== null && Number.isFinite(cached.atMono) ? monoNow() - cached.atMono : Infinity
  if (!force && cached !== null && cachedAge >= 0 && cachedAge < ttl) {
    // `enabled` is a local toggle, not an upstream fact, so it must always come from the live
    // key list: a cached row would otherwise repaint a just-blocked key as usable for the rest
    // of the TTL.
    const restored = { ...cached.value, enabled: provider.enabled !== false, default: provider.provider === defaultProvider }
    if (restored.ok === false) restored.failingMs = failingFor(provider.provider, now)
    return restored
  }

  let key;
  try {
    key = await resolveKey(ctx, provider);
  } catch (error) {
    return failure(provider, cache, now, errorCode(error), defaultProvider);
  }

  const [keyResult, userResult] = await Promise.allSettled([
    fetchJson(buildEndpoint(provider.baseURL, KEY_INFO_PATH), key, settings.requestTimeoutMs),
    fetchJson(buildEndpoint(provider.baseURL, USER_INFO_PATH), key, settings.requestTimeoutMs),
  ]);

  if (keyResult.status === 'rejected') {
    return failure(provider, cache, now, errorCode(keyResult.reason), defaultProvider);
  }

  const info = unwrapInfo(keyResult.value);
  const userBody = userResult.status === 'fulfilled' ? userResult.value : null;
  const previous = cached && cached.lastSuccess ? { windows: cached.lastSuccess.windows } : null;

  let merged;
  try {
    merged = mergeQuota({ keyInfo: info, userInfo: userBody, lastKnown: previous, now });
  } catch {
    return failure(provider, cache, now, 'invalid-response', defaultProvider);
  }

  // A 2xx already proves the credential authenticates (only 401/403 map to unauthorized). When
  // the body carries no window we understand, the key still works — it is the quota that is
  // unknown. Reporting it as broken would move conversations off a healthy key, so it stays
  // usable and the row says so.
  // Reservations (pre-authorisations for in-flight requests) inflate the raw usage reading and
  // are released on settlement; use the trailing-minimum (settled) usage for wall/blocked logic so
  // a transient hold neither marks a healthy key exhausted nor sends conversations hopping.
  const settledWindows = merged.windows.map((window) => deheldUsage(provider.provider, window, now))
  const settledBlocked = settledWindows.some((window) =>
    (window.state === 'active' || window.state === 'stale') && window.ratio !== null && window.ratio >= 1)
  const quotaKnown = Number.isFinite(merged.parsedCount) && merged.parsedCount > 0
  const quotaWarnings = quotaKnown === true ? [] : ['quota-unparsed']
  if (merged.unknownWindows > 0) quotaWarnings.push('quota-unknown-window')
  firstFailureAt.delete(provider.provider)
  const result = {
    provider: provider.provider,
    label: provider.label,
    // Which credential this row describes. A leftover provider row and a freshly added key
    // can share a label but not a ref; the pool must not apply one key's numbers to another.
    keyRef: typeof provider.keyRef === 'string' ? provider.keyRef : null,
    default: provider.provider === defaultProvider,
    ok: true,
    // The card greys a blocked key, so every row states it: absent meant "unknown", and the
    // button rendered as if nothing were blocked.
    enabled: provider.enabled !== false,
    stale: merged.stale,
    fetchedAt: new Date(now).toISOString(),
    blocked: settledBlocked,
    error: null,
    quotaKnown,
    warnings: quotaWarnings,
    budgetScope: typeof merged.scope === 'string' ? merged.scope : null,
    // Platform limits from key/info: rpm_limit and max_parallel_requests.
    rpmLimit: typeof merged.rpmLimit === 'number' ? merged.rpmLimit : null,
    maxParallelRequests: typeof merged.maxParallelRequests === 'number' ? merged.maxParallelRequests : null,
    // Upstream spend counter (daily for key-scoped 24h budgets, cumulative for user-scoped keys).
    spendCounter: typeof merged.spendCounter === 'number' ? merged.spendCounter : null,
    windows: settledWindows,
  };

  const fresh = settledWindows.filter((window) =>
    (window.state === 'active' || window.state === 'stale')
    && window.limit !== null
    && window.used !== null);
  const lastSuccess = fresh.length > 0
    ? { windows: fresh, at: now }
    : (cached && cached.lastSuccess ? cached.lastSuccess : null);

  cache.set(provider.provider, {
    at: now,
    // Monotonic stamp for the TTL; the wall stamp is for display only.
    atMono: monoNow(),
    value: result,
    lastSuccess,
    lastSuccessAt: lastSuccess ? lastSuccess.at : null,
  });
  return result;
}

function failure(provider, cache, now, code, defaultProvider) {
  const cached = cache.get(provider.provider) || null;
  // Keep the last known quota windows for as long as the cache exists. Probe outages can last
  // longer than a short TTL; dropping windows during an outage makes every key unmeasured and
  // caused blind failover/prelock failures. Expired windows are ignored by windowBudget(now) and
  // reviveBlockedRow, so stale-but-known data remains bounded and useful.
  const last = cached && cached.lastSuccess ? cached.lastSuccess : null;
  const previous = cached && cached.value ? cached.value : null;
  // A failed probe must not erase what the row already knew. In particular budgetScope and
  // spendCounter are needed by decorateKeys to re-derive 24h for user-scoped keys; dropping them
  // turned a transient timeout into a card with no 24h column at all. Also always include a
  // 24h placeholder (lastSuccess for user-scoped keys contains only upstream 3h/12h windows).
  let failureWindows = last && Array.isArray(last.windows)
    ? last.windows.map((w) => ({ ...w }))
    : (previous && Array.isArray(previous.windows) ? previous.windows.map((w) => ({ ...w })) : emptyWindows());
  if (!failureWindows.some((w) => w && w.id === '24h')) {
    failureWindows.push({ id: '24h', state: 'not-configured', source: null, used: null, limit: null, ratio: null, resetAt: null });
  }

  const result = {
    provider: provider.provider,
    label: provider.label,
    keyRef: typeof provider.keyRef === 'string' ? provider.keyRef : null,
    default: provider.provider === defaultProvider,
    enabled: provider.enabled !== false,
    ok: false,
    // Selection tolerates a fresh failure and gives up on a persisted one, so the row has to
    // say how long it has been down.
    failingMs: (() => {
      const id = provider.provider
      const since = firstFailureAt.get(id)
      if (since === undefined) { firstFailureAt.set(id, now); return 0 }
      return Math.max(0, now - since)
    })(),
    stale: last !== null,
    fetchedAt: new Date(last !== null ? last.at : now).toISOString(),
    blocked: false,
    error: code,
    budgetScope: previous && typeof previous.budgetScope === 'string' ? previous.budgetScope : null,
    spendCounter: previous && typeof previous.spendCounter === 'number' ? previous.spendCounter : null,
    rpmLimit: previous && typeof previous.rpmLimit === 'number' ? previous.rpmLimit : null,
    maxParallelRequests: previous && typeof previous.maxParallelRequests === 'number' ? previous.maxParallelRequests : null,
    windows: failureWindows,
  };

  cache.set(provider.provider, {
    at: now,
    // Same monotonic stamp as the success path: an error entry must expire on elapsed
    // time, not on the wall clock.
    atMono: monoNow(),
    value: result,
    lastSuccess: cached ? cached.lastSuccess : null,
    lastSuccessAt: cached ? cached.lastSuccessAt : null,
  });
  return result;
}

function emptyWindows() {
  return WINDOW_IDS.map((id) => ({
    id,
    state: 'not-configured',
    source: null,
    used: null,
    limit: null,
    ratio: null,
    resetAt: null,
  }));
}

function unwrapInfo(body) {
  if (body && typeof body === 'object'
    && body.info && typeof body.info === 'object' && !Array.isArray(body.info)) {
    return body.info;
  }
  return body && typeof body === 'object' ? body : {};
}

async function resolveKey(ctx, provider) {
  const credentials = typeof ctx.get === 'function' ? ctx.get('credentials') : ctx.credentials;
  // The credentials service is injected by the desktop host. A profile booted from the CLI (any
  // template, including a full clone of the desktop profile) has none, so every key would report
  // no-key:no-credentials-service even though the operator exported the reference. The same
  // reference is also a plain environment variable, so fall back to it: that is what the store
  // itself would resolve to, and it keeps the CLI usable.
  if (!credentials || typeof credentials.resolve !== 'function') {
    const fromEnv = typeof provider.keyRef === 'string' ? process.env[provider.keyRef] : undefined
    const trimmed = typeof fromEnv === 'string' ? fromEnv.trim() : ''
    if (trimmed !== '') return trimmed
    throw quotaError('no-key:no-credentials-service')
  }
  // A hung credential store used to leave the snapshot pending forever: the module-level
  // inFlight then never cleared and every later poll aborted at 25s, per request, until
  // a restart. Bound the wait instead.
  const resolved = await withTimeout(
    Promise.resolve(credentials.resolve(provider.keyRef)),
    KEY_RESOLVE_TIMEOUT_MS,
    () => quotaError('key-resolve-timeout'),
  );
  const value = resolved && typeof resolved.value === 'string' ? resolved.value.trim() : '';
  if (value === '') {
    // "no-key" alone cannot be acted on: a missing file, a reference the store never saw and a
    // store that never loaded all look identical. Record what the store says about the ref.
    let detail = 'unresolved'
    try {
      if (typeof credentials.describe === 'function') {
        const described = await withTimeout(Promise.resolve(credentials.describe(provider.keyRef)), KEY_RESOLVE_TIMEOUT_MS, () => null)
        if (described && described.configured === true) detail = 'configured-but-empty'
        else if (described && described.configured === false) detail = 'store-has-no-such-ref'
        else detail = 'store-says-nothing'
      } else detail = 'store-cannot-describe'
    } catch { detail = 'describe-failed' }
    throw quotaError('no-key:' + detail)
  };
  return value;
}

function buildEndpoint(baseURL, path) {
  const base = typeof baseURL === 'string' && baseURL.endsWith('/') ? baseURL : `${baseURL}/`;
  return new URL(path, base).toString();
}

async function fetchJson(url, key, timeoutMs) {
  let response;
  try {
    response = await fetch(url, {
      headers: {
        authorization: `Bearer ${key}`,
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const name = error && typeof error === 'object' ? error.name : '';
    throw quotaError(name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network');
  }

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) throw quotaError('unauthorized');
    if (response.status === 429) throw quotaError('rate-limited');
    if (response.status >= 500) throw quotaError('server-error');
    throw quotaError('http-error');
  }

  let text;
  try {
    text = await response.text();
  } catch (error) {
    // The body read carries the same AbortSignal, so a timeout here is still a timeout.
    const name = error && typeof error === 'object' ? error.name : '';
    throw quotaError(name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw quotaError('invalid-response');
  }
}

function withTimeout(promise, ms, makeError) {
  let timer = null
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(makeError()), ms)
    if (timer && typeof timer.unref === 'function') timer.unref()
  })
  return Promise.race([promise, timeout]).finally(() => { if (timer !== null) clearTimeout(timer) })
}

const KEY_RESOLVE_TIMEOUT_MS = 5000
const TOKENWORKS_TIMEOUT_MS = 8000

function quotaError(code) {
  const error = new Error(code);
  error.quotaCode = code;
  return error;
}

function errorCode(error) {
  if (error && typeof error === 'object' && typeof error.quotaCode === 'string') {
    return error.quotaCode;
  }
  return 'unknown';
}

function isDesktopHost(ctx) {
  try {
    if (ctx.get('desktopProfiles')
      || ctx.get('desktopPnpm')
      || ctx.get('tokenworksBootstrap')
      || ctx.get('tokenworksUsage')) return true;
  } catch {
    // fall through to the process-shape checks
  }
  const home = String(process.env.DSH_HOME || '').toLowerCase();
  if (home.includes('tokenworks-electron')) return true;
  const argv = Array.isArray(process.argv) ? process.argv.join(' ').toLowerCase() : '';
  return argv.includes('dsh-desktop-host')
    || argv.includes('tokenworks')
    || argv.includes('eduwork');
}

function readLanguage(request) {
  try {
    const url = new URL(request.url || '/', 'http://localhost');
    return url.searchParams.get('lang') === 'en' ? 'en' : 'zh';
  } catch {
    return 'zh';
  }
}

function readDefaultProvider(ctx) {
  try {
    const service = ctx.get('agentDefaultModel');
    const selection = service && typeof service.currentSelection === 'function'
      ? service.currentSelection()
      : null;
    return selection && typeof selection.provider === 'string' ? selection.provider : null;
  } catch {
    return null;
  }
}

function readForce(request) {
  try {
    const url = new URL(request.url || '/', 'http://localhost');
    return url.searchParams.get('force') === '1' || url.searchParams.get('refresh') === '1';
  } catch {
    return false;
  }
}

async function handleSnapshot(ctx, reader, request, response) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    writeJson(response, 405, { error: 'method-not-allowed' }, { allow: 'GET, HEAD' });
    return;
  }

  // The official Desktop window loads from the app protocol, and its fetch does
  // not necessarily carry the browser session that the HTTP connection fence
  // checks. Follow dsh-market's split: keep the fence on the Web host, skip it
  // on the Desktop host for this key-free, read-only snapshot. The route only
  // exposes quota numbers; keys stay in this process.
  const connection = ctx.get('connection');
  if (!isDesktopHost(ctx) && connection && typeof connection.requestRejection === 'function') {
    let rejection;
    try {
      rejection = connection.requestRejection(request);
    } catch {
      rejection = 403;
    }
    if (rejection !== undefined && rejection !== null) {
      writeJson(response, rejection, { error: 'unauthorized' });
      return;
    }
  }

  try {
    const snapshot = await reader.snapshot(readForce(request), readLanguage(request));
    if (request.method === 'HEAD') {
      response.writeHead(200, JSON_HEADERS);
      response.end();
      return;
    }
    writeJson(response, 200, { ...snapshot, pluginVersion: PLUGIN_VERSION });
  } catch {
    if (request.method === 'HEAD') {
      response.writeHead(500, JSON_HEADERS);
      response.end();
      return;
    }
    writeJson(response, 500, { error: 'snapshot-unavailable' });
  }
}

async function handleUpdateCheck(ctx, updates, updateTokens, request, response) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    writeJson(response, 405, { error: 'method-not-allowed' }, { allow: 'GET, HEAD' });
    return;
  }

  // Read-only update lookup. Desktop fetches do not carry the browser session
  // the HTTP fence checks, so mirror the snapshot route and skip it there.
  const connection = ctx.get('connection');
  if (!isDesktopHost(ctx) && connection && typeof connection.requestRejection === 'function') {
    let rejection;
    try {
      rejection = connection.requestRejection(request);
    } catch {
      rejection = 403;
    }
    if (rejection !== undefined && rejection !== null) {
      writeJson(response, rejection, { error: 'unauthorized' });
      return;
    }
  }

  try {
    const result = await updates.check(readForce(request));
    if (request.method === 'HEAD') {
      response.writeHead(200, JSON_HEADERS);
      response.end();
      return;
    }
    if (result.updateAvailable && result.canApply) {
      result.applyToken = issueUpdateToken(updateTokens, result);
    }
    writeJson(response, 200, { ...result, pluginVersion: PLUGIN_VERSION });
  } catch {
    if (request.method === 'HEAD') {
      response.writeHead(200, JSON_HEADERS);
      response.end();
      return;
    }
    writeJson(response, 200, {
      ok: false,
      currentVersion: PLUGIN_VERSION,
      pluginVersion: PLUGIN_VERSION,
      error: 'update-check-failed',
    });
  }
}

async function handleUpdateApply(ctx, updates, updateTokens, request, response) {
  if (request.method !== 'POST') {
    writeJson(response, 405, { error: 'method-not-allowed' }, { allow: 'POST' });
    return;
  }

  const token = typeof request.headers['x-dsh-update-token'] === 'string'
    ? request.headers['x-dsh-update-token'].trim()
    : '';
  const record = token ? updateTokens.get(token) : null;
  if (!record || record.expires <= Date.now()) {
    if (token) updateTokens.delete(token);
    writeJson(response, 403, { error: 'invalid-update-token' });
    return;
  }

  if (record.result) {
    writeJson(response, 200, { ...record.result, pluginVersion: PLUGIN_VERSION });
    return;
  }

  const connection = ctx.get('connection');
  if (!isDesktopHost(ctx) && connection && typeof connection.requestRejection === 'function') {
    let rejection;
    try {
      rejection = connection.requestRejection(request);
    } catch {
      rejection = 403;
    }
    if (rejection !== undefined && rejection !== null) {
      writeJson(response, rejection, { error: 'unauthorized' });
      return;
    }
  }

  try {
    const inFlight = record.inFlight || (record.inFlight = updates.apply(record));
    let outcome;
    try {
      outcome = await inFlight;
    } finally {
      record.inFlight = null;
    }
    if (outcome && outcome.ok) record.result = outcome;
    writeJson(response, 200, { ...outcome, pluginVersion: PLUGIN_VERSION });
  } catch {
    record.inFlight = null;
    writeJson(response, 200, {
      ok: false,
      error: 'update-apply-failed',
      pluginVersion: PLUGIN_VERSION,
    });
  }
}

function issueUpdateToken(updateTokens, result) {
  const now = Date.now();
  for (const [key, value] of updateTokens) {
    if (value.expires <= now) updateTokens.delete(key);
  }
  const token = randomUUID();
  updateTokens.set(token, {
    spec: result.spec,
    latestVersion: result.latestVersion,
    expires: now + UPDATE_TOKEN_TTL_MS,
  });
  return token;
}

function writeJson(response, status, body, extraHeaders) {
  response.writeHead(status, { ...JSON_HEADERS, ...(extraHeaders || {}) });
  response.end(JSON.stringify(body));
}
