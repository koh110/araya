import assert from 'node:assert/strict'
import { describe, it } from 'vite-plus/test'
import { decisionInboxItemSchema } from '../shared/monitor.ts'
import type { DecisionInboxSnapshot } from '../shared/monitor.ts'
import {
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
      ['実行状態: 実行待ち（結果が出るまで回答できません）'],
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
        '実行状態: 参照先の確認待ち（実行結果が出るまで回答できません）',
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
