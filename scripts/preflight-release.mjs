// Build the release artifacts and verify the version story before anything is tagged.
// Every check accumulates and the process exits non-zero at the END: an earlier version
// returned before the package checks ran, so a missing file still reported success.
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const failures = []
const notes = []

function fail(message) { failures.push(message) }

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const version = pkg.version

// 1. version agreement ------------------------------------------------------------
const sourceFile = fs.readFileSync(path.join(root, process.argv[2] || 'index.js'), 'utf8')
const declared = (sourceFile.match(/(?:VERSION|PLUGIN_VERSION) = '([^']+)'/) || [])[1]
if (declared !== version) fail('version source says ' + declared + ', package.json says ' + version)

const client = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
const clientVersion = (client.match(/const (?:VERSION|CLIENT_VERSION) = '([^']+)'/) || [])[1]
if (clientVersion !== version) fail('client.js says ' + clientVersion + ', package.json says ' + version)

// 2. install instructions must not pin another release -----------------------------
// The tarball name itself is a pin, so pkg-<version>.tgz counts.
const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8')
const name = pkg.name
const pinPatterns = [
  new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '@v?([0-9]+\\.[0-9]+\\.[0-9]+)', 'g'),
  new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '#v?([0-9]+\\.[0-9]+\\.[0-9]+)', 'g'),
  new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '-([0-9]+\\.[0-9]+\\.[0-9]+)\\.tgz', 'g'),
]
for (const pattern of pinPatterns) {
  for (const match of readme.matchAll(pattern)) {
    if (match[1] !== version) fail('README pins ' + match[1] + ', package is ' + version)
  }
}

// 3. the runtime closure: whatever the code imports must be listed and must exist -----
// Deriving this from `files` would let a deletion pass silently, which is exactly how
// pool.js once disappeared from the check without any test noticing.
const entryPoint = fs.existsSync(path.join(root, 'index.js')) ? 'index.js' : null
const runtimeClosure = new Set()
if (entryPoint !== null) {
  const queue = [entryPoint]
  while (queue.length > 0) {
    const file = queue.shift()
    if (runtimeClosure.has(file)) continue
    runtimeClosure.add(file)
    const source = fs.readFileSync(path.join(root, file), 'utf8')
    for (const match of source.matchAll(/from '(\.\/[^']+)'/g)) {
      const rel = match[1].replace(/^\.\//, '')
      if (!runtimeClosure.has(rel)) queue.push(rel)
    }
  }
}
for (const file of runtimeClosure) {
  if (!fs.existsSync(path.join(root, file))) fail('runtime module ' + file + ' is missing on disk')
  if (!(Array.isArray(pkg.files) ? pkg.files : []).some((entry) => entry === file)) fail('runtime module ' + file + ' is not listed in package.json files')
}

// 4. the package must contain every shipped entry, and those files must exist -------
for (const entry of Array.isArray(pkg.files) ? pkg.files : []) {
  // A wildcard still has to match at least one real file.
  if (entry.includes('*')) {
    const prefix = entry.slice(0, entry.indexOf('*'))
    const base = path.join(root, prefix.endsWith('/') ? prefix.slice(0, -1) : prefix)
    const found = fs.existsSync(base) && fs.statSync(base).isDirectory()
      ? fs.readdirSync(base).some((name) => name.endsWith(entry.slice(entry.lastIndexOf('.') === -1 ? entry.length : entry.lastIndexOf('.'))))
      : false
    if (!found) fail('files lists ' + entry + ' but nothing matches on disk')
    continue
  }
  if (!fs.existsSync(path.join(root, entry))) fail('files lists ' + entry + ' but it is missing on disk')
}
for (const required of ['package.json', 'README.md', 'LICENSE', 'cordis.patch.yml']) {
  if (!fs.existsSync(path.join(root, required))) fail('missing ' + required)
}

// 4. the real package ---------------------------------------------------------------
let packed = null
try {
  const raw = execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: root, encoding: 'utf8', shell: true })
  packed = JSON.parse(raw.slice(raw.indexOf('[')))[0]
} catch (error) {
  fail('npm pack failed: ' + (error && error.message ? error.message : String(error)))
}
if (packed !== null) {
  const shipped = packed.files.map((file) => file.path)
  for (const required of ['package.json', 'README.md']) {
    if (!shipped.includes(required)) fail('package is missing ' + required)
  }
  for (const entry of Array.isArray(pkg.files) ? pkg.files : []) {
    if (entry.includes('*') || entry.endsWith('/')) continue
    if (!shipped.some((file) => file === entry)) fail('files lists ' + entry + ' but the package does not contain it')
  }
  // An explicit list of dev-only files: silence here is how the preflight itself shipped.
  for (const devOnly of ['test/', 'scripts/preflight-release.mjs', 'RELEASE.md', 'AUDIT.md', 'PILOT.md', 'STATUS.md']) {
    if (shipped.some((file) => file === devOnly || file.startsWith(devOnly))) fail('package ships dev-only ' + devOnly)
  }
  for (const entry of runtimeClosure) {
    if (!shipped.some((file) => file === entry)) fail('runtime module ' + entry + ' is not in the package')
  }
  notes.push('entries=' + packed.entryCount + ' unpackedBytes=' + packed.unpackedSize)
}

if (failures.length > 0) {
  console.error('preflight failed (' + failures.length + '):')
  for (const line of failures) console.error('  - ' + line)
  process.exit(1)
}

console.log(JSON.stringify({ version, files: packed === null ? [] : packed.files.map((file) => file.path), notes }, null, 2))