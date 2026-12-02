// Durable key list for the pool.
//
// The plugin's own config row proved transient: writes landed in a composed layer that a
// restart discarded, which silently emptied the pool. A small JSON file next to the host's
// home is boring and survives restarts.

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Name of the profile this plugin instance runs under, derived from its own install path
 * (<profile>/node_modules/<plugin>/index.js). Empty when that cannot be determined, which keeps
 * the historical single-file behaviour.
 */
const PROFILE_SCOPE = (() => {
  const explicit = typeof process.env.DSH_PROFILE === 'string' ? process.env.DSH_PROFILE.trim() : ''
  if (explicit !== '') return explicit.replace(/[^A-Za-z0-9._-]+/g, '-')
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    const profile = basename(join(here, '..', '..'))
    return profile === '' || profile === 'node_modules' ? '' : profile.replace(/[^A-Za-z0-9._-]+/g, '-')
  } catch { return '' }
})()

/**
 * Profile identifier for the key file.
 *
 * The credentials store is global to DSH_HOME, but the provider rows this plugin writes are
 * local to a profile. Sharing one key list between profiles lets one of them delete a
 * credential the other still uses, so the list is namespaced by profile.
 */


export function keysFilePath() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== ''
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  const scope = PROFILE_SCOPE
  return join(home, scope === '' ? 'dsh-ustc-quota.keys.json' : 'dsh-ustc-quota.' + scope + '.keys.json')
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
