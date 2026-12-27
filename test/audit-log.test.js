import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { switchLogKeyEvidence, lastMileLeases, rotateLogBySize, appendJsonLineDurable, beginLogInstance, SWITCH_ROTATE_BYTES, SWITCH_ROTATE_KEEP } from '../index.js'

test('audit log schema2: switch decision evidence includes per-window state, headroom, lease/busy and freshness', () => {
  const now = Date.now()
  const future = new Date(now + 3600_000).toISOString()
  const key = {
    provider: 'ustc-wjh', ok: true, blocked: false, rateLimited: false, fetchedAt: new Date(now - 500).toISOString(),
    budgetScope: 'key', rpmLimit: 30, maxParallelRequests: 10, rpmUsed: 2, inflight: 1,
    windows: [
      { id: '3h', used: 10, limit: 30, ratio: 0.3333, state: 'active', source: 'key', resetAt: future },
      { id: '12h', used: 69.9, limit: 70, ratio: 0.9986, state: 'active', source: 'key', resetAt: future },
      { id: '24h', used: 70, limit: 100, ratio: 0.70, state: 'active', source: 'derived', resetAt: future, rawUsed: 70.2 },
    ],
  }
  lastMileLeases.clear()
  lastMileLeases.set('ustc-wjh', { owner: 'session-other', until: now + 10_000 })
  const row = switchLogKeyEvidence(key, now)
  assert.equal(row.p, 'wjh')
  assert.equal(row.provider, 'ustc-wjh')
  assert.equal(row.scope, 'key')
  assert.ok(row.fetchedAt)
  assert.ok(Math.abs(row.headroom - 0.1) < 1e-6, 'closest window headroom recorded: ' + row.headroom)
  assert.equal(row.resetting, false)
  assert.equal(row.atWall, true, '12h remaining $0.10 is inside reserve')
  assert.equal(row.busy, true)
  assert.equal(row.lease.owner, 'session-other')
  assert.equal(row.windows.length, 3)
  assert.deepEqual(row.windows[1], { id: '12h', used: 69.9, limit: 70, ratio: 0.9986, state: 'active', source: 'key', resetAt: future, rawUsed: null })
  assert.equal(row.windows[2].rawUsed, 70.2)
  assert.equal(row.windows[2].source, 'derived')
  assert.equal(row.error, null)
  assert.equal(row.enabled, true, 'enabled flag must be logged for local-disable forensics')
  const disabled = switchLogKeyEvidence({ ...key, enabled: false }, now)
  assert.equal(disabled.enabled, false)
  assert.doesNotThrow(() => JSON.stringify(row))
  lastMileLeases.clear()
})

test('audit log durability: oversized switch log rotates with no silent overwrite and keeps configured generations', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-audit-log-'))
  try {
    assert.equal(SWITCH_ROTATE_BYTES, 16 * 1024 * 1024)
    assert.equal(SWITCH_ROTATE_KEEP, 8)
    const file = join(dir, 'switches.jsonl')
    writeFileSync(file, 'current-line\n'.repeat(4), 'utf8')
    writeFileSync(file + '.1', 'gen1\n', 'utf8')
    writeFileSync(file + '.2', 'gen2\n', 'utf8')
    writeFileSync(file + '.3', 'gen3-old\n', 'utf8')
    assert.equal(rotateLogBySize(file, 10, 3), true)
    assert.equal(existsSync(file), false, 'current moved to .1')
    assert.equal(readFileSync(file + '.1', 'utf8'), 'current-line\n'.repeat(4))
    assert.equal(readFileSync(file + '.2', 'utf8'), 'gen1\n')
    assert.equal(readFileSync(file + '.3', 'utf8'), 'gen2\n')
    assert.equal(existsSync(file + '.4'), false)
    assert.equal(rotateLogBySize(join(dir, 'missing.jsonl'), 10, 3), false)
    appendJsonLineDurable(file, '{"type":"switch","at":1}')
    appendJsonLineDurable(file, '{"type":"switch","at":2}\n')
    assert.equal(readFileSync(file, 'utf8'), '{"type":"switch","at":1}\n{"type":"switch","at":2}\n')
    // below threshold no rotation
    assert.equal(rotateLogBySize(file, 1024 * 1024, 3), false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('LOG-01: plugin instance reset logs a stream/reset epoch closing prior in-flight streams', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-audit-reset-'))
  const prevHome = process.env.DSH_HOME; const prevCtx = process.env.NODE_TEST_CONTEXT
  const stateKey = Symbol.for('dsh-ustc-quota.log-instance.v1')
  const prevState = globalThis[stateKey]
  try {
    delete globalThis[stateKey]
    process.env.DSH_HOME = dir; delete process.env.NODE_TEST_CONTEXT
    const instanceId = beginLogInstance('unit-test')
    assert.ok(typeof instanceId === 'string' && instanceId.length > 0)
    const file = join(dir, 'dsh-ustc-quota.switches.jsonl')
    const lines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const reset = lines.find((r) => r.type === 'stream' && r.phase === 'reset')
    assert.ok(reset, 'reset event logged')
    assert.equal(reset.instanceId, instanceId)
    assert.equal(reset.previousInstanceId, null, 'fresh process has no known previous instance')
    assert.equal(reset.reason, 'unit-test')
    assert.equal(reset.closedInflight, null, 'unknown prior counts must be null, not a fake empty object')
    assert.equal(reset.logSchema, 2)
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome
    if (prevCtx === undefined) delete process.env.NODE_TEST_CONTEXT; else process.env.NODE_TEST_CONTEXT = prevCtx
    if (prevState === undefined) delete globalThis[stateKey]; else globalThis[stateKey] = prevState
    rmSync(dir, { recursive: true, force: true })
  }
})

test('LOG-01: reset metadata chains across module reload and marks unknown counts null', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-audit-reload-'))
  const prevHome = process.env.DSH_HOME; const prevCtx = process.env.NODE_TEST_CONTEXT
  const stateKey = Symbol.for('dsh-ustc-quota.log-instance.v1')
  const prevState = globalThis[stateKey]
  try {
    delete globalThis[stateKey]
    process.env.DSH_HOME = dir; delete process.env.NODE_TEST_CONTEXT
    const stamp = Date.now()
    const modA = await import('../index.js?log-instance=a-' + stamp)
    const idA = modA.beginLogInstance('first')
    const published = globalThis[stateKey]
    assert.ok(published && published.instanceId === idA, 'apply publishes its live instance id')
    assert.deepEqual(published.snapshotInflight(), {}, 'a fresh instance has known zero open streams')
    published.snapshotInflight = () => ({ 'ustc-wjh': 2 })
    const modB = await import('../index.js?log-instance=b-' + stamp)
    const idB = modB.beginLogInstance('reload')
    delete globalThis[stateKey]
    const modC = await import('../index.js?log-instance=c-' + stamp)
    const idC = modC.beginLogInstance('unknown')
    assert.ok(idA !== idB && idB !== idC)
    const file = join(dir, 'dsh-ustc-quota.switches.jsonl')
    const resets = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.type === 'stream' && r.phase === 'reset')
    assert.equal(resets.length, 3)
    assert.equal(resets[0].instanceId, idA)
    assert.equal(resets[1].previousInstanceId, idA)
    assert.deepEqual(resets[1].closedInflight, { 'ustc-wjh': 2 }, 'same-process reload sees the prior live counts')
    assert.equal(resets[2].instanceId, idC)
    assert.equal(resets[2].previousInstanceId, idB, 'without shared state the log still links the previous id')
    assert.equal(resets[2].closedInflight, null, 'open counts are unknown after a full process restart')
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome
    if (prevCtx === undefined) delete process.env.NODE_TEST_CONTEXT; else process.env.NODE_TEST_CONTEXT = prevCtx
    if (prevState === undefined) delete globalThis[stateKey]; else globalThis[stateKey] = prevState
    rmSync(dir, { recursive: true, force: true })
  }
})
