import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createModels } from '@earendil-works/pi-ai'
import { createRegistry, Harness, MemoryStorage, type UsageState } from '@earendil-works/pi-durable'

import { modelUsageSince, recordModelUsage } from './model-usage.ts'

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

test('recordModelUsage: 同じモデルの使用量を、内訳と費用も含めて会話の累積値に足す', async () => {
  const harness = await Harness.open(
    new MemoryStorage(),
    { models: createModels(), registry: createRegistry() },
    BACKGROUND_CONTEXT,
  )

  try {
    const root = await harness.root(BACKGROUND_CONTEXT)
    const cost = { input: 0.5, output: 0.25, cacheRead: 0, cacheWrite: 0, total: 0.75 }

    for (const added of [
      { ...usage(10, 4, 2, 1, 17), reasoning: undefined, cost },
      { ...usage(20, 6, 3, 0, 29), reasoning: 5, cost },
    ]) {
      await harness.commit((tx) => {
        return recordModelUsage(tx, root.id, { provider: 'faux', model: 'summary', usage: added })
      }, BACKGROUND_CONTEXT)
    }

    assert.deepEqual(await harness.usage(BACKGROUND_CONTEXT), {
      models: {
        'faux/summary': {
          ...usage(30, 10, 5, 1, 46),
          reasoning: 5,
          cost: { input: 1, output: 0.5, cacheRead: 0, cacheWrite: 0, total: 1.5 },
        },
      },
      tools: {},
    })
  } finally {
    await harness.close(BACKGROUND_CONTEXT)
  }
})

test('modelUsageSince: submission 開始時点との差だけを集計する', () => {
  assert.deepEqual(
    modelUsageSince(
      {
        models: {
          'faux/faux-1': usage(30, 8, 2, 4, 44),
        },
        tools: {},
      },
      // submission 中の worker generation の増分
      {
        models: {
          'faux/faux-1': usage(40, 12, 6, 9, 67),
        },
        tools: {},
      },
    ),
    {
      models: ['faux/faux-1'],
      inputTokens: 10,
      outputTokens: 4,
      cacheReadTokens: 4,
      cacheWriteTokens: 5,
      totalTokens: 23,
    },
  )
})

test('modelUsageSince: usage が無い、または provider が全て 0 を返す場合は未知にする', () => {
  const empty: UsageState = { models: {}, tools: {} }

  assert.equal(modelUsageSince(empty, empty), null)
  assert.equal(
    modelUsageSince(empty, {
      models: {
        'faux/faux-1': usage(0, 0, 0, 0, 0),
      },
      tools: {},
    }),
    null,
  )
})

test('modelUsageSince: usage のリセットや不正な差分を 0 に丸めず未知にする', () => {
  assert.equal(
    modelUsageSince(
      {
        models: {
          'faux/faux-1': usage(20, 4, 0, 0, 24),
        },
        tools: {},
      },
      {
        models: {
          'faux/faux-1': usage(5, 1, 0, 0, 6),
        },
        tools: {},
      },
    ),
    null,
  )
})
