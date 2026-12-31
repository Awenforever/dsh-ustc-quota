import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeTerminalFinish, parseUpstreamStatus, isUstcPoolProvider } from '../signal-normalize.js'
import { upstreamStatusOf } from '../index.js'
import { normalizeConfig } from '../quota.js'

const opts = (purpose = 'conversation', maxTokens = 262144) => ({
  provider: 'ustc-wmw', model: 'deepseek-flash', purpose, maxTokens,
})
const finish = (reason, extra = {}) => ({ type: 'finish', reason, ...extra })
const run = (chunk, extra = {}) => normalizeTerminalFinish({
  provider: extra.provider || 'ustc-wmw',
  options: opts(extra.purpose || 'conversation', extra.maxTokens || 262144),
  purpose: extra.purpose || 'conversation',
  chunk,
  outputTokens: extra.outputTokens ?? null,
  sawVisibleContent: extra.sawVisibleContent === true,
  settings: extra.settings || { normalizeUpstreamSignals: true },
})

test('signal-normalize: leading HTTP statuses without a colon are parsed and aggregate text is not collapsed', () => {
  assert.equal(parseUpstreamStatus('403 RBAC: access denied'), 403)
  assert.equal(upstreamStatusOf('413 Payload Too Large'), 413)
  assert.equal(upstreamStatusOf('500 status code (no body)'), 500)
  assert.equal(upstreamStatusOf('503 upstream connect error or disconnect/reset before headers. reset reason: connection termination'), 503)
  assert.equal(upstreamStatusOf('422: {"message":"ExceededBudget: Key over 3h budget. Spend=$30.1, Limit=$30.00"}'), 422)
  assert.equal(upstreamStatusOf({ status: 429 }), 429)
  assert.equal(upstreamStatusOf({ statusCode: 503, message: 'gateway' }), 503)
  assert.equal(upstreamStatusOf('all model channels failed on ustc-wmw:\n- deepseek-flash-2: 503 upstream connect error\n- deepseek-flash-3: 401: {"message":"Unauthorized"}'), null)
  assert.equal(isUstcPoolProvider('ustc-wmw'), true)
  assert.equal(isUstcPoolProvider('ustc-llm'), false)
  assert.equal(isUstcPoolProvider('ustc-lb'), false)
  assert.equal(isUstcPoolProvider('deepseek-account'), false)
})

test('signal-normalize: compaction max-tokens becomes CONTEXT_WINDOW_EXCEEDED and stays idempotent', () => {
  const original = finish({ kind: 'max-tokens', maxTokens: 65536 }, { replayState: { response: { stopReason: 'length' } }, requestId: 'req-c' })
  const r = run(original, { purpose: 'compaction', maxTokens: 65536, outputTokens: 123, sawVisibleContent: true })
  assert.equal(r.decision.action, 'compaction-max-tokens-to-context-overflow')
  assert.equal(r.decision.originalKind, 'max-tokens')
  assert.equal(r.decision.originalCode, null)
  assert.equal(r.decision.normalizedKind, 'error')
  assert.equal(r.decision.normalizedCode, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(r.decision.outputTokens, 123)
  assert.equal(r.decision.maxTokensRequested, 65536)
  assert.equal(r.decision.maxTokensLowered, 65536)
  assert.equal(r.chunk.reason.kind, 'error')
  assert.equal(r.chunk.reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(r.chunk.reason.failure.requestId, 'req-c')
  assert.equal('replayState' in r.chunk, false, 'a synthesized error must not carry successful replay state')
  assert.equal(original.reason.kind, 'max-tokens', 'normalizer must not mutate the input chunk')
  assert.equal(original.replayState !== undefined, true)
  const again = run(r.chunk, { purpose: 'compaction', maxTokens: 65536, outputTokens: 123, sawVisibleContent: true })
  assert.equal(again.decision, null, 'already-normalized error is passed through')
  assert.equal(again.chunk, r.chunk)
})

test('signal-normalize: main max-tokens is normalized only when DSH did not lower the cap and usage proves a premature stop', () => {
  const lowered = finish({ kind: 'max-tokens', maxTokens: 123969 })
  assert.equal(run(lowered, { outputTokens: 1 }).decision, null, 'DSH already owns the lowered-cap cut path')
  const early = finish({ kind: 'max-tokens' })
  const mapped = run(early, { outputTokens: 474, maxTokens: 262144 })
  assert.equal(mapped.decision.action, 'premature-max-tokens-to-context-overflow')
  assert.equal(mapped.decision.originalKind, 'max-tokens')
  assert.equal(mapped.chunk.reason.kind, 'error')
  assert.equal(mapped.chunk.reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.match(mapped.chunk.reason.failure.message, /474 of 262144/)
  assert.equal(run(early, { outputTokens: 474, maxTokens: 262144, sawVisibleContent: true }).decision, null, 'never hide visible content')
  assert.equal(run(early, { outputTokens: 262144, maxTokens: 262144 }).decision, null, 'a real cap hit is not a premature stop')
  assert.equal(run(early, { outputTokens: null, maxTokens: 262144 }).decision, null, 'missing usage cannot prove premature stop')
  assert.equal(run(early, { outputTokens: 0, maxTokens: 262144 }).decision.action, 'premature-max-tokens-to-context-overflow')
})

test('signal-normalize: USTC budget 422 maps to QUOTA while standard auth/rate-limit/error signals stay standard', () => {
  const messages = [
    '422: {"message":"ExceededBudget: Key over 3h budget. Spend=$30.1000, Limit=$30.00","type":"budget_exceeded","param":null}',
    '422: {"message":"ExceededBudget: User=example over budget. Spend=100.1, Budget=100.0"}',
    '422: {"message":"Budget has been exceeded! Key=BA123 Current cost: 100.1, Max budget: 100.0"}',
  ]
  for (const message of messages) {
    const chunk = finish({ kind: 'error', failure: { message, code: 'PI_AI_ERROR', status: 422 } })
    const r = run(chunk, { outputTokens: 0 })
    assert.equal(r.decision.action, 'budget-422-to-quota', message)
    assert.equal(r.decision.originalCode, 'PI_AI_ERROR')
    assert.equal(r.chunk.reason.failure.code, 'QUOTA', message)
    assert.equal(r.chunk.reason.failure.status, 422)
    assert.equal(r.chunk.reason.failure.message, message, 'original message is preserved')
  }
  const statusOnly = finish({ kind: 'error', failure: { message: '422: {"message":"budget_exceeded"}', code: 'UNKNOWN' } })
  assert.equal(run(statusOnly).chunk.reason.failure.code, 'QUOTA')
  assert.equal(run(statusOnly).chunk.reason.failure.status, 422)
  const rate = finish({ kind: 'error', failure: { message: '429: {"message":"Rate limit exceeded"}', code: 'RATE_LIMIT', status: 429 } })
  assert.equal(run(rate).decision, null)
  const auth = finish({ kind: 'error', failure: { message: '401: {"message":"litellm.AuthenticationError: model group failed"}', code: 'AUTH', status: 401 } })
  assert.equal(run(auth).decision, null)
  assert.equal(run(finish({ kind: 'error', failure: { message: '403 RBAC: access denied', code: 'AUTH' } })).decision, null)
})

test('signal-normalize: invalid multimodal 400 becomes IMAGE_OFFLOAD_REQUIRED with the image count', () => {
  const message = '400: {"message":"litellm.BadRequestError: OpenAIException - Invalid multimodal request: the request carries 17 image items but the model supports only text"}'
  const chunk = finish({ kind: 'error', failure: { message, code: 'INVALID_REQUEST', status: 400 } })
  const r = run(chunk)
  assert.equal(r.decision.action, 'multimodal-400-to-image-offload')
  assert.equal(r.decision.originalCode, 'INVALID_REQUEST')
  assert.equal(r.chunk.reason.failure.code, 'IMAGE_OFFLOAD_REQUIRED')
  assert.equal(r.chunk.reason.failure.offloadImages, 17)
  assert.equal(r.chunk.reason.failure.status, 400)
  assert.equal(r.chunk.reason.failure.message, message)
  const noCount = finish({ kind: 'error', failure: { message: '400: {"message":"Invalid multimodal request"}', code: 'INVALID_REQUEST', status: 400 } })
  assert.equal(run(noCount).decision, null)
  const otherReason = finish({ kind: 'error', failure: { message: '400: {"message":"Invalid multimodal request: the request carries 3 image items but the audio format is bad"}', code: 'INVALID_REQUEST', status: 400 } })
  assert.equal(run(otherReason).decision, null)
})

test('signal-normalize: 413 request-too-large maps to context overflow only before visible output on main requests', () => {
  const message = '413 Payload Too Large'
  const chunk = finish({ kind: 'error', failure: { message, code: 'INVALID_REQUEST' } })
  const r = run(chunk)
  assert.equal(r.decision.action, 'payload-413-to-context-overflow')
  assert.equal(r.decision.originalStatus, 413)
  assert.equal(r.chunk.reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(r.chunk.reason.failure.status, 413)
  assert.equal(r.chunk.reason.failure.message, message)
  assert.equal(run(chunk, { sawVisibleContent: true }).decision, null)
  assert.equal(run(chunk, { purpose: 'compaction', maxTokens: 65536 }).decision, null)
})

test('signal-normalize: non-USTC providers, DSH-generated signals, unknown signals and disabled flag pass through', () => {
  const compaction = finish({ kind: 'max-tokens', maxTokens: 65536 })
  assert.equal(run(compaction, { provider: 'deepseek-account', purpose: 'compaction', maxTokens: 65536 }).decision, null)
  assert.equal(run(compaction, { provider: 'ustc-llm', purpose: 'compaction', maxTokens: 65536 }).decision, null)
  assert.equal(run(compaction, { provider: 'deepseek-account' }).chunk, compaction)
  assert.equal(run(compaction, { purpose: 'compaction', maxTokens: 65536, settings: { normalizeUpstreamSignals: false } }).decision, null)
  for (const code of ['IMAGE_OFFLOAD_REQUIRED', 'INVALID_TOOL_ARGUMENTS', 'EMPTY_RESPONSE', 'CHANNEL_RETRY_EXHAUSTED', 'ABORTED']) {
    const chunk = finish({ kind: 'error', failure: { message: '422 budget text', code } })
    assert.equal(run(chunk).decision, null, code + ' must remain untouched')
  }
  const aborted = finish({ kind: 'aborted', failure: { message: 'Request was aborted', code: 'ABORTED' } })
  assert.equal(run(aborted).decision, null)
  const stop = finish({ kind: 'stop' })
  assert.equal(run(stop).decision, null)
  const unknown = finish({ kind: 'error', failure: { message: 'something entirely new', code: 'PI_AI_ERROR' } })
  assert.equal(run(unknown).decision, null)
  const config = normalizeConfig({})
  assert.equal(config.normalizeUpstreamSignals, true)
  assert.equal(normalizeConfig({ normalizeUpstreamSignals: false }).normalizeUpstreamSignals, false)
})
