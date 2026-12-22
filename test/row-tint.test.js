import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/**
 * RowKeyTint is a client component that recolours the host's relative-time span.
 * The host reuses that same span for compact status labels ("待回答"/"待审批"/"计划待审");
 * a session that ran on a non-USTC provider and comes back was a single provider flip, so the
 * old one-shot pass found no timestamp label at that instant and never retried. These tests
 * exercise the real component against a tiny hook runtime + DOM stub.
 */

function makeStyle() {
  const map = new Map()
  return {
    getPropertyValue: (name) => map.get(name)?.value || '',
    getPropertyPriority: (name) => map.get(name)?.priority || '',
    setProperty: (name, value, priority = '') => { map.set(name, { value: String(value), priority }) },
    removeProperty: (name) => { map.delete(name) },
  }
}

function makeSpan(text = '') {
  const attrs = new Map()
  return {
    textContent: text,
    childElementCount: 0,
    style: makeStyle(),
    hasAttribute: (name) => attrs.has(name),
    getAttribute: (name) => (attrs.has(name) ? attrs.get(name) : null),
    setAttribute: (name, value) => { attrs.set(name, String(value)) },
    removeAttribute: (name) => { attrs.delete(name) },
  }
}

const sameDeps = (left, right) => Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((v, i) => Object.is(v, right[i]))

function loadRowTint(t, { sessions }) {
  const intervals = []
  let apiSessions = sessions
  const hookData = []
  let cursor = 0
  let queued = false
  let unmounted = false
  let currentProps = null
  const marker = makeSpan('')
  const timeSpan = makeSpan('1小时')
  const titleSpan = makeSpan('Hermes Butler-agent-0008')
  const hiddenLabel = makeSpan('进行中')
  const row = {
    querySelectorAll: (selector) => (selector === 'span' ? [hiddenLabel, titleSpan, timeSpan, marker] : []),
  }
  marker.closest = (selector) => (selector === '[data-row-key]' ? row : null)

  const React = {
    createElement: (type, props) => ({ type, props: props || {} }),
    useRef(initial) {
      const i = cursor++
      if (!(i in hookData)) hookData[i] = { current: initial }
      return hookData[i]
    },
    useState(initial) {
      const i = cursor++
      if (!(i in hookData)) hookData[i] = typeof initial === 'function' ? initial() : initial
      const set = (value) => {
        const next = typeof value === 'function' ? value(hookData[i]) : value
        if (Object.is(next, hookData[i])) return
        hookData[i] = next
        requestRender()
      }
      return [hookData[i], set]
    },
    useCallback(fn, deps) {
      const i = cursor++
      const prev = hookData[i]
      if (prev && prev.type === 'callback' && sameDeps(prev.deps, deps)) return prev.fn
      hookData[i] = { type: 'callback', fn, deps }
      return fn
    },
    useLayoutEffect(fn, deps) { registerEffect('layout', fn, deps) },
    useEffect(fn, deps) { registerEffect('effect', fn, deps) },
    useMemo: (fn) => fn(),
  }

  let layoutQueue = []
  let passiveQueue = []

  function registerEffect(type, fn, deps) {
    const i = cursor++
    const prev = hookData[i]
    const hasDeps = Array.isArray(deps)
    const rec = prev && prev.type === type ? prev : { type, cleanup: null, deps: undefined }
    hookData[i] = rec
    const changed = !prev || prev.type !== type || !hasDeps || !Array.isArray(prev.deps) || !sameDeps(prev.deps, deps)
    if (changed) (type === 'layout' ? layoutQueue : passiveQueue).push({ rec, fn, hasDeps, deps })
  }

  function runEffect({ rec, fn, hasDeps, deps }) {
    if (typeof rec.cleanup === 'function') rec.cleanup()
    rec.cleanup = null
    rec.deps = hasDeps ? deps : undefined
    const cleanup = fn()
    if (typeof cleanup === 'function') rec.cleanup = cleanup
  }

  function commit() {
    if (unmounted) return
    cursor = 0
    layoutQueue = []
    passiveQueue = []
    const tree = RowKeyTint(currentProps)
    if (tree.props.ref) tree.props.ref.current = marker
    marker.setAttribute('data-ustc-row-tint', tree.props['data-ustc-row-tint'])
    for (const item of layoutQueue) runEffect(item)
    for (const item of passiveQueue) runEffect(item)
  }

  function requestRender() {
    if (queued || unmounted) return
    queued = true
    queueMicrotask(() => { queued = false; commit() })
  }

  const slots = []
  const window = {
    __ModuleLoader__: {
      load: (definition) => {
        const module = definition.factory(() => React)
        if (module && typeof module.apply === 'function') {
          module.apply({
            effect: (fn) => {
              try { const cleanup = fn(); if (typeof cleanup === 'function') t.after(cleanup) } catch { /* host services not under test */ }
            },
            on: () => {},
            get: () => undefined,
            slots: {
              inject: (_name, register) => { const out = register(); if (out !== undefined && out !== null) slots.push(out) },
              register: (spec, component) => { slots.push({ spec, component }); return spec },
            },
            locale: { register: () => {}, bind: () => (key) => key },
            fiber: { entry: {} },
            logger: { warn: () => {} },
          })
        }
      },
    },
    localStorage: { getItem: () => null, setItem: () => {} },
    sessionStorage: { getItem: () => null, setItem: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    navigator: { clipboard: { writeText: async () => {} } },
    document: { baseURI: 'http://127.0.0.1:1/', documentElement: {}, body: {}, addEventListener: () => {}, removeEventListener: () => {} },
  }
  const fakeFetch = async () => ({ ok: true, status: 200, json: async () => JSON.parse(JSON.stringify({ ok: true, sessions: apiSessions })) })
  const fakeSetInterval = (fn, ms) => { intervals.push({ fn, ms, cleared: false }); return intervals.length }
  const fakeClearInterval = (id) => { if (intervals[id - 1]) intervals[id - 1].cleared = true }
  const factory = new Function('window', 'document', 'localStorage', 'sessionStorage', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'fetch', 'requestAnimationFrame', source)
  factory(window, window.document, window.localStorage, window.sessionStorage, fakeSetInterval, fakeClearInterval, () => 0, () => {}, fakeFetch, (fn) => fn())
  const slot = slots.find((s) => s && s.spec && s.spec.id === 'ustc-key-tint')
  assert.ok(slot && typeof slot.component === 'function', 'RowKeyTint must be registered')
  const RowKeyTint = slot.component

  const flush = async () => { for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve)) }
  const mount = async () => { currentProps = { sessionId: 's1' }; layoutQueue = []; passiveQueue = []; commit(); await flush() }
  const setHostText = (text) => { timeSpan.textContent = text }
  const poll = async () => {
    const timer = intervals.find((entry) => entry.ms === 15000 && !entry.cleared)
    assert.ok(timer, 'session-key poll timer must be running')
    timer.fn()
    await flush()
  }
  const hostRerender = async () => { commit(); await flush() }
  const setApiSessions = (next) => { apiSessions = next }
  const unmount = () => {
    unmounted = true
    for (const rec of hookData) {
      if (rec && typeof rec.cleanup === 'function') { rec.cleanup(); rec.cleanup = null }
    }
  }
  t.after(() => { unmounted = true })

  return { mount, poll, hostRerender, setHostText, setApiSessions, unmount, marker, timeSpan }
}

function expectedLjaColor() {
  const m = /const KEY_HUES = \[([^\]]+)\]/.exec(source)
  assert.ok(m, 'KEY_HUES palette found')
  const hues = m[1].split(',').map((x) => Number(x.trim()))
  let v = 0
  for (let i = 0; i < 'ustc-lja'.length; i += 1) v = (Math.imul(v, 9) + 'ustc-lja'.charCodeAt(i)) >>> 0
  return 'hsl(' + hues[v % hues.length] + ' 68% 43%)'
}

test('RowKeyTint: returning from a non-USTC provider while the row shows a status label still tints the timestamp when it returns', async (t) => {
  const lja = expectedLjaColor()
  const h = loadRowTint(t, { sessions: [{ id: 's1', selection: { provider: 'ustc-lja' } }] })
  // At mount the host is showing a pending-interaction label in place of the relative time.
  h.setHostText('待回答')
  await h.mount()
  assert.equal(h.marker.getAttribute('data-ustc-row-tint'), 'ustc-lja', 'provider state is known')
  assert.equal(h.timeSpan.style.getPropertyValue('color'), '', 'a status word is not painted as a timestamp')
  assert.equal(h.timeSpan.getAttribute('data-ustc-key-color'), null)

  // The pending question is answered: the host puts the relative time back, with NO key change.
  h.setHostText('1小时')
  await h.poll()
  assert.equal(h.timeSpan.style.getPropertyValue('color'), lja, 'the next poll must repaint the timestamp')
  assert.equal(h.timeSpan.style.getPropertyPriority('color'), 'important')
  assert.equal(h.timeSpan.getAttribute('data-ustc-key-color'), 'lja')
})

test('RowKeyTint: switch to non-USTC and back restores the tint; status labels drop and regain it correctly', async (t) => {
  const lja = expectedLjaColor()
  const h = loadRowTint(t, { sessions: [{ id: 's1', selection: { provider: 'ustc-lja' } }] })
  await h.mount()
  assert.equal(h.timeSpan.style.getPropertyValue('color'), lja, 'initially tinted on ustc-lja')

  // Switch to a non-USTC provider and run there.
  h.setApiSessions([{ id: 's1', selection: { provider: 'deepseek-account' } }])
  await h.poll()
  assert.equal(h.timeSpan.style.getPropertyValue('color'), '', 'non-USTC provider removes the tint')
  assert.equal(h.timeSpan.getAttribute('data-ustc-key-color'), null)

  // Switch back to a USTC key while the row shows the relative time.
  h.setApiSessions([{ id: 's1', selection: { provider: 'ustc-lja' } }])
  await h.poll()
  assert.equal(h.timeSpan.style.getPropertyValue('color'), lja, 'returning to USTC restores the tint')

  // Host re-renders the row with a pending label, then back to the timestamp without a poll.
  h.setHostText('待审批')
  await h.hostRerender()
  assert.equal(h.timeSpan.style.getPropertyValue('color'), '', 'status label is not timestamp-tinted')
  h.setHostText('刚刚')
  await h.hostRerender()
  assert.equal(h.timeSpan.style.getPropertyValue('color'), lja, 'a plain row re-render repaints the returned timestamp')
})

test('RowKeyTint: unmount restores the original timestamp colour', async (t) => {
  const lja = expectedLjaColor()
  const h = loadRowTint(t, { sessions: [{ id: 's1', selection: { provider: 'ustc-lja' } }] })
  await h.mount()
  assert.equal(h.timeSpan.style.getPropertyValue('color'), lja)
  h.unmount()
  assert.equal(h.timeSpan.style.getPropertyValue('color'), '', 'inline colour removed on unmount')
  assert.equal(h.timeSpan.getAttribute('data-ustc-key-color'), null)
})
