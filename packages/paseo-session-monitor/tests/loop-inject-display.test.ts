import { expect, test } from 'vite-plus/test'
import type { LoopInjectSummary } from '../shared/core/types.ts'
import {
  injectAuthorizerLabel,
  injectDeliveryLabel,
  injectWorkerSessionLabel,
  workSessionEvidenceLabel,
  workSessionTitle,
} from '../shared/core/loop-inject-display.ts'
import type { LoopWorkSessionSummary } from '../shared/core/types.ts'

function makeRequest(overrides: Partial<LoopInjectSummary> = {}) {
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
    startedAt: null,
    workOutcome: null,
    proposalReason: null,
    proposalEvidenceOccurrenceKeys: [],
    goals: [],
    patrolGoal: null,
    ...overrides,
  } satisfies LoopInjectSummary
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

test('worker session label distinguishes running, finished, and no record', () => {
  expect(
    injectWorkerSessionLabel(
      makeRequest({ status: 'injected', startedAt: '2026-12-12T00:00:00.000Z' }),
    ),
  ).toBe('作業 session: 実行中（開始 2026/12/12 09:00:00）')
  expect(
    injectWorkerSessionLabel(
      makeRequest({
        status: 'injected',
        startedAt: '2026-12-12T00:00:00.000Z',
        workOutcome: 'completed',
      }),
    ),
  ).toBe('作業 session: 終了（completed）')
  expect(injectWorkerSessionLabel(makeRequest({ status: 'pending' }))).toBe(
    '作業 session: 記録なし',
  )
})

test('worker session label shows the start time in Japan time', () => {
  // UTC では 12 日でも、日本時間では翌日になる
  expect(injectWorkerSessionLabel(makeRequest({ startedAt: '2026-12-12T15:30:00.000Z' }))).toBe(
    '作業 session: 実行中（開始 2026/12/13 00:30:00）',
  )
  expect(injectWorkerSessionLabel(makeRequest({ startedAt: 'invalid' }))).toBe(
    '作業 session: 実行中（開始 invalid）',
  )
})

function makeWorkSession(overrides: Partial<LoopWorkSessionSummary> = {}) {
  return {
    key: 'done-1',
    requestId: null,
    decision: 'dispatch',
    patrolGoalKey: null,
    goalKeys: ['goal-1'],
    outcome: 'failed',
    startedAt: '2026-05-31T23:32:00Z',
    finishedAt: '2026-05-31T23:40:00Z',
    durationMs: 480000,
    attempts: 1,
    targetKind: 'revision',
    hasReportRef: true,
    verificationStatus: 'failed',
    verificationMethod: 'npm test',
    verificationResult: '1 件失敗',
    ...overrides,
  } satisfies LoopWorkSessionSummary
}

test('workSessionEvidenceLabel は outcome と verification を区別して出す', () => {
  expect(workSessionEvidenceLabel(makeWorkSession())).toBe(
    '作業 session: failed · 検証 failed（npm test） · 対象 revision · 所要 480秒 · 終了 2026/06/01 08:40:00',
  )
})

test('workSessionEvidenceLabel は記録の無い項目を不明と出す', () => {
  expect(
    workSessionEvidenceLabel(
      makeWorkSession({
        outcome: '',
        finishedAt: null,
        durationMs: null,
        targetKind: 'unknown',
        verificationStatus: 'unknown',
        verificationMethod: null,
      }),
    ),
  ).toBe('作業 session: 結果不明 · 検証 unknown · 対象不明 · 所要時間不明 · 終了時刻不明')
})

test('workSessionTitle は goal の巡査を、判断名の noop ではなく対象の goal で示す', () => {
  expect(workSessionTitle(makeWorkSession({ decision: 'noop', patrolGoalKey: 'goal-1' }))).toBe(
    'goal 巡査 (goal-1)',
  )
})

test('workSessionTitle は巡査以外を goal と判断名で示し、どちらも無ければ key を出す', () => {
  expect(workSessionTitle(makeWorkSession({ goalKeys: ['goal-1', 'goal-2'] }))).toBe(
    'goal: goal-1, goal-2 · dispatch',
  )
  expect(workSessionTitle(makeWorkSession({ decision: '', goalKeys: [] }))).toBe('done-1')
})
