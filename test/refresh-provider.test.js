import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 3.32.0 regression: refreshProvider() (used by pre-step's resume and near-wall checks) must
// return a row decorated exactly like a full snapshot. It used to return the raw readProvider
// row, so replacing that provider's row in poolSnapshot dropped its derived 24h window:
// at 18:32 +0800 lja's real derived 24h was 99.9% but its refreshed row showed only 3h/12h
// (worst 59.6%), so a conversation was moved from flh onto a key that answered 422
// 'ExceededBudget: User=... over budget. Spend=100.1206188, Budget=100.0' one minute later.
test('3.32.0 refreshProvider keeps the derived 24h window on a user-scoped key', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-refresh-'))
  process.env.DSH_HOME = home
  const realFetch = globalThis.fetch
  t.after(() => { delete process.env.DSH_HOME; globalThis.fetch = realFetch; try { rmSync(home, { recursive: true, force: true }) } catch {} })
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const today = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate())
  // The gateway writes resetAt with its own +08:00 wall clock; wallHour/wallDay read the string,
  // not the machine timezone. Next local midnight -> afternoon half (resetAt hour 00).
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
  const endIso = tomorrow.getFullYear() + '-' + pad(tomorrow.getMonth() + 1) + '-' + pad(tomorrow.getDate()) + 'T00:00:00+08:00'
  // Afternoon 12h window: morning total 61 + afternoon 38 = derived 24h used 99 of 100.
  writeFileSync(join(home, 'dsh-ustc-quota.derive.json'), JSON.stringify({
    version: 1, limit24: 100,
    keys: { 'ustc-a': { day: today, endIso, used: 38, morning: { day: today, value: 61 }, spendBaseline: null } },
  }), 'utf8')
  mkdirSync(join(home, 'profiles', 'desktop'), { recursive: true })
  writeFileSync(join(home, 'profiles', 'desktop', 'package.json'), '{"name":"desktop"}', 'utf8')
  const providers = { 'ustc-a': { apiKeyEnv: 'USTC_POOL_A_API_KEY', baseURL: 'https://api.llm.ustc.edu.cn/', models: [{ id: 'deepseek-flash' }] } }
  const ctx = {
    get(name) {
      if (name === 'configEditor') return { configuration: () => [
        { entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers } } } },
        { entry: { options: { name: '@deepseek-ai/dsh-agent-default-model', config: { provider: 'ustc-a', model: 'deepseek-flash' } } } },
      ] }
      if (name === 'credentials') return { resolve: async (ref) => ({ value: 'sk-' + String(ref) }) }
      if (name === 'profileContext') return { dir: join(home, 'profiles', 'desktop') }
      return undefined
    },
    webServer: { port: 1 },
  }
  const { normalizeConfig } = await import('../quota.js')
  const { createReader } = await import('../index.js')
  const settings = normalizeConfig({ requestTimeoutMs: 2000 })
  let keyInfoCalls = 0
  globalThis.fetch = async (url) => {
    if (String(url).includes('/user/info')) return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
    keyInfoCalls += 1
    const body = {
      spend: 2000, rpm_limit: 20, max_parallel_requests: 20,
      max_budget: null, budget_duration: null,
      budget_limits: [
        { budget_duration: '3h', max_budget: 30, reset_at: new Date(now.getTime() + 3600_000).toISOString() },
        { budget_duration: '12h', max_budget: 70, reset_at: endIso },
      ],
      budget_limits_usage: { '3h': { current_spend: 3 }, '12h': { current_spend: 38 } },
      metadata: { platform_budget_scope: 'user' },
    }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const reader = createReader(ctx, settings, null)
  const snap = await reader.snapshot(true, 'zh')
  const a = snap.keys.find((k) => k.provider === 'ustc-a')
  assert.ok(a, 'snapshot must contain ustc-a: ' + JSON.stringify(snap))
  assert.equal(a.budgetScope, 'user')
  const full24 = a.windows.find((w) => w.id === '24h')
  assert.equal(full24.source, 'derived', JSON.stringify({budgetScope:a.budgetScope, ok:a.ok, error:a.error, windows:a.windows, today, endIso, now:now.toString()}))
  assert.ok(Math.abs(full24.used - 99) < 1e-6, 'full snapshot derived24 must be 61 + 38 = 99, got ' + full24.used)
  assert.ok(Math.abs(full24.ratio - 0.99) < 1e-6)
  const callsBefore = keyInfoCalls
  const fresh = await reader.refreshProvider('ustc-a')
  assert.ok(keyInfoCalls > callsBefore, 'refreshProvider must actually re-poll the upstream key/info')
  const fresh24 = fresh.windows.find((w) => w.id === '24h')
  assert.equal(fresh24.state, 'active', 'raw placeholder must be replaced by the derived window: ' + JSON.stringify(fresh.windows))
  assert.equal(fresh24.source, 'derived', 'refreshed row must carry the derived 24h source, not only 3h/12h')
  assert.ok(Math.abs(fresh24.used - 99) < 1e-6, 'refreshed derived24 must stay 99, got ' + fresh24.used)
  assert.ok(Math.abs(fresh24.ratio - 0.99) < 1e-6)
  assert.equal(fresh.derived24, true)

  // 3.35.1: a key/info timeout must not blank the derived 24h window. The failed row must keep
  // budgetScope/spendCounter and a 24h window, and decorateKeys must still derive (or fall back
  // to the last numeric cached value) instead of showing 未配置 / missing.
  const callsBeforeTimeout = keyInfoCalls
  globalThis.fetch = async (url) => {
    if (String(url).includes('/user/info')) return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
    keyInfoCalls += 1
    throw new Error('request timeout')
  }
  const timedOut = await reader.refreshProvider('ustc-a')
  assert.ok(keyInfoCalls > callsBeforeTimeout, 'timeout must have come from a real re-poll attempt')
  assert.equal(timedOut.ok, false, 'timeout row is marked failed')
  assert.equal(timedOut.budgetScope, 'user', 'failed row keeps scope so derived24 can run')
  const timeout24 = timedOut.windows.find((w) => w.id === '24h')
  assert.ok(timeout24, 'failed row must still contain a 24h window: ' + JSON.stringify(timedOut))
  assert.ok(typeof timeout24.used === 'number' && typeof timeout24.limit === 'number' && timeout24.limit > 0,
    'timeout must show cached/derived 24h numbers, not not-configured: ' + JSON.stringify(timeout24))
  assert.ok(Math.abs(timeout24.used - 99) < 1e-6, 'derived 24h must survive timeout: ' + JSON.stringify(timeout24))
  assert.ok(Math.abs(timeout24.limit - 100) < 1e-6)
  const snapDuringTimeout = await reader.snapshot(true, 'zh')
  const aDuringTimeout = snapDuringTimeout.keys.find((k) => k.provider === 'ustc-a')
  const snap24 = aDuringTimeout.windows.find((w) => w.id === '24h')
  assert.ok(snap24 && typeof snap24.used === 'number' && snap24.limit > 0,
    'full snapshot during timeout keeps numeric 24h: ' + JSON.stringify(snapDuringTimeout))
  assert.ok(Math.abs(snap24.used - 99) < 1e-6)
})
