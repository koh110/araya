import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'
import { loopImprovementsText } from './improvements.ts'
import {
  defaultState,
  EMPTY_CONVERSATION_READS,
  type LoopGoal,
  type LoopInjectRequest,
  type LoopRun,
  type LoopState,
  type LoopWorkEvidence,
} from './model.ts'

const GOAL = {
  key: 'goal-a',
  objective: '目的',
  scope: ['github:koh110/araya'],
  constraints: [],
  status: 'active',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  reviewAt: null,
  lastPatrolAt: null,
} satisfies LoopGoal

function runFixture(hour: number, overrides: Partial<LoopRun> = {}) {
  const at = `2026-12-27T${String(hour).padStart(2, '0')}:00:00.000Z`

  return {
    occurrenceKey: `loop:${at}`,
    source: 'model',
    plannedAt: at,
    decidedAt: at,
    decision: 'noop',
    reason: '変化なし',
    summary: '',
    goalKeys: ['goal-a'],
    missedOccurrences: 0,
    dispatched: false,
    observedRepos: [],
    observationGaps: [],
    conversationReads: EMPTY_CONVERSATION_READS,
    ...overrides,
  } satisfies LoopRun
}

function runsFixture(count: number, overrides: Partial<LoopRun> = {}) {
  return Array.from({ length: count }, (_, index) => {
    return runFixture(index, overrides)
  })
}

function evidenceFixture(
  status: LoopWorkEvidence['verification']['status'],
  totalTokens: number | null = null,
) {
  return {
    outcome: 'completed',
    startedAt: '2026-12-27T10:00:00.000Z',
    finishedAt: '2026-12-27T10:30:00.000Z',
    durationMs: 1_800_000,
    attempts: 1,
    delivery: 'worker',
    target: { kind: 'unknown', reason: '記録なし' },
    verification:
      status === 'unknown'
        ? { status, reason: '記録なし' }
        : { status, method: 'npm test', result: '結果' },
    reportRef: null,
    modelUsage:
      totalTokens === null
        ? null
        : {
            models: ['faux/model'],
            inputTokens: totalTokens,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens,
          },
  } satisfies LoopWorkEvidence
}

function requestFixture(index: number, overrides: Partial<LoopInjectRequest> = {}) {
  const at = `2026-12-27T${String(index).padStart(2, '0')}:00:00.000Z`

  return {
    key: `loop-patrol:goal-a:${index}`,
    proposalKey: '',
    patrolGoalKey: 'goal-a',
    goalKeys: ['goal-a'],
    decision: 'dispatch',
    authorizedBy: 'mode_active',
    authorizedAt: at,
    status: 'injected',
    requestId: `loop-patrol:goal-a:${index}`,
    createdAt: at,
    updatedAt: at,
    attempts: 1,
    injectedAt: at,
    lastError: null,
    deliveredEvidenceKey: null,
    verificationAcknowledgedAt: null,
    ...overrides,
  } satisfies LoopInjectRequest
}

function stateFixture(overrides: Partial<LoopState> = {}) {
  return { ...defaultState(), goals: [GOAL], ...overrides } satisfies LoopState
}

// 候補の見出しだけを取り出す
function findingsOf(state: LoopState) {
  return loopImprovementsText(state)
    .split('\n')
    .flatMap((line) => {
      const [, finding] = /^\d+\. (.+)$/u.exec(line) ?? []

      return finding === undefined ? [] : [finding]
    })
}

test('loop improvements: 当てはまる記録が無いときも、問題が無いとは書かない', () => {
  assert.equal(
    loopImprovementsText(stateFixture({ runs: runsFixture(4) })),
    [
      'Loop の改善候補: 0 件（調べた記録: 判断 4 件、依頼 0 件）',
      '',
      '規則に当てはまる記録はありません。問題が無いことを確かめたわけではありません。',
    ].join('\n'),
  )
})

test('loop improvements: model を呼んだ判断が 5 回続けて noop なら、根拠つきで空振りの候補にする', () => {
  const state = stateFixture({ runs: runsFixture(7) })

  state.settings.precheckObservation = false
  assert.equal(
    loopImprovementsText(state),
    [
      'Loop の改善候補: 1 件（調べた記録: 判断 7 件、依頼 0 件）',
      '',
      '1. [空振り] model を呼んだ判断が、7 回続けて noop でした',
      '   対応の案: 観測に変化がないときは model を呼ばないようにする（araya loop settings set --precheck true）',
      '   根拠: loop:2026-12-27T06:00:00.000Z、loop:2026-12-27T05:00:00.000Z、loop:2026-12-27T04:00:00.000Z、loop:2026-12-27T03:00:00.000Z、loop:2026-12-27T02:00:00.000Z、ほか 2 件',
      '',
      '記録が規則に当てはまったことだけを示します。goal・設定・作業は変えていません。対応するかどうかは人が決めてください。',
    ].join('\n'),
  )

  // すでに precheck が有効なら、間隔を延ばす案にする
  state.settings.precheckObservation = true
  assert.match(loopImprovementsText(state), /判断の間隔を延ばす（今は \d+ 分。/u)

  // model を呼ばない precheck の noop は費用がかからないので、回数に入れない
  assert.deepEqual(findingsOf(stateFixture({ runs: runsFixture(7, { source: 'precheck' }) })), [])
  // 途中で動いていれば、続いた回数はそこから数え直す
  assert.deepEqual(
    findingsOf(
      stateFixture({
        runs: [...runsFixture(6), runFixture(6, { decision: 'dispatch' }), runFixture(7)],
      }),
    ),
    [],
  )
})

test('loop improvements: 同じ観測の失敗が最新まで 3 回続いたときだけ、能力不足の候補にする', () => {
  const observationGaps = ['koh110/araya: gh の認証に失敗しました']
  const failing = { decision: 'wait' as const, observationGaps }

  assert.deepEqual(findingsOf(stateFixture({ runs: runsFixture(3, failing) })), [
    '[能力不足] 同じ観測の失敗が 3 回続いています: koh110/araya: gh の認証に失敗しました',
  ])
  assert.deepEqual(findingsOf(stateFixture({ runs: runsFixture(2, failing) })), [])
  // 途中で一度読めていれば、続いた回数はそこから数え直す
  assert.deepEqual(
    findingsOf(
      stateFixture({
        runs: [
          runFixture(0, failing),
          runFixture(1, { decision: 'wait' }),
          runFixture(2, failing),
          runFixture(3, failing),
        ],
      }),
    ),
    [],
  )
  // 最新の判断で読めていれば、直ったとみなす
  assert.deepEqual(
    findingsOf(
      stateFixture({ runs: [...runsFixture(3, failing), runFixture(3, { source: 'precheck' })] }),
    ),
    [],
  )
})

test('loop improvements: 検証に成功しない作業が続く active goal を、能力不足の候補にする', () => {
  const injectRequests = [
    requestFixture(1, { workEvidence: evidenceFixture('passed') }),
    requestFixture(2, { workEvidence: evidenceFixture('failed') }),
    // 根拠の記録が無い依頼は、成功にも失敗にも数えない
    requestFixture(3, { workEvidence: null }),
    requestFixture(4, { workEvidence: evidenceFixture('unknown') }),
  ]
  const text = loopImprovementsText(stateFixture({ injectRequests }))

  assert.match(
    text,
    /^1\. \[能力不足\] goal goal-a: 直近の作業 2 件が、続けて検証に成功していません（失敗 1 \/ 不明 1）$/mu,
  )
  assert.match(text, /^ {3}根拠: loop-patrol:goal-a:4、loop-patrol:goal-a:2$/mu)
  // 最後に成功していれば候補にしない
  assert.deepEqual(
    findingsOf(
      stateFixture({
        injectRequests: [
          ...injectRequests,
          requestFixture(5, { workEvidence: evidenceFixture('passed') }),
        ],
      }),
    ),
    [],
  )
  // 止めている goal は候補にしない
  assert.deepEqual(
    findingsOf(stateFixture({ goals: [{ ...GOAL, status: 'paused' }], injectRequests })),
    [],
  )
})

test('loop improvements: 止まっている作業と、失敗したままの依頼を、停滞の候補にする', () => {
  const failed = requestFixture(1, {
    status: 'failed',
    injectedAt: null,
    lastError: '接続できません',
  })

  assert.deepEqual(findingsOf(stateFixture({ injectRequests: [failed] })), [
    '[停滞] goal goal-a: 最後の依頼が失敗したままです（接続できません）',
  ])
  // 後の依頼が動いていれば、失敗したままではない
  assert.deepEqual(findingsOf(stateFixture({ injectRequests: [failed, requestFixture(2)] })), [])
  assert.deepEqual(
    findingsOf(
      stateFixture({
        injectRequests: [
          requestFixture(1, {
            status: 'pending',
            stall: {
              kind: 'provider_retry',
              operation: 'model',
              detectedAt: '2026-12-27T10:00:00.000Z',
              elapsedMs: 600_000,
            },
          }),
        ],
      }),
    ),
    [
      '[停滞] 依頼 loop-patrol:goal-a:1: model provider の失敗で再試行を繰り返しています（検知 2026-12-27T10:00:00.000Z）',
    ],
  )
})

test('loop improvements: 使用量が中央値の 3 倍以上の作業を、費用の候補にする', () => {
  function works(tokens: readonly (number | null)[]) {
    return stateFixture({
      injectRequests: tokens.map((totalTokens, index) => {
        return requestFixture(index, { workEvidence: evidenceFixture('passed', totalTokens) })
      }),
    })
  }

  assert.deepEqual(findingsOf(works([1_000, 1_000, 3_000, 1_000, 1_000])), [
    '[費用] 依頼 loop-patrol:goal-a:2: token が 3,000 で、作業 5 件の中央値 1,000 の 3.0 倍です',
  ])
  assert.deepEqual(findingsOf(works([1_000, 1_000, 2_999, 1_000, 1_000])), [])
  // 比べる作業が 5 件に足りないときと、使用量が不明の作業は判断しない
  assert.deepEqual(findingsOf(works([1_000, 9_000, 1_000, 1_000, null])), [])
})
