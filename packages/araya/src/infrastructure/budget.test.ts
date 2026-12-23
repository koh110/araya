import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'

import { withBudget } from './budget.ts'

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

test('withBudget は完了した task を done として返す', async () => {
  const outcome = await withBudget(delay(1), 1_000)

  assert.equal(outcome.outcome, 'done')
})

test('withBudget は throw した task を failed として返し、error を運ぶ', async () => {
  const failure = new Error('budget task failed')
  const outcome = await withBudget(
    (async () => {
      throw failure
    })(),
    1_000,
  )

  assert.equal(outcome.outcome, 'failed')
  assert.equal(outcome.outcome === 'failed' && outcome.error, failure)
})

test('withBudget は budget 超過で timeout を返し、task はキャンセルしない', async () => {
  let finished = false
  const task = delay(30).then(() => {
    finished = true
  })

  const outcome = await withBudget(task, 5)

  assert.equal(outcome.outcome, 'timeout')
  // timeout しても task は走ったまま（置きに行く意味: 完了を待たずに次へ進む）
  await task
  assert.equal(finished, true)
})
