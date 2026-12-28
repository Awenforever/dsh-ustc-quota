// Key storage and native provider rows for the USTC pool.
//
// Ported from dsh-ustc-provider-manager when the pool was folded back into
// dsh-ustc-quota: the pool no longer proxies traffic, it only decides which native
// provider row a conversation should use, so this file holds the row bookkeeping and
// nothing else.

export const PI_AI_PLUGIN = '@deepseek-ai/dsh-llm-pi-ai'
/** The single provider id the old pool advertised; must never be a per-key row id. */
export const PROVIDER = 'ustc-lb'
/** Gateway every pool key talks to; a key may override it explicitly. */
export const DEFAULT_BASE_URL = 'https://api.llm.ustc.edu.cn'

/** Model channel family: a trailing `-<number>` names another channel of the same model. */
export function modelChannelBase(id) {
  return typeof id === 'string' ? id.replace(/-[0-9]+$/, '') : ''
}

/** Ordered channels for one requested model: requested first, base next, numbered siblings ascending. */
export function modelChannelOrder(ids, requested) {
  if (typeof requested !== 'string' || requested === '') return []
  const list = [...new Set((Array.isArray(ids) ? ids : []).filter((id) => typeof id === 'string' && id !== ''))]
  if (!list.includes(requested)) return [requested]
  const base = modelChannelBase(requested)
  const family = list.filter((id) => modelChannelBase(id) === base)
  if (family.length < 2) return [requested]
  const suffix = (id) => {
    const match = /-([0-9]+)$/.exec(id)
    return match === null ? -1 : Number(match[1])
  }
  return family.sort((a, b) => {
    if (a === requested) return -1
    if (b === requested) return 1
    if (a === base) return -1
    if (b === base) return 1
    return suffix(a) - suffix(b) || a.localeCompare(b)
  })
}

export const CATALOG = [
  {
    id: 'deepseek-v4-flash-ascend',
    name: 'deepseek-v4-flash-ascend',
    description: 'USTC 网关上的 DeepSeek Flash（Ascend 后端）',
    contextWindow: 1000000,
    maxTokens: 8192,
  },
  {
    id: 'smart/default',
    name: 'smart/default',
    description: 'USTC 网关的自动路由模型',
    contextWindow: 1000000,
    maxTokens: 8192,
  },
  {
    // The id the official USTC DSH guide uses; without it users following the guide hit
    // UNKNOWN_MODEL and no key is ever tried.
    id: 'deepseek-flash',
    name: 'deepseek-flash',
    description: 'DeepSeek Flash（USTC 官方 DSH 指南模型）',
    contextWindow: 393216,
    maxTokens: 32768,
  },
]

export const RESERVED_KEY_IDS = new Set(['lb', 'llm'])

export const POOL_REF_PREFIX = 'USTC_POOL_'

export function rowConfig(row) {
  // Prefer the loader's composed value: the home layer is applied last, so reading
  // override() first would report a value the host has already superseded.
  const composed = row && row.entry && row.entry.options ? row.entry.options.config : null
  if (composed && typeof composed === 'object' && Object.keys(composed).length > 0) return composed
  const override = row && row.override && typeof row.override === 'object' ? row.override : null
  if (override && Object.keys(override).length > 0) return override
  const inherited = row && row.inherited && typeof row.inherited === 'object' ? row.inherited : null
  if (inherited && Object.keys(inherited).length > 0) return inherited
  const direct = row && row.entry && row.entry.options && row.entry.options.config
  return direct && typeof direct === 'object' ? direct : {}
}

export function normalizeLabel(raw) {
  return String(raw)
    .normalize('NFC')
    // Everything Unicode classifies as control, format, or line/paragraph separator.
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')
    .trim()
    .slice(0, 64)
}

export function refFor(label) {
  const stem = String(label).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  if (stem !== '') return POOL_REF_PREFIX + stem + '_API_KEY'
  let hash = 0
  for (const char of String(label)) hash = (hash * 31 + char.codePointAt(0)) >>> 0
  return POOL_REF_PREFIX + 'KEY_' + hash.toString(36).toUpperCase() + '_API_KEY'
}

export function desiredProviderRow(existing, action) {
  if (action.remove === true) {
    const poolOwned = existing && typeof existing.apiKeyEnv === 'string'
      && existing.apiKeyEnv.startsWith(POOL_REF_PREFIX)
      && existing.apiKeyEnv === action.ref
    // Not ours: leave the table exactly as it is. Returning row:null here would write
    // null over a provider the user declared.
    return poolOwned ? { remove: true, skip: null, row: null } : { keep: true, remove: false, skip: null, row: null }
  }
  // 'ustc-lb' is this plugin's own adapter id: advertising a provider with that name makes
  // the host's registerAdapter throw DUPLICATE_ADAPTER and drop the entire group.
  // 'ustc-llm' is the row a TokenWorks host publishes for its own account; a pool key
  // with that id would be merged away and silently lose its quota data.
  if (RESERVED_KEY_IDS.has(action.id) || 'ustc-' + action.id === PROVIDER) {
    return { remove: false, skip: 'provider-id-reserved', row: null }
  }
  // The retired edge row is ours to replace: it points at the old proxy and must become a real
  // USTC row, otherwise every conversation left on it stays broken.
  const legacyTakeover = action.rowId === PROVIDER
    && existing && typeof existing.apiKeyEnv === 'string'
    && existing.apiKeyEnv.startsWith(POOL_REF_PREFIX)
  if (existing !== undefined && existing !== null && existing.apiKeyEnv !== action.ref && !legacyTakeover) {
    return { remove: false, skip: 'provider-route-owned-by-user', row: null }
  }
  const base = existing && typeof existing === 'object' ? existing : {}
  const EFFORTS = { off: 'none', low: 'low', high: 'high', max: 'max' }
  // Existing rows are kept, but the pool's own catalogue is merged in: a row written by an
  // older pool version advertises model ids the current default may no longer resolve, and a
  // provider that cannot resolve the conversation's model fails the call outright.
  const declaredById = new Map()
  for (const model of Array.isArray(base.models) ? base.models : []) {
    if (model && typeof model.id === 'string') declaredById.set(model.id, model)
  }
  for (const model of CATALOG) {
    if (!declaredById.has(model.id)) declaredById.set(model.id, { id: model.id, name: model.name })
  }
  // Discovered gateway models (for example deepseek-flash-3) must be declared too, or DSH
  // refuses to select them as fallback channels. Inherit metadata from the base channel.
  for (const rawId of Array.isArray(action.models) ? action.models : []) {
    if (typeof rawId !== 'string') continue
    const id = rawId.trim()
    if (id === '' || declaredById.has(id)) continue
    const baseId = modelChannelBase(id)
    const template = declaredById.get(baseId)
      || CATALOG.find((entry) => entry && entry.id === id)
      || CATALOG.find((entry) => entry && entry.id === baseId)
      || null
    if (template !== null) {
      const copy = { ...template, id, name: id }
      delete copy.description
      declaredById.set(id, copy)
    } else {
      declaredById.set(id, { id, name: id })
    }
  }
  const declared = declaredById.size > 0
    ? [...declaredById.values()]
    : CATALOG.map((model) => ({ id: model.id, name: model.name }))
  // A row written by an older version carries only id/name, and pi-ai falls back to its own
  // defaults for the rest — which is why effort was not selectable. Fill every field, keeping
  // whatever the user already set.
  const models = declared.map((model) => {
    const known = CATALOG.find((entry) => entry && entry.id === model.id) || CATALOG[0]
    return Object.assign({}, model, {
      name: typeof model.name === 'string' && model.name !== '' ? model.name : model.id,
      contextWindow: Number.isFinite(model.contextWindow) ? model.contextWindow : known.contextWindow,
      maxTokens: Number.isFinite(model.maxTokens) ? model.maxTokens : known.maxTokens,
      input: Array.isArray(model.input) ? model.input : (Array.isArray(known.input) ? known.input : ['text']),
      reasoningEfforts: model.reasoningEfforts !== undefined ? model.reasoningEfforts : EFFORTS,
    })
  })
  // Preserve anything else the row carries (headers, compat flags, pricing); this pool
  // only owns the routing fields it needs to set.
  return {
    remove: false,
    skip: null,
    row: Object.assign({}, base, {
      displayName: typeof base.displayName === 'string' && base.displayName !== '' ? base.displayName : action.label,
      api: typeof base.api === 'string' && base.api !== '' ? base.api : 'openai-completions',
      baseURL: typeof action.baseURL === 'string' && action.baseURL !== ''
        ? action.baseURL
        : (typeof base.baseURL === 'string' && base.baseURL !== '' ? base.baseURL : DEFAULT_BASE_URL),
      apiKeyEnv: action.ref,
      models,
      // Provider-level defaults: the settings page shows these for any model that does not
      // override them, and the runtime falls back to them when building a request.
      defaultContextWindow: typeof base.defaultContextWindow === 'number' ? base.defaultContextWindow : CATALOG[0].contextWindow,
      defaultMaxTokens: typeof base.defaultMaxTokens === 'number' ? base.defaultMaxTokens : CATALOG[0].maxTokens,
      defaultInput: Array.isArray(base.defaultInput) ? base.defaultInput : ['text'],
    }),
  }
}

/**
 * Write (or withdraw) one pool key's native provider row.
 *
 * The pool no longer proxies traffic, so this row is the whole mechanism: the host lists
 * "ustc-<id>" as a normal provider, and selecting it for a conversation is what "using
 * that key" means.
 */
export async function syncKeyRow(ctx, action) {
  const editor = ctx.get('configEditor')
  if (!editor || typeof editor.configuration !== 'function' || typeof editor.edit !== 'function') {
    return { ok: false, reason: 'no-config-editor' }
  }
  let target = null
  try {
    const rows = editor.configuration()
    target = (Array.isArray(rows) ? rows : []).find((row) => {
      const name = row && row.entry && row.entry.options ? row.entry.options.name : null
      return name === PI_AI_PLUGIN
    }) ?? null
  } catch { return { ok: false, reason: 'no-pi-ai-row' } }
  const entry = target && target.entry ? target.entry : null
  if (entry === null) return { ok: false, reason: 'no-pi-ai-entry' }
  const providerId = action.rowId !== undefined ? action.rowId : 'ustc-' + action.id
  const composed = entry.options && entry.options.config && Object.keys(entry.options.config).length > 0
    ? entry.options.config
    : null
  const currentConfig = composed ?? target.override ?? {}
  const currentProviders = currentConfig && typeof currentConfig.providers === 'object' && currentConfig.providers !== null
    ? currentConfig.providers
    : {}
  const wanted = desiredProviderRow(currentProviders[providerId], action)
  if (wanted.skip !== null) return { ok: false, reason: wanted.skip }
  // 'keep' means the row belongs to the user and was left alone. Collapsing it into ok:true made
  // the caller believe a delete happened, so the flag has to survive.
  if (wanted.keep === true) return { ok: false, unchanged: true, keep: true, reason: 'provider-route-owned-by-user' }
  if (wanted.remove === true) {
    if (currentProviders[providerId] === undefined) return { ok: true, unchanged: true }
  } else if (JSON.stringify(currentProviders[providerId]) === JSON.stringify(wanted.row)) {
    return { ok: true, unchanged: true }
  }
  try {
    await editor.edit(entry, (current) => {
      const next = Object.assign({}, current)
      const providers = Object.assign({}, next.providers && typeof next.providers === 'object' ? next.providers : {})
      if (wanted.remove === true) delete providers[providerId]
      else providers[providerId] = wanted.row
      next.providers = providers
      return next
    })
    return { ok: true, unchanged: false }
  } catch (error) {
    return { ok: false, reason: String(error && error.message || error).slice(0, 160) }
  }
}

/** Normalize the configured key list (ids, labels and credential refs only). */
export function keysFromConfig(config) {
  const raw = config && Array.isArray(config.keys) ? config.keys : []
  const seen = new Set()
  const keys = []
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object') continue
    const label = normalizeLabel(entry.label ?? entry.id ?? '')
    if (label === '') continue
    // A label that slugs to nothing (e.g. 中文) still needs a stable id, otherwise the key
    // would be silently dropped when the user only typed a name.
    let id = String(entry.id ?? label).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
    if (id === '') id = refFor(label).toLowerCase().replace(/^ustc_pool_|_api_key$/g, '').replace(/_/g, '-').slice(0, 40)
    if (id === '' || RESERVED_KEY_IDS.has(id) || seen.has(id)) continue
    seen.add(id)
    const credential = typeof entry.credential === 'string' && entry.credential !== ''
      ? entry.credential
      : refFor(label)
    keys.push({ id, label, credential, enabled: entry.enabled !== false })
  }
  return keys
}

/** Remove one provider row by id, whatever credential ref it carries. */
/** Current definition of one provider row, so a failed change can be put back exactly. */
export function snapshotProviderRow(ctx, providerId) {
  try {
    const editor = ctx.get('configEditor')
    if (!editor || typeof editor.configuration !== 'function') return { ok: false, reason: 'no-config-editor' }
    for (const row of Array.isArray(editor.configuration()) ? editor.configuration() : []) {
      if (!row || !row.entry || !row.entry.options || row.entry.options.name !== PI_AI_PLUGIN) continue
      const providers = row.entry.options.config && row.entry.options.config.providers
      if (!providers || typeof providers !== 'object') continue
      const definition = providers[providerId]
      if (definition === undefined) return { ok: true, exists: false, definition: null }
      return { ok: true, exists: true, definition: JSON.parse(JSON.stringify(definition)) }
    }
    return { ok: true, exists: false, definition: null }
  } catch { return { ok: false, reason: 'snapshot-failed' } }
}

/** Put a row back exactly as it was (used when a multi-step change has to unwind). */
export async function restoreProviderRow(ctx, providerId, definition) {
  const editor = ctx.get('configEditor')
  if (!editor || typeof editor.configuration !== 'function' || typeof editor.edit !== 'function') {
    return { ok: false, reason: 'no-config-editor' }
  }
  let entry = null
  try {
    for (const row of Array.isArray(editor.configuration()) ? editor.configuration() : []) {
      if (!row || !row.entry || !row.entry.options || row.entry.options.name !== PI_AI_PLUGIN) continue
      entry = row.entry
      break
    }
  } catch { return { ok: false, reason: 'no-pi-ai-row' } }
  if (entry === null) return { ok: false, reason: 'no-pi-ai-entry' }
  try {
    await editor.edit(entry, (current) => {
      const next = Object.assign({}, current)
      const providers = Object.assign({}, next.providers && typeof next.providers === 'object' ? next.providers : {})
      if (definition === null || definition === undefined) delete providers[providerId]
      else providers[providerId] = definition
      next.providers = providers
      return next
    })
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: String(error && (error.message || error)).slice(0, 120) }
  }
}

export async function removeProviderRow(ctx, providerId) {
  const editor = ctx.get('configEditor')
  if (!editor || typeof editor.configuration !== 'function' || typeof editor.edit !== 'function') {
    return { ok: false, reason: 'no-config-editor' }
  }
  let target = null
  try {
    target = (Array.isArray(editor.configuration()) ? editor.configuration() : []).find((row) =>
      row && row.entry && row.entry.options && row.entry.options.name === PI_AI_PLUGIN) ?? null
  } catch { return { ok: false, reason: 'no-pi-ai-row' } }
  const entry = target && target.entry ? target.entry : null
  if (entry === null) return { ok: false, reason: 'no-pi-ai-entry' }
  try {
    await editor.edit(entry, (current) => {
      const next = Object.assign({}, current)
      const providers = Object.assign({}, next.providers && typeof next.providers === 'object' ? next.providers : {})
      delete providers[providerId]
      next.providers = providers
      return next
    })
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: String(error && error.message || error).slice(0, 160) }
  }
}
