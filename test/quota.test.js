import test from 'node:test';
import assert from 'node:assert/strict';

import {
  WINDOW_IDS,
  derived24Used,
  nextDerivationState,
  twelveHalf,
  canonicalWindow,
  discoverProvidersFromRows,
  mapTokenworksSnapshot,
  mergeQuota,
  normalizeBaseURL,
  normalizeConfig,
  parseKeyInfo,
  parseUserInfo,
  poolKeysToRows,
  siteBaseURL,
} from '../quota.js';

const NOW = Date.parse('2026-10-24T12:01:36+08:00');

function keyInfo(overrides = {}) {
  return {
    max_budget: 100,
    budget_duration: '24h',
    budget_reset_at: '2026-10-24T16:00:00+00:00',
    spend: 20.8,
    budget_limits: [
      { budget_duration: '3h', max_budget: 30, reset_at: '2026-10-24T15:00:00+08:00' },
      { budget_duration: '12h', max_budget: 70, reset_at: '2026-10-25T00:00:00+08:00' },
    ],
    budget_limits_usage: {
      '3h': { current_spend: 19.8933 },
      '12h': { current_spend: 20.8095 },
    },
    ...overrides,
  };
}

function userInfo(overrides = {}) {
  return {
    user_info: {
      max_budget: 100,
      spend: 2.31,
      budget_duration: '24h',
      budget_reset_at: '2026-10-24T16:00:00Z',
      ...overrides,
    },
  };
}

test('canonicalWindow maps the supported durations and rejects the rest', () => {
  assert.equal(canonicalWindow('3h'), '3h');
  assert.equal(canonicalWindow('12h'), '12h');
  assert.equal(canonicalWindow('24h'), '24h');
  assert.equal(canonicalWindow('1d'), '24h');
  assert.equal(canonicalWindow('180m'), '3h');
  assert.equal(canonicalWindow('6h'), null);
  assert.equal(canonicalWindow(undefined), null);
});

test('normalizeBaseURL removes a trailing slash and keeps the path', () => {
  assert.equal(normalizeBaseURL('https://api.llm.ustc.edu.cn/'), 'https://api.llm.ustc.edu.cn');
  assert.equal(normalizeBaseURL('https://API.LLM.USTC.EDU.CN/v1/'), 'https://api.llm.ustc.edu.cn/v1');
  assert.equal(normalizeBaseURL('not-a-url'), null);
});

test('siteBaseURL strips the OpenAI-compatible /v1 suffix', () => {
  assert.equal(siteBaseURL('https://api.llm.ustc.edu.cn/v1/'), 'https://api.llm.ustc.edu.cn');
  assert.equal(siteBaseURL('https://api.llm.ustc.edu.cn/'), 'https://api.llm.ustc.edu.cn');
  assert.equal(siteBaseURL('https://api.llm.ustc.edu.cn'), 'https://api.llm.ustc.edu.cn');
  assert.equal(siteBaseURL('not-a-url'), null);
});

test('normalizeConfig clamps a request-storm typo', () => {
  const config = normalizeConfig({
    baseURLs: ['https://api.llm.ustc.edu.cn/'],
    refreshIntervalMs: 1,
    resettingRefreshIntervalMs: 999999,
    requestTimeoutMs: 1,
    cacheTtlMs: 1,
    errorCacheTtlMs: 1,
    maxProviders: 999,
  });
  assert.deepEqual(config.baseURLs, ['https://api.llm.ustc.edu.cn']);
  assert.equal(config.refreshIntervalMs, 5000);
  assert.equal(config.resettingRefreshIntervalMs, 60000);
  assert.equal(config.requestTimeoutMs, 2000);
  assert.equal(config.cacheTtlMs, 1000);
  assert.equal(config.errorCacheTtlMs, 5000);
  assert.equal(config.maxProviders, 20);
});

test('alpha: key-level 3h, 12h, and 24h all become one active row', () => {
  const merged = mergeQuota({ keyInfo: keyInfo(), userInfo: null, now: NOW });
  assert.deepEqual(merged.windows.map((window) => window.id), WINDOW_IDS);
  assert.deepEqual(merged.windows.map((window) => window.state), ['active', 'active', 'active']);
  assert.equal(merged.windows[0].used, 19.8933);
  assert.equal(merged.windows[0].limit, 30);
  assert.equal(merged.windows[0].source, 'key');
  assert.equal(merged.windows[2].used, 20.8);
  assert.equal(merged.windows[2].limit, 100);
  assert.equal(merged.windows[2].source, 'key');
  assert.equal(merged.blocked, false);
  assert.equal(merged.stale, false);
  assert.equal(merged.liveWindows.length, 3);
});

test('gamma: key-level 3h/12h plus user-level 24h fills all three windows', () => {
  const gammaKey = keyInfo({
    max_budget: null,
    budget_duration: null,
    budget_reset_at: null,
    spend: 6.55,
    metadata: { platform_budget_scope: 'user' },
    budget_limits_usage: { '3h': { current_spend: 0.0 }, '12h': { current_spend: 0.0 } },
    budget_limits: [
      { budget_duration: '3h', max_budget: 30, reset_at: '2026-10-24T15:00:00+08:00' },
      { budget_duration: '12h', max_budget: 70, reset_at: '2026-10-25T00:00:00+08:00' },
    ],
  });
  const merged = mergeQuota({ keyInfo: gammaKey, userInfo: userInfo(), now: NOW });
  assert.deepEqual(merged.windows.map((window) => window.id), WINDOW_IDS);
  assert.equal(merged.windows[2].source, 'user');
  assert.equal(merged.windows[2].used, 2.31);
  assert.equal(merged.windows[2].limit, 100);
  assert.equal(merged.windows[2].state, 'active');
});

test('a reset transition resets 3h/12h and keeps the still-valid 24h as stale cache', () => {
  const previous = mergeQuota({ keyInfo: keyInfo(), userInfo: null, now: NOW - 60000 });
  const resettingKey = keyInfo({
    max_budget: null,
    budget_duration: null,
    budget_reset_at: null,
    budget_limits: [
      { budget_duration: '3h', max_budget: 30, reset_at: '2026-10-24T12:00:00+08:00' },
      { budget_duration: '12h', max_budget: 70, reset_at: '2026-10-24T12:00:00+08:00' },
    ],
    budget_limits_usage: {
      '3h': { current_spend: 19.8933 },
      '12h': { current_spend: 20.8095 },
    },
  });
  const merged = mergeQuota({
    keyInfo: resettingKey,
    userInfo: null,
    lastKnown: { windows: previous.liveWindows },
    now: NOW,
  });
  assert.equal(merged.windows[0].state, 'resetting');
  assert.equal(merged.windows[0].used, null);
  assert.equal(merged.windows[1].state, 'resetting');
  assert.equal(merged.windows[2].state, 'stale');
  assert.equal(merged.windows[2].source, 'cache');
  assert.equal(merged.windows[2].used, 20.8);
  assert.equal(merged.stale, true);
});

test('an over-limit window keeps its real ratio but marks the key blocked', () => {
  const over = keyInfo({
    budget_limits_usage: { '3h': { current_spend: 30.001 }, '12h': { current_spend: 20.8 } },
  });
  const merged = mergeQuota({ keyInfo: over, userInfo: null, now: NOW });
  assert.ok(merged.windows[0].ratio > 1);
  assert.equal(merged.blocked, true);
});

test('missing usage stays unknown instead of becoming zero', () => {
  const missing = keyInfo({
    budget_limits_usage: { '3h': {}, '12h': {} },
  });
  const merged = mergeQuota({ keyInfo: missing, userInfo: null, now: NOW });
  assert.equal(merged.windows[0].used, null);
  assert.equal(merged.windows[0].ratio, null);
  assert.equal(merged.windows[0].state, 'active');
});

test('a key with no 24h and no user 24h reports not-configured', () => {
  const onlyShort = keyInfo({
    max_budget: null,
    budget_duration: null,
    budget_reset_at: null,
    spend: null,
  });
  const merged = mergeQuota({ keyInfo: onlyShort, userInfo: null, now: NOW });
  assert.equal(merged.windows[2].state, 'not-configured');
  assert.equal(merged.windows[2].limit, null);
});

test('parseUserInfo ignores a non-24h user budget', () => {
  assert.equal(parseUserInfo(userInfo({ budget_duration: '3h' }), NOW), null);
});

test('parseKeyInfo prefers a top-level 24h over a duplicate budget-limit entry', () => {
  const parsed = parseKeyInfo(keyInfo({
    budget_limits: [
      { budget_duration: '3h', max_budget: 30, reset_at: '2026-10-24T15:00:00+08:00' },
      { budget_duration: '12h', max_budget: 70, reset_at: '2026-10-25T00:00:00+08:00' },
      { budget_duration: '24h', max_budget: 100, reset_at: '2026-10-25T00:00:00+08:00' },
    ],
  }), NOW);
  assert.equal(parsed.windows.get('24h').limit, 100);
});

test('discovery reads the three USTC providers and skips unrelated ones', () => {
  const rows = [{
    entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai' } },
    override: {
      providers: {
        'ustc-alpha': { displayName: 'alpha', baseURL: 'https://api.llm.ustc.edu.cn/', apiKeyEnv: 'ALPHA_KEY' },
        'ustc-beta': { displayName: 'beta', baseURL: 'https://api.llm.ustc.edu.cn', apiKeyEnv: 'ALPHA_BETA_KEY' },
        'ustc-gamma': { displayName: 'gamma', baseURL: 'https://api.llm.ustc.edu.cn', apiKeyEnv: 'GAMMA_KEY' },
        'not-ustc': { displayName: 'other', baseURL: 'https://api.openai.com', apiKeyEnv: 'OPENAI_API_KEY' },
        broken: { displayName: 'broken', baseURL: { __jsExpr: 'process.env.X' }, apiKeyEnv: 'X' },
      },
    },
  }];
  const result = discoverProvidersFromRows(rows, normalizeConfig({}));
  assert.equal(result.source, 'config');
  assert.deepEqual(result.providers.map((provider) => provider.provider), ['ustc-alpha', 'ustc-beta', 'ustc-gamma']);
  assert.deepEqual(result.providers.map((provider) => provider.label), ['alpha', 'beta', 'gamma']);
  assert.ok(result.warnings.some((warning) => warning.includes('broken')));
});

test('discovery keys on the USTC baseURL, not provider id or display name', () => {
  const rows = [{
    entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai' } },
    override: {
      providers: {
        'my-gateway': { displayName: 'My School', baseURL: 'https://api.llm.ustc.edu.cn/v1', apiKeyEnv: 'MY_KEY' },
        'another-model': { displayName: 'Whatever', baseURL: 'https://api.llm.ustc.edu.cn/', apiKeyEnv: 'ANOTHER_KEY' },
        'not-ustc': { displayName: 'Other', baseURL: 'https://api.openai.com/v1', apiKeyEnv: 'OPENAI_KEY' },
      },
    },
  }];
  const result = discoverProvidersFromRows(rows, normalizeConfig({}));
  assert.equal(result.source, 'config');
  assert.deepEqual(result.providers.map((provider) => provider.provider), ['my-gateway', 'another-model']);
  assert.deepEqual(result.providers.map((provider) => provider.label), ['My School', 'Whatever']);
  assert.deepEqual(result.providers.map((provider) => provider.baseURL), ['https://api.llm.ustc.edu.cn', 'https://api.llm.ustc.edu.cn']);
});

test('discovery sees a provider added between two reads', () => {
  const rowsBefore = [{
    entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai' } },
    override: {
      providers: {
        first: { displayName: 'First', baseURL: 'https://api.llm.ustc.edu.cn', apiKeyEnv: 'FIRST_KEY' },
      },
    },
  }];
  const rowsAfter = [{
    entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai' } },
    override: {
      providers: {
        first: { displayName: 'First', baseURL: 'https://api.llm.ustc.edu.cn', apiKeyEnv: 'FIRST_KEY' },
        second: { displayName: 'Second', baseURL: 'https://api.llm.ustc.edu.cn/v1', apiKeyEnv: 'SECOND_KEY' },
      },
    },
  }];
  const before = discoverProvidersFromRows(rowsBefore, normalizeConfig({}));
  const after = discoverProvidersFromRows(rowsAfter, normalizeConfig({}));
  assert.deepEqual(before.providers.map((provider) => provider.provider), ['first']);
  assert.deepEqual(after.providers.map((provider) => provider.provider), ['first', 'second']);
  assert.equal(after.providers[1].keyRef, 'SECOND_KEY');
});

test('discovery falls back to explicit providers only when discovery is empty', () => {
  const config = normalizeConfig({
    providers: {
      'ustc-alpha': { apiKeyEnv: 'ALPHA_KEY', label: 'alpha' },
    },
  });
  const result = discoverProvidersFromRows([], config);
  assert.equal(result.source, 'fallback');
  assert.equal(result.providers.length, 1);
  assert.equal(result.providers[0].baseURL, 'https://api.llm.ustc.edu.cn');
});

test('discovery deduplicates providers sharing one key reference', () => {
  const rows = [{
    entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai' } },
    override: {
      providers: {
        a: { displayName: 'a', baseURL: 'https://api.llm.ustc.edu.cn', apiKeyEnv: 'SAME_KEY' },
        b: { displayName: 'b', baseURL: 'https://api.llm.ustc.edu.cn', apiKeyEnv: 'SAME_KEY' },
      },
    },
  }];
  const result = discoverProvidersFromRows(rows, normalizeConfig({}));
  assert.equal(result.providers.length, 1);
  assert.ok(result.warnings.some((warning) => warning.includes('same key')));
});

test('merged output contains no key material or personal identifiers', () => {
  const merged = mergeQuota({ keyInfo: keyInfo(), userInfo: userInfo(), now: NOW });
  const serialized = JSON.stringify(merged);
  assert.doesNotMatch(serialized, /sk-/);
  assert.doesNotMatch(serialized, /@/);
  assert.doesNotMatch(serialized, /email|alias|key_alias|user_email/i);
});

test('TokenWorks snapshot maps key and user windows into one compact row', () => {
  const snapshot = {
    ready: true,
    state: 'ok',
    fetchedAt: '2026-10-24T04:13:39.000Z',
    blocked: false,
    windows: [
      {
        duration: '3h',
        limit: 30,
        windowSpend: 18.09,
        usedKnown: true,
        remaining: 11.91,
        usedPercent: 60.3,
        resetAt: '2026-10-24T15:00:00.000Z',
        scope: 'key',
      },
      {
        duration: '12h',
        limit: 70,
        windowSpend: 19.5,
        usedKnown: true,
        remaining: 50.5,
        usedPercent: 27.86,
        resetAt: '2026-10-25T00:00:00.000Z',
        scope: 'key',
      },
      {
        duration: '1d',
        limit: 100,
        windowSpend: 20,
        usedKnown: true,
        remaining: 80,
        usedPercent: 20,
        resetAt: '2026-10-24T16:00:00.000Z',
        scope: 'user',
      },
    ],
  };
  const mapped = mapTokenworksSnapshot(snapshot, NOW);
  assert.equal(mapped.keys.length, 1);
  assert.equal(mapped.keys[0].provider, 'ustc-llm');
  assert.equal(mapped.keys[0].label, 'TokenWorks');
  assert.equal(mapped.keys[0].ok, true);
  assert.deepEqual(mapped.keys[0].windows.map((window) => window.id), WINDOW_IDS);
  assert.equal(mapped.keys[0].windows[0].used, 18.09);
  assert.equal(mapped.keys[0].windows[2].id, '24h');
  assert.equal(mapped.keys[0].windows[2].source, 'user');
  assert.equal(mapped.keys[0].windows[2].ratio, 0.2);
});

test('TokenWorks duplicate durations pick the binding window', () => {
  const snapshot = {
    ready: true,
    state: 'ok',
    blocked: false,
    windows: [
      { duration: '3h', limit: 30, windowSpend: 5, resetAt: '2026-10-24T15:00:00.000Z', scope: 'user' },
      { duration: '3h', limit: 30, windowSpend: 28, resetAt: '2026-10-24T15:00:00.000Z', scope: 'key' },
    ],
  };
  const mapped = mapTokenworksSnapshot(snapshot, NOW);
  assert.equal(mapped.keys[0].windows[0].used, 28);
  assert.equal(mapped.keys[0].windows[0].source, 'key');
  assert.equal(mapped.keys[0].blocked, false);
});

test('TokenWorks error keeps cached windows as stale with the official message', () => {
  const snapshot = {
    ready: true,
    state: 'error',
    error: 'platform rate limited (HTTP 429)',
    fetchedAt: '2026-10-24T04:13:39.000Z',
    blocked: false,
    windows: [
      { duration: '3h', limit: 30, windowSpend: 18, resetAt: '2026-10-24T15:00:00.000Z', scope: 'key' },
    ],
  };
  const mapped = mapTokenworksSnapshot(snapshot, NOW);
  assert.equal(mapped.keys[0].ok, false);
  assert.equal(mapped.keys[0].stale, true);
  assert.equal(mapped.keys[0].error, 'tokenworks-error');
  assert.equal(mapped.keys[0].errorDetail, 'platform rate limited (HTTP 429)');
  assert.equal(mapped.keys[0].windows[0].state, 'stale');
  assert.equal(mapped.keys[0].windows[1].state, 'not-configured');
});

test('TokenWorks not-ready snapshot yields no key row and a hint warning', () => {
  const mapped = mapTokenworksSnapshot({ ready: false, state: 'idle', windows: [] }, NOW);
  assert.equal(mapped.keys.length, 0);
  assert.deepEqual(mapped.warnings, ['tokenworks-not-ready']);
});

test('TokenWorks past reset becomes resetting instead of showing stale numbers', () => {
  const snapshot = {
    ready: true,
    state: 'ok',
    blocked: false,
    windows: [
      { duration: '3h', limit: 30, windowSpend: 18, resetAt: '2026-10-24T04:00:00.000Z', scope: 'key' },
    ],
  };
  const mapped = mapTokenworksSnapshot(snapshot, NOW);
  assert.equal(mapped.keys[0].windows[0].state, 'resetting');
  assert.equal(mapped.keys[0].windows[0].used, null);
  assert.equal(mapped.keys[0].windows[0].ratio, null);
});


test('tokenworks snapshot derives the spend from the remainder when usage is unknown', () => {
  const mapped = mapTokenworksSnapshot({
    ready: true,
    state: 'ok',
    blocked: false,
    windows: [
      { duration: '3h', limit: 30, windowSpend: null, usedKnown: false, remaining: 22.5, usedPercent: null, resetAt: null, scope: 'key' },
    ],
  })
  const window = mapped.keys[0].windows[0]
  assert.equal(window.state, 'active')
  assert.equal(window.used, 7.5)
  assert.equal(window.limit, 30)
})

test('the dock definition keeps its readable-width floor', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(source, /minWidth:\s*280/)
  assert.match(source, /id:\s*'ustc-quota'/)
})

test('a pool key becomes a discoverable provider', async () => {
  const { poolKeysToRows, discoverProvidersFromRows, normalizeConfig } = await import('../quota.js')
  const settings = normalizeConfig({})
  const rows = poolKeysToRows([
    { id: 'newbie', label: '新 Key', credential: 'USTC_POOL_NEWBIE_API_KEY' },
    { id: 'broken', label: 'broken' },
  ], 'https://api.llm.ustc.edu.cn/')
  assert.equal(rows.length, 1)
  const discovered = discoverProvidersFromRows(rows, settings)
  assert.equal(discovered.providers.length, 1, 'only the key with a credential is discoverable')
  assert.equal(discovered.providers[0].provider, 'ustc-newbie')
  assert.equal(discovered.providers[0].keyRef, 'USTC_POOL_NEWBIE_API_KEY')
  assert.equal(discovered.providers[0].label, '新 Key')
})

test('a pool key is ignored when the base URL is not USTC', async () => {
  const { poolKeysToRows, discoverProvidersFromRows, normalizeConfig } = await import('../quota.js')
  const rows = poolKeysToRows([{ id: 'x', label: 'x', credential: 'USTC_POOL_X_API_KEY' }], 'https://api.llm.ustc.edu.cn/')
  const settings = normalizeConfig({ baseURLs: ['https://other.example'] })
  const discovered = discoverProvidersFromRows(rows, settings)
  assert.equal(discovered.providers.length, 0)
})

test('a spent window whose reset time has passed still counts as blocked', () => {
  // fillWindow nulls `used` for a resetting window, so a check on the filled windows can never
  // fire; the decision has to come from the candidates.
  const now = Date.parse('2026-10-24T12:00:00+08:00')
  const past = new Date(now - 60_000).toISOString()
  const merged = mergeQuota({
    keyInfo: {
      max_budget: 10,
      budget_duration: '24h',
      budget_reset_at: past,
      spend: 10,
    },
    now,
  })
  const window = merged.windows.find((entry) => entry.id === '24h')
  assert.equal(window && window.state, 'resetting', JSON.stringify(window))
  assert.equal(merged.blocked, true, 'spend at the limit must stay blocked until fresh data: ' + JSON.stringify(merged.windows))
})

test('an unknown window duration is reported instead of silently dropped', () => {
  const now = Date.parse('2026-10-24T12:00:00+08:00')
  const merged = mergeQuota({
    keyInfo: { budget_limits: [{ budget_duration: '7d', max_budget: 100, reset_at: new Date(now + 3_600_000).toISOString() }] },
    now,
  })
  assert.equal(merged.unknownWindows, 1, JSON.stringify(merged))
  assert.equal(merged.parsedCount, 0)
})

test('a blocked key keeps its row but is marked disabled', () => {
  const rows = poolKeysToRows([
    { id: 'on', label: 'on', credential: 'USTC_POOL_ON_API_KEY', enabled: true },
    { id: 'off', label: 'off', credential: 'USTC_POOL_OFF_API_KEY', enabled: false },
  ], 'https://api.llm.ustc.edu.cn')
  const providers = rows[0] && rows[0].effective ? rows[0].effective.providers : {}
  assert.ok(providers['ustc-on'], 'an enabled key is a normal row: ' + JSON.stringify(providers))
  assert.ok(providers['ustc-off'], 'a blocked key still produces a row: ' + JSON.stringify(providers))
  assert.equal(providers['ustc-off'].__disabled, true, 'so the host can skip polling it')
})

test('the 24h window can be derived from the 12h window at noon boundaries', () => {
  const morning = [{ id: '12h', state: 'active', used: 30.5, limit: 70, ratio: 30.5 / 70, resetAt: '2026-12-16T12:00:00+08:00' }]
  const afternoon = [{ id: '12h', state: 'active', used: 5.25, limit: 70, ratio: 5.25 / 70, resetAt: '2026-12-17T00:00:00+08:00' }]
  assert.equal(twelveHalf(morning), 'morning')
  assert.equal(twelveHalf(afternoon), 'afternoon')
  // Morning: 12h and 24h both start at 00:00, so the 24h used is the 12h value.
  const s1 = nextDerivationState(null, morning)
  assert.deepEqual(derived24Used(s1, morning), { used: 30.5, resetAt: '2026-12-16T16:00:00.000Z' })
  // Noon roll: the morning total is remembered for the afternoon.
  const s2 = nextDerivationState(s1, afternoon)
  assert.deepEqual(s2.morning, { day: '2026-12-16', value: 30.5 })
  assert.deepEqual(derived24Used(s2, afternoon), { used: 35.75, resetAt: '2026-12-17T00:00:00+08:00' })
  // A restart before noon loses the morning total, so the afternoon is not guessed.
  assert.equal(derived24Used(nextDerivationState(null, afternoon), afternoon), null)
  // Midnight roll starts a new day: the old morning total must not leak in.
  const midnight = [{ id: '12h', state: 'active', used: 0.4, limit: 70, ratio: 0.4 / 70, resetAt: '2026-12-17T12:00:00+08:00' }]
  const s3 = nextDerivationState(s2, midnight)
  assert.equal(s3.morning, null)
  assert.deepEqual(derived24Used(s3, midnight), { used: 0.4, resetAt: '2026-12-17T16:00:00.000Z' })
})

test('mergeQuota reports a user-scoped key as scope user', () => {
  const info = {
    spend: 12.5,
    max_budget: null,
    budget_duration: null,
    budget_limits: [
      { budget_duration: '3h', max_budget: 30, reset_at: '2026-12-16T21:00:00+08:00' },
      { budget_duration: '12h', max_budget: 70, reset_at: '2026-12-17T00:00:00+08:00' },
    ],
    budget_limits_usage: { '3h': { current_spend: 3 }, '12h': { current_spend: 3 } },
    metadata: { platform_budget_scope: 'user' },
  }
  const merged = mergeQuota({ keyInfo: info, userInfo: null, now: NOW })
  assert.equal(merged.scope, 'user')
  const w24 = merged.windows.find((w) => w.id === '24h')
  assert.equal(w24.state, 'not-configured')
})

test('a missing 24h window stays not-configured while the 3h window is resetting (18:00 field bug)', () => {
  const now = Date.parse('2026-12-16T18:00:30+08:00')
  const info = {
    spend: 120,
    max_budget: null,
    budget_duration: null,
    budget_limits: [
      { budget_duration: '3h', max_budget: 30, reset_at: '2026-12-16T18:00:00+08:00' },
      { budget_duration: '12h', max_budget: 70, reset_at: '2026-12-17T00:00:00+08:00' },
    ],
    budget_limits_usage: { '3h': { current_spend: 17.09 }, '12h': { current_spend: 37.7 } },
    metadata: { platform_budget_scope: 'user' },
  }
  const merged = mergeQuota({ keyInfo: info, userInfo: null, now })
  assert.equal(merged.windows[0].state, 'resetting', 'the 3h window is genuinely rolling over')
  assert.equal(merged.windows[2].state, 'not-configured', 'the absent 24h window must not borrow resetting from 3h')
  assert.equal(merged.windows[2].used, null)
  // The derived 24h reading is still computable while 3h is resetting: it only needs 12h.
  const derived = derived24Used({ endIso: '2026-12-17T00:00:00+08:00', used: 37.7, morning: { day: '2026-12-16', value: 53.8363 } }, merged.windows)
  assert.ok(derived, 'derived 24h available during the 3h rollover')
  assert.ok(Math.abs(derived.used - (53.8363 + 37.7)) < 1e-6)
  assert.equal(derived.resetAt, '2026-12-17T00:00:00+08:00')
})

test('mergeQuota exposes platform request-rate limits rpm_limit and max_parallel_requests', () => {
  const merged = mergeQuota({
    keyInfo: { spend: 10, rpm_limit: 20, max_parallel_requests: 20, tpm_limit: null, budget_limits: [{ budget_duration: '3h', max_budget: 30, reset_at: '2026-12-16T21:00:00+08:00' }], budget_limits_usage: { '3h': { current_spend: 1 } } },
    userInfo: null, now: Date.parse('2026-12-16T19:00:00+08:00'),
  })
  assert.equal(merged.rpmLimit, 20)
  assert.equal(merged.maxParallelRequests, 20)
  const absent = mergeQuota({ keyInfo: { spend: 0 }, userInfo: null, now: Date.now() })
  assert.equal(absent.rpmLimit, null)
  assert.equal(absent.maxParallelRequests, null)
})

test('derived 24h: spend-counter baseline is captured at a real day rollover, kept at noon, never seeded mid-day', () => {
  const w = (id, used, resetAt, state = 'active') => ({ id, state, source: 'key', used, limit: id === '12h' ? 70 : 100, ratio: used === null ? null : used / 100, resetAt })
  const afternoon = nextDerivationState({ endIso: '2026-12-16T12:00:00+08:00', used: 34.11, morning: { day: '2026-12-16', value: 20 }, spendBaseline: null }, [w('12h', 40, '2026-12-17T00:00:00+08:00'), w('24h', null, null, 'not-configured')], 2177.5)
  assert.ok(afternoon.spendBaseline === null || afternoon.spendBaseline === undefined || afternoon.spendBaseline.day === '2026-12-16')
  // first active reading after midnight (no resetting poll seen): midnight baseline = spendCounter - morning 12h used
  const afterMidnight = nextDerivationState(afternoon, [w('12h', 0.2, '2026-12-17T12:00:00+08:00')], 2200.0)
  assert.deepEqual(afterMidnight.spendBaseline, { day: '2026-12-17', value: 2199.8 })
  assert.equal(afterMidnight.morning, null)
  // noon: morning total captured, baseline kept for the same day
  const afterNoon = nextDerivationState(afterMidnight, [w('12h', 30, '2026-12-18T00:00:00+08:00')], 2280.0)
  assert.equal(afterNoon.spendBaseline.value, 2199.8)
  assert.equal(afterNoon.spendBaseline.day, '2026-12-17')
  assert.equal(afterNoon.morning.day, '2026-12-17')
  assert.equal(afterNoon.morning.value, 0.2)
  // next midnight: new day -> new baseline reconstructed from the new morning 12h reading
  const nextMidnight = nextDerivationState(afterNoon, [w('12h', 0.1, '2026-12-18T12:00:00+08:00')], 2310.0)
  assert.deepEqual(nextMidnight.spendBaseline, { day: '2026-12-18', value: 2309.9 })
  // a first run that starts at 19:00 must NOT seed a baseline from mid-day spend
  const midDayStart = nextDerivationState(null, [w('12h', 40, '2026-12-17T00:00:00+08:00')], 2177.5)
  assert.ok(midDayStart.spendBaseline === null || midDayStart.spendBaseline === undefined)
  const merged = mergeQuota({
    keyInfo: { spend: 2178.2, rpm_limit: 20, max_parallel_requests: 20, metadata: { platform_budget_scope: 'user' }, budget_limits: [{ budget_duration: '3h', max_budget: 30, reset_at: '2026-12-16T21:00:00+08:00' }, { budget_duration: '12h', max_budget: 70, reset_at: '2026-12-17T00:00:00+08:00' }], budget_limits_usage: { '3h': { current_spend: 3 }, '12h': { current_spend: 40 } } },
    userInfo: null, now: Date.parse('2026-12-16T19:55:00+08:00'),
  })
  assert.equal(merged.spendCounter, 2178.2)
})

test('R41: spend baseline is captured on the first poll after midnight even while the 12h window is still resetting', () => {
  const w = (id, used, resetAt, state = 'active') => ({ id, state, source: 'key', used, limit: id === '12h' ? 70 : 100, ratio: used === null ? null : used / 100, resetAt })
  const afternoon = { day: '2026-12-16', endIso: '2026-12-17T00:00:00+08:00', used: 41.8, morning: { day: '2026-12-16', value: 53.8 }, spendBaseline: { day: '2026-12-16', value: 2100 } }
  const resetting = [w('12h', null, '2026-12-17T00:00:00+08:00', 'resetting'), w('24h', null, null, 'not-configured')]
  // First poll after midnight, 12h used is still null (gateway resetting): baseline captured NOW.
  const atMidnight = nextDerivationState(afternoon, resetting, 2177.7242, Date.parse('2026-12-17T00:00:20+08:00'))
  assert.deepEqual(atMidnight.spendBaseline, { day: '2026-12-17', value: 2177.7242 })
  assert.equal(atMidnight.day, '2026-12-17')
  assert.equal(atMidnight.used, null)
  assert.equal(atMidnight.morning, null)
  // A later active morning reading must NOT move the baseline forward to the later spend value.
  const activeMorning = nextDerivationState(atMidnight, [w('12h', 0.05, '2026-12-17T12:00:00+08:00'), w('24h', null, null, 'not-configured')], 2180.0)
  assert.deepEqual(activeMorning.spendBaseline, { day: '2026-12-17', value: 2177.7242 })
  assert.equal(activeMorning.used, 0.05)
  assert.equal(activeMorning.day, '2026-12-17')
  // The noon reset (same day) returns prev untouched so the morning total is still captured when
  // the afternoon window turns active.
  const noonResetting = nextDerivationState(activeMorning, [w('12h', null, '2026-12-17T12:00:00+08:00', 'resetting')], 2181.0, Date.parse('2026-12-17T12:00:20+08:00'))
  assert.equal(noonResetting, activeMorning)
  const afternoonActive = nextDerivationState(noonResetting, [w('12h', 0.02, '2026-12-18T00:00:00+08:00')], 2182.0)
  assert.deepEqual(afternoonActive.morning, { day: '2026-12-17', value: 0.05 })
  assert.deepEqual(afternoonActive.spendBaseline, { day: '2026-12-17', value: 2177.7242 })
  // Legacy persisted state without an explicit day still works (day derived from endIso).
  const legacy = { endIso: '2026-12-17T00:00:00+08:00', used: 41.8, morning: { day: '2026-12-16', value: 53.8 }, spendBaseline: { day: '2026-12-16', value: 2100 } }
  const legacyMidnight = nextDerivationState(legacy, resetting, 2177.7242, Date.parse('2026-12-17T00:00:20+08:00'))
  assert.deepEqual(legacyMidnight.spendBaseline, { day: '2026-12-17', value: 2177.7242 })
  // A first run at 00:01 (no previous-state observation) must still not invent a baseline.
  const coldStart = nextDerivationState(null, resetting, 2177.7242, Date.parse('2026-12-17T00:00:20+08:00'))
  assert.equal(coldStart, null)
})

test('derived24 recovery: afternoon resume after an overnight gap never keeps stale morning or seeds a mid-day baseline', () => {
  const w = (used, resetAt) => [{ id: '12h', state: 'active', used, limit: 70, ratio: used / 70, resetAt }, { id: '24h', state: 'not-configured', used: null, limit: null, resetAt: null }]
  // Last seen: the morning window of the previous day (offline all of today's morning; restart at 14:29).
  const prev = { day: '2026-12-21', endIso: '2026-12-21T12:00:00+08:00', used: 7.31, morning: { day: '2026-12-20', value: 10 }, spendBaseline: { day: '2026-12-21', value: 2400 } }
  const afternoon = w(37.7, '2026-12-23T00:00:00+08:00')
  const next = nextDerivationState(prev, afternoon, 2588.0, Date.parse('2026-12-22T14:29:00+08:00'))
  assert.equal(next.morning, null, 'previous-day morning total must not leak into today')
  assert.equal(next.spendBaseline, null, 'a mid-day cumulative counter is not a midnight baseline')
  assert.equal(derived24Used(next, afternoon), null, 'missing morning boundary: no fabricated 24h number')
  // A same-day poisoned state from the old code (stale morning + mid-day baseline) also clears morning.
  const poisoned = { day: '2026-12-22', endIso: '2026-12-23T00:00:00+08:00', used: 37.73, morning: { day: '2026-12-21', value: 7.31 }, spendBaseline: { day: '2026-12-22', value: 2588.0 } }
  const cleaned = nextDerivationState(poisoned, w(37.73, '2026-12-23T00:00:00+08:00'), null, Date.parse('2026-12-22T15:34:00+08:00'))
  assert.equal(cleaned.morning, null, 'stale morning day is rejected even when endIso is unchanged')
  assert.equal(derived24Used(cleaned, w(37.73, '2026-12-23T00:00:00+08:00')), null)
})

test('derived24 recovery: any active morning observation reconstructs the midnight spend baseline after cold start or overnight restart', () => {
  const w = (used, resetAt) => [{ id: '12h', state: 'active', used, limit: 70, ratio: used / 70, resetAt }, { id: '24h', state: 'not-configured', used: null, limit: null, resetAt: null }]
  const morning = w(15.0, '2026-12-22T12:00:00+08:00')
  // Cold start at 09:00 with no persisted state: spendCounter includes the 15.0 already spent this morning.
  const cold = nextDerivationState(null, morning, 2515.0, Date.parse('2026-12-22T09:00:00+08:00'))
  assert.deepEqual(cold.spendBaseline, { day: '2026-12-22', value: 2500.0 }, 'midnight baseline = cumulative spend - morning 12h used')
  assert.deepEqual(cold.morning, null)
  assert.deepEqual(derived24Used(cold, morning), { used: 15.0, resetAt: '2026-12-22T16:00:00.000Z' })
  // Noon rollover: morning total captured; baseline kept and now agrees with the spend counter delta.
  const afternoon = w(25.0, '2026-12-23T00:00:00+08:00')
  const afterNoon = nextDerivationState(cold, afternoon, 2540.0, Date.parse('2026-12-22T13:00:00+08:00'))
  assert.deepEqual(afterNoon.morning, { day: '2026-12-22', value: 15.0 })
  assert.deepEqual(afterNoon.spendBaseline, { day: '2026-12-22', value: 2500.0 })
  assert.equal(derived24Used(afterNoon, afternoon).used, 40.0)
  assert.equal(2540.0 - afterNoon.spendBaseline.value, 40.0, 'spend delta equals M + afternoon usage')
  // Overnight offline: old-day state comes in; first active morning poll reconstructs today's baseline.
  const old = { day: '2026-12-21', endIso: '2026-12-23T00:00:00+08:00', used: 30, morning: { day: '2026-12-21', value: 40 }, spendBaseline: { day: '2026-12-21', value: 1000 } }
  const resumed = nextDerivationState(old, morning, 2615.0, Date.parse('2026-12-22T10:00:00+08:00'))
  assert.deepEqual(resumed.morning, null, 'old-day morning cleared')
  assert.deepEqual(resumed.spendBaseline, { day: '2026-12-22', value: 2600.0 }, 'baseline rebuilt from morning 12h usage, not seeded at 10:00')
})
