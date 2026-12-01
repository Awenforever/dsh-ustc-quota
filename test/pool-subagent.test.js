import test from 'node:test'
import assert from 'node:assert/strict'
import { nextSelectionFor } from '../index.js'

const key = (provider, ratios, blocked = false) => ({
  provider, blocked,
  windows: ratios.map((ratio, index) => ({ id: ['3h', '12h', '24h'][index], ratio })),
})

test('a subagent on a loaded key is moved like any other agent', () => {
  const keys = [key('ustc-a', [0.95]), key('ustc-b', [0.1])]
  const decision = nextSelectionFor({ provider: 'ustc-a', model: 'deepseek-flash' }, keys, 'child-1')
  assert.equal(decision.changed, true)
  assert.equal(decision.provider, 'ustc-b')
})

test('the model and effort survive a move', () => {
  const keys = [key('ustc-a', [0.99]), key('ustc-b', [0.1])]
  const decision = nextSelectionFor({ provider: 'ustc-a', model: 'deepseek-flash', reasoningEffort: 'high' }, keys, 'child-2')
  assert.equal(decision.model, 'deepseek-flash')
  assert.equal(decision.reasoningEffort, 'high')
})

test('a healthy key is respected for a parent, and a delegated child is allocated', () => {
  const keys = [key('ustc-a', [0.2]), key('ustc-b', [0.1])]
  const parent = nextSelectionFor({ provider: 'ustc-a', model: 'deepseek-flash' }, keys, 'sess-3')
  assert.equal(parent.changed, false, 'a healthy manual key must survive')
  const child = nextSelectionFor({ provider: 'ustc-a', model: 'deepseek-flash' }, keys, 'child-3', { delegated: true })
  assert.equal(child.changed, true, 'a delegated child takes the least loaded key')
  assert.equal(child.provider, 'ustc-b')
  assert.equal(nextSelectionFor({ provider: 'anthropic', model: 'x' }, keys, 'child-4'), null)
})

test('no usable key means stay put', () => {
  assert.equal(nextSelectionFor({ provider: 'ustc-a', model: 'm' }, [], 'child-5'), null)
  const blocked = [key('ustc-a', [0], true)]
  assert.equal(nextSelectionFor({ provider: 'ustc-a', model: 'm' }, blocked, 'child-6'), null)
})
