// Durable key list for the pool.
//
// The plugin's own config row proved transient: writes landed in a composed layer that a
// restart discarded, which silently emptied the pool. A small JSON file next to the host's
// home is boring and survives restarts.

import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export function keysFilePath() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== ''
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  // One file per DSH_HOME. Scoping the name by profile looked tidy but orphaned every existing
  // installation on upgrade, which loses real keys; sharing is the safer failure.
  return join(home, 'dsh-ustc-quota.keys.json')
}

/**
 * Merge `dsh-ustc-quota.*.keys.json` siblings into the canonical file.
 *
 * Returns null when there is nothing to adopt. The old files are left in place: deleting user
 * data during a migration is the one mistake that cannot be undone.
 */
function adoptLegacyFiles(globalFile) {
  const marker = globalFile + '.adopted'
  let names = []
  try { names = readdirSync(dirname(globalFile)) } catch { return { ok: false, keys: [], reason: 'adopt-unreadable' } }
  const merged = []
  const seen = new Set()
  const sources = []
  for (const name of names) {
    // Only the exact shape the released build used: a profile name, not "backup" or "old".
    if (!/^dsh-ustc-quota\.[A-Za-z0-9._-]+\.keys\.json$/.test(name)) continue
    if (name === 'dsh-ustc-quota.keys.json') continue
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
    } catch { /* skip an unreadable sibling */ }
  }
  if (sources.length === 0) {
    try { writeFileSync(marker, 'none', 'utf8') } catch { /* marker is advisory */ }
    return null
  }
  // Never create an authoritative empty file: that would hide the configured seeds forever.
  // Only adopt into a missing or empty canonical file. A non-empty one is the user's current
  // truth: merging siblings into it resurrects keys they deleted, and a deleted imported key can
  // still resolve its credential, so it would start spending quota again.
  let existing = null
  let malformed = false
  try {
    const raw = readFileSync(globalFile, 'utf8')
    try { existing = JSON.parse(raw) } catch { malformed = true }
  } catch (error) {
    // ENOENT is "nothing to merge into"; anything else is a real read problem.
    malformed = !(error && error.code === 'ENOENT')
  }
  if (malformed === true) return { ok: false, keys: [], reason: 'adopt-canonical-malformed' }
  const existingKeys = existing && Array.isArray(existing.keys) ? existing.keys : []
  if (existingKeys.length > 0) {
    try { writeFileSync(marker, 'skipped:' + sources.join(','), 'utf8') } catch { /* advisory */ }
    return null
  }
  // Canonical (even empty) wins on an id clash; the legacy file only contributes new ids.
  for (const key of merged) {
    const id = key && typeof key.id === 'string' ? key.id : ''
    if (id !== '') seen.add(id)
  }
  if (merged.length === 0) {
    try { writeFileSync(marker, 'empty', 'utf8') } catch { /* advisory */ }
    return null
  }
  const written = writeKeys(merged)
  if (written.ok !== true) return { ok: false, keys: [], reason: 'adopt-failed:' + written.reason }
  try { writeFileSync(marker, sources.join(','), 'utf8') } catch { /* advisory */ }
  return { ok: true, keys: merged, reason: 'adopted', adoptedFrom: sources }
}

/**
 * Read the stored key list.
 *
 * "No file yet" and "the file is broken" must not look the same: treating a parse or permission
 * failure as an empty pool silently rewrites it with nothing on the next save. Returns
 * `{ ok, keys, reason }`; only ENOENT is an ordinary empty list.
 */
export function readKeys() {
  const file = keysFilePath()
  let raw
  // A released build named the file per profile, so an installation that ran it may hold keys in
  // a sibling even when the canonical file already exists. Merge those once, then leave a marker.
  const adoptedNow = adoptLegacyFiles(file)
  if (adoptedNow !== null && adoptedNow.ok === true) return adoptedNow
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    const code = error && error.code ? error.code : ''
    if (code === 'ENOENT') return { ok: true, keys: [], reason: 'absent' }
    return { ok: false, keys: [], reason: 'unreadable:' + code }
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
  const started = Date.now()
  let handle = null
  for (;;) {
    try {
      handle = openSync(file, 'wx')
      try { writeSync(handle, String(process.pid)) } catch { /* informational only */ }
      break
    } catch (error) {
      const code = error && error.code ? error.code : ''
      if (code !== 'EEXIST') return { ok: false, reason: 'lock-unavailable:' + code, value: null }
      // A crashed writer leaves the lock behind; treat a stale one as reclaimable.
      try {
        // Only reclaim a lock whose owner is gone; a live writer may hold it longer than 15 s.
        const holder = Number.parseInt(readFileSync(file, 'utf8'), 10)
        // A live process owned by another user answers EPERM, which means "alive"; treating it as
        // dead would hand the lock to a second writer.
        const alive = Number.isFinite(holder) && holder > 0 && (() => {
          try { process.kill(holder, 0); return true } catch (error) { return error && error.code === 'EPERM' }
        })()
        const aged = Date.now() - statSync(file).mtimeMs > 15000
        // A reused PID can pin the lock forever, so an aged lock is reclaimable either way.
        if ((!alive && aged) || Date.now() - statSync(file).mtimeMs > 120000) { try { unlinkSync(file) } catch { /* ignore */ } }
      } catch { /* ignore */ }
      if (Date.now() - started > timeoutMs) return { ok: false, reason: 'lock-timeout', value: null }
      const until = Date.now() + 25
      while (Date.now() < until) { /* tiny spin; no timers in a lock helper */ }
    }
  }
  try {
    return { ok: true, reason: 'ok', value: task() }
  } finally {
    try { closeSync(handle) } catch { /* ignore */ }
    try { unlinkSync(file) } catch { /* ignore */ }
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
    const list = [...ids].filter((value) => typeof value === 'string').slice(0, 512)
    writeFileSync(ownedProvidersPath(), JSON.stringify(list), 'utf8')
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: String(error && (error.message || error)).slice(0, 120) }
  }
}
