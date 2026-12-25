import { expect, test } from 'vite-plus/test'

import { detectWorkerStall, STALL_THRESHOLDS_MS } from './stall.ts'
import type { ProgressActivity } from './progress.ts'

function activity(operation: ProgressActivity['operation'], attempt?: number) {
  return { operation, phaseStartedAtMs: 0, phaseStartedAtIsEstimated: true, attempt }
}

test('停滞は理由ごとの閾値で判定する', () => {
  const { tool, model, idle } = STALL_THRESHOLDS_MS

  expect(detectWorkerStall(activity('bash'), tool - 1)).toBeNull()
  expect(detectWorkerStall(activity('bash'), tool)?.kind).toBe('long_tool')
  expect(detectWorkerStall(activity('generation'), model - 1)).toBeNull()
  expect(detectWorkerStall(activity('generation'), model)?.kind).toBe('model_silent')
  expect(detectWorkerStall(activity('preparing'), idle)?.kind).toBe('no_activity')
})

test('provider の再試行は繰り返した場合だけ、待たずに知らせる', () => {
  expect(detectWorkerStall(activity('generation', 2), 1)).toBeNull()
  expect(detectWorkerStall(activity('generation', 3), 1)?.kind).toBe('provider_retry')
})

test('開始時刻が分からない作業は停滞にしない', () => {
  expect(detectWorkerStall({ ...activity('bash'), phaseStartedAtMs: null }, 1e12)).toBeNull()
})
