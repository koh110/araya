import assert from 'node:assert/strict'
import { describe, it } from 'vite-plus/test'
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

function inboxItem(
  input: Partial<DecisionInboxSnapshot['items'][number]> = {},
): DecisionInboxSnapshot['items'][number] {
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
  }
}

describe('decision inbox status copy', () => {
  it('does not call a stale question expired while its deadline is in the future', () => {
    assert.equal(decisionInboxItemStatusLabel(inboxItem(), NOW_MS), '回答できない・未解決')
    assert.equal(
      decisionInboxItemArchiveActionLabel(inboxItem(), NOW_MS),
      '回答できない判断待ち「確認」をアーカイブへ移動',
    )
  })

  it('calls a stale loop proposal expired only after its deadline', () => {
    const expired = inboxItem({ dueAt: '2026-12-18T12:54:59.999Z' })
    assert.equal(decisionInboxItemStatusLabel(expired, NOW_MS), '期限超過・未解決')
    assert.equal(
      decisionInboxItemArchiveActionLabel(expired, NOW_MS),
      '期限超過の判断待ち「確認」をアーカイブへ移動',
    )
  })

  it('labels stale review-required items as needing review until dueAt expires', () => {
    const reviewRequired = inboxItem({ verificationStatus: 'review_required' })
    assert.equal(decisionInboxItemStatusLabel(reviewRequired, NOW_MS), '期限内・要確認')
    assert.equal(
      decisionInboxItemStatusLabel(
        inboxItem({
          verificationStatus: 'review_required',
          executionStatus: 'awaiting_verification',
        }),
        NOW_MS,
      ),
      '期限内・要確認',
    )
    assert.equal(decisionInboxItemCanArchive(reviewRequired, NOW_MS), false)
    assert.equal(
      decisionInboxItemArchiveActionLabel(reviewRequired, NOW_MS),
      '要確認の判断待ち「確認」をアーカイブへ移動',
    )

    const expired = inboxItem({
      verificationStatus: 'review_required',
      dueAt: '2026-12-18T12:54:59.999Z',
    })
    assert.equal(decisionInboxItemStatusLabel(expired, NOW_MS), '期限超過・未解決')
    assert.equal(decisionInboxItemCanArchive(expired, NOW_MS), true)
  })

  it('derives expiry only from dueAt, not stale status or verification state', () => {
    const noDeadline = inboxItem({
      id: 'agent-decision:test',
      source: 'agent-decision',
      dueAt: null,
      verificationStatus: null,
    })
    assert.equal(decisionInboxItemStatusLabel(noDeadline, NOW_MS), '回答できない・未解決')
    assert.equal(decisionInboxItemCanArchive(noDeadline, NOW_MS), true)
  })

  it('labels an elapsed or exactly reached deadline as expired from dueAt', () => {
    const expired = inboxItem({ status: 'pending', dueAt: '2026-12-17T00:00:00.000Z' })
    const dueNow = inboxItem({ status: 'pending', dueAt: '2026-12-18T12:55:00.000Z' })
    assert.equal(decisionInboxItemStatusLabel(expired, NOW_MS), '期限超過・未解決')
    assert.equal(decisionInboxItemStatusLabel(dueNow, NOW_MS), '期限超過・未解決')
  })

  it('distinguishes unverified inbox items and answered requests awaiting verification', () => {
    assert.equal(
      decisionInboxItemStatusLabel(
        inboxItem({ status: 'pending', verificationStatus: 'unavailable' }),
        NOW_MS,
      ),
      '判断待ち・参照先未確認',
    )
    assert.equal(
      decisionInboxItemStatusLabel(
        inboxItem({ status: 'pending', verificationStatus: 'unsupported' }),
        NOW_MS,
      ),
      '判断待ち・参照先未確認',
    )
    assert.equal(
      decisionInboxItemStatusLabel(
        inboxItem({ status: 'pending', executionStatus: 'pending' }),
        NOW_MS,
      ),
      '実行待ち',
    )
    assert.equal(
      decisionInboxItemStatusLabel(
        inboxItem({ status: 'pending', executionStatus: 'awaiting_verification' }),
        NOW_MS,
      ),
      '回答記録済み・参照先確認待ち',
    )
    assert.deepEqual(
      decisionInboxItemVerificationDetails(inboxItem({ executionStatus: 'pending' })),
      ['実行状態: 実行待ち'],
    )
  })

  it('renders only safe verification and execution labels', () => {
    assert.deepEqual(
      decisionInboxItemVerificationDetails(
        inboxItem({
          verificationStatus: 'unavailable',
          lastAttemptAt: '2026-12-18T12:54:00.000Z',
          lastVerifiedAt: '2026-12-17T12:54:00.000Z',
          failureCode: 'authentication_or_permission',
          executionStatus: 'awaiting_verification',
        }),
      ),
      [
        '参照確認: 確認できません',
        '最終試行: 2026-12-18T12:54:00.000Z',
        '最終確認成功: 2026-12-17T12:54:00.000Z',
        '確認理由: 認証または権限エラー',
        '実行状態: 参照先の確認待ち',
      ],
    )
  })

  it('validates structured verification fields and rejects raw failure details', () => {
    const item = inboxItem({
      verificationStatus: 'unavailable',
      lastAttemptAt: '2026-12-18T12:54:00.000Z',
      lastVerifiedAt: '2026-12-17T12:54:00.000Z',
      failureCode: 'transport_error',
      executionStatus: 'awaiting_verification',
    })
    assert.equal(decisionInboxItemSchema.safeParse(item).success, true)
    assert.equal(
      decisionInboxItemSchema.safeParse({ ...item, failureCode: 'private stderr' }).success,
      false,
    )
  })
})

describe('decision inbox answer unavailable guidance', () => {
  const guidanceOf = (input: Partial<DecisionInboxSnapshot['items'][number]>) => {
    return decisionInboxItemAnswerUnavailableGuidance(inboxItem(input), NOW_MS)
  }

  it('shows no guidance while the item has questions to answer', () => {
    assert.equal(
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
      null,
    )
  })

  it('explains why loop proposals without questions cannot be answered and what to do instead', () => {
    assert.equal(
      guidanceOf({ dueAt: '2026-12-18T12:54:59.999Z' }),
      '期限が切れた提案には回答できません。「保管」でアーカイブへ移動できます。',
    )
    assert.equal(
      guidanceOf({}),
      '参照先を確認できないか、質問が無効になったため回答できません。「保管」でアーカイブへ移動できます。',
    )
    assert.equal(
      guidanceOf({ verificationStatus: 'review_required' }),
      '参照先の状態を人が確認するまで回答できません。確認したら CLI の araya loop proposal review --key test で確認済みにしてください。',
    )
    for (const executionStatus of ['pending', 'awaiting_verification'] as const) {
      assert.equal(
        guidanceOf({ status: 'pending', executionStatus }),
        'main会話へ渡した実行の結果が出るまで回答できません。結果は main会話で確認してください。',
      )
    }
    assert.equal(
      guidanceOf({ status: 'pending' }),
      '回答できる質問がありません。提案どおり進めるなら /loop dispatch key:test、不要なら /loop proposal resolve key:test で閉じてください。',
    )
  })

  it('points goal reviews to the Loop goal operations', () => {
    assert.equal(
      guidanceOf({
        id: 'goal-review:quality:2026-12-18T00:00:00.000Z',
        source: 'goal-review',
        sourceKey: 'quality',
        status: 'pending',
      }),
      'goal の見直しにはここから回答できません。Loop goal の「編集」でレビュー期限や内容を更新するか、/loop goal pause・resume・retire key:quality で状態を変えてください。',
    )
  })

  it('points agent decisions to the confirmation center and expired ones to archiving', () => {
    const agentDecision = {
      id: 'agent-decision:request-1',
      source: 'agent-decision' as const,
      sourceKey: 'request-1',
      owner: 'worker',
      dueAt: null,
    }
    assert.equal(
      guidanceOf({ ...agentDecision, status: 'pending' }),
      'agent の判断依頼にはここから回答できません。確認センターで回答してください。',
    )
    assert.equal(
      guidanceOf({ ...agentDecision, status: 'stale' }),
      '回答期限が過ぎた agent の判断依頼には回答できません。「保管」でアーカイブへ移動できます。',
    )
  })

  it('mentions archiving only when the item can actually be archived', () => {
    // 期限が過ぎても一覧の状態が pending の項目には「保管」が出ないので、アーカイブを案内しない
    const pendingExpired = inboxItem({ status: 'pending', dueAt: '2026-12-18T12:54:59.999Z' })
    assert.equal(decisionInboxItemCanArchive(pendingExpired, NOW_MS), false)
    assert.equal(
      decisionInboxItemAnswerUnavailableGuidance(pendingExpired, NOW_MS),
      '期限が切れた提案には回答できません。',
    )
  })
})
