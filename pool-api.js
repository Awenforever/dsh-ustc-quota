// Key management for the USTC pool, served by dsh-ustc-quota itself.
//
// The pool is no longer a proxy: a key is "using it" means the conversation selected the
// native provider row this module writes. These routes only maintain that list.

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { defaultProfilesRoot } from './retire.js'
import {
  markAdopted,
  rememberRemoved,
  readRawKeysFile,
  readKeys as readStoredKeys,
  restoreKeysIfCurrent,
  withKeyLock,
  writeKeys as writeStoredKeys,
} from './pool-store.js'
import {
  PI_AI_PLUGIN,
  RESERVED_KEY_IDS,
  keysFromConfig,
  normalizeLabel,
  refFor,
  removeProviderRow,
  restoreProviderRow,
  snapshotProviderRow,
  syncKeyRow,
} from './pool-config.js'

const MAX_BODY = 64 * 1024

function readBody(request) {
  return new Promise((resolve) => {
    const chunks = []
    let bytes = 0
    let done = false
    const finish = (value) => { if (!done) { done = true; resolve(value) } }
    const timer = setTimeout(() => finish(null), 5000)
    request.on('data', (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
      bytes += buffer.length
      // Stop buffering once the cap is passed: a local caller could otherwise keep the process
      // holding an arbitrarily large body after we already refused it.
      if (bytes > MAX_BODY) { chunks.length = 0; finish(null); return }
      chunks.push(buffer)
    })
    request.on('end', () => {
      clearTimeout(timer)
      try { finish(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) } catch { finish(null) }
    })
    request.on('error', () => { clearTimeout(timer); finish(null) })
  })
}

/** Never let a rejected handler reach the process: the host treats that as fatal. */
function catchAsync(response, promise) {
  Promise.resolve(promise).catch((error) => {
    try {
      if (response.writableEnded || response.destroyed) return
      if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
      response.end(JSON.stringify({ ok: false, reason: 'internal', detail: String(error && (error.message || error)).slice(0, 160) }))
    } catch { /* socket gone */ }
  })
}

function json(response, body, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(body))
}

/** Rename a human label into the id the provider row and the credential ref share. */
export function idForLabel(label) {
  const normalized = normalizeLabel(label)
  if (normalized === '') return ''
  let id = normalized.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  if (id === '') id = refFor(normalized).toLowerCase().replace(/^ustc_pool_|_api_key$/g, '').replace(/_/g, '-').slice(0, 40)
  return RESERVED_KEY_IDS.has(id) ? '' : id
}

/** Persist the key list to the plugin's own store. */
export async function persistKeys(ctx, mutate, seed = null) {
  const locked = await withKeyLock(async () => {
    // Read the exact bytes under the lock: this is the only version a rollback may compare against.
    const previousRaw = readRawKeysFile()
    const current = readStoredKeys()
    if (current.ok === false) return { ok: false, reason: 'store-' + current.reason }
    // The first save must start from what the plugin config already declared, otherwise those
    // keys vanish from the pool (and their rows get cleaned away) the moment the file appears.
    // The seed comes from raw plugin config; storing it verbatim lets un-normalized ids survive
    // next to their normalized twins, which makes them impossible to delete.
    const normalizedSeed = Array.isArray(seed) && seed.length > 0 ? keysFromConfig({ keys: seed }) : []
    // Normalize what is already stored too: a file written before ids were normalized keeps ids
    // the UI never shows, which makes those keys impossible to delete.
    // A per-profile file from an older build is a real starting point, but only until the first
    // canonical write: after that an empty list means "the user deleted everything".
    const storedNormalized = current.reason === 'absent' ? [] : keysFromConfig({ keys: current.keys })
    const legacyBase = current.reason === 'legacy' ? keysFromConfig({ keys: current.keys }) : []
    const base35 = legacyBase.length > 0
      ? legacyBase
      : current.reason === 'absent' && normalizedSeed.length > 0 ? normalizedSeed : storedNormalized
    const next = mutate(base35.map((key) => Object.assign({}, key)))
    if (!Array.isArray(next)) return { ok: false, reason: 'mutation did not return a key list' }
    const written = writeStoredKeys(next)
    if (written.ok !== true) return { ok: false, reason: written.reason }
    // The canonical file is now authoritative; record that the per-profile files were merged.
    if (current.reason === 'legacy' || current.reason === 'absent') markAdopted(current.adoptedFrom)
    return { ok: true, keys: next, raw: written.raw, previousRaw }
  })
  if (locked.ok !== true) return { ok: false, reason: locked.reason }
  return locked.value
}

/**
 * Whether another profile under this DSH home still points at this credential ref.
 *
 * Credentials live in one file for the whole DSH home while provider rows are per profile, so
 * unsetting a ref another profile uses silently breaks it.
 */
export function refUsedByOtherProfile(ctx, ref) {
  if (typeof ref !== 'string' || ref === '') return false
  // Match the YAML line itself: a bare substring test both missed quoted forms and matched
  // comments or longer refs that merely share a prefix, and the wrong answer either leaks a
  // secret or deletes one another profile still needs.
  const escaped = ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const lineMatch = new RegExp('^\\s*apiKeyEnv:\\s*[\'"]?' + escaped + '[\'"]?\\s*(?:#.*)?$', 'm')
  try {
    const root = defaultProfilesRoot()
    if (!existsSync(root)) return false
    let own = ''
    try {
      const context = ctx.get('profileContext')
      if (context && typeof context.dir === 'string') own = resolve(context.dir).toLowerCase()
    } catch { own = '' }
    const roots = [root, dirname(root)]
    for (const base of roots) {
      for (const name of readdirSync(base)) {
        const dir = join(base, name)
        if (own !== '' && resolve(dir).toLowerCase() === own) continue
        for (const file of ['cordis.patch.yml', 'cordis.yml']) {
          const candidate = join(dir, file)
          if (!existsSync(candidate)) continue
          if (lineMatch.test(readFileSync(candidate, 'utf8'))) return true
        }
      }
    }
    return false
  } catch { return 'unknown' }
}

/** Whether the given provider row exists and points at this credential ref. */
export function providerRowUsesRef(ctx, providerId, ref) {
  try {
    const editor = ctx.get('configEditor')
    // null means "could not tell": the caller must not destroy anything on an unknown answer.
    if (!editor || typeof editor.configuration !== 'function') return null
    for (const row of editor.configuration()) {
      if (!row || !row.entry || !row.entry.options || row.entry.options.name !== PI_AI_PLUGIN) continue
      const providers = row.entry.options.config && row.entry.options.config.providers
      if (!providers || typeof providers !== 'object') continue
      const definition = providers[providerId]
      if (definition && typeof definition === 'object' && definition.apiKeyEnv === ref) return true
    }
    return false
  } catch { return null }
}

/** Which provider row (other than `allowRow`) already points at this credential ref. */
export function credentialOwner(ctx, ref, allowRow) {
  try {
    const editor = ctx.get('configEditor')
    if (!editor || typeof editor.configuration !== 'function') return null
    for (const row of editor.configuration()) {
      if (!row || !row.entry || !row.entry.options || row.entry.options.name !== PI_AI_PLUGIN) continue
      const providers = row.entry.options.config && row.entry.options.config.providers
      if (!providers || typeof providers !== 'object') continue
      for (const [providerId, definition] of Object.entries(providers)) {
        if (providerId === allowRow) continue
        const owner = definition && typeof definition.apiKeyEnv === 'string' ? definition.apiKeyEnv : ''
        if (owner === ref) return providerId
      }
    }
    return null
  } catch { return null }
}

export function registerPoolApi(ctx, options) {
  const base = options && typeof options.routeBase === 'string' ? options.routeBase : '/plugins/dsh-ustc-quota'
  const readKeys = options && typeof options.readKeys === 'function' ? options.readKeys : () => []
  const seedKeys = options && typeof options.seedKeys === 'function' ? options.seedKeys : () => []
  const changed = options && typeof options.onChange === 'function' ? options.onChange : () => {}
  // The host does not authenticate plugin routes, so every management route repeats the same
  // Host/peer check and a method whitelist: without it any loopback page could add or delete keys.
  const guard = options && typeof options.guard === 'function' ? options.guard : null
  const deny = options && typeof options.reject === 'function' ? options.reject : null
  const isJsonContentType = (headers) => /^application\/json(?:\s*;|$)/.test(String((headers && headers['content-type']) || '').toLowerCase())
  // The same fence guarded() uses: loopback alone is not authentication, and having two copies of
  // the rule is how these four routes ended up without any.
  const isDesktop = options && typeof options.isDesktop === 'function' ? options.isDesktop : () => false
  const admit = (request, isWrite) => {
    // Same rule as guarded(): the desktop build cannot present the browser session this fence
    // checks, so it is skipped there and enforced everywhere else.
    if (isDesktop()) return null
    const connection = ctx.get('connection')
    if (connection && typeof connection.requestRejection === 'function') {
      let rejection = null
      try { rejection = connection.requestRejection(request) } catch { return 403 }
      if (rejection !== undefined && rejection !== null) return rejection
      return null
    }
    // No fence at all: reads may proceed so the card can render, writes may not.
    return isWrite ? 403 : null
  }

  const gate = (methods, handler) => (request, response) => {
    // A write must be a real JSON request: text/plain and sendBeacon bodies are exactly what a
    // cross-site page can send without a preflight.
    const method0 = typeof request.method === 'string' ? request.method.toUpperCase() : 'GET'
    const isWrite = method0 !== 'GET' && method0 !== 'HEAD'
    if (isWrite && !isJsonContentType(request.headers)) { json(response, { ok: false, reason: 'json-required' }, 415); return }
    const rejection = admit(request, isWrite)
    if (rejection !== null) { json(response, { ok: false, reason: 'unauthorized' }, rejection); return }
    if (guard !== null) {
      const reason = guard(request)
      if (reason !== null) { if (deny !== null) deny(response, reason); else json(response, { ok: false, reason }, 403); return }
    }
    const method = typeof request.method === 'string' ? request.method.toUpperCase() : 'GET'
    if (!methods.includes(method)) { json(response, { ok: false, reason: 'method-not-allowed' }, 405); return }
    return handler(request, response)
  }

  const list = async () => keysFromConfig({ keys: readKeys() })

  const saveKey = async (request, response) => {
    const body = await readBody(request)
    if (body === null || typeof body !== 'object') { json(response, { ok: false, reason: 'invalid-body' }, 400); return }
    const label = normalizeLabel(body.label ?? body.name ?? '')
    const secret = typeof body.secret === 'string' ? body.secret.trim() : ''
    if (label === '' || secret === '') { json(response, { ok: false, reason: 'label-and-secret-required' }, 400); return }
    // A control character makes the credential unusable later: the Authorization header is built
    // from it and fetch rejects invalid header values, so the key would silently never work.
    // Anything the HTTP layer treats as a separator or control character makes the Authorization
    // header unusable, so the key would be stored but never work.
    if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Zl}\p{Zp}\p{Cf}]/u.test(secret) || secret.length > 4096) {
      json(response, { ok: false, reason: 'invalid-secret' }, 400)
      return
    }
    const id = idForLabel(label)
    if (id === '') { json(response, { ok: false, reason: 'reserved-key-id' }, 400); return }
    const ref = refFor(label)
    const store = ctx.get('credentials')
    if (!store || typeof store.set !== 'function') { json(response, { ok: false, reason: 'credentials-unavailable' }, 503); return }
    // Refuse to silently overwrite a credential another provider already uses: the user may be
    // managing that ref by hand, and a rename would strand their provider row.
    const occupiedBy = credentialOwner(ctx, ref, 'ustc-' + id)
    if (occupiedBy !== null && body.overwrite !== true) {
      json(response, { ok: false, reason: 'credential-in-use', owner: occupiedBy }, 409)
      return
    }
    // Remember the previous state before the first destructive step.
    let previousSecret = null
    try {
      if (store && typeof store.resolve === 'function') {
        const current = await store.resolve(ref)
        const value = current && typeof current.value === 'string' ? current.value : null
        if (value !== null && value !== '') previousSecret = value
      }
    } catch { previousSecret = null }
    try { await store.set(ref, secret) } catch { json(response, { ok: false, reason: 'credential-write-failed' }, 500); return }
    const persisted = await persistKeys(ctx, (keys) => {
      const previous = keys.find((key) => String(key.id) === id)
      const rest = keys.filter((key) => String(key.id) !== id && String(key.credential) !== ref)
      // Re-saving a key must not silently unblock it.
      rest.push({ id, label, credential: ref, ...(previous && previous.enabled === false ? { enabled: false } : {}) })
      return rest
    }, seedKeys())
    // A failed save must restore what was there: recomputing the list from an in-memory snapshot
    // overwrites whatever another process saved meanwhile, so the exact bytes are put back.
    // Undo only what this request did: the file is put back only if it still holds our write, and
    // the secret only if it still holds our value. Otherwise another request owns the state now.
    let rowSnapshot = { ok: false, reason: 'not-taken' }
    // Undo only what this request did. The file is restored only if it still holds exactly what
    // this request wrote, compared against the pre-image taken under the same lock.
    const rollback = async (written) => {
      const notes = []
      let owned = true
      if (written !== undefined) {
        let restored = await restoreKeysIfCurrent(written.previousRaw, written.raw)
        // A lock timeout or an unreadable file is not evidence that somebody else owns the state;
        // retry once before drawing that conclusion.
        if (restored.ok !== true && restored.reason !== 'changed-since-write') {
          await new Promise((resolve) => setTimeout(resolve, 120))
          restored = await restoreKeysIfCurrent(written.previousRaw, written.raw)
        }
        notes.push(restored.ok === true ? 'file-restored' : 'file-' + restored.reason)
        // Anything but a clean restore means the list may still contain this key: touching the
        // secret then produces "listed key without a credential", which nothing converges.
        if (restored.ok !== true) owned = false
      }
      if (owned !== true) {
        // Another writer owns the file. Whether it also owns the credential is a separate
        // question: if nothing in the list references this ref any more, the secret is an orphan
        // and leaving it behind means a deleted key keeps spending quota.
        notes.push('left-to-other-writer')
        try {
          const current = await list()
          if (!current.some((key) => key.credential === ref) && typeof store.unset === 'function') {
            await store.unset(ref)
            notes.push('orphan-secret-removed')
          } else {
            notes.push('secret-still-referenced')
          }
        } catch { notes.push('secret-check-failed') }
        return notes
      }
      try {
        const now = await store.resolve(ref)
        const nowValue = now && typeof now.value === 'string' ? now.value : null
        if (nowValue === secret) {
          if (previousSecret !== null) await store.set(ref, previousSecret)
          else if (typeof store.unset === 'function') await store.unset(ref)
          notes.push('secret-restored')
        } else {
          notes.push('secret-changed-since')
        }
      } catch { notes.push('secret-unknown') }
      if (rowSnapshot.ok === true) {
        // The provider row is a third write target; leaving it behind after the list rolled back
        // is how an orphan row that deleteKey cannot even find was created.
        const back = await restoreProviderRow(ctx, 'ustc-' + id, rowSnapshot.exists === true ? rowSnapshot.definition : null)
        notes.push(back.ok === true ? 'row-restored' : 'row-' + back.reason)
      }
      return notes
    }
    if (persisted.ok !== true) {
      // A failed write never touched the file, so there is nothing to put back.
      const notes = await rollback(undefined)
      json(response, { ok: false, reason: persisted.reason, rollback: notes }, 500)
      return
    }
    // A delete that ran after our set but before our list write would leave the key listed with
    // no credential; re-assert the value now that the list is committed.
    let secretReasserted = false
    try {
      const now = await store.resolve(ref)
      const nowValue = now && typeof now.value === 'string' ? now.value : null
      if (nowValue !== secret) { await store.set(ref, secret); secretReasserted = true }
    } catch { /* the row sync below still reports a usable error */ }
    // Snapshot before the row is written, not after: a failed sync must be undoable too.
    rowSnapshot = snapshotProviderRow(ctx, 'ustc-' + id)
    if (rowSnapshot.ok !== true) {
      const notes = await rollback(persisted)
      json(response, { ok: false, reason: 'row-snapshot-failed', rollback: notes }, 503)
      return
    }
    const row = await syncKeyRow(ctx, { id, label, ref })
    if (row.ok !== true) {
      const notes = await rollback(persisted)
      json(response, { ok: false, reason: row.reason, rollback: notes, key: { id, label, credential: ref } }, 500)
      return
    }
    changed('save')
    json(response, { ok: true, secretReasserted, key: { id, label, credential: ref } })
  }

  const deleteKey = async (request, response) => {
    const body = await readBody(request)
    if (body === null || typeof body !== 'object') { json(response, { ok: false, reason: 'invalid-body' }, 400); return }
    const id = typeof body.id === 'string' ? body.id : ''
    if (id === '') { json(response, { ok: false, reason: 'id-required' }, 400); return }
    const storedNow = await readKeysState()
    if (storedNow.ok === false) { json(response, { ok: false, reason: 'store-' + storedNow.reason }, 503); return }
    const current = await list()
    const target = current.find((key) => key.id === id)
    if (target === undefined) { json(response, { ok: false, reason: 'unknown-key' }, 404); return }
    const ref = typeof target.credential === 'string' ? target.credential : ''
    const store = ctx.get('credentials')
    const sharedElsewhere = refUsedByOtherProfile(ctx, target.credential)
    // Every excuse to stop is checked before the first irreversible step: deleting a credential
    // that cannot be restored, or that another profile needs, is worse than refusing.
    if (sharedElsewhere === 'unknown') { json(response, { ok: false, reason: 'credential-sharing-unknown' }, 503); return }
    const wantsSecret = ref.startsWith('USTC_POOL_') && sharedElsewhere !== true && store && typeof store.unset === 'function'
    let previousSecret = null
    if (wantsSecret) {
      try {
        const resolved = await store.resolve(ref)
        const value = resolved && typeof resolved.value === 'string' ? resolved.value : ''
        // An absent credential is not a reason to refuse: there is nothing to restore, and
        // refusing made a leftover key impossible to remove. An UNREADABLE store still refuses.
        previousSecret = value === '' ? null : value
      } catch { json(response, { ok: false, reason: 'credential-unreadable' }, 503); return }
    }
    const owns = providerRowUsesRef(ctx, 'ustc-' + id, target.credential)
    if (owns === null) { json(response, { ok: false, reason: 'ownership-unknown', removed: null }, 503); return }
    const rowSnapshot = owns === true ? snapshotProviderRow(ctx, 'ustc-' + id) : { ok: true, exists: false, definition: null }
    if (rowSnapshot.ok !== true) { json(response, { ok: false, reason: 'row-snapshot-failed' }, 503); return }
    let row = { ok: true, unchanged: true }
    if (owns === true) {
      const forced = await removeProviderRow(ctx, 'ustc-' + id)
      row = Object.assign({}, row, { forced: forced.ok === true, forcedReason: forced.reason })
      if (forced.ok !== true) { json(response, { ok: false, reason: 'row-remove-failed', detail: forced.reason }, 500); return }
    }
    // Record the marker first: the write below persists the in-memory removed list.
    rememberRemoved(id)
    const persisted = await persistKeys(ctx, (keys) => keys.filter((key) => String(key.id) !== id), seedKeys())
    if (persisted.ok !== true) {
      // Only the row needs putting back: the secret is still untouched because it is removed last.
      const notes = []
      if (rowSnapshot.exists === true) {
        const back = await restoreProviderRow(ctx, 'ustc-' + id, rowSnapshot.definition)
        notes.push(back.ok === true ? 'row-restored' : 'row-' + back.reason)
      }
      json(response, { ok: false, reason: persisted.reason, rollback: notes }, 500)
      return
    }
    // Remove the secret only after the list no longer references it: if this fails the key is
    // already gone from the pool, and a leftover secret is recoverable while a lost one is not.
    // A save that re-added the same key in the meantime owns the credential now.
    let credentialRemoved = false
    let credentialKept = null
    if (wantsSecret) {
      const after = await list()
      if (after.some((key) => key.credential === ref)) {
        credentialKept = 'key-reappeared'
      } else {
        try { await store.unset(ref); credentialRemoved = true } catch { credentialRemoved = false }
        if (credentialRemoved === true && previousSecret !== null) {
          // A concurrent save writes its secret BEFORE its list entry, so the pre-check above can
          // miss it. Re-reading after the unset closes the window from the other side.
          const later = await list()
          if (later.some((key) => key.credential === ref)) {
            try {
              await store.set(ref, previousSecret)
              credentialRemoved = false
              credentialKept = 'key-reappeared-after-unset'
            } catch { credentialKept = 'restore-failed' }
          }
        }
      }
    }
    changed('delete', { id })
    json(response, {
      ok: true,
      removed: id,
      credentialRemoved,
      credentialShared: sharedElsewhere === true,
      credentialKept,
      row,
    })
  }

  const importKeys = async (request, response) => {
    // An unreadable store looks like an empty list; adopting rows on that basis would then delete
    // the user's own provider rows when the write fails.
    const storeState = await readKeysState()
    if (storeState.ok === false) { json(response, { ok: false, reason: 'store-' + storeState.reason }, 503); return }
    const existing = await list()
    const store = ctx.get('credentials')
    const seen = new Set(existing.map((key) => key.credential))
    const seenIds = new Set(existing.map((key) => String(key.id)))
    const editor = ctx.get('configEditor')
    let rows = []
    try { rows = editor && typeof editor.configuration === 'function' ? editor.configuration() : [] } catch { rows = [] }
    const candidates = new Map()
    for (const row of Array.isArray(rows) ? rows : []) {
      const name = row && row.entry && row.entry.options ? row.entry.options.name : null
      if (name !== PI_AI_PLUGIN) continue
      const providers = row.entry.options.config && row.entry.options.config.providers
      if (!providers || typeof providers !== 'object') continue
      for (const [providerId, definition] of Object.entries(providers)) {
        const ref = definition && typeof definition.apiKeyEnv === 'string' ? definition.apiKeyEnv.trim() : ''
        // The provider id is the source of truth: a row named ustc-wmw owns the key "wmw",
        // whoever wrote it. Deriving the id from the credential ref turned USTC_API_KEY into
        // "api_key" and produced a second provider row for the same key.
        if (ref === '' || ref === 'USTC_POOL_LB_EDGE_TOKEN') continue
        // Only providers that talk to the USTC gateway may be adopted: importing a row that
        // points elsewhere would send that key to the USTC quota endpoints.
        // Only an explicit https URL on the USTC gateway may be adopted: an empty or unparsable
        // baseURL would fall back to the USTC default later, sending that key to the wrong host.
        const baseUrl = definition && typeof definition.baseURL === 'string' ? definition.baseURL.trim() : ''
        let parsedBase = null
        try { parsedBase = new URL(baseUrl) } catch { continue }
        if (parsedBase.protocol !== 'https:') continue
        if (parsedBase.hostname !== 'api.llm.ustc.edu.cn') continue
        if (parsedBase.username !== '' || parsedBase.password !== '') continue
        const bare = providerId.startsWith('ustc-') ? providerId.slice(5) : ''
        if (bare === '' || bare === 'lb') continue
        candidates.set(bare, { ref, label: definition && typeof definition.displayName === 'string' ? definition.displayName : bare })
      }
    }
    const adopted = []
    for (const [bare, entry] of candidates) {
      if (seen.has(entry.ref)) continue
      let resolved = null
      if (store && typeof store.resolve === 'function') {
        try { resolved = await store.resolve(entry.ref) } catch { resolved = null }
      }
      if (!resolved || typeof resolved.value !== 'string' || resolved.value === '') continue
      const id = idForLabel(bare)
      if (id === '') continue
      // Two rows can share one credential; adopting it twice makes deleting one key revoke the other.
      if (seenIds.has(id)) continue
      seen.add(entry.ref)
      seenIds.add(id)
      adopted.push({ id, label: normalizeLabel(entry.label || bare), credential: entry.ref })
    }
    if (adopted.length > 0) {
      // Write the provider rows first: persisting the list and then failing to write a row leaves
      // a key the pool advertises but the host cannot resolve.
      const rowFailures = []
      const writtenRows = []
      for (const key of adopted) {
        const providerId = 'ustc-' + key.id
        // "Wrote" is not "created": an existing row that only needed normalising must be put back
        // as it was, not deleted.
        const snapshot = snapshotProviderRow(ctx, providerId)
        if (snapshot.ok !== true) {
          // Unknown is not "absent": treating a failed read as "no such row" is what would delete
          // a user's own provider row on a later failure.
          rowFailures.push({ id: key.id, reason: 'snapshot-' + snapshot.reason })
          continue
        }
        const result = await syncKeyRow(ctx, { id: key.id, label: key.label, ref: key.credential })
        if (result.ok === true && result.unchanged !== true) {
          writtenRows.push({ providerId, existed: snapshot.exists === true, previous: snapshot.definition })
        }
        if (result.ok !== true && result.unchanged !== true) rowFailures.push({ id: key.id, reason: result.reason })
      }
      if (rowFailures.length > 0) {
        // Undo the rows this call already rewrote, exactly like the list-failure path does.
        for (const entry of writtenRows) {
          try {
            if (entry.existed) await restoreProviderRow(ctx, entry.providerId, entry.previous)
            else await removeProviderRow(ctx, entry.providerId)
          } catch { /* best effort */ }
        }
        json(response, { ok: false, reason: 'row-write-failed', rowFailures }, 500)
        return
      }
      const persisted = await persistKeys(ctx, (keys) => keys.concat(adopted), seedKeys())
      if (persisted.ok !== true) {
        // The rows exist but the list does not: remove them so the host does not advertise a
        // provider the pool will never select or clean.
        for (const entry of writtenRows) {
          try {
            if (entry.existed) await restoreProviderRow(ctx, entry.providerId, entry.previous)
            else await removeProviderRow(ctx, entry.providerId)
          } catch { /* best effort */ }
        }
        json(response, { ok: false, reason: persisted.reason }, 500)
        return
      }
      changed('import')
    }
    json(response, { ok: true, adopted: adopted.map((key) => key.id) })
  }

  // The store, not the fallback config, decides whether the list is trustworthy.
  const readKeysState = options && typeof options.readKeysState === 'function' ? options.readKeysState : () => readStoredKeys()
  const listWithState = async () => {
    const stored = await readKeysState()
    if (stored.ok === false) return { ok: false, reason: 'store-' + stored.reason, keyList: [] }
    return { ok: true, keyList: await list() }
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: base + '/keys',
    handler: gate(['GET'], (request, response) => {
      catchAsync(response, (async () => {
        const state = await listWithState()
        if (state.ok !== true) { json(response, { ok: false, reason: state.reason }, 503); return }
        json(response, { ok: true, keys: state.keyList })
      })())
    }),
  }), 'dsh-ustc-quota: key list')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: base + '/key',
    handler: gate(['POST'], (request, response) => { catchAsync(response, saveKey(request, response)) }),
  }), 'dsh-ustc-quota: key save')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: base + '/key/enable',
    handler: gate(['POST'], (request, response) => {
      catchAsync(response, (async () => {
        const body = await readBody(request)
        if (body === null || typeof body !== 'object') { json(response, { ok: false, reason: 'invalid-body' }, 400); return }
        const id = typeof body.id === 'string' ? body.id : ''
        if (id === '') { json(response, { ok: false, reason: 'id-required' }, 400); return }
        const stored = await readKeysState()
        if (stored.ok !== true) { json(response, { ok: false, reason: 'store-' + stored.reason }, 503); return }
        let next = null
        const persisted = await persistKeys(ctx, (keys) => keys.map((key) => {
          if (String(key.id) !== id) return key
          // No explicit value means "flip": that is what the card's button sends.
          const wanted = typeof body.enabled === 'boolean' ? body.enabled : key.enabled === false
          next = wanted
          return Object.assign({}, key, { enabled: wanted })
        }), seedKeys())
        if (persisted.ok !== true) { json(response, { ok: false, reason: persisted.reason }, 500); return }
        if (next === null) { json(response, { ok: false, reason: 'unknown-key' }, 404); return }
        changed('enable', { id, enabled: next })
        json(response, { ok: true, id, enabled: next })
      })())
    }),
  }), 'dsh-ustc-quota: key enable')
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: base + '/key/delete',
    handler: gate(['POST'], (request, response) => { catchAsync(response, deleteKey(request, response)) }),
  }), 'dsh-ustc-quota: key delete')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: base + '/key/import',
    handler: gate(['POST'], (request, response) => { catchAsync(response, importKeys(request, response)) }),
  }), 'dsh-ustc-quota: key import')
}
