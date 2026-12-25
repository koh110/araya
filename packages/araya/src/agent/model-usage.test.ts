import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'

import type { UsageState } from '@earendil-works/pi-durable'

import { modelUsageSince } from './model-usage.ts'

function usage(
  input: number,
  output: number,
  cacheRead: number,
  cacheWrite: number,
  totalTokens: number,
) {
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

test('modelUsageSince: submission 開始時点との差だけを集計する', () => {
  const before: UsageState = {
    models: {
      'faux/faux-1': usage(30, 8, 2, 4, 44),
    },
    tools: {},
  }
  // submission 中の worker generation の増分
  const after: UsageState = {
    models: {
      'faux/faux-1': usage(40, 12, 6, 9, 67),
    },
    tools: {},
  }

  assert.deepEqual(modelUsageSince(before, after), {
    models: ['faux/faux-1'],
    inputTokens: 10,
    outputTokens: 4,
    cacheReadTokens: 4,
    cacheWriteTokens: 5,
    totalTokens: 23,
  })
})

test('modelUsageSince: usage が無い、または provider が全て 0 を返す場合は未知にする', () => {
  const empty: UsageState = { models: {}, tools: {} }
  const zero: UsageState = {
    models: {
      'faux/faux-1': usage(0, 0, 0, 0, 0),
    },
    tools: {},
  }

  assert.equal(modelUsageSince(empty, empty), null)
  assert.equal(modelUsageSince(empty, zero), null)
})

test('modelUsageSince: usage のリセットや不正な差分を 0 に丸めず未知にする', () => {
  const before: UsageState = {
    models: {
      'faux/faux-1': usage(20, 4, 0, 0, 24),
    },
    tools: {},
  }
  const after: UsageState = {
    models: {
      'faux/faux-1': usage(5, 1, 0, 0, 6),
    },
    tools: {},
  }

  assert.equal(modelUsageSince(before, after), null)
})
