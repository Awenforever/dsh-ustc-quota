// Durable key list for the pool.
//
// The plugin's own config row proved transient: writes landed in a composed layer that a
// restart discarded, which silently emptied the pool. A small JSON file next to the host's
// home is boring and survives restarts.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export function keysFilePath() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== ''
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, 'dsh-ustc-quota.keys.json')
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
export function keysFileExists() {
  return existsSync(keysFilePath())
}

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
