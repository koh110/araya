import { expect, test } from 'vite-plus/test'
import type { LoopInjectSummary } from '../shared/core/types.ts'
import { injectAuthorizerLabel, injectDeliveryLabel } from '../shared/core/loop-inject-display.ts'

function makeRequest(overrides: Partial<LoopInjectSummary> = {}): LoopInjectSummary {
  return {
    key: 'inject-request-1',
    status: 'pending',
    decision: 'approve',
    injectedAt: null,
    proposalKey: null,
    patrolGoalKey: null,
    goalKeys: [],
    authorizedBy: null,
    authorizedAt: null,
    requestId: null,
    createdAt: null,
    updatedAt: null,
    attempts: 0,
    lastError: null,
    deliveredEvidenceKey: null,
    proposalReason: null,
    proposalEvidenceOccurrenceKeys: [],
    goals: [],
    patrolGoal: null,
    ...overrides,
  }
}

test('inject authorizer labels identify known sources and fail closed for unknown values', () => {
  expect(injectAuthorizerLabel('human')).toBe('人間')
  expect(injectAuthorizerLabel('mode_active')).toBe('mode=active')
  expect(injectAuthorizerLabel('unexpected')).toBe('承認元不明')
  expect(injectAuthorizerLabel(null)).toBe('承認元不明')
})

test('pending delivery label includes approval source and attempt count', () => {
  expect(injectDeliveryLabel(makeRequest({ authorizedBy: 'human', attempts: 2 }))).toBe(
    'main 会話へ未配送 · 人間が承認済み · 試行 2回',
  )
})

test('failed delivery label preserves unknown attempt count', () => {
  expect(
    injectDeliveryLabel(
      makeRequest({ status: 'failed', authorizedBy: 'mode_active', attempts: null }),
    ),
  ).toBe('main 会話への配送失敗 · mode=activeが承認済み · 試行 不明')
})

test('injected delivery label shows timestamp or its absence', () => {
  expect(
    injectDeliveryLabel(
      makeRequest({ status: 'injected', injectedAt: '2026-12-12T00:00:00.000Z' }),
    ),
  ).toBe('main 会話へ配送済み 2026-12-12T00:00:00.000Z')
  expect(injectDeliveryLabel(makeRequest({ status: 'injected', injectedAt: null }))).toBe(
    'main 会話へ配送済み 時刻不明',
  )
})

test('unknown delivery status is explicit', () => {
  expect(
    injectDeliveryLabel(makeRequest({ status: 'unknown', authorizedBy: null, attempts: 1 })),
  ).toBe('Inject 状態不明（unknown） · 承認元不明が承認済み · 試行 1回')
})
