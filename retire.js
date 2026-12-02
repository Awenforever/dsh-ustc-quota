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

/** Remove the manager's entry (and its indented block) from a patch document. */
export function stripPatchEntry(text) {
  const pattern = /^- id: ustc-provider-manager\r?\n(?:[ \t]+.*\r?\n)*/m
  return pattern.test(text) ? text.replace(pattern, '') : null
}

/**
 * Find the profile that runs dsh-ustc-quota.
 *
 * This module lives at <profile>/node_modules/dsh-ustc-quota/retire.js, so the plugin's own
 * location identifies the running profile exactly. Scanning ~/.dsh/profiles can hit another
 * profile that merely lists the plugin, which is how the first attempt retired the wrong one.
 */
export function findProfile(root = join(homedir(), '.dsh', 'profiles')) {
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
  const result = { profile: profileDir, manifest: false, patch: false, nodeModules: false, backups: [] }
  if (typeof profileDir !== 'string' || !existsSync(profileDir)) return result
  const backupDir = join(profileDir, 'backups', 'retire-manager-' + stamp())
  mkdirSync(backupDir, { recursive: true })
  const manifestPath = join(profileDir, 'package.json')
  const patchPath = join(profileDir, 'cordis.patch.yml')
  try {
    const text = readFileSync(manifestPath, 'utf8')
    const next = stripManifest(text)
    if (next !== null) {
      const backup = join(backupDir, 'package.json')
      writeFileSync(backup, text, 'utf8')
      result.backups.push(backup)
      writeFileSync(manifestPath, next, 'utf8')
      result.manifest = true
    }
  } catch { /* leave the manifest alone on any error */ }
  try {
    const text = readFileSync(patchPath, 'utf8')
    const next = stripPatchEntry(text)
    if (next !== null) {
      const backup = join(backupDir, 'cordis.patch.yml')
      writeFileSync(backup, text, 'utf8')
      result.backups.push(backup)
      writeFileSync(patchPath, next, 'utf8')
      result.patch = true
    }
  } catch { /* leave the patch alone on any error */ }
  try {
    const dir = join(profileDir, 'node_modules', MANAGER_PACKAGE)
    if (existsSync(dir) && statSync(dir).isDirectory()) {
      renameSync(dir, join(backupDir, 'dsh-ustc-provider-manager'))
      result.nodeModules = true
    }
  } catch { /* keep the copy if it cannot be moved */ }
  return result
}

/** Resolve an explicitly named profile directory, refusing anything that escapes profiles/. */
export function profileDirFor(name, root = join(homedir(), '.dsh', 'profiles')) {
  if (typeof name !== 'string' || name === '' || /[\\/]|\.\./.test(name)) return null
  const dir = join(root, name)
  if (!existsSync(join(dir, 'package.json'))) return null
  return dir
}
