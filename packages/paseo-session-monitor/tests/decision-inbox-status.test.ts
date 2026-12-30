import { expect, test } from 'vite-plus/test'
import { decisionInboxItemSchema } from '../shared/monitor.ts'
import type { DecisionInboxSnapshot } from '../shared/monitor.ts'
import {
  decisionInboxItemAnswerUnavailableGuidance,
  decisionInboxItemArchiveActionLabel,
  decisionInboxItemCanArchive,
  decisionInboxItemStatusLabel,
  decisionInboxItemVerificationDetails,
} from '../client/decision-inbox-status.ts'

const NOW_MS = Date.parse('2026-12-18T12:55:00.000Z')

function inboxItem(input: Partial<DecisionInboxSnapshot['items'][number]> = {}) {
  return {
    id: 'loop-proposal:test:2026-12-18T12:44:04.230Z',
    source: 'loop-proposal',
    sourceKey: 'test',
    owner: null,
    status: 'stale',
    title: '確認',
    question: '',
    context: '',
    choices: [],
    createdAt: '2026-12-18T12:44:04.230Z',
    updatedAt: '2026-12-18T12:44:04.230Z',
    dueAt: '2027-01-17T12:44:04.230Z',
    verificationStatus: null,
    lastAttemptAt: null,
    lastVerifiedAt: null,
    failureCode: null,
    executionStatus: null,
    goalKeys: [],
    evidenceOccurrenceKeys: [],
    ...input,
  } satisfies DecisionInboxSnapshot['items'][number]
}

test('does not call a stale question expired while its deadline is in the future', () => {
  expect(decisionInboxItemStatusLabel(inboxItem(), NOW_MS)).toBe('回答できない・未解決')
  expect(decisionInboxItemArchiveActionLabel(inboxItem(), NOW_MS)).toBe(
    '回答できない判断待ち「確認」をアーカイブへ移動',
  )
})

test('calls a stale loop proposal expired only after its deadline', () => {
  const expired = inboxItem({ dueAt: '2026-12-18T12:54:59.999Z' })
  expect(decisionInboxItemStatusLabel(expired, NOW_MS)).toBe('期限超過・未解決')
  expect(decisionInboxItemArchiveActionLabel(expired, NOW_MS)).toBe(
    '期限超過の判断待ち「確認」をアーカイブへ移動',
  )
})

test('labels stale review-required items as needing review until dueAt expires', () => {
  const reviewRequired = inboxItem({ verificationStatus: 'review_required' })
  expect(decisionInboxItemStatusLabel(reviewRequired, NOW_MS)).toBe('期限内・要確認')
  expect(
    decisionInboxItemStatusLabel(
      inboxItem({
        verificationStatus: 'review_required',
        executionStatus: 'awaiting_verification',
      }),
      NOW_MS,
    ),
  ).toBe('期限内・要確認')
  expect(decisionInboxItemCanArchive(reviewRequired, NOW_MS)).toBe(false)
  expect(decisionInboxItemArchiveActionLabel(reviewRequired, NOW_MS)).toBe(
    '要確認の判断待ち「確認」をアーカイブへ移動',
  )

  const expired = inboxItem({
    verificationStatus: 'review_required',
    dueAt: '2026-12-18T12:54:59.999Z',
  })
  expect(decisionInboxItemStatusLabel(expired, NOW_MS)).toBe('期限超過・未解決')
  expect(decisionInboxItemCanArchive(expired, NOW_MS)).toBe(true)
})

test('derives expiry only from dueAt, not stale status or verification state', () => {
  const noDeadline = inboxItem({
    id: 'agent-decision:test',
    source: 'agent-decision',
    dueAt: null,
    verificationStatus: null,
  })
  expect(decisionInboxItemStatusLabel(noDeadline, NOW_MS)).toBe('回答できない・未解決')
  expect(decisionInboxItemCanArchive(noDeadline, NOW_MS)).toBe(true)
})

test('labels an elapsed or exactly reached deadline as expired from dueAt', () => {
  expect(
    decisionInboxItemStatusLabel(
      inboxItem({ status: 'pending', dueAt: '2026-12-17T00:00:00.000Z' }),
      NOW_MS,
    ),
  ).toBe('期限超過・未解決')
  expect(
    decisionInboxItemStatusLabel(
      inboxItem({ status: 'pending', dueAt: '2026-12-18T12:55:00.000Z' }),
      NOW_MS,
    ),
  ).toBe('期限超過・未解決')
})

test('distinguishes unverified inbox items and answered requests awaiting verification', () => {
  expect(
    decisionInboxItemStatusLabel(
      inboxItem({ status: 'pending', verificationStatus: 'unavailable' }),
      NOW_MS,
    ),
  ).toBe('判断待ち・参照先未確認')
  expect(
    decisionInboxItemStatusLabel(
      inboxItem({ status: 'pending', verificationStatus: 'unsupported' }),
      NOW_MS,
    ),
  ).toBe('判断待ち・参照先未確認')
  expect(
    decisionInboxItemStatusLabel(
      inboxItem({ status: 'pending', executionStatus: 'pending' }),
      NOW_MS,
    ),
  ).toBe('実行待ち')
  expect(
    decisionInboxItemStatusLabel(
      inboxItem({ status: 'pending', executionStatus: 'awaiting_verification' }),
      NOW_MS,
    ),
  ).toBe('回答記録済み・参照先確認待ち')
  expect(decisionInboxItemVerificationDetails(inboxItem({ executionStatus: 'pending' }))).toEqual([
    '実行状態: 実行待ち',
  ])
})

test('renders only safe verification and execution labels', () => {
  expect(
    decisionInboxItemVerificationDetails(
      inboxItem({
        verificationStatus: 'unavailable',
        lastAttemptAt: '2026-12-18T12:54:00.000Z',
        lastVerifiedAt: '2026-12-17T12:54:00.000Z',
        failureCode: 'authentication_or_permission',
        executionStatus: 'awaiting_verification',
      }),
    ),
  ).toEqual([
    '参照確認: 確認できません',
    '最終試行: 2026-12-18T12:54:00.000Z',
    '最終確認成功: 2026-12-17T12:54:00.000Z',
    '確認理由: 認証または権限エラー',
    '実行状態: 参照先の確認待ち',
  ])
})

test('validates structured verification fields and rejects raw failure details', () => {
  const item = inboxItem({
    verificationStatus: 'unavailable',
    lastAttemptAt: '2026-12-18T12:54:00.000Z',
    lastVerifiedAt: '2026-12-17T12:54:00.000Z',
    failureCode: 'transport_error',
    executionStatus: 'awaiting_verification',
  })
  expect(decisionInboxItemSchema.safeParse(item).success).toBe(true)
  expect(
    decisionInboxItemSchema.safeParse({ ...item, failureCode: 'private stderr' }).success,
  ).toBe(false)
})

function guidanceOf(input: Partial<DecisionInboxSnapshot['items'][number]>) {
  return decisionInboxItemAnswerUnavailableGuidance(inboxItem(input), NOW_MS)
}

test('shows no guidance while the item has questions to answer', () => {
  expect(
    guidanceOf({
      status: 'pending',
      questions: [
        {
          id: 'question-1',
          number: 1,
          ask: 'PR #187 を rebase してよいか。',
          choices: [{ id: 'a', meaning: 'rebase する' }],
          answer: null,
        },
      ],
    }),
  ).toBe(null)
})

test('explains why loop proposals without questions cannot be answered and what to do instead', () => {
  expect(guidanceOf({ dueAt: '2026-12-18T12:54:59.999Z' })).toBe(
    '期限が切れた提案には回答できません。「保管」でアーカイブへ移動できます。',
  )
  expect(guidanceOf({})).toBe(
    '参照先を確認できないか、質問が無効になったため回答できません。「保管」でアーカイブへ移動できます。',
  )
  expect(guidanceOf({ verificationStatus: 'review_required' })).toBe(
    '参照先の状態を人が確認するまで回答できません。確認したら CLI の araya loop proposal review --key test で確認済みにしてください。',
  )
  for (const executionStatus of ['pending', 'awaiting_verification'] as const) {
    expect(guidanceOf({ status: 'pending', executionStatus })).toBe(
      'main会話へ渡した実行の結果が出るまで回答できません。結果は main会話で確認してください。',
    )
  }
  expect(guidanceOf({ status: 'pending' })).toBe(
    '回答できる質問がありません。提案どおり進めるなら /loop dispatch key:test、不要なら /loop proposal resolve key:test で閉じてください。',
  )
})

test('points goal reviews to the Loop goal operations', () => {
  expect(
    guidanceOf({
      id: 'goal-review:quality:2026-12-18T00:00:00.000Z',
      source: 'goal-review',
      sourceKey: 'quality',
      status: 'pending',
    }),
  ).toBe(
    'goal の見直しにはここから回答できません。Loop goal の「編集」でレビュー期限や内容を更新するか、/loop goal pause・resume・retire key:quality で状態を変えてください。',
  )
})

test('points agent decisions to the confirmation center and expired ones to archiving', () => {
  const agentDecision = {
    id: 'agent-decision:request-1',
    source: 'agent-decision' as const,
    sourceKey: 'request-1',
    owner: 'worker',
    dueAt: null,
  }
  expect(guidanceOf({ ...agentDecision, status: 'pending' })).toBe(
    'agent の判断依頼にはここから回答できません。確認センターで回答してください。',
  )
  expect(guidanceOf({ ...agentDecision, status: 'stale' })).toBe(
    '回答期限が過ぎた agent の判断依頼には回答できません。「保管」でアーカイブへ移動できます。',
  )
})

test('mentions archiving only when the item can actually be archived', () => {
  // 期限が過ぎても一覧の状態が pending の項目には「保管」が出ないので、アーカイブを案内しない
  const pendingExpired = inboxItem({ status: 'pending', dueAt: '2026-12-18T12:54:59.999Z' })
  expect(decisionInboxItemCanArchive(pendingExpired, NOW_MS)).toBe(false)
  expect(decisionInboxItemAnswerUnavailableGuidance(pendingExpired, NOW_MS)).toBe(
    '期限が切れた提案には回答できません。',
  )
})
