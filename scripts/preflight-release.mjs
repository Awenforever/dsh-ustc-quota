// Build the release artifacts and verify the version story before anything is tagged.
// Run from the plugin repo root: node scripts/preflight-release.mjs
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const version = pkg.version
const failures = []

const versionJs = fs.readFileSync(path.join(root, 'index.js'), 'utf8')
const declared = (versionJs.match(/PLUGIN_VERSION = '([^']+)'/) || [])[1]
if (declared !== version) failures.push('version.js says ' + declared + ', package.json says ' + version)

const client = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
const clientVersion = (client.match(/const CLIENT_VERSION = '([^']+)'/) || [])[1]
if (clientVersion !== version) failures.push('client.js says ' + clientVersion + ', package.json says ' + version)

// A README that pins an install version to something other than this package sends users
// to a build that may lack the fixes in this one.
const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8')
const pins = [...readme.matchAll(/(?:dsh-ustc-quota|github:[^\s]*dsh-ustc-quota)[@#]v?([0-9]+\.[0-9]+\.[0-9]+)/g)].map((m) => m[1])
for (const pin of pins) if (pin !== version) failures.push('README pins ' + pin + ', package is ' + version)

if (failures.length > 0) {
  console.error('preflight failed:')
  for (const line of failures) console.error('  - ' + line)
  process.exit(1)
}

const pack = execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: root, encoding: 'utf8', shell: true })
const info = JSON.parse(pack)[0]
const names = info.files.map((file) => file.path)
for (const required of ['index.js', 'quota.js', 'update.js', 'client.js', 'package.json', 'cordis.patch.yml', 'README.md']) {
  if (!names.includes(required)) failures.push('package is missing ' + required)
}
if (names.some((name) => name.startsWith('test/'))) failures.push('package ships test files')

console.log(JSON.stringify({ version, entryCount: info.entryCount, files: names }, null, 2))