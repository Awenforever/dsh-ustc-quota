/**
 * Pure quota parsing, merge, discovery, and config normalization.
 *
 * The Host half only does I/O (credentials, HTTP, profile config). Everything
 * that decides what the bar shows lives here so it can be tested without a
 * live Harness or a network.
 */

export const WINDOW_IDS = ['3h', '12h', '24h'];

const PI_AI_PLUGIN = '@deepseek-ai/dsh-llm-pi-ai';
const DEFAULT_BASE_URLS = ['https://api.llm.ustc.edu.cn'];
const RESET_GRACE_MS = 2000;

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/**
 * Normalize a base URL for equality: protocol + host + path without a trailing
 * slash. Returns null for an unparsable or relative value.
 */
export function normalizeBaseURL(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  try {
    const url = new URL(value.trim());
    if (!url.host) return null;
    const path = url.pathname.replace(/\/+$/, '');
    return `${url.protocol}//${url.host}${path}`;
  } catch {
    return null;
  }
}

/**
 * Canonical site root used by the quota endpoints. OpenAI-compatible clients
 * commonly set the provider baseURL to `https://api.llm.ustc.edu.cn/v1`, while
 * `/key/info` and `/user/info` live at the site root. Strip one trailing `/v1`
 * so provider IDs/names never matter and the query path stays correct.
 */
export function siteBaseURL(value) {
  const normalized = normalizeBaseURL(value);
  if (normalized === null) return null;
  return normalized.replace(/\/v1$/i, '');
}

export function matchesBaseURL(value, bases) {
  const normalized = siteBaseURL(value);
  if (normalized === null) return false;
  return bases.some((base) => siteBaseURL(base) === normalized);
}

/**
 * Canonical 3h/12h/24h id from a LiteLLM budget duration. `1d` is 24h.
 * Unknown durations return null rather than being guessed into a window.
 */
export function canonicalWindow(duration) {
  if (typeof duration !== 'string') return null;
  const value = duration.trim().toLowerCase();
  if (value === '3h') return '3h';
  if (value === '12h') return '12h';
  if (value === '24h' || value === '1d') return '24h';
  const match = /^(\d+)\s*(s|m|h|d)$/.exec(value);
  if (!match) return null;
  const amount = Number(match[1]);
  const factor = { s: 1 / 3600, m: 1 / 60, h: 1, d: 24 }[match[2]];
  const hours = amount * factor;
  if (hours === 3) return '3h';
  if (hours === 12) return '12h';
  if (hours === 24) return '24h';
  return null;
}

function numeric(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function resetTime(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? value : null;
}

function resetMs(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function windowUsage(info, duration, id) {
  const usage = info && typeof info.budget_limits_usage === 'object' ? info.budget_limits_usage : null;
  if (!usage) return null;
  for (const key of [duration, id]) {
    if (typeof key !== 'string') continue;
    const entry = usage[key];
    if (!entry || typeof entry !== 'object') continue;
    const value = numeric(entry.current_spend);
    if (value !== null) return value;
    const fallback = numeric(entry.spend);
    if (fallback !== null) return fallback;
  }
  return null;
}

/**
 * Read the key-level windows (3h/12h always; 24h when the key itself owns one).
 *
 * @returns {{ windows: Map<string, object>, blocked: boolean, scope: string|null }}
 */
export function parseKeyInfo(info, now = Date.now()) {
  const source = info && typeof info === 'object' ? info : {};
  const windows = new Map();
  const blocked = source.blocked === true || source.soft_budget_cooldown === true;
  const scope = source.metadata && typeof source.metadata.platform_budget_scope === 'string'
    ? source.metadata.platform_budget_scope
    : null;

  const limits = Array.isArray(source.budget_limits) ? source.budget_limits : [];
  for (const limit of limits) {
    if (!limit || typeof limit !== 'object') continue;
    const id = canonicalWindow(limit.budget_duration);
    if (id === null) continue;
    const max = numeric(limit.max_budget);
    if (max === null || max <= 0) continue;
    windows.set(id, {
      id,
      source: 'key',
      used: windowUsage(source, limit.budget_duration, id),
      limit: max,
      resetAt: resetTime(limit.reset_at),
      ratio: null,
      state: 'active',
    });
  }

  const maxBudget = numeric(source.max_budget);
  if (maxBudget !== null && maxBudget > 0) {
    const canonical = canonicalWindow(source.budget_duration);
    const id = canonical !== null
      ? canonical
      : (source.budget_duration === undefined || source.budget_duration === null || source.budget_duration === ''
        ? '24h'
        : null);
    if (id !== null) {
      windows.set(id, {
        id,
        source: 'key',
        used: numeric(source.spend),
        limit: maxBudget,
        resetAt: resetTime(source.budget_reset_at),
        ratio: null,
        state: 'active',
      });
    }
  }

  const rpmLimit = numeric(source.rpm_limit);
  const maxParallelRequests = numeric(source.max_parallel_requests);
  const spendCounter = numeric(source.spend);
  return {
    windows, blocked, scope,
    rpmLimit: rpmLimit !== null && rpmLimit > 0 ? rpmLimit : null,
    maxParallelRequests: maxParallelRequests !== null && maxParallelRequests > 0 ? maxParallelRequests : null,
    // Upstream spend counter. For key-scoped 24h budgets it resets at the daily boundary (already
    // exposed as the 24h window); for user-scoped keys it is cumulative and its delta since the
    // daily boundary is the only trustworthy 24h usage (the 12h budget_limits counter drifts from it).
    spendCounter,
  };
}

/**
 * Read the user-level 24h window. Only 24h is taken from this endpoint; the
 * rest of /user/info (email, alias, keys, teams) is deliberately ignored.
 */
export function parseUserInfo(body, now = Date.now()) {
  const source = body && typeof body === 'object' ? body : {};
  const user = source.user_info && typeof source.user_info === 'object' ? source.user_info : source;
  const max = numeric(user.max_budget);
  if (max === null || max <= 0) return null;
  const canonical = canonicalWindow(user.budget_duration);
  const id = canonical !== null
    ? canonical
    : (user.budget_duration === undefined || user.budget_duration === null || user.budget_duration === ''
      ? '24h'
      : null);
  if (id !== '24h') return null;
  return {
    id: '24h',
    source: 'user',
    used: numeric(user.spend),
    limit: max,
    resetAt: resetTime(user.budget_reset_at),
    ratio: null,
    state: 'active',
  };
}

function lastKnownWindow(lastKnown, id) {
  if (!lastKnown) return null;
  const list = Array.isArray(lastKnown.windows)
    ? lastKnown.windows
    : (Array.isArray(lastKnown) ? lastKnown : []);
  const found = list.find((window) => window && window.id === id);
  return found ? { ...found } : null;
}

/**
 * Convert the snapshot of TokenWorks' built-in `tokenworksUsage` service into
 * the same three-window row the DSH path produces.
 *
 * The official service already merges key- and user-scoped windows when their
 * limits and reset times agree; when they differ it keeps both. A compact
 * sidebar cell shows the binding one (the smallest remaining, else the
 * smallest limit) and records its scope.
 *
 * @param {object} snapshot official Host snapshot
 * @param {number} now
 */
export function mapTokenworksSnapshot(snapshot, now = Date.now()) {
  const source = snapshot && typeof snapshot === 'object' ? snapshot : {};

  if (source.ready === false) {
    return { keys: [], warnings: ['tokenworks-not-ready'] };
  }

  const selected = new Map();
  for (const entry of Array.isArray(source.windows) ? source.windows : []) {
    if (!entry || typeof entry !== 'object') continue;
    const id = canonicalWindow(entry.duration);
    if (id === null) continue;
    const limit = numeric(entry.limit);
    if (limit === null || limit <= 0) continue;
    // The official snapshot may know only the remainder (`usedKnown: false` with a
    // usable `remaining`), in which case the spend has to be derived or the card would
    // show an empty window even though the platform reported a number.
    let used = numeric(entry.windowSpend);
    if (used === null) {
      const remaining = numeric(entry.remaining);
      if (remaining !== null) used = limit - remaining;
    }
    const candidate = {
      id,
      source: entry.scope === 'user' ? 'user' : 'key',
      used,
      limit,
      resetAt: resetTime(entry.resetAt),
    };
    const previous = selected.get(id);
    if (!previous) {
      selected.set(id, candidate);
      continue;
    }
    const previousRemaining = previous.used === null ? null : previous.limit - previous.used;
    const nextRemaining = used === null ? null : limit - used;
    const previousScore = previousRemaining !== null ? previousRemaining : previous.limit;
    const nextScore = nextRemaining !== null ? nextRemaining : limit;
    if (nextScore < previousScore) selected.set(id, candidate);
  }

  const failed = source.state === 'error';
  const windows = WINDOW_IDS.map((id) => {
    const candidate = selected.get(id);
    if (!candidate) {
      return {
        id,
        state: 'not-configured',
        source: null,
        used: null,
        limit: null,
        ratio: null,
        resetAt: null,
      };
    }
    const when = resetMs(candidate.resetAt);
    const resetting = when !== null && when <= now + RESET_GRACE_MS;
    const state = resetting ? 'resetting' : (failed ? 'stale' : 'active');
    const used = resetting ? null : candidate.used;
    const ratio = !resetting && used !== null ? used / candidate.limit : null;
    return {
      id,
      state,
      source: candidate.source,
      used,
      limit: candidate.limit,
      ratio,
      resetAt: candidate.resetAt,
    };
  });

  const blocked = source.blocked === true || windows.some((window) =>
    (window.state === 'active' || window.state === 'stale')
    && window.ratio !== null
    && window.ratio >= 1);
  const errorDetail = failed && typeof source.error === 'string' && source.error.trim() !== ''
    ? source.error.trim()
    : null;

  return {
    keys: [{
      provider: 'ustc-llm',
      label: 'TokenWorks',
      default: true,
      ok: !failed,
      stale: failed && windows.some((window) => window.state !== 'not-configured'),
      fetchedAt: resetTime(source.fetchedAt),
      blocked,
      error: failed ? 'tokenworks-error' : null,
      errorDetail,
      windows,
    }],
    warnings: failed ? ['tokenworks-error'] : [],
  };
}

function fillWindow(id, candidate, now) {
  if (!candidate) {
    // A window with no candidate is not configured/known. It must NOT borrow "resetting"
    // from another window: at 18:00 the 3h roll made the absent 24h of user-scoped keys
    // show "重置中…" instead of the derived value (2026-12-16 field bug).
    return {
      id,
      state: 'not-configured',
      source: null,
      used: null,
      limit: null,
      ratio: null,
      resetAt: null,
    };
  }

  const when = resetMs(candidate.resetAt);
  const resetting = when !== null && when <= now + RESET_GRACE_MS;
  const limit = numeric(candidate.limit);
  const rawUsed = numeric(candidate.used);
  const state = resetting
    ? 'resetting'
    : (candidate.source === 'cache' ? 'stale' : 'active');
  const used = resetting ? null : rawUsed;
  const ratio = !resetting && used !== null && limit !== null && limit > 0 ? used / limit : null;

  return {
    id,
    state,
    source: candidate.source === 'cache' ? 'cache' : (candidate.source || null),
    used,
    limit: limit !== null && limit > 0 ? limit : null,
    ratio,
    resetAt: candidate.resetAt || null,
  };
}

/**
 * Merge the two endpoints and the previous successful snapshot into exactly
 * three windows. Per-window state is decided independently: a key-level reset
 * at 12:00 must not mark the still-valid 24h window as resetting.
 */
export function mergeQuota({ keyInfo, userInfo, lastKnown, now = Date.now() } = {}) {
  const parsed = parseKeyInfo(keyInfo, now);
  const user24 = parseUserInfo(userInfo, now);

  const key24 = parsed.windows.get('24h') || null;
  const cached24 = lastKnownWindow(lastKnown, '24h');

  let chosen24 = null;
  if (parsed.scope === 'user' && user24) chosen24 = user24;
  else if (key24) chosen24 = key24;
  else if (user24) chosen24 = user24;
  else if (cached24) chosen24 = { ...cached24, source: 'cache' };

  const candidates = new Map(parsed.windows);
  if (chosen24) candidates.set('24h', chosen24);

  const windows = WINDOW_IDS.map((id) => {
    let candidate = candidates.get(id) || null;
    if (!candidate) {
      const cached = lastKnownWindow(lastKnown, id);
      if (cached) candidate = { ...cached, source: 'cache' };
    }
    return fillWindow(id, candidate, now);
  });

  const blocked = parsed.blocked || windows.some((window) =>
    (window.state === 'active' || window.state === 'stale')
    && window.ratio !== null
    && window.ratio >= 1)
    // A window whose reset time already passed still counts as blocked while the spend is at the
    // limit: the upstream reset may be simply late, and treating it as free is how a key that
    // answers 429 stays selected. Decided from the candidates, because fillWindow deliberately
    // nulls `used` once a window is resetting.
    || [...candidates.values()].some((candidate) => {
      const limit = numeric(candidate.limit)
      const used = numeric(candidate.used)
      return limit !== null && limit > 0 && used !== null && used >= limit
    });

  const stale = windows.some((window) => window.state === 'stale');
  const liveWindows = windows
    .filter((window) =>
      (window.source === 'key' || window.source === 'user')
      && window.state === 'active'
      && window.limit !== null)
    .map((window) => ({ ...window, state: 'active' }));

  // A 2xx response with no parsable window is not a healthy key: the caller needs the count to
  // tell "no quota configured" from "we understood nothing".
  // A window we could not understand is a gap in knowledge, not a broken key.
  const unknownWindows = Array.isArray(keyInfo && keyInfo.budget_limits)
    ? keyInfo.budget_limits.filter((limit) => {
      if (!limit || typeof limit !== 'object') return true
      // Either an unknown duration or an unusable max: both mean "this window was not understood".
      if (canonicalWindow(limit.budget_duration) === null) return true
      const max = numeric(limit.max_budget)
      return max === null || max <= 0
    }).length
    : 0
  const parsedCount = windows.filter((window) =>
    (window.source === 'key' || window.source === 'user')
    && window.limit !== null).length
  return {
    windows, blocked, stale, liveWindows, parsedCount, unknownWindows, scope: parsed.scope,
    // Platform request-rate limits (LiteLLM key/info): rpm_limit=20 and max_parallel_requests=20 on
    // the USTC keys. Not part of the budget windows; exposed so callers can measure pressure
    // against the platform's own definitions instead of a hard-coded number of streams.
    rpmLimit: parsed.rpmLimit === undefined ? null : parsed.rpmLimit,
    maxParallelRequests: parsed.maxParallelRequests === undefined ? null : parsed.maxParallelRequests,
    spendCounter: parsed.spendCounter === undefined ? null : parsed.spendCounter,
  };
}

/** 12 hours in ms: the width of the 12h budget window. */
export const TWELVE_HOURS_MS = 12 * 60 * 60 * 1000

/** Local wall hour of an ISO reset string, read from the string itself (not the machine TZ). */
function wallHour(iso) {
  const m = typeof iso === 'string' ? /T(\d{2}):/.exec(iso) : null
  return m === null ? null : Number(m[1])
}

/** Calendar day of an ISO string's own wall clock, shifted by `shift` days. */
function wallDay(iso, shift = 0) {
  const m = typeof iso === 'string' ? /^(\d{4})-(\d{2})-(\d{2})/.exec(iso) : null
  if (m === null) return null
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + shift)
  return new Date(t).toISOString().slice(0, 10)
}

/**
 * Which half of the day the current 12h window belongs to, from its own reset time.
 * The gateway resets 12h at 00:00 and 12:00, and 24h at 00:00:
 *   - resetAt 12:00 -> the window started at 00:00 (morning) and covers the same span as 24h
 *   - resetAt 00:00 -> the window started at 12:00 (afternoon): 24h = morning total + 12h
 */
export function twelveHalf(windows) {
  const w = (Array.isArray(windows) ? windows : []).find((x) => x && x.id === '12h')
  if (!w || typeof w.resetAt !== 'string') return null
  const hour = wallHour(w.resetAt)
  if (hour === 0) return 'afternoon'
  if (hour === 12) return 'morning'
  return null
}

/**
 * Track the first-half total (M) needed to derive a user-scoped 24h budget.
 * Observing the 12h window roll over at noon records its last value as M for that day;
 * observing the roll at midnight starts a new day (M unknown until the next noon).
 * @param {{ endIso?: string, used?: number|null, morning?: { day: string, value: number } | null } | null} prev
 */
/** Calendar day (YYYY-MM-DD) of a local timestamp, matching the wall clock of resetAt strings. */
function localDayOf(ms) {
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return null
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return d.getFullYear() + '-' + m + '-' + day
}

/** The local day a stored derivation state belongs to (explicit for new states, from endIso for old ones). */
function stateDayOf(state) {
  if (!state) return null
  if (typeof state.day === 'string') return state.day
  if (typeof state.endIso !== 'string') return null
  const h = wallHour(state.endIso)
  if (h === null) return null
  return h === 0 ? wallDay(state.endIso, -1) : wallDay(state.endIso, 0)
}

export function nextDerivationState(prev, windows, spendCounter = null, nowMs = null) {
  const w = (Array.isArray(windows) ? windows : []).find((x) => x && x.id === '12h')
  if (!w || typeof w.resetAt !== 'string') return prev || null
  const hasCounter = typeof spendCounter === 'number' && Number.isFinite(spendCounter)
  const prevDay = stateDayOf(prev)
  if (w.used === null) {
    // Midnight rollover while the gateway has not finished resetting the 12h window yet
    // (observed for up to ~10 minutes). Capture the spend baseline from the FIRST poll after
    // midnight; waiting for the first active 12h reading would put any usage during that gap
    // into the baseline and silently drop it from derived 24h (2026-12-16 reset-gap issue, R41).
    // The noon reset is the same day and must keep prev.used so morning M is captured by the
    // following active afternoon window, so only a real day change at the midnight boundary acts.
    if (typeof nowMs === 'number' && Number.isFinite(nowMs) && prevDay !== null && wallHour(w.resetAt) === 0) {
      const today = localDayOf(nowMs)
      const boundary = Date.parse(w.resetAt)
      if (today !== null && today !== prevDay && Number.isFinite(boundary) && nowMs >= boundary) {
        return {
          day: today,
          endIso: w.resetAt,
          used: null,
          morning: null,
          spendBaseline: hasCounter ? { day: today, value: spendCounter } : null,
        }
      }
    }
    return prev || null
  }
  const endIso = w.resetAt
  const hour = wallHour(endIso)
  // Local calendar day the 12h window belongs to: morning window resets at 12:00 same day,
  // afternoon window resets at 00:00 the next day.
  const day = hour === 0 ? wallDay(endIso, -1) : wallDay(endIso, 0)
  let morning = prev && prev.morning ? prev.morning : null
  let spendBaseline = prev && prev.spendBaseline ? prev.spendBaseline : null
  if (prev && typeof prev.endIso === 'string' && prev.endIso !== endIso && prev.used !== null) {
    const prevHour = wallHour(prev.endIso)
    if (prevHour === 12) morning = { day: wallDay(prev.endIso, 0), value: prev.used }
    else if (prevHour === 0) morning = null
  }
  // A morning total is only meaningful for its own calendar day. If the process was off for a
  // whole day (or longer), prev.morning still belongs to the old day: never carry it into today.
  if (morning && morning.day !== day) morning = null
  // Keep only a baseline that belongs to today. A first observation made in the afternoon must
  // NOT seed spendBaseline with the mid-day cumulative counter (that delta would drop the whole
  // morning from 24h). A true midnight baseline can be reconstructed below whenever the first
  // active observation of the day is a morning 12h window.
  if (spendBaseline && spendBaseline.day !== day) spendBaseline = null
  if (hasCounter) {
    // Morning 12h and 24h windows both start at 00:00, so the cumulative spend at midnight is
    // spendCounter - used12h. Reconstructing it on any active morning poll makes the 24h
    // estimate survive cold starts / overnight restarts even if midnight itself was not observed.
    if (hour === 12 && spendBaseline === null && typeof w.used === 'number' && Number.isFinite(w.used)) {
      spendBaseline = { day, value: spendCounter - w.used }
    }
  } else if (spendBaseline !== null && spendBaseline.day !== day) {
    spendBaseline = null
  }
  return { day, endIso, used: w.used, morning, spendBaseline }
}
/**
 * The 24h used derived from the 12h window and the captured morning total, or null when the
 * boundary sample is missing (then the caller must show nothing rather than guess).
 * Morning: the 24h window and the 12h window started at the same midnight, so they are equal.
 * Afternoon: the 24h window started at midnight while this 12h window started at noon, so the
 * 24h used is the morning total plus the current 12h value.
 */
export function derived24Used(state, windows) {
  const w = (Array.isArray(windows) ? windows : []).find((x) => x && x.id === '12h')
  if (!w || w.state !== 'active' || w.used === null || typeof w.resetAt !== 'string') return null
  const half = twelveHalf(windows)
  if (half === 'morning') {
    return { used: w.used, resetAt: new Date(Date.parse(w.resetAt) + TWELVE_HOURS_MS).toISOString() }
  }
  if (half !== 'afternoon') return null
  const day = wallDay(w.resetAt, -1)
  if (!state || !state.morning || state.morning.day !== day) return null
  return { used: state.morning.value + w.used, resetAt: w.resetAt }
}

/**
 * Normalize the plugin row's raw config. Unknown fields are ignored; every
 * numeric setting is clamped so a typo cannot turn into a request storm.
 */
export function normalizeConfig(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  const configuredBases = Array.isArray(source.baseURLs)
    ? source.baseURLs
      .map((value) => siteBaseURL(value))
      .filter((value) => value !== null)
    : [];
  const baseURLs = configuredBases.length > 0
    ? [...new Set(configuredBases)]
    : [...DEFAULT_BASE_URLS];

  const providers = source.providers && typeof source.providers === 'object' && !Array.isArray(source.providers)
    ? source.providers
    : {};

  return {
    baseURLs,
    providers,
    // Baseline cadence: 30s. It only tightens to 10s while some key is at/over the wall,
    // because a calm pool does not need five keys polled six times a minute.
    refreshIntervalMs: clampInt(source.refreshIntervalMs, 30000, 5000, 120000),
    hotRefreshIntervalMs: clampInt(source.hotRefreshIntervalMs, 10000, 5000, 60000),
    resettingRefreshIntervalMs: clampInt(source.resettingRefreshIntervalMs, 8000, 5000, 60000),
    requestTimeoutMs: clampInt(source.requestTimeoutMs, 8000, 2000, 30000),
    cacheTtlMs: clampInt(source.cacheTtlMs, 8000, 1000, 60000),
    errorCacheTtlMs: clampInt(source.errorCacheTtlMs, 20000, 5000, 120000),
    maxProviders: clampInt(source.maxProviders, 12, 1, 20),
    // 3.39.0 channel-level suspend/retry: a transient channel failure is retried inside the
    // plugin with exponential backoff (jittered) instead of being surfaced alone; a model-group
    // auth/unavailable channel is parked much longer because retrying it cannot help.
    channelFailureTtlMs: clampInt(source.channelFailureTtlMs, 60000, 100, 600000),
    channelUnavailableTtlMs: clampInt(source.channelUnavailableTtlMs, 600000, 1000, 3600000),
    channelRetryBudgetMs: clampInt(source.channelRetryBudgetMs, 900000, 0, 3600000),
    channelRetryBaseMs: clampInt(source.channelRetryBaseMs, 1000, 10, 60000),
    channelRetryMaxDelayMs: clampInt(source.channelRetryMaxDelayMs, 15000, 100, 60000),
    // 3.40.0: translate USTC terminal signals that DSH cannot recognize
    // (compaction max-tokens, budget 422, multimodal 400, 413) into standard
    // FinishReason / LlmFailure codes. Set false to pass all signals through raw.
    normalizeUpstreamSignals: source.normalizeUpstreamSignals !== false,
  };
}

export function pickEffectiveConfig(row) {
  // Synthetic rows (built from the pool's key list) carry their config here.
  const directEffective = row && row.effective && typeof row.effective === 'object' ? row.effective : null;
  if (directEffective && Object.keys(directEffective).length > 0) return directEffective;
  const override = row && row.override && typeof row.override === 'object' ? row.override : null;
  if (override && Object.keys(override).length > 0) return override;
  const inherited = row && row.inherited && typeof row.inherited === 'object' ? row.inherited : null;
  if (inherited && Object.keys(inherited).length > 0) return inherited;
  const direct = row && row.entry && row.entry.options && row.entry.options.config;
  return direct && typeof direct === 'object' ? direct : {};
}

/**
 * `null` means absent; `undefined` means present but an unresolved `!!js`
 * expression. The distinction lets discovery warn instead of silently
 * pretending the field was empty.
 */
function readStaticString(value) {
  if (typeof value === 'string') return value.trim() === '' ? null : value.trim();
  if (value && typeof value === 'object' && typeof value.__jsExpr === 'string') return undefined;
  return null;
}

/**
 * Discover providers from the effective llm-pi-ai config rows. Explicit
 * plugin config is an override for matching providers, and a full fallback
 * only when discovery found nothing.
 */
/**
 * Turn the pool plugin's key list into additional discovery rows.
 *
 * A key added through the pool's settings page exists only in that plugin's config; it is
 * not a llm-pi-ai provider. Writing a provider row for it would either be rejected by the
 * host (no models) or create a route that bypasses the pool, so the quota card reads the
 * pool's keys directly instead. The shape mirrors a pi-ai row so the normal discovery path
 * applies unchanged.
 */
export function poolKeysToRows(poolKeys, baseURL) {
  const providers = {}
  for (const key of Array.isArray(poolKeys) ? poolKeys : []) {
    if (!key || typeof key.id !== 'string' || key.id === '') continue
    if (typeof key.credential !== 'string' || key.credential === '') continue
    providers['ustc-' + key.id] = {
      displayName: typeof key.label === 'string' && key.label !== '' ? key.label : key.id,
      baseURL,
      apiKeyEnv: key.credential,
      // Marked so a caller can tell a pool-sourced entry from a profile declaration.
      __poolKey: true,
      // A blocked key is still shown (greyed) but must never be polled or selected.
      ...(key.enabled === false ? { __disabled: true } : {}),
    }
  }
  if (Object.keys(providers).length === 0) return []
  return [{ entry: { options: { name: PI_AI_PLUGIN, config: {} } }, effective: { providers } }]
}

export function discoverProvidersFromRows(rows, config) {
  const settings = config || normalizeConfig({});
  const found = new Map();
  const warnings = [];

  for (const row of Array.isArray(rows) ? rows : []) {
    const name = row && row.entry && row.entry.options ? row.entry.options.name : null;
    if (name !== PI_AI_PLUGIN) continue;
    const effective = pickEffectiveConfig(row);
    const providers = effective && effective.providers;
    if (!providers || typeof providers !== 'object' || Array.isArray(providers)) continue;

    for (const [provider, value] of Object.entries(providers)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;

      const displayName = readStaticString(value.displayName);
      if (displayName === undefined) {
        warnings.push(`provider ${provider} 的 displayName 不是静态字符串，已使用 provider ID`);
      }

      const baseURL = readStaticString(value.baseURL);
      if (baseURL === undefined) {
        warnings.push(`provider ${provider} 的 baseURL 不是静态字符串，已跳过`);
        continue;
      }
      if (!baseURL || !matchesBaseURL(baseURL, settings.baseURLs)) continue;

      const keyRef = readStaticString(value.apiKeyEnv);
      if (keyRef === undefined) {
        warnings.push(`provider ${provider} 的 apiKeyEnv 不是静态字符串，已跳过`);
        continue;
      }
      if (!keyRef) {
        warnings.push(`provider ${provider} 没有可用的 apiKeyEnv，已跳过`);
        continue;
      }

      found.set(provider, {
        provider,
        label: displayName || provider,
        keyRef,
        baseURL: siteBaseURL(baseURL),
        // Blocked keys stay visible in the card but are never polled or selected.
        enabled: effective && effective.providers && effective.providers[provider]
          ? effective.providers[provider].__disabled !== true
          : true,
      });
    }
  }

  const explicit = settings.providers && typeof settings.providers === 'object' ? settings.providers : {};
  let source = found.size > 0 ? 'config' : 'none';

  if (found.size === 0) {
    for (const [provider, value] of Object.entries(explicit)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const keyRef = readStaticString(value.apiKeyEnv);
      if (!keyRef) {
        warnings.push(`兜底 provider ${provider} 没有可用的 apiKeyEnv，已跳过`);
        continue;
      }
      // An ABSENT baseURL keeps the documented default. A baseURL that is present but not a plain
      // string (a `!!js` expression, a number) must not silently become the first configured
      // site: that sends a key belonging elsewhere to the USTC gateway. Skip it, like the main
      // branch does.
      const declared = Object.prototype.hasOwnProperty.call(value, 'baseURL')
      const configured = readStaticString(value.baseURL)
      // readStaticString answers null for an absent value, so "declared but not a plain string"
      // is the only case that must be skipped.
      if (declared && (configured === null || configured === undefined)) continue
      const baseURL = configured === null || configured === undefined ? settings.baseURLs[0] : configured;
      if (!baseURL) continue;
      found.set(provider, {
        provider,
        label: readStaticString(value.label) || provider,
        keyRef,
        baseURL: siteBaseURL(baseURL),
      });
    }
    if (found.size > 0) source = 'fallback';
  } else {
    for (const [provider, value] of Object.entries(explicit)) {
      const current = found.get(provider);
      if (!current || !value || typeof value !== 'object' || Array.isArray(value)) continue;
      const keyRef = readStaticString(value.apiKeyEnv);
      if (keyRef) current.keyRef = keyRef;
      const label = readStaticString(value.label);
      if (label) current.label = label;
    }
  }

  const byKey = new Map();
  for (const provider of found.values()) {
    const existing = byKey.get(provider.keyRef);
    if (existing) {
      warnings.push(`provider ${provider.provider} 与 ${existing.provider} 使用同一密钥，已合并 (same key)`);
      continue;
    }
    byKey.set(provider.keyRef, provider);
  }

  let providers = [...byKey.values()];
  if (providers.length > settings.maxProviders) {
    warnings.push(`已发现 ${providers.length} 个 provider，只显示前 ${settings.maxProviders} 个`);
    providers = providers.slice(0, settings.maxProviders);
  }

  return {
    providers,
    warnings: [...new Set(warnings)],
    source: providers.length > 0 ? source : 'none',
  };
}
