// Durable key list for the pool.
//
// The plugin's own config row proved transient: writes landed in a composed layer that a
// restart discarded, which silently emptied the pool. A small JSON file next to the host's
// home is boring and survives restarts.

import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Record that the per-profile files were merged, so adoption never runs twice. */
export function markAdopted(sources) {
  try {
    const file = keysFilePath() + '.adopted'
    if (existsSync(file)) return
    writeFileSync(file, Array.isArray(sources) && sources.length > 0 ? sources.join(',') : 'none', 'utf8')
  } catch { /* advisory */ }
}

/** Ids the user deleted on purpose; auto-adoption skips them. */
let lastRemoved = []

/** Ids the user deleted on purpose (read from the key file). */
export function readRemovedIds() {
  // Pending removals count even before the file write lands: readKeys() resets lastRemoved from
  // the file, so a marker remembered just before a save used to be forgotten (2026-12-15 S6: the
  // deleted key stayed selectable because its marker never reached the file).
  const ids = new Set()
  try {
    const parsed = JSON.parse(readFileSync(keysFilePath(), 'utf8'))
    for (const id of Array.isArray(parsed.removed) ? parsed.removed : []) {
      if (typeof id === 'string') ids.add(id)
    }
  } catch { /* absent or unreadable */ }
  for (const id of pendingRemoved) ids.add(id)
  return ids
}

/** Mark an id as deleted so a later auto-adoption leaves it alone. */
// Removals taken since the last successful write: a read of the file must not clear them.
let pendingRemoved = []

export function rememberRemoved(id) {
  if (typeof id !== 'string' || id === '') return
  if (!lastRemoved.includes(id)) lastRemoved = lastRemoved.concat(id).slice(-512)
  if (!pendingRemoved.includes(id)) pendingRemoved = pendingRemoved.concat(id).slice(-512)
}

export function keysFilePath() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== ''
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  // One file per DSH_HOME. Scoping the name by profile looked tidy but orphaned every existing
  // installation on upgrade, which loses real keys; sharing is the safer failure.
  return join(home, 'dsh-ustc-quota.keys.json')
}

/**
 * Keys a released build left in per-profile files.
 *
 * Read-only on purpose: reading used to write the canonical file, so every read could resurrect
 * a key the user had just deleted and could overwrite a concurrent save. Adoption now happens
 * exactly once, inside the write lock, when the canonical file does not exist yet.
 */
export function legacyKeys(globalFile) {
  const marker = globalFile + '.adopted'
  try { if (existsSync(marker)) return { ok: true, keys: [], sources: [] } } catch { /* advisory */ }
  let names = []
  try { names = readdirSync(dirname(globalFile)) } catch { return { ok: false, keys: [], sources: [] } }
  const merged = []
  const seen = new Set()
  const sources = []
  for (const name of names) {
    // Only the exact shape a released build used: a profile name, not "backup" or "old".
    // A real profile name only: "backup"/"old"/"copy" files are the user's, and adopting them
    // would resurrect keys they had already given up on.
    if (!/^dsh-ustc-quota\.[A-Za-z0-9_-]+\.keys\.json$/.test(name)) continue
    if (/^(backup|old|bak|copy|tmp|orig)([._-]|$)/i.test(name.slice('dsh-ustc-quota.'.length))) continue
    try {
      const parsed = JSON.parse(readFileSync(join(dirname(globalFile), name), 'utf8'))
      if (!parsed || !Array.isArray(parsed.keys)) continue
      sources.push(name)
      for (const key of parsed.keys) {
        const credential = key && typeof key.credential === 'string' ? key.credential : ''
        const id = key && typeof key.id === 'string' ? key.id : ''
        if (id === '' || seen.has(id + '\u0000' + credential)) continue
        seen.add(id + '\u0000' + credential)
        merged.push(key)
      }
    } catch { /* an unreadable sibling must not block the others */ }
  }
  return { ok: true, keys: merged, sources }
}

export function readKeys() {
  const file = keysFilePath()
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    const code = error && error.code ? error.code : ''
    if (code !== 'ENOENT') return { ok: false, keys: [], reason: 'unreadable:' + code }
    // No canonical file yet: a previous build may have kept the list per profile. This is a
    // read only; the adoption is written by the first save, under the lock.
    const legacy = legacyKeys(file)
    if (legacy.ok !== true) return { ok: false, keys: [], reason: 'legacy-unreadable' }
    if (legacy.keys.length > 0) return { ok: true, keys: legacy.keys, reason: 'legacy', adoptedFrom: legacy.sources }
    return { ok: true, keys: [], reason: 'absent' }
  }
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || !Array.isArray(parsed.keys)) return { ok: false, keys: [], reason: 'malformed' }
    // Ids the user deleted. Auto-adoption must never bring them back.
    lastRemoved = Array.isArray(parsed.removed) ? parsed.removed.filter((id) => typeof id === 'string') : []
    return { ok: true, keys: parsed.keys, reason: 'ok' }
  } catch {
    return { ok: false, keys: [], reason: 'malformed' }
  }
}

/** Exact bytes of the key file, or null when it does not exist. */
export function readRawKeysFile() {
  try { return readFileSync(keysFilePath(), 'utf8') } catch (error) {
    return error && error.code === 'ENOENT' ? null : undefined
  }
}

/**
 * Put the key file back exactly as it was.
 *
 * A rollback that recomputes the list from an in-memory snapshot overwrites whatever another
 * process saved meanwhile; restoring the bytes we read is the only version that cannot.
 */
export function restoreRawKeysFile(raw) {
  if (raw === undefined) return { ok: false, reason: 'unreadable-before' }
  try {
    if (raw === null) {
      try { unlinkSync(keysFilePath()) } catch { /* already gone */ }
      return { ok: true }
    }
    const file = keysFilePath()
    mkdirSync(dirname(file), { recursive: true })
    const tmp = file + '.tmp-' + process.pid
    writeFileSync(tmp, raw, 'utf8')
    renameSync(tmp, file)
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: String(error && (error.message || error)).slice(0, 120) }
  }
}

/**
 * Undo one write, but only if nobody else has written since.
 *
 * Restoring the previous bytes unconditionally is how a failed save erases a key another process
 * saved in the meantime; the compare under the same lock makes the undo safe.
 */
export async function restoreKeysIfCurrent(rawBefore, expectedRaw) {
  const locked = await withKeyLock(async () => {
    let now
    try { now = readFileSync(keysFilePath(), 'utf8') } catch (error) {
      if (!(error && error.code === 'ENOENT')) return { ok: false, reason: 'unreadable-now' }
      now = null
    }
    if (now !== expectedRaw) return { ok: false, reason: 'changed-since-write' }
    return restoreRawKeysFile(rawBefore)
  })
  return locked.ok === true ? locked.value : { ok: false, reason: locked.reason }
}

/** True when a key file exists at all, regardless of whether it parses. */

export function writeKeys(keys, extra = {}) {
  const file = keysFilePath()
  const requested = Array.isArray(extra.removed) ? extra.removed : null
  const merged = requested === null
    ? Array.from(new Set(lastRemoved.concat(pendingRemoved)))
    : requested
  const removed = merged.filter((id) => typeof id === 'string')
  const payload = { version: 1, keys: Array.isArray(keys) ? keys : [] }
  if (removed.length > 0) payload.removed = removed
  const body = JSON.stringify(payload, null, 2) + '\n'
  try {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = file + '.tmp-' + process.pid
    writeFileSync(tmp, body, 'utf8')
    renameSync(tmp, file)
    pendingRemoved = []
    return { ok: true, file, raw: body }
  } catch (error) {
    return { ok: false, reason: String(error && (error.message || error)).slice(0, 160) }
  }
}

/**
 * Run a read-modify-write of the key list under an exclusive lock file.
 *
 * Two DSH processes (or two profiles sharing DSH_HOME) can add keys at the same time; without
 * a lock the later writer silently replaces the earlier one's list, because the whole file is
 * rewritten. The lock is a sibling file created with O_EXCL and retried briefly.
 */
/**
 * Run a read-modify-write of the key list under an exclusive lock file.
 *
 * The wait is asynchronous: a synchronous spin blocked the host's whole event loop for the
 * timeout whenever another process held the lock.
 */
export async function withKeyLock(task, options = {}) {
  const keyFile = keysFilePath()
  try { mkdirSync(dirname(keyFile), { recursive: true }) } catch { /* reported below */ }
  const file = keyFile + '.lock'
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 800
  // A random token makes "is this lock still mine?" answerable: reclaiming an old lock (or a
  // reclaim by a second writer) must never let the first holder delete someone else's lock.
  const token = process.pid + ':' + Date.now().toString(36) + ':' + Math.random().toString(36).slice(2, 10)
  const started = Date.now()
  let handle = null
  for (;;) {
    try {
      handle = openSync(file, 'wx')
      try { writeSync(handle, token) } catch { /* informational only */ }
      break
    } catch (error) {
      const code = error && error.code ? error.code : ''
      if (code !== 'EEXIST') return { ok: false, reason: 'lock-unavailable:' + code, value: null }
      try {
        const seen = readFileSync(file, 'utf8')
        const holderPid = Number.parseInt(seen.split(':')[0], 10)
        // A live process owned by another user answers EPERM, which means "alive"; treating it as
        // dead would hand the lock to a second writer.
        const alive = Number.isFinite(holderPid) && holderPid > 0 && (() => {
          try { process.kill(holderPid, 0); return true } catch (error) { return error && error.code === 'EPERM' }
        })()
        const age = Date.now() - statSync(file).mtimeMs
        // A crashed writer leaves the lock behind. Reclaiming is a compare-and-swap: renaming the
        // stale file first means only one contender can win, and nobody ever unlinks a path that
        // may have been taken over in the meantime.
        const reclaimable = (!alive && age > 15000) || age > 120000
        if (reclaimable) {
          const parked = file + '.reclaim-' + token
          try {
            renameSync(file, parked)
            // Only proceed if the file we grabbed is the one we judged stale.
            if (readFileSync(parked, 'utf8') === seen) { try { unlinkSync(parked) } catch { /* ignore */ } }
            else { try { renameSync(parked, file) } catch { /* ignore */ } }
          } catch { /* someone else reclaimed it first */ }
        }
      } catch { /* the lock vanished or is unreadable; retry */ }
      if (Date.now() - started > timeoutMs) return { ok: false, reason: 'lock-timeout', value: null }
      await new Promise((resolve) => setTimeout(resolve, 15 + Math.floor(Math.random() * 20)))
    }
  }
  try {
    return { ok: true, reason: 'ok', value: await task() }
  } finally {
    try { closeSync(handle) } catch { /* ignore */ }
    // Delete the lock only while it still carries this holder's token.
    try { if (readFileSync(file, 'utf8') === token) unlinkSync(file) } catch { /* ignore */ }
  }
}

/**
 * Providers this installation has confirmed as pool-owned.
 *
 * The in-memory set is empty after a restart, and then a conversation still selected on a key
 * the user deleted cannot be migrated. Persisting the ids makes that recovery survive restarts.
 */
export function ownedProvidersPath() {
  return keysFilePath() + '.owned'
}

export function readOwnedProviders() {
  try {
    const parsed = JSON.parse(readFileSync(ownedProvidersPath(), 'utf8'))
    return new Set(Array.isArray(parsed) ? parsed.filter((value) => typeof value === 'string') : [])
  } catch {
    return new Set()
  }
}

export async function writeOwnedProviders(ids) {
  // Same lock as the key list: two processes unioning outside it simply overwrite each other.
  const locked = await withKeyLock(async () => {
    const file = ownedProvidersPath()
    // A corrupt file must not be silently replaced by a smaller set: keep it for inspection and
    // skip this write, so the ownership history is never erased by a torn read.
    let existing = new Set()
    if (existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'))
        existing = new Set(Array.isArray(parsed) ? parsed.filter((value) => typeof value === 'string') : [])
      } catch (error) {
        try { renameSync(file, file + '.corrupt-' + Date.now()) } catch { /* ignore */ }
        return { ok: false, reason: 'owned-corrupt' }
      }
    }
    for (const value of ids) if (typeof value === 'string') existing.add(value)
    // Keep the most recent ids: dropping the newest defeats the purpose of remembering them.
    const list = [...existing].slice(-4096)
    mkdirSync(dirname(file), { recursive: true })
    const tmp = file + '.tmp-' + process.pid
    writeFileSync(tmp, JSON.stringify(list), 'utf8')
    renameSync(tmp, file)
    return { ok: true }
  })
  return locked.ok === true ? { ok: true } : { ok: false, reason: locked.reason }
}
