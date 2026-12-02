// One-shot retirement of the standalone pool plugin.
//
// Every historical session that still selects "ustc-lb" must be migrated before the row and
// the plugin disappear, otherwise its next turn fails; the caller migrates first, then calls
// this module to strip the remaining references.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const MANAGER_PACKAGE = 'dsh-ustc-provider-manager'
/** The patch entry id: profiles use the short form while package.json uses the scoped name. */
export const MANAGER_ENTRY_ID = 'ustc-provider-manager'

/** Where profiles live, honouring a relocated DSH home. */
export function defaultProfilesRoot() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== ''
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, 'profiles')
}

/** Write a file atomically: temp in the same directory, then rename over the target. */
function writeAtomic(path, text) {
  const tmp = path + '.tmp-' + process.pid
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, path)
}

function stamp() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) + '-' + pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds())
}

/** Remove the manager from a profile manifest, returning the new text (or null when absent). */
export function stripManifest(text) {
  const parsed = JSON.parse(text)
  const profile = parsed && parsed.dsh && parsed.dsh.profile ? parsed.dsh.profile : null
  if (profile === null) return null
  let changed = false
  if (Array.isArray(profile.bundles)) {
    const next = profile.bundles.filter((name) => name !== MANAGER_PACKAGE)
    if (next.length !== profile.bundles.length) { profile.bundles = next; changed = true }
  }
  if (profile.dependencies && typeof profile.dependencies === 'object' && profile.dependencies[MANAGER_PACKAGE] !== undefined) {
    const next = Object.assign({}, profile.dependencies)
    delete next[MANAGER_PACKAGE]
    profile.dependencies = next
    changed = true
  }
  // Real profiles declare the plugin in the top-level dependency map, not inside the profile
  // block; leaving it there lets a later install pull the retired package back.
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    const map = parsed[field]
    if (!map || typeof map !== 'object' || map[MANAGER_PACKAGE] === undefined) continue
    const next = Object.assign({}, map)
    delete next[MANAGER_PACKAGE]
    parsed[field] = next
    changed = true
  }
  return changed ? JSON.stringify(parsed, null, 2) + '\n' : null
}

/**
 * Remove the manager's entry (and its indented block) from a patch document.
 *
 * A YAML parser would be ideal, but the patch is a hand-edited list and the plugin ships no
 * parser; so this walks the document line by line, recognises an entry whose id or name names
 * the manager, and drops that entry's whole block (including blank lines and nested items).
 */
/** True when the text still has an entry (not a comment) naming the manager. */
function hasManagerEntry(text) {
  for (const line of String(text).split(/\r?\n/)) {
    if (/^\s*#/.test(line)) continue
    if (!/^\s*-\s+(?:id|name):/.test(line)) continue
    if (line.includes(MANAGER_ENTRY_ID)) return true
  }
  // A flow-style entry also counts: refusing to act is better than missing it.
  if (/^\s*-\s*\{[^}]*ustc-provider-manager/m.test(String(text))) return true
  return false
}

export function stripPatchEntry(text) {
  const lines = String(text).split(/\r?\n/)
  const indentOf = (line) => {
    const m = /^[ \t]*/.exec(line)
    return m === null ? 0 : m[0].length
  }
  const namesManager = (line) => {
    // Only a list entry ("- id: x" / "- name: x") identifies an entry; a nested `config: { id: … }`
    // field is data, and matching it truncated unrelated entries.
    const id = /^\s*-\s+(?:id|name):\s*['"]?([^'"\s#]+)['"]?/.exec(line)
    if (id === null) return false
    const value = id[1]
    return value === MANAGER_PACKAGE || value === MANAGER_ENTRY_ID || value.endsWith('/' + MANAGER_ENTRY_ID)
  }
  const out = []
  let removed = false
  let skipUntilIndent = null
  for (const line of lines) {
    const indent = indentOf(line)
    if (skipUntilIndent !== null) {
      // Keep dropping while the line is blank, or deeper than the entry that named the manager.
      if (line.trim() === '') continue
      if (indent > skipUntilIndent) continue
      skipUntilIndent = null
    }
    if (namesManager(line)) {
      removed = true
      // The entry's own block is everything indented deeper than this line. A sibling entry at
      // the same indent (the usual shape inside `- insert:`) must be kept.
      skipUntilIndent = indent
      continue
    }
    out.push(line)
  }
  if (!removed) return null
  const joined = out.join('\n')
  return joined.endsWith('\n') ? joined : joined + '\n'
}

/**
 * Find the profile that runs dsh-ustc-quota.
 *
 * This module lives at <profile>/node_modules/dsh-ustc-quota/retire.js, so the plugin's own
 * location identifies the running profile exactly. Scanning ~/.dsh/profiles can hit another
 * profile that merely lists the plugin, which is how the first attempt retired the wrong one.
 */
export function findProfile(root = defaultProfilesRoot()) {
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    const candidate = resolve(here, '..', '..')
    const manifest = join(candidate, 'package.json')
    if (existsSync(manifest)) {
      const parsed = JSON.parse(readFileSync(manifest, 'utf8'))
      const bundles = parsed && parsed.dsh && parsed.dsh.profile ? parsed.dsh.profile.bundles : null
      if (Array.isArray(bundles) && bundles.includes('dsh-ustc-quota')) return candidate
    }
  } catch { /* fall back to scanning */ }
  let names = []
  try { names = readdirSync(root) } catch { return null }
  const candidates = []
  for (const name of names) {
    const dir = join(root, name)
    try {
      const parsed = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      const bundles = parsed && parsed.dsh && parsed.dsh.profile ? parsed.dsh.profile.bundles : null
      if (!Array.isArray(bundles) || !bundles.includes('dsh-ustc-quota')) continue
      // The profile that actually has the plugin (and the old pool) installed is the live one.
      const score = (existsSync(join(dir, 'node_modules', 'dsh-ustc-quota')) ? 2 : 0)
        + (existsSync(join(dir, 'node_modules', MANAGER_PACKAGE)) ? 1 : 0)
      candidates.push({ dir, score })
    } catch { /* not a profile */ }
  }
  if (candidates.length === 0) return null
  candidates.sort((a, b) => b.score - a.score)
  return candidates[0].dir
}

export function retireManager(profileDir) {
  const result = { profile: profileDir, manifest: false, patch: false, nodeModules: false, backups: [], errors: [], changed: false }
  if (typeof profileDir !== 'string' || !existsSync(profileDir)) return result
  const backupDir = join(profileDir, 'backups', 'retire-manager-' + stamp())
  // A backups path that is a file must surface as an error, not as an uncaught throw.
  try { mkdirSync(backupDir, { recursive: true }) } catch (error) {
    result.errors.push('backups:' + String(error && (error.message || error)).slice(0, 120))
    return result
  }
  const manifestPath = join(profileDir, 'package.json')
  const patchPath = join(profileDir, 'cordis.patch.yml')

  // The patch is cleaned first: removing the package while the patch still names it leaves the
  // profile pointing at a directory that no longer exists.
  let patchText = null
  try {
    patchText = readFileSync(patchPath, 'utf8')
    const next = stripPatchEntry(patchText)
    if (next === null) {
      // "Not found" is only success when the text really has no entry for the manager: a shape
      // this stripper cannot parse must not be reported as nothing to do.
      // Only an entry-shaped line counts: a comment or a block scalar that merely mentions the
      // name must not block retirement.
      if (hasManagerEntry(patchText)) throw new Error('unsupported-patch-shape')
    } else {
      const backup = join(backupDir, 'cordis.patch.yml')
      writeFileSync(backup, patchText, 'utf8')
      result.backups.push(backup)
      if (hasManagerEntry(next)) throw new Error('patch still references the manager')
      writeAtomic(patchPath, next)
      if (readFileSync(patchPath, 'utf8') !== next) {
        writeAtomic(patchPath, patchText)
        throw new Error('patch write did not round-trip')
      }
      result.patch = true
    }
  } catch (error) {
    // A profile with no patch file simply has nothing to clean.
    if (!(error && error.code === 'ENOENT')) {
      result.errors.push('patch:' + String(error && (error.message || error)).slice(0, 120))
    }
  }
  // A patch failure must abort before the package is moved: that combination leaves a manifest
  // and a patch that disagree, which is the one state the next start cannot recover from.
  if (result.errors.length > 0) return result

  let manifestText = null
  try {
    manifestText = readFileSync(manifestPath, 'utf8')
    const next = stripManifest(manifestText)
    if (next !== null) {
      const backup = join(backupDir, 'package.json')
      writeFileSync(backup, manifestText, 'utf8')
      result.backups.push(backup)
      writeAtomic(manifestPath, next)
      JSON.parse(readFileSync(manifestPath, 'utf8'))
      result.manifest = true
    }
  } catch (error) {
    // Roll the manifest back: a half-written profile cannot start.
    if (manifestText !== null) {
      try { writeAtomic(manifestPath, manifestText) } catch { /* best effort */ }
    }
    result.errors.push('manifest:' + String(error && (error.message || error)).slice(0, 120))
    return result
  }

  try {
    const dir = join(profileDir, 'node_modules', MANAGER_PACKAGE)
    if (existsSync(dir) && statSync(dir).isDirectory()) {
      renameSync(dir, join(backupDir, 'dsh-ustc-provider-manager'))
      result.nodeModules = true
    }
  } catch (error) {
    result.errors.push('node_modules:' + String(error && (error.message || error)).slice(0, 120))
    // Put the declaration back so the package it points at still matches the manifest.
    if (manifestText !== null && result.manifest === true) {
      try { writeAtomic(manifestPath, manifestText) } catch { /* best effort */ }
      result.manifest = false
    }
  }
  // Any failure after the patch was rewritten must put it back too: a half-retired profile
  // (patch clean, manifest still declaring the package) is the state the next start cannot fix.
  if (result.errors.length > 0 && result.patch === true && typeof patchText === 'string') {
    try {
      writeAtomic(patchPath, patchText)
      result.patch = false
    } catch { result.errors.push('patch-rollback:failed') }
  }
  result.changed = result.manifest || result.patch || result.nodeModules
  return result
}

/** Resolve an explicitly named profile directory, refusing anything that escapes profiles/. */
export function profileDirFor(name, root = defaultProfilesRoot()) {
  if (typeof name !== 'string' || name === '' || /[\\/]|\.\./.test(name)) return null
  const dir = join(root, name)
  if (!existsSync(join(dir, 'package.json'))) return null
  return dir
}
