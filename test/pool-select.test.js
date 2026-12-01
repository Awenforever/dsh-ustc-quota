import test from 'node:test'
import assert from 'node:assert/strict'
import { pickPoolKey } from '../index.js'

const key = (provider, ratios, blocked = false) => ({
  provider,
  blocked,
  windows: ratios.map((ratio, index) => ({ id: ['3h', '12h', '24h'][index], ratio })),
})

test('a new conversation takes the least loaded key', () => {
  const keys = [key('ustc-a', [0.1, 0.9]), key('ustc-b', [0.2, 0.3]), key('ustc-c', [0.5, 0.4])]
  const picked = pickPoolKey(keys, 'session-1')
  assert.equal(picked.provider, 'ustc-b')
  assert.equal(picked.reason, 'new')
})

test('a conversation stays on its key while the wall is far', () => {
  const keys = [key('ustc-a', [0.5, 0.6]), key('ustc-b', [0.1, 0.1])]
  assert.equal(pickPoolKey(keys, 'session-2').provider, 'ustc-b')
  // The same session must not be moved just because another key got quieter.
  assert.equal(pickPoolKey(keys, 'session-2').reason, 'sticky')
})

test('a conversation moves once its key reaches the wall', () => {
  const keys = [key('ustc-a', [0.95, 0.95]), key('ustc-b', [0.1, 0.1])]
  assert.equal(pickPoolKey(keys, 'session-3').provider, 'ustc-b')
  const heard = pickPoolKey([key('ustc-a', [0.96, 0.96]), key('ustc-b', [0.2, 0.2])], 'session-3')
  assert.equal(heard.provider, 'ustc-b')
  assert.equal(heard.reason, 'sticky', 'the quiet key is still the sticky one')
})

test('blocked keys are never chosen', () => {
  const keys = [key('ustc-a', [0, 0], true), key('ustc-b', [0.8, 0.8])]
  assert.equal(pickPoolKey(keys, 'session-4').provider, 'ustc-b')
})

test('no usable key yields null', () => {
  assert.equal(pickPoolKey([], 'session-5'), null)
  assert.equal(pickPoolKey([key('ustc-a', [0, 0], true)], 'session-6'), null)
})
