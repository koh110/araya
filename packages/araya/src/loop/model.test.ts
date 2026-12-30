import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'

import {
  classifyWorkFollowUp,
  parseDecision,
  type LoopGoalEvidenceDelta,
  type LoopWorkEvidence,
} from './model.ts'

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

test('parseDecision: 1 質問に 10 件の対象がある調査を受け付ける', () => {
  const question = requestContext.questions[0]
  assert.ok(question !== undefined)
  const context = {
    questions: [
      {
        ...question,
        items: Array.from({ length: 10 }, (_, index) => {
          return {
            label: `PR #${index + 1}`,
            url: `https://github.com/koh110/araya/pull/${index + 1}`,
            currentState: 'OPEN',
          }
        }),
      },
    ],
  }
  const parsed = parseDecision(
    `REQUEST_CONTEXT: ${JSON.stringify(context)}\nDECISION: investigate\nREASON: PR の状態を確認する`,
  )

  assert.equal(parsed.decision, 'investigate')
  assert.equal(parsed.parsed, true)
  assert.deepEqual(parsed.proposalContext, context)
})

test('parseDecision: 14 件の調査対象を 10 件と 4 件の独立した質問に分けられる', () => {
  const question = requestContext.questions[0]
  const item = question?.items[0]
  assert.ok(question !== undefined && item !== undefined)
  const items = Array.from({ length: 14 }, (_, index) => {
    return {
      ...item,
      label: `PR #${index + 1}`,
      url: `https://github.com/koh110/araya/pull/${index + 1}`,
    }
  })
  const context = {
    questions: [
      { ...question, items: items.slice(0, 10) },
      { ...question, items: items.slice(10) },
    ],
  }
  const parsed = parseDecision(
    `REQUEST_CONTEXT: ${JSON.stringify(context)}\nDECISION: investigate\nREASON: PR の状態を確認する`,
  )

  assert.equal(parsed.decision, 'investigate')
  assert.deepEqual(parsed.proposalContext, context)
})

test('parseDecision: 対象が 10 件を超えた質問番号と件数を示して拒否する', () => {
  const question = requestContext.questions[0]
  const item = question?.items[0]
  assert.ok(question !== undefined && item !== undefined)
  const parsed = parseDecision(
    `REQUEST_CONTEXT: ${JSON.stringify({
      questions: [
        question,
        {
          ...question,
          items: Array.from({ length: 11 }, (_, index) => {
            return { ...item, label: `PR #${index + 1}` }
          }),
        },
      ],
    })}\nDECISION: request_human\nREASON: PR の処置を確認する`,
  )

  assert.equal(parsed.decision, 'invalid')
  assert.equal(parsed.reason, 'REQUEST_CONTEXT の質問 2 は対象が 11 件です（上限 10 件）')
  assert.equal(parsed.parsed, false)
  assert.equal(parsed.proposalContext, null)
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

const passedEvidence: LoopWorkEvidence = {
  target: { kind: 'revision', value: 'abc123' },
  verification: { status: 'passed', method: 'npm test', result: 'all passed' },
  reportRef: null,
  outcome: 'completed',
  startedAt: null,
  finishedAt: '2026-12-26T00:00:00.000Z',
  durationMs: null,
  attempts: 1,
  delivery: 'worker',
}

function delta(overrides: Partial<LoopGoalEvidenceDelta> = {}): LoopGoalEvidenceDelta {
  return {
    repo: 'koh110/araya',
    closedIssues: [],
    closedPrs: [],
    mergedPrs: [],
    unclassifiedPrs: [],
    openedIssues: [],
    openedPrs: [],
    beforeKey: 'before',
    afterKey: 'after',
    ...overrides,
  }
}

test('classifyWorkFollowUp: verification passed と merged PR の観測は verified_change_observed', () => {
  assert.deepEqual(classifyWorkFollowUp(passedEvidence, [delta({ mergedPrs: ['1'] })]), {
    kind: 'verified_change_observed',
  })
  assert.deepEqual(classifyWorkFollowUp(passedEvidence, [delta({ closedIssues: ['2'] })]), {
    kind: 'verified_change_observed',
  })
})

test('classifyWorkFollowUp: verification passed でも merged・closed issue が無ければ verified_no_change_observed', () => {
  assert.deepEqual(classifyWorkFollowUp(passedEvidence, [delta({ closedPrs: ['3'] })]), {
    kind: 'verified_no_change_observed',
  })
  assert.deepEqual(classifyWorkFollowUp(passedEvidence, [delta({ openedPrs: ['4'] })]), {
    kind: 'verified_no_change_observed',
  })
})

test('classifyWorkFollowUp: verification が passed でないものは delta があっても unverified', () => {
  const failed = {
    ...passedEvidence,
    verification: { status: 'failed' as const, method: 'npm test', result: '1 failed' },
  }
  assert.deepEqual(classifyWorkFollowUp(failed, [delta({ mergedPrs: ['1'] })]), {
    kind: 'unverified',
  })
  const unknownVerification = {
    ...passedEvidence,
    verification: { status: 'unknown' as const, reason: '未実施' },
  }
  assert.deepEqual(classifyWorkFollowUp(unknownVerification, [delta({ mergedPrs: ['1'] })]), {
    kind: 'unverified',
  })
})

test('classifyWorkFollowUp: work evidence が無い・比較可能な snapshot が無ければ unknown', () => {
  assert.deepEqual(classifyWorkFollowUp(undefined, [delta({ mergedPrs: ['1'] })]), {
    kind: 'unknown',
    reason: 'work evidence が記録されていません',
  })
  assert.deepEqual(classifyWorkFollowUp(null, []), {
    kind: 'unknown',
    reason: 'work evidence が記録されていません',
  })
  assert.deepEqual(classifyWorkFollowUp(passedEvidence, []), {
    kind: 'unknown',
    reason: '比較可能な前後の観測 snapshot がありません',
  })
})

test('classifyWorkFollowUp: merge されたか区別できない PR があれば「変化なし」と断定しない', () => {
  const unclassified = delta({ closedPrs: ['5'], unclassifiedPrs: ['5'] })
  assert.deepEqual(classifyWorkFollowUp(passedEvidence, [delta(), unclassified]), {
    kind: 'unknown',
    reason: 'open でなくなった PR が merge されたかを観測から区別できません',
  })
  // 別の変化を確かに観測できていれば、区別できない PR が残っていても変化ありとする
  assert.deepEqual(
    classifyWorkFollowUp(passedEvidence, [unclassified, delta({ closedIssues: ['2'] })]),
    { kind: 'verified_change_observed' },
  )
})
