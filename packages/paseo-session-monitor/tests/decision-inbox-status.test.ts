import assert from 'node:assert/strict'
import { describe, it } from 'vite-plus/test'
import type { DecisionInboxSnapshot } from '../shared/monitor.ts'
import {
  decisionInboxItemArchiveActionLabel,
  decisionInboxItemStatusLabel,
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

  it('keeps explicit expired agent decisions labeled as expired without a dueAt', () => {
    const expired = inboxItem({
      id: 'agent-decision:test',
      source: 'agent-decision',
      dueAt: null,
    })
    assert.equal(decisionInboxItemStatusLabel(expired, NOW_MS), '期限超過・未解決')
  })

  it('labels an elapsed deadline as expired even if the source status is still pending', () => {
    const expired = inboxItem({ status: 'pending', dueAt: '2026-12-17T00:00:00.000Z' })
    assert.equal(decisionInboxItemStatusLabel(expired, NOW_MS), '期限超過・未解決')
  })
})
