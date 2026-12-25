import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'

import { parseDecision } from './model.ts'

const requestContext = {
  questions: [
    {
      question: 'PR #187 の conflict を解消してよいですか？',
      items: [
        {
          label: 'PR #187',
          url: 'https://github.com/koh110/araya/pull/187',
          currentState: 'OPEN・mergeStateStatus CONFLICTING・2026-12-13 以降更新なし',
        },
      ],
      choices: [
        { id: 'a', meaning: 'この PR を rebase して conflict を解消する' },
        { id: 'b', meaning: '変更せず、author の対応を待つ' },
      ],
      ask: 'PR #187 を rebase してよいか判断してください。',
      recommendation: { choiceId: 'a', reason: '変更範囲がこの PR に限定されているため' },
    },
  ],
}

test('parseDecision: proposal context の質問・リンク・選択肢・判断依頼・推奨を保持する', () => {
  const parsed = parseDecision(
    [
      '観測: PR #187 は conflict 状態です。',
      `REQUEST_CONTEXT: ${JSON.stringify(requestContext)}`,
      'DECISION: request_human',
      'REASON: PR #187 の conflict 処置を判断してください',
    ].join('\n'),
  )

  assert.equal(parsed.decision, 'request_human')
  assert.equal(parsed.reason, 'PR #187 の conflict 処置を判断してください')
  assert.deepEqual(parsed.proposalContext, requestContext)
})

test('parseDecision: 最新確認で閉じる proposal の識別情報と理由を保持する', () => {
  const proposalClosures = [
    {
      key: 'proposal-key',
      createdAt: '2026-11-19T08:30:00.000Z',
      updatedAt: '2026-11-19T09:00:00.000Z',
      reason: '参照先がすでに解決しており、人間の回答が不要です',
    },
  ]
  const parsed = parseDecision(
    [
      `PROPOSAL_CLOSES: ${JSON.stringify(proposalClosures)}`,
      'DECISION: noop',
      'REASON: 既存の対応待ちを更新しました',
    ].join('\n'),
  )

  assert.deepEqual(parsed.proposalClosures, proposalClosures)
})

test('parseDecision: proposal context が不正なら判断待ちを作らない', () => {
  const parsed = parseDecision(
    [
      'REQUEST_CONTEXT: {"questions":[{"question":"判断してください","items":[]}]}',
      'DECISION: request_human',
      'REASON: 判断が必要です',
    ].join('\n'),
  )

  assert.equal(parsed.decision, 'invalid')
  assert.equal(parsed.parsed, false)
})

test('parseDecision: recommendation が無い proposal question を拒否する', () => {
  const parsed = parseDecision(
    [
      `REQUEST_CONTEXT: ${JSON.stringify({
        questions: [
          {
            question: '判断してください',
            items: [
              {
                label: 'Issue #10',
                url: 'https://github.com/koh110/araya/issues/10',
                currentState: 'OPEN',
              },
            ],
            choices: [
              { id: 'a', meaning: '進める' },
              { id: 'b', meaning: '待つ' },
            ],
            ask: '進めてよいですか？',
          },
        ],
      })}`,
      'DECISION: request_human',
      'REASON: 判断してください',
    ].join('\n'),
  )

  assert.equal(parsed.decision, 'invalid')
  assert.equal(parsed.parsed, false)
})
