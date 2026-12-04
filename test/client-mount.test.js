import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/**
 * Load the client bundle against a fake host and render its card.
 *
 * 2.2.0 shipped a card that threw ReferenceError on every render: deleting the old picker left
 * identifiers behind, and a source-grep test cannot see that. This one calls the component.
 */
let renderDepth = 0

function loadClient(t) {
  const slots = []
  const React = {
    // Eagerly invoke function components: a real renderer does that, and this fake has to as
    // well or a component body never runs and a missing identifier goes unnoticed. A depth cap
    // keeps a self-rendering component from looping.
    createElement: (type, props, ...children) => {
      if (typeof type === 'function' && renderDepth < 12) {
        renderDepth += 1
        try { return type(props || {}) } finally { renderDepth -= 1 }
      }
      return { type, props: props || {}, children }
    },
    Fragment: 'Fragment',
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: (fn) => {
      try {
        const cleanup = fn()
        if (typeof cleanup === 'function') t.after(cleanup)
      } catch { /* effects may need a real host; the render path is what matters here */ }
    },
    useRef: (initial) => ({ current: initial }),
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    useLayoutEffect: (fn) => {
      try {
        const cleanup = fn()
        if (typeof cleanup === 'function') t.after(cleanup)
      } catch { /* layout effects need a real DOM */ }
    },
    useReducer: (reducer, initial) => [initial, () => {}],
    useContext: () => ({}),
    useId: () => 'test-id',
  }
  const window = {
    __ModuleLoader__: {
      load: (definition) => {
        const module = definition.factory(() => React)
        if (module && typeof module.apply === 'function') {
          module.apply({
            effect: (fn) => {
              const cleanup = fn()
              if (typeof cleanup === 'function') t.after(cleanup)
            },
            on: () => {},
            get: () => undefined,
            slots: {
              inject: (_name, register) => {
                const out = register()
                if (out !== undefined && out !== null) slots.push(out)
              },
              register: (spec, component) => {
                slots.push({ spec, component })
                return spec
              },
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
    document: { documentElement: {}, body: {}, addEventListener: () => {}, removeEventListener: () => {} },
  }
  const fakeFetch = async () => ({ ok: false, status: 503, json: async () => ({ ok: false }) })
  const factory = new Function('window', 'document', 'localStorage', 'sessionStorage', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'fetch', 'requestAnimationFrame', source)
  factory(window, window.document, window.localStorage, window.sessionStorage, () => 0, () => {}, () => 0, () => {}, fakeFetch, (fn) => fn())
  return { slots }
}

test('every registered client component renders without a ReferenceError', (t) => {
  const { slots } = loadClient(t)
  const components = slots.filter((slot) => slot && typeof slot.component === 'function')
  assert.ok(components.length > 0, 'the client must register at least one component')
  // Render each one: a deleted-but-still-referenced identifier only shows up when the code runs.
  for (const slot of components) {
    const tree = slot.component({
      t: (key) => key,
      placement: 'left',
      visible: true,
      wide: true,
      style: {},
      sessionId: 'session-1',
      width: 320,
      height: 200,
      dockProps: {},
    })
    assert.ok(tree !== undefined, 'component ' + String(slot.spec && slot.spec.id) + ' must render')
  }
})

test('the client never selects a model', () => {
  // session.selectModel persists the selection as the global default model.
  assert.equal(/selectModel\s*\(/.test(source), false)
  assert.equal(/PoolAutoSelect/.test(source), false)
})

test('the card never renders a raw i18n key in either language', () => {
  // quotaUnknown was added to the zh dictionary only, so English cards showed the literal key.
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  for (const key of ['quotaUnknown', 'limited', 'staleData']) {
    const hits = source.match(new RegExp('\\b' + key + ':\\s*\'', 'g'))
    assert.ok(hits !== null && hits.length >= 2, key + ' must exist in both dictionaries, found ' + (hits === null ? 0 : hits.length))
  }
})

test('the card mounts the block control and the hover stylesheet', async () => {
  // 3.6.0 shipped a hover button that never rendered: the ring-passing call site did not match,
  // so the state stayed undefined. The control is now always in the markup and CSS reveals it.
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.equal(source.includes("className: 'ustc-key-toggle'"), true, 'the toggle button must be rendered unconditionally')
  assert.equal(source.includes('.ustc-key-row:hover .ustc-key-toggle'), true, 'hover must reveal it through CSS')
  assert.equal(source.includes('hoveredKey'), false, 'no React hover state to thread through call sites')
  // Every row's button must land on one column: absolute inside the key cell, not in the
  // centred flex flow (where its x depended on the label width).
  assert.equal(/keyToggle:\s*\{[^}]*position:\s*'absolute'/.test(source), true, 'the toggle must be absolutely positioned')
  assert.equal(/key:\s*\{[^}]*position:\s*'relative'/.test(source), true, 'the key cell must be its containing block')
  // A click must paint before the request, not after a full snapshot.
  assert.equal(source.includes('paint(enableNext)'), true, 'the toggle must paint optimistically')
  // A blocked key must not jump to the bottom: the order is pinned on first sight.
  assert.equal(source.includes('rowOrder = React.useRef(new Map())'), true, 'the card must pin row order')
  // The card must not blank while re-mounting: it paints the previous body.
  assert.equal(source.includes('let lastSnapshotBody = null'), true, 'the card must cache the last snapshot')
  assert.equal(source.includes('useState(() => lastSnapshotBody)'), true, 'a remount must resume from the cache')
})
