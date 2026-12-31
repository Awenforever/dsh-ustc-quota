/**
 * Normalize USTC gateway/pi-ai terminal signals into DSH's provider-neutral
 * FinishReason / LlmFailure vocabulary. Pure functions only: no retries, no
 * stream state, no mutation of the supplied chunk.
 *
 * The quota plugin owns USTC gateway quirks; DSH owns compaction and retry
 * policy. This module only translates signals DSH cannot recognize so existing
 * policy can run.
 */

export const USTC_POOL_EXCLUDED_PROVIDERS = Object.freeze(['ustc-lb', 'ustc-llm'])

/** Whether a provider id belongs to the USTC key pool (not TokenWorks/retired). */
export function isUstcPoolProvider(provider) {
  return typeof provider === 'string'
    && provider.startsWith('ustc-')
    && !USTC_POOL_EXCLUDED_PROVIDERS.includes(provider)
}

function textOf(value) {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object' && typeof value.message === 'string') return value.message
  return ''
}

/**
 * Extract an HTTP status from a failure object or rendered provider text.
 * Unlike the old parser, this also accepts the common leading form
 * `"403 RBAC: access denied"` / `"413 Payload Too Large"` without a colon.
 * Aggregated `all model channels failed on ...` text describes multiple
 * channels and must not be collapsed to one arbitrary inner status.
 */
export function parseUpstreamStatus(value) {
  if (value && typeof value === 'object') {
    for (const field of ['status', 'statusCode', 'code']) {
      const n = Number(value[field])
      if (Number.isInteger(n) && n >= 400 && n <= 599) return n
    }
  }
  const text = textOf(value)
  if (text === '') return null
  if (/^\s*all model channels failed\b/i.test(text)) return null
  const leading = /^\s*(?:HTTP\s+)?([45]\d{2})\b/i.exec(text)
  if (leading !== null) return Number(leading[1])
  const match = /\b(4\d{2}|5\d{2})\b\s*:/.exec(text) || /"code"\s*:\s*"?(4\d{2}|5\d{2})"?/.exec(text)
  return match === null ? null : Number(match[1])
}

const STANDARD_FAILURE_CODES = new Set([
  'AUTH', 'RATE_LIMIT', 'TIMEOUT', 'TRANSPORT', 'SERVER',
  'CONTEXT_WINDOW_EXCEEDED', 'IMAGE_OFFLOAD_REQUIRED', 'QUOTA',
  'EMPTY_RESPONSE', 'INVALID_TOOL_ARGUMENTS', 'CHANNEL_RETRY_EXHAUSTED', 'ABORTED',
])

function errorFinish(chunk, failure) {
  const { replayState: _dropReplayState, ...rest } = chunk
  return { ...rest, reason: { kind: 'error', failure } }
}

function withRequestIds(failure, chunk) {
  for (const field of ['requestId', 'traceId']) {
    if (failure[field] === undefined && typeof chunk[field] === 'string') failure[field] = chunk[field]
  }
  return failure
}

function decisionBase(action, original, next, failure, status, outputTokens, requested, lowered, message) {
  return {
    action,
    originalKind: original && original.reason ? original.reason.kind : null,
    originalCode: failure && typeof failure.code === 'string' ? failure.code : null,
    originalStatus: status === null || status === undefined ? null : status,
    normalizedKind: next && next.reason ? next.reason.kind : null,
    normalizedCode: next && next.reason && next.reason.kind === 'error' && next.reason.failure
      ? (next.reason.failure.code || null) : null,
    outputTokens: typeof outputTokens === 'number' && Number.isFinite(outputTokens) ? outputTokens : null,
    maxTokensRequested: typeof requested === 'number' && Number.isFinite(requested) ? requested : null,
    maxTokensLowered: typeof lowered === 'number' && Number.isFinite(lowered) ? lowered : null,
    message,
  }
}

/**
 * Normalize one terminal finish chunk from a USTC pool provider.
 * All non-finish chunks, other providers, and signals DSH already understands
 * pass through unchanged. When `settings.normalizeUpstreamSignals === false`
 * the entire layer is bypassed.
 */
export function normalizeTerminalFinish(input = {}) {
  const {
    provider, options = {}, purpose = null, chunk, outputTokens = null,
    sawVisibleContent = false, settings = {},
  } = input
  const unchanged = { chunk, decision: null }
  if (settings && settings.normalizeUpstreamSignals === false) return unchanged
  if (!isUstcPoolProvider(provider)) return unchanged
  if (!chunk || chunk.type !== 'finish' || !chunk.reason) return unchanged
  const kind = chunk.reason.kind
  const isCompaction = (purpose || options.purpose) === 'compaction'
  const requested = typeof options.maxTokens === 'number' && Number.isFinite(options.maxTokens) && options.maxTokens > 0
    ? options.maxTokens : null
  const lowered = kind === 'max-tokens' && typeof chunk.reason.maxTokens === 'number' && Number.isFinite(chunk.reason.maxTokens)
    ? chunk.reason.maxTokens : null

  if (kind === 'max-tokens') {
    if (isCompaction) {
      const failure = withRequestIds({
        message: 'USTC compaction summary ended at the output cap (max-tokens); retry with a smaller summary range',
        code: 'CONTEXT_WINDOW_EXCEEDED',
      }, chunk)
      const next = errorFinish(chunk, failure)
      const outputNote = typeof outputTokens === 'number' ? ` after ${outputTokens} output tokens` : ''
      return {
        chunk: next,
        decision: decisionBase('compaction-max-tokens-to-context-overflow', chunk, next, chunk.reason.failure || null,
          null, outputTokens, requested, lowered, `compaction summary finish max-tokens${outputNote}`),
      }
    }
    // DSH itself treats a lowered-cap max-tokens finish as a context `cut` and
    // owns that recovery path; only normalize a max-tokens finish DSH did not
    // lower, when no visible content was delivered and usage proves the
    // provider stopped well before its declared cap.
    if (lowered !== null || sawVisibleContent || requested === null) return unchanged
    if (typeof outputTokens !== 'number' || !Number.isFinite(outputTokens) || outputTokens >= requested) return unchanged
    const failure = withRequestIds({
      message: `USTC upstream ended the response early (max-tokens after ${outputTokens} of ${requested} allowed output tokens); treating as context overflow for recovery`,
      code: 'CONTEXT_WINDOW_EXCEEDED',
    }, chunk)
    const next = errorFinish(chunk, failure)
    return {
      chunk: next,
      decision: decisionBase('premature-max-tokens-to-context-overflow', chunk, next, null,
        null, outputTokens, requested, lowered, `main finish max-tokens after ${outputTokens} of ${requested} allowed output tokens`),
    }
  }

  if (kind !== 'error') return unchanged
  const failure = chunk.reason.failure && typeof chunk.reason.failure === 'object' ? chunk.reason.failure : {}
  const message = textOf(failure) || (typeof chunk.reason.failure === 'string' ? chunk.reason.failure : '')
  const code = typeof failure.code === 'string' ? failure.code : ''
  if (STANDARD_FAILURE_CODES.has(code)) return unchanged
  const status = parseUpstreamStatus(failure) ?? parseUpstreamStatus(message)
  // Never rewrite an error after visible output has been delivered on the main
  // conversation path; that would hide/alter already rendered content.
  if (!isCompaction && sawVisibleContent) return unchanged

  // USTC 422 covers key/user budget exhaustion. DSH has QUOTA for terminal
  // provider quota; that code is intentionally not in the default retry set.
  if (status === 422 || /ExceededBudget:\s*(?:Key\s+over\s+(?:3h|12h|24h)\s+budget|User=\S+\s+over budget)|\bBudget has been exceeded\b|budget_exceeded/i.test(message)) {
    const nextFailure = withRequestIds({ ...failure, message, code: 'QUOTA', status: status ?? 422 }, chunk)
    const next = errorFinish(chunk, nextFailure)
    return {
      chunk: next,
      decision: decisionBase('budget-422-to-quota', chunk, next, failure, status, outputTokens, requested, lowered, message),
    }
  }

  // "404 无可用上游" is a temporary upstream-side failure. The plugin's
  // channel fallback normally retries siblings and aggregates exhaustion as
  // CHANNEL_RETRY_EXHAUSTED; if a raw 404 still reaches DSH (fallback disabled
  // or single-channel path), map it to DSH's retryable SERVER rather than
  // letting pi-ai's classifier fall through to non-retryable PI_AI_ERROR.
  if (status === 404) {
    const nextFailure = withRequestIds({ ...failure, message, code: 'SERVER', status: 404 }, chunk)
    const next = errorFinish(chunk, nextFailure)
    return {
      chunk: next,
      decision: decisionBase('upstream-404-to-server', chunk, next, failure, status, outputTokens, requested, lowered, message),
    }
  }

  // USTC/LiteLLM rejects image-bearing requests for text-only deployments with
  // 400 Invalid multimodal request. DSH already has a durable image offload
  // executor for IMAGE_OFFLOAD_REQUIRED; expose the same standard signal.
  const multi = /Invalid multimodal request[^\n]*?carries\s+(\d+)\s+image\s+items?/i.exec(message)
    || /carries\s+(\d+)\s+image\s+items?[^\n]*?Invalid multimodal request/i.exec(message)
  const textOnly = /supports?\s+only\s+text|does\s+not\s+support\s+(?:image|vision)|text[- ]only/i.test(message)
  const modelLimit = /(?:above\s+this\s+model['’]?s\s+limit\s+of|limit\s+of)\s+(\d+)/i.exec(message)
  if (multi !== null) {
    const count = Number(multi[1])
    const limit = modelLimit === null ? null : Number(modelLimit[1])
    // DSH's offloadImages names how many more oldest occurrences must be
    // offloaded, not how many images the rejected request carried. USTC's
    // actual wording ("carries 17 image items, above this model's limit of
    // 10") therefore needs 17 - 10 = 7. The older text-only wording carries
    // no limit, so offloading all N is the only safe count.
    const offloadImages = limit !== null
      ? (Number.isInteger(count) && Number.isInteger(limit) && count > limit ? count - limit : null)
      : (textOnly && Number.isInteger(count) && count > 0 ? count : null)
    if (offloadImages !== null && offloadImages > 0) {
      const nextFailure = withRequestIds({
        ...failure, message, code: 'IMAGE_OFFLOAD_REQUIRED', offloadImages, status: status ?? 400,
      }, chunk)
      const next = errorFinish(chunk, nextFailure)
      return {
        chunk: next,
        decision: {
          ...decisionBase('multimodal-400-to-image-offload', chunk, next, failure, status, outputTokens, requested, lowered, message),
          offloadImages,
        },
      }
    }
  }

  // 413 is a request-size rejection before any output; DSH can try its
  // compaction/pruning recovery on the same request instead of failing hard.
  // Summary requests also benefit: a too-large summary request maps to context
  // overflow so dsh-compaction-basic shrinks the summary range and retries.
  if ((isCompaction || !sawVisibleContent) && (status === 413 || /Payload Too Large/i.test(message))) {
    const nextFailure = withRequestIds({
      ...failure, message, code: 'CONTEXT_WINDOW_EXCEEDED', status: status ?? 413,
    }, chunk)
    const next = errorFinish(chunk, nextFailure)
    return {
      chunk: next,
      decision: decisionBase('payload-413-to-context-overflow', chunk, next, failure, status, outputTokens, requested, lowered, message),
    }
  }

  // Some USTC/LiteLLM streams surface connection or transfer failures whose
  // wording escapes pi-ai's own transport classifier (notably
  // "APIConnectionError" and "Response payload is not completed"). The plugin
  // normally retries/suspends these before us; if a raw one reaches the DSH
  // boundary with no visible output, expose the standard retryable code.
  if (/APIConnectionError|TransferEncodingError|Response payload is not completed/i.test(message)) {
    const normalizedCode = /time(?:d)?\s*out|timeout/i.test(message) ? 'TIMEOUT' : 'TRANSPORT'
    const nextFailure = withRequestIds({ ...failure, message, code: normalizedCode }, chunk)
    const next = errorFinish(chunk, nextFailure)
    return {
      chunk: next,
      decision: decisionBase(normalizedCode === 'TIMEOUT' ? 'connection-error-to-timeout' : 'connection-error-to-transport',
        chunk, next, failure, status, outputTokens, requested, lowered, message),
    }
  }

  return unchanged
}
