import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

// A module-level function that reads a variable declared inside a closure throws a
// ReferenceError only when that path happens to run. Three such bugs shipped
// (poolKeySource, monoNow, settings) and each surfaced in production.
//
// Rather than analysing the whole language, this pins the exact shape: names declared at
// the top of a plugin's setup function (apply / createReader) must never be referenced by
// a module-level function. A whole-language free-variable check floods on object keys and
// regex literals; this narrowed check has no false positives and catches the real bug.
const ROOT = path.resolve(path.dirname(path.dirname(fileURLToPath(import.meta.url))), '..', 'ustc-quota-plugin')

const SETUP_FUNCTIONS = ['apply', 'createReader']

/** Body of `name(args) { ... }` using brace matching; null when not found. */
function bodyOf(code, name) {
  const re = new RegExp('^(?:export\\s+)?(?:async\\s+)?function\\s+' + name + '\\s*\\([^)]*\\)\\s*\\{', 'm')
  const m = re.exec(code)
  if (m === null) return null
  const start = m.index + m[0].length
  let depth = 1
  let i = start
  while (i < code.length && depth > 0) {
    if (code[i] === '{') depth += 1
    else if (code[i] === '}') depth -= 1
    i += 1
  }
  return code.slice(start, i - 1)
}

/** Names declared directly at the top of a setup body (two-space indentation). */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/gm, '$1')
}

function closureNames(body) {
  const names = new Set()
  for (const line of body.split('\n')) {
    const m = /^ {2}(?:const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(line)
    if (m !== null) names.add(m[1])
    const f = /^ {2}(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/.exec(line)
    if (f !== null) names.add(f[1])
  }
  return names
}

/** Every function declared at brace depth 0 (真 module level): name -> body. */
function moduleFunctions(code) {
  const found = new Map()
  const re = /(?:export\s+)?(?:async\s+)?function\s+(\w+)\s*\(/g
  for (let m = re.exec(code); m !== null; m = re.exec(code)) {
    // Depth = number of unclosed braces before this declaration.
    let depth = 0
    for (let i = 0; i < m.index; i++) {
      const ch = code[i]
      if (ch === '{') depth += 1
      else if (ch === '}') depth -= 1
    }
    if (depth !== 0) continue
    const body = bodyOf(code.slice(m.index), m[1])
    if (body !== null) found.set(m[1], body)
  }
  return found
}

for (const rel of ['index.js', 'quota.js', 'update.js']) {
  test('setup-closure names never leak into module-level functions: ' + rel, () => {
    const code = fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n')
    const inner = new Set()
    for (const name of SETUP_FUNCTIONS) {
      const body = bodyOf(code, name)
      if (body === null) continue
      for (const declared of closureNames(body)) inner.add(declared)
    }
    if (inner.size === 0) return
    const offenders = []
    for (const [fn, body] of moduleFunctions(code)) {
      if (SETUP_FUNCTIONS.includes(fn)) continue
      // A name the function declares itself is its own local, not the closure's.
      const own = new Set()
      // Parameters count as the function's own names too.
      const params = /^(?:export\s+)?(?:async\s+)?function\s+\w+\s*\(([^)]*)\)/.exec(code.slice(code.indexOf('function ' + fn)))
      for (const part of (params === null ? '' : params[1]).split(',')) {
        const name = part.trim().split(/[\s=:]/)[0]
        if (name !== '') own.add(name)
      }
      for (const m of body.matchAll(/(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/g)) own.add(m[1])
      for (const m of body.matchAll(/catch\s*\(\s*([A-Za-z_$][\w$]*)/g)) own.add(m[1])
      const scan = stripComments(body)
      for (const name of inner) {
        if (own.has(name)) continue
        if (new RegExp('(?<![.\\w$])' + name + '(?![\\w$])').test(scan)) offenders.push(fn + ' -> ' + name)
      }
    }
    assert.deepEqual(offenders, [], 'these module-level functions read a setup-closure name: ' + offenders.join(', '))
  })
}
