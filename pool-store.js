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
    if (!/^dsh-ustc-quota\.[A-Za-z0-9._-]+\.keys\.json$/.test(name)) continue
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
    return { ok: true, keys: parsed.keys, reason: 'ok' }
  } catch {
    return { ok: false, keys: [], reason: 'malformed' }
  }
}

/** True when a key file exists at all, regardless of whether it parses. */

export function writeKeys(keys) {
  const file = keysFilePath()
  const body = JSON.stringify({ version: 1, keys: Array.isArray(keys) ? keys : [] }, null, 2) + '\n'
  try {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = file + '.tmp-' + process.pid
    writeFileSync(tmp, body, 'utf8')
    renameSync(tmp, file)
    return { ok: true, file }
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
export function withKeyLock(task, options = {}) {
  const keyFile = keysFilePath()
  try { mkdirSync(dirname(keyFile), { recursive: true }) } catch { /* reported below */ }
  const file = keyFile + '.lock'
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 2000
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
        const raw = readFileSync(file, 'utf8')
        const holderPid = Number.parseInt(raw.split(':')[0], 10)
        // A live process owned by another user answers EPERM, which means "alive"; treating it as
        // dead would hand the lock to a second writer.
        const alive = Number.isFinite(holderPid) && holderPid > 0 && (() => {
          try { process.kill(holderPid, 0); return true } catch (error) { return error && error.code === 'EPERM' }
        })()
        const age = Date.now() - statSync(file).mtimeMs
        // Only a lock whose owner is gone may be reclaimed. A live writer is never scavenged: a
        // slow save must not be overlapped, even if it takes minutes.
        if (!alive && age > 15000) { try { unlinkSync(file) } catch { /* someone else won the race */ } }
      } catch { /* the lock vanished or is unreadable; retry */ }
      if (Date.now() - started > timeoutMs) return { ok: false, reason: 'lock-timeout', value: null }
      const until = Date.now() + 25
      while (Date.now() < until) { /* tiny spin; no timers in a lock helper */ }
    }
  }
  try {
    return { ok: true, reason: 'ok', value: task() }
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

export function writeOwnedProviders(ids) {
  try {
    // Atomic replace, and union with what is already on disk: two processes adding different
    // providers must not erase each other, and a torn write must not empty the set.
    const existing = readOwnedProviders()
    for (const value of ids) if (typeof value === 'string') existing.add(value)
    const list = [...existing].slice(0, 4096)
    const file = ownedProvidersPath()
    mkdirSync(dirname(file), { recursive: true })
    const tmp = file + '.tmp-' + process.pid
    writeFileSync(tmp, JSON.stringify(list), 'utf8')
    renameSync(tmp, file)
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: String(error && (error.message || error)).slice(0, 120) }
  }
}
