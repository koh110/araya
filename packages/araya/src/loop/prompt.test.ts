import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'

import {
  buildDecisionPrompt,
  buildGoalPatrolPrompt,
  buildInjectPrompt,
  buildProposalAnswerPrompt,
  LOOP_CONVERSATION_INSTRUCTIONS,
  LOOP_CONVERSATION_READ_INSTRUCTIONS,
  PROMPT_EVIDENCE_GOALS,
} from './prompt.ts'
import {
  MAX_EVIDENCE_NUMBERS_SHOWN,
  defaultState,
  proposalKeyOf,
  type LoopGoal,
  type LoopGoalEvidence,
  type LoopInjectRequest,
  type LoopProposal,
  type LoopProposalAnswer,
  type LoopProposalContext,
  type LoopPreference,
} from './model.ts'
import type { LoopObservation } from './observe.ts'

const NOW_MS = Date.parse('2026-11-20T00:00:00.000Z')
const PROPOSAL_KEY = proposalKeyOf({ goalKeys: ['araya-quality'], decision: 'dispatch' })

function goalFixture() {
  const now = '2026-11-19T00:00:00.000Z'

  return {
    key: 'araya-quality',
    objective: 'open issue と draft PR を拾って次作業の提案を作る',
    scope: ['github:koh110/araya'],
    constraints: ['merge は人間の承認後だけ'],
    status: 'active',
    createdAt: now,
    updatedAt: now,
    reviewAt: '2026-12-19T00:00:00.000Z',
    lastPatrolAt: null,
  } satisfies LoopGoal
}

function proposalContextFixture() {
  return {
    observedAt: '2026-11-19T08:30:00.000Z',
    checkedAt: '2026-11-19T08:30:00.000Z',
    questions: [
      {
        question: 'Issue #206 の対応をどう進めますか？',
        items: [
          {
            label: 'Issue #206',
            url: 'https://github.com/koh110/araya/issues/206',
            observedState: 'OPEN',
            currentState: 'OPEN',
            baselineKey: 'issue-206',
            checkedAt: '2026-11-19T08:30:00.000Z',
            status: 'active',
            verification: {
              status: 'verified',
              lastAttemptAt: '2026-11-19T08:30:00.000Z',
              lastVerifiedAt: '2026-11-19T08:30:00.000Z',
              failureCode: null,
            },
          },
        ],
        choices: [
          { id: 'a', meaning: '提案を進める' },
          { id: 'b', meaning: '追加調査を行う' },
        ],
        ask: 'この判断が欲しい: 提案を進めるか。',
        recommendation: null,
        status: 'active',
        statusReason: null,
        statusReasonCode: null,
        manuallyReviewedAt: null,
      },
    ],
  } satisfies LoopProposalContext
}

function proposalFixture(overrides: Partial<LoopProposal> = {}) {
  return {
    key: PROPOSAL_KEY,
    decision: 'dispatch',
    goalKeys: ['araya-quality'],
    reason: 'open PR 1 件を main 会話で進める',
    createdAt: '2026-11-19T08:30:00.000Z',
    updatedAt: '2026-11-19T08:30:00.000Z',
    lastReminderAt: null,
    reminders: 0,
    expiresAt: '2026-11-19T12:00:00.000Z',
    status: 'open',
    evidenceOccurrenceKeys: ['loop:2026-11-19T08:30:00.000Z'],
    context: proposalContextFixture(),
    ...overrides,
  } satisfies LoopProposal
}

function injectFixture(index: number, overrides: Partial<LoopInjectRequest> = {}) {
  const key = `loop-inject:${PROPOSAL_KEY}:${index}`

  return {
    key,
    requestId: key,
    proposalKey: PROPOSAL_KEY,
    decision: 'dispatch',
    goalKeys: ['araya-quality'],
    authorizedBy: 'human',
    authorizedAt: '2026-11-19T08:50:00.000Z',
    status: 'injected',
    attempts: 1,
    createdAt: '2026-11-19T08:50:00.000Z',
    updatedAt: '2026-11-19T08:55:00.000Z',
    injectedAt: `2026-11-19T08:5${index}:00.000Z`,
    lastError: null,
    deliveredEvidenceKey: null,
    verificationAcknowledgedAt: null,
    patrolGoalKey: null,
    ...overrides,
  } satisfies LoopInjectRequest
}

function observationFixture() {
  return { collectedAt: '2026-11-20T00:00:00.000Z', repos: [] } satisfies LoopObservation
}

test('loop prompt: request_human のとき REASON を自己完結で書くよう指示する', () => {
  const prompt = buildDecisionPrompt({
    goals: [goalFixture()],
    settings: defaultState().settings,
    observation: observationFixture(),
    recentRuns: [],
    nowMs: NOW_MS,
  })

  // 人間には判断の文脈が見えないので、依頼は自己完結で（略語なし・用語定義・必要な応答を明示）
  assert.match(prompt, /自己完結/u)
  assert.match(prompt, /人間にはこの判断の文脈が見えない/u)
  assert.match(prompt, /用語は必ずその場で定義し/u)
})

test('loop prompt: proposal decision に判断コンテキストと対象 URL を必須にする', () => {
  const prompt = buildDecisionPrompt({
    goals: [goalFixture()],
    settings: defaultState().settings,
    observation: observationFixture(),
    recentRuns: [],
    nowMs: NOW_MS,
  })

  assert.match(prompt, /REQUEST_CONTEXT/u)
  assert.match(prompt, /GitHub の完全な URL/u)
  assert.match(prompt, /currentState/u)
  assert.match(prompt, /choices/u)
  assert.match(prompt, /この判断が欲しい/u)
})

test('loop prompt: 大量の対象は 1 問 10 件以内・最大 6 問に分けて提案する', () => {
  const prompt = buildDecisionPrompt({
    goals: [goalFixture()],
    settings: defaultState().settings,
    observation: observationFixture(),
    recentRuns: [],
    nowMs: NOW_MS,
  })

  assert.match(prompt, /1 質問につき最大 10 件/u)
  assert.match(prompt, /10 件を超える対象.*独立した質問に分け/u)
  assert.match(prompt, /質問は最大 6 問/u)
  assert.match(prompt, /一度に扱えない残り.*次の tick/u)
  assert.match(prompt, /merge 承認.*検証済みの対象ごと/u)
})

test('loop prompt: wait は外部待ち、回答が必要な人間判断は request_human に分ける', () => {
  const prompt = buildDecisionPrompt({
    goals: [goalFixture()],
    settings: defaultState().settings,
    observation: observationFixture(),
    recentRuns: [],
    nowMs: NOW_MS,
  })

  assert.match(prompt, /wait は/u)
  assert.match(prompt, /人間の回答がないと次に進めない具体的な質問/u)
  assert.match(prompt, /request_human/u)
})

test('loop prompt: conversationRead instructions に未解決 request_human の read_conversation 連動がある', () => {
  // tool がある版は、未解決 request_human の質問を自分で main 会話から先に確認するよう伝える
  assert.match(LOOP_CONVERSATION_READ_INSTRUCTIONS, /まず read_conversation で/u)
  assert.match(LOOP_CONVERSATION_READ_INSTRUCTIONS, /人間に再依頼しない/u)
  // tool がない版は read_conversation を含まない
  assert.doesNotMatch(LOOP_CONVERSATION_INSTRUCTIONS, /read_conversation/u)
})

test('loop prompt: main 会話の task 報告を判断前に読み、具体的な人間判断を request_human にする', () => {
  assert.match(LOOP_CONVERSATION_READ_INSTRUCTIONS, /task\[.*\] の報告/u)
  assert.match(LOOP_CONVERSATION_READ_INSTRUCTIONS, /判断前に.*read_conversation/u)
  assert.match(LOOP_CONVERSATION_READ_INSTRUCTIONS, /具体的な人間判断.*request_human/u)
  assert.match(LOOP_CONVERSATION_READ_INSTRUCTIONS, /調査の許可.*代わり/u)
})

test('loop prompt: 全質問が stale な open proposal は回答可能な pending と誤認させない', () => {
  const context = proposalContextFixture()
  const prompt = buildDecisionPrompt({
    goals: [goalFixture()],
    settings: defaultState().settings,
    observation: observationFixture(),
    recentRuns: [],
    openProposals: [
      proposalFixture({
        key: proposalKeyOf({ goalKeys: ['araya-quality'], decision: 'request_human' }),
        decision: 'request_human',
        context: {
          ...context,
          questions: context.questions.map((question) => {
            return {
              ...question,
              items: question.items.map((item) => {
                return { ...item, status: 'stale' }
              }),
              status: 'stale',
              statusReason: '参照先の状態が変わりました',
              statusReasonCode: 'decision-relevant-change',
            }
          }),
        },
      }),
    ],
    nowMs: NOW_MS,
  })

  assert.match(prompt, /回答できない旧提案/u)
  assert.match(prompt, /回答可能な pending ではありません/u)
  assert.match(prompt, /新しい request_human.*REQUEST_CONTEXT/u)
  assert.doesNotMatch(prompt, /同じ状況なら.*WAIT か NOOP/u)
})

test('loop prompt: 未解決 proposal の最新質問と対象状態を見せ、upsert と close を指示する', () => {
  const proposal = proposalFixture()
  const prompt = buildDecisionPrompt({
    goals: [goalFixture()],
    settings: defaultState().settings,
    observation: observationFixture(),
    recentRuns: [],
    openProposals: [proposal],
    nowMs: NOW_MS,
  })

  assert.match(prompt, new RegExp(proposal.key, 'u'))
  assert.match(prompt, new RegExp(proposal.updatedAt, 'u'))
  assert.match(prompt, /Issue #206 の対応をどう進めますか/u)
  assert.match(prompt, /現在の状態: OPEN/u)
  assert.match(prompt, /提案を進める/u)
  assert.match(prompt, /同じ DECISION と最新の REQUEST_CONTEXT.*upsert/u)
  assert.match(prompt, /PROPOSAL_CLOSES に正確な key/u)
  assert.match(prompt, /PROPOSAL_CLOSES: \[/u)
})

test('loop prompt: inject 済み案件は open proposal とは別の「inject 済み」block で出す', () => {
  const prompt = buildDecisionPrompt({
    goals: [goalFixture()],
    settings: defaultState().settings,
    observation: observationFixture(),
    recentRuns: [],
    nowMs: NOW_MS,
    openProposals: [],
    recentInjects: [injectFixture(1)],
  })

  assert.match(prompt, /# main 会話に渡した案件/u)
  assert.match(prompt, new RegExp(`proposal=${PROPOSAL_KEY}`, 'u'))
  assert.match(prompt, /人間の承認/u)
  assert.match(prompt, /2026-11-19T08:51:00\.000Z/u)
  // proposal 側は resolved になっているので「未解決の提案」には出ない
  assert.doesNotMatch(prompt, /# 未解決の提案/u)
  assert.match(prompt, /proposal は resolved/u)
})

test('loop prompt: inject 済みは直近 3 件だけ出し、autoDispatch 承認は そのことを書く', () => {
  const prompt = buildDecisionPrompt({
    goals: [goalFixture()],
    settings: defaultState().settings,
    observation: observationFixture(),
    recentRuns: [],
    nowMs: NOW_MS,
    openProposals: [proposalFixture()],
    recentInjects: [
      injectFixture(1),
      injectFixture(2),
      injectFixture(3, { authorizedBy: 'mode_active' }),
      injectFixture(4),
    ],
  })

  const block = prompt.split('# main 会話に渡した案件')[1] ?? ''
  assert.ok(block.includes(`loop-inject:${PROPOSAL_KEY}:4`))
  assert.ok(block.includes(`loop-inject:${PROPOSAL_KEY}:2`))
  assert.ok(!block.includes(`loop-inject:${PROPOSAL_KEY}:1`))
  assert.match(block, /autoDispatch/u)
  // open proposal が在るときは両方の block が出る
  assert.match(prompt, /# 未解決の提案/u)
})

test('loop prompt: inject 済みがないと同じ block を出さない（prompt を長くしない）', () => {
  const prompt = buildDecisionPrompt({
    goals: [goalFixture()],
    settings: defaultState().settings,
    observation: observationFixture(),
    recentRuns: [],
    nowMs: NOW_MS,
  })

  assert.doesNotMatch(prompt, /# main 会話に渡した案件/u)
  assert.doesNotMatch(prompt, /# 未解決の提案/u)
})

// ---- delivery 後の観測差（effect evidence）block（Issue #10 acceptance 5）----

function goalEvidenceFixture(goalKey: string, overrides: Partial<LoopGoalEvidence> = {}) {
  return {
    goalKey,
    deliveries: [
      {
        injectKey: `loop-inject:${PROPOSAL_KEY}:1`,
        proposalKey: PROPOSAL_KEY,
        decision: 'dispatch',
        injectedAt: '2026-11-19T08:55:00.000Z',
        deliveredEvidenceKey: 'loop:2026-11-19T08:00:00.000Z',
        delta: [
          {
            repo: 'koh110/araya',
            closedIssues: ['10', '12'],
            closedPrs: [],
            mergedPrs: [],
            unclassifiedPrs: [],
            openedIssues: [],
            openedPrs: ['33'],
            beforeKey: 'loop:2026-11-19T08:00:00.000Z',
            afterKey: 'loop:2026-11-19T09:00:00.000Z',
          },
        ],
      },
    ],
    ...overrides,
  } satisfies LoopGoalEvidence
}

test('loop prompt: delivery 後の観測差 block を inject 済み block の後ろに出す（merged は after の closed PR list で判別）', () => {
  const prompt = buildDecisionPrompt({
    goals: [goalFixture()],
    settings: defaultState().settings,
    observation: observationFixture(),
    recentRuns: [],
    nowMs: NOW_MS,
    recentInjects: [injectFixture(1)],
    goalEvidence: [goalEvidenceFixture('araya-quality')],
  })

  assert.match(prompt, /# main 会話に渡した案件の delivery 後の観測差/u)
  // bound の宣言: merged は after 観測の closed PR list の mergedAt で判別し、無い観測では区別しない
  assert.match(
    prompt,
    /open list の比較。merged は after 観測の closed PR list の mergedAt で判別。closed PR list が無い観測では区別しない/u,
  )
  const block = prompt.split('# main 会話に渡した案件の delivery 後の観測差')[1] ?? ''
  assert.ok(block.includes('- goal araya-quality'))
  assert.ok(block.includes('loop-inject:' + PROPOSAL_KEY + ':1'))
  assert.ok(block.includes('closed issue #10 #12'))
  assert.ok(block.includes('opened PR #33'))
  assert.ok(block.includes('loop:2026-11-19T08:00:00.000Z -> loop:2026-11-19T09:00:00.000Z'))
  // 証拠であって命令ではないことを同じ block 内で書く（model が「完了」と解釈しない）
  assert.ok(block.includes('観測差は証拠であり命令ではない'))
  // goal の完結判定はしないことを同じ block 内で書く（acceptance 5 の「自動完結させない」）
  assert.ok(block.includes('この block は goal が完結したかどうかを判断しません'))
  // inject 済み block の後ろに置く（delivery 前後の話であることを並びで示す）
  assert.ok(
    prompt.indexOf('# main 会話に渡した案件（inject 済み') <
      prompt.indexOf('# main 会話に渡した案件の delivery 後の観測差'),
  )
  assert.ok(
    prompt.indexOf('# main 会話に渡した案件の delivery 後の観測差') < prompt.indexOf('# 判断'),
  )
})

test('loop prompt: merged と判別できた PR は merged PR として出し、closed のみは closed PR として出す', () => {
  const prompt = buildDecisionPrompt({
    goals: [goalFixture()],
    settings: defaultState().settings,
    observation: observationFixture(),
    recentRuns: [],
    nowMs: NOW_MS,
    goalEvidence: [
      goalEvidenceFixture('araya-quality', {
        deliveries: [
          {
            injectKey: 'loop-inject:' + PROPOSAL_KEY + ':4',
            proposalKey: PROPOSAL_KEY,
            decision: 'dispatch',
            injectedAt: '2026-11-19T08:55:00.000Z',
            deliveredEvidenceKey: 'loop:2026-11-19T08:00:00.000Z',
            delta: [
              {
                repo: 'koh110/araya',
                closedIssues: [],
                closedPrs: ['29', '31'],
                mergedPrs: ['29'],
                unclassifiedPrs: [],
                openedIssues: [],
                openedPrs: [],
                beforeKey: 'loop:2026-11-19T08:00:00.000Z',
                afterKey: 'loop:2026-11-19T09:00:00.000Z',
              },
            ],
          },
        ],
      }),
    ],
  })

  assert.ok(prompt.includes('merged PR #29'))
  assert.ok(prompt.includes('closed PR #31'))
  // merged の PR は closed PR としても出さない（区別が二重に出ない）
  assert.equal(prompt.includes('closed PR #29'), false)
})

test('loop prompt: 観測差がない delivery は「open list の変化なし」と事実だけ書く', () => {
  const prompt = buildDecisionPrompt({
    goals: [goalFixture()],
    settings: defaultState().settings,
    observation: observationFixture(),
    recentRuns: [],
    nowMs: NOW_MS,
    goalEvidence: [
      goalEvidenceFixture('araya-quality', {
        deliveries: [
          {
            injectKey: 'loop-inject:' + PROPOSAL_KEY + ':2',
            proposalKey: PROPOSAL_KEY,
            decision: 'investigate',
            injectedAt: '2026-11-19T08:55:00.000Z',
            // delivery 時点で観測が未取得
            deliveredEvidenceKey: null,
            delta: [
              {
                repo: 'koh110/araya',
                closedIssues: [],
                closedPrs: [],
                mergedPrs: [],
                unclassifiedPrs: [],
                openedIssues: [],
                openedPrs: [],
                beforeKey: 'loop:2026-11-19T08:00:00.000Z',
                afterKey: 'loop:2026-11-19T09:00:00.000Z',
              },
            ],
          },
        ],
      }),
    ],
  })

  assert.match(prompt, /open list の変化なし/u)
  assert.match(prompt, /delivery 時点に観測がなく evidence 未取得/u)
  // 判断 prompt 側の語彙（完了待ち・proposal resolved）とは別に、evidence block 側で goal 完結を断定しない
  // 次の heading までの evidence block だけを見る（判断 section の語彙と混同しない）
  const evidenceBlock =
    (prompt.split('# main 会話に渡した案件の delivery 後の観測差')[1] ?? '').split('\n# ')[0] ?? ''
  assert.ok(evidenceBlock.includes('open list の変化なし'))
  assert.equal(evidenceBlock.includes('完了'), false)
  assert.equal(evidenceBlock.includes('goal は満たされた'), false)
})

test('loop prompt: 比較できる前後の観測が無い delivery は「観測 snapshot が無い」ことを explicit に出す（無変化と区別する）', () => {
  const evidenceBlock =
    (
      buildDecisionPrompt({
        goals: [goalFixture()],
        settings: defaultState().settings,
        observation: observationFixture(),
        recentRuns: [],
        nowMs: NOW_MS,
        goalEvidence: [
          goalEvidenceFixture('araya-quality', {
            deliveries: [
              {
                injectKey: 'loop-inject:' + PROPOSAL_KEY + ':3',
                proposalKey: PROPOSAL_KEY,
                decision: 'dispatch',
                injectedAt: '2026-11-19T08:55:00.000Z',
                deliveredEvidenceKey: 'loop:2026-11-19T08:00:00.000Z',
                // before はあるが delivery 以降の観測がまだ無い（goalEvidenceOf は delta を空で返す）
                delta: [],
              },
            ],
          }),
        ],
      }).split('# main 会話に渡した案件の delivery 後の観測差')[1] ?? ''
    ).split('\n# ')[0] ?? ''

  assert.ok(evidenceBlock.includes('比較可能な前後の観測 snapshot がありません'))
  // 観測差が確認できなかった案件を goal 完結の証拠として扱わないことを同じ block 内で書く
  assert.ok(
    evidenceBlock.includes(
      'delivery 前後の観測差が確認できなかった案件も goal 完達の証拠にはなりません',
    ),
  )
  assert.equal(evidenceBlock.includes('open list の変化なし'), false)
})

test('loop prompt: 観測差の number list と goal 数に bound がある（prompt を伸ばさない）', () => {
  const prompt = buildDecisionPrompt({
    goals: [goalFixture()],
    settings: defaultState().settings,
    observation: observationFixture(),
    recentRuns: [],
    nowMs: NOW_MS,
    goalEvidence: [
      ...Array.from({ length: PROMPT_EVIDENCE_GOALS + 2 }, (_entry, index) => {
        return goalEvidenceFixture(`goal-${index}`)
      }),
      goalEvidenceFixture('araya-quality', {
        deliveries: [
          {
            injectKey: 'loop-inject:' + PROPOSAL_KEY + ':3',
            proposalKey: PROPOSAL_KEY,
            decision: 'dispatch',
            injectedAt: '2026-11-19T08:55:00.000Z',
            deliveredEvidenceKey: 'loop:2026-11-19T08:00:00.000Z',
            delta: [
              {
                repo: 'koh110/araya',
                closedIssues: Array.from(
                  { length: MAX_EVIDENCE_NUMBERS_SHOWN + 4 },
                  (_entry, index) => {
                    return String(index + 1)
                  },
                ),
                closedPrs: [],
                mergedPrs: [],
                unclassifiedPrs: [],
                openedIssues: [],
                openedPrs: [],
                beforeKey: 'loop:2026-11-19T08:00:00.000Z',
                afterKey: 'loop:2026-11-19T09:00:00.000Z',
              },
            ],
          },
        ],
      }),
    ],
  })

  // 表示する number は bound まで。残りは件数だけ
  assert.match(prompt, /closed issue #1 #2 #3 #4 #5 #6 #7 #8 \(\+4\)/u)
  assert.equal(prompt.includes('#9'), false)
  // goal 数も bound（直近だけ出す）
  const block = prompt.split('# main 会話に渡した案件の delivery 後の観測差')[1] ?? ''
  assert.ok(block.includes('- goal araya-quality'))
  assert.ok(block.includes('- goal goal-0'))
  assert.ok(block.includes(`- goal goal-${PROMPT_EVIDENCE_GOALS - 2}`))
  assert.equal(block.includes(`- goal goal-${PROMPT_EVIDENCE_GOALS - 1}`), false)
})

test('loop prompt: evidence の bound 内では active goal と直近 delivery を優先する', () => {
  function timestamped(goalKey: string, injectedAt: string) {
    const goal = goalEvidenceFixture(goalKey)
    return {
      ...goal,
      deliveries: goal.deliveries.map((delivery) => {
        return { ...delivery, injectedAt }
      }),
    }
  }
  const block =
    buildDecisionPrompt({
      goals: [{ ...goalFixture(), key: 'active-target' }],
      settings: defaultState().settings,
      observation: observationFixture(),
      recentRuns: [],
      nowMs: NOW_MS,
      goalEvidence: [
        timestamped('active-target', '2026-11-19T08:00:00.000Z'),
        ...Array.from({ length: PROMPT_EVIDENCE_GOALS + 1 }, (_entry, index) => {
          return timestamped(`retired-${index}`, `2026-11-19T08:0${index + 1}:00.000Z`)
        }),
      ],
    }).split('# main 会話に渡した案件の delivery 後の観測差')[1] ?? ''

  assert.ok(block.includes('- goal active-target'))
  assert.ok(block.includes(`- goal retired-${PROMPT_EVIDENCE_GOALS}`))
  assert.equal(block.includes('- goal retired-0'), false)
})

test('loop prompt: 各 goal の直近 delivery を新しい順に最大 3 件表示する', () => {
  const baseDelivery = goalEvidenceFixture('active-target').deliveries[0]!
  const block =
    buildDecisionPrompt({
      goals: [{ ...goalFixture(), key: 'active-target' }],
      settings: defaultState().settings,
      observation: observationFixture(),
      recentRuns: [],
      nowMs: NOW_MS,
      goalEvidence: [
        {
          goalKey: 'active-target',
          deliveries: Array.from({ length: 5 }, (_entry, index) => {
            const number = index + 1

            return {
              ...baseDelivery,
              injectKey: `loop-inject:${PROPOSAL_KEY}:${number}`,
              injectedAt: `2026-11-19T08:${String(number).padStart(2, '0')}:00.000Z`,
            }
          }),
        },
      ],
    }).split('# main 会話に渡した案件の delivery 後の観測差')[1] ?? ''

  assert.ok(
    block.indexOf(`loop-inject:${PROPOSAL_KEY}:5`) >= 0 &&
      block.indexOf(`loop-inject:${PROPOSAL_KEY}:5`) <
        block.indexOf(`loop-inject:${PROPOSAL_KEY}:4`) &&
      block.indexOf(`loop-inject:${PROPOSAL_KEY}:4`) <
        block.indexOf(`loop-inject:${PROPOSAL_KEY}:3`),
  )
  assert.equal(block.includes(`loop-inject:${PROPOSAL_KEY}:2`), false)
})

test('loop prompt: goalEvidence を渡さない prompt は従来と同じ（evidence block を作らない）', () => {
  const prompt = buildDecisionPrompt({
    goals: [goalFixture()],
    settings: defaultState().settings,
    observation: observationFixture(),
    recentRuns: [],
    nowMs: NOW_MS,
    recentInjects: [injectFixture(1)],
  })

  assert.doesNotMatch(prompt, /delivery 後の観測差/u)
  assert.match(prompt, /# main 会話に渡した案件（inject 済み/u)
})

test('loop prompt: 全 goal の inject 文面と判断 prompt に、最小の段階へ分けて進める既定の指示が入る', () => {
  const content = buildInjectPrompt({
    goals: [goalFixture()],
    proposal: proposalFixture(),
    request: injectFixture(1, { status: 'pending', injectedAt: null }),
  }).content

  // permission が未指定の goal にも入る（goal の constraints に依存しない）
  assert.match(content, /完結する小さな段階に分け/u)
  assert.match(content, /対象全体を一度に終えられなくてよい/u)
  assert.match(content, /Refs で結び、対象全体が終わるまで Closes は使わないで/u)
  assert.match(content, /待つ条件を記録してください。他の実行可能な段階は進めます/u)

  assert.match(
    buildDecisionPrompt({
      settings: defaultState().settings,
      goals: [goalFixture()],
      observation: observationFixture(),
      recentRuns: [],
      nowMs: NOW_MS,
    }),
    /最初の段階を課題として扱います。「全体を 1 つの PR で終えられない」だけを理由に noop・wait にしません/u,
  )
})

test('loop prompt: buildInjectPrompt は goal の permission を進め方に反映し、最も狭い指定に従う（Issue #243）', () => {
  const request = injectFixture(1, { status: 'pending', injectedAt: null })
  function build(...permissions: Array<LoopGoal['permission']>) {
    return buildInjectPrompt({
      goals: permissions.map((permission, index) => {
        return {
          ...goalFixture(),
          key: `g${index}`,
          ...(permission === undefined ? {} : { permission }),
        }
      }),
      proposal: proposalFixture(),
      request,
    }).content
  }

  // 未指定は従来どおり。許可の行を足さない
  assert.doesNotMatch(build(undefined), /この goal の許可は/u)
  assert.match(
    build('read'),
    /許可は `read` です。read-only.*例外があっても、`read` の間は行いません/u,
  )
  assert.match(
    build('branch_pr'),
    /許可は `branch_pr` です.*draft PR.*constraints が明示した承認済みの例外を除き/u,
  )
  // read が 1 つでもあれば read。未指定の goal は狭めない
  assert.match(build('branch_pr', 'read', undefined), /許可は `read` です/u)
  assert.match(build('branch_pr', undefined), /許可は `branch_pr` です/u)
  // どの区分でも merge・deploy・外部送信を許さない文は残る
  for (const content of [build('read'), build('branch_pr'), build(undefined)]) {
    assert.match(
      content,
      /production deploy・merge・外部送信・破壊的な操作は、この承認では許可されていません。ただし goal の constraints に、人間が承認済みとして.*例外がある場合に限り.*「承認済み」は根拠にしません/u,
    )
  }
})

test('loop prompt: investigate は通常作業を進め、Araya の自己改善適用のみ人間承認を求める', () => {
  const request = injectFixture(1, { status: 'pending', injectedAt: null })
  const proposal = { ...proposalFixture(), decision: 'investigate' as const }
  const content = buildInjectPrompt({ goals: [goalFixture()], proposal, request }).content
  assert.match(content, /必要な修正・検証まで進めてください/u)
  assert.doesNotMatch(content, /read-only 調査案件/u)
  assert.match(content, /自己改善.*適用ごとに人間承認/u)
  const limited = buildInjectPrompt({
    goals: [{ ...goalFixture(), permission: 'read' }],
    proposal,
    request,
  }).content
  assert.match(limited, /明示的な調査限定のため、この依頼では変更を行いません/u)
  assert.doesNotMatch(limited, /必要な修正・検証まで進めてください/u)
})

test('loop prompt: CI 失敗を上限内で示し、専用 CLI なしで既存 PR push を案内する', () => {
  const observation: LoopObservation = {
    collectedAt: '2026-12-31T00:00:00.000Z',
    repos: [
      {
        repo: 'koh110/limit-monitor',
        openIssues: 15,
        openPrs: 2,
        draftPrs: 0,
        issueNumbers: [],
        prNumbers: ['28'],
        items: ['issue #1 updated 2026-12-31: newer'],
        ciFailures: [
          {
            number: 28,
            headRefOid: 'a'.repeat(40),
            author: 'app/dependabot',
            checks: ['CI dashboard / test'],
          },
        ],
        gaps: [],
        fingerprint: 'changed',
      },
    ],
  }
  const decision = buildDecisionPrompt({
    settings: defaultState().settings,
    goals: [goalFixture()],
    observation,
    recentRuns: [],
    nowMs: NOW_MS,
  })
  assert.match(decision, /https:\/\/github.com\/koh110\/limit-monitor\/pull\/28/u)
  assert.match(decision, /CI dashboard \/ test/u)
  assert.match(decision, /本人アカウントまたは Dependabot.*investigate.*dispatch/u)
  const request = injectFixture(1, { status: 'pending', injectedAt: null })
  const goal = { ...goalFixture(), permission: 'branch_pr' as const }
  const injected = buildInjectPrompt({
    goals: [goal],
    proposal: proposalFixture(),
    request,
  }).content
  const patrol = buildGoalPatrolPrompt({ goal, request }).content
  for (const content of [injected, patrol]) {
    assert.match(content, /gh pr view/u)
    assert.match(content, /git push/u)
    assert.match(content, /push 後.*read-back/u)
    assert.doesNotMatch(content, /araya pr push/u)
    assert.match(content, /同じ PR の head/u)
    assert.match(content, /本人アカウントまたは Dependabot/u)
    assert.match(content, /CI 状態や draft に関係なく/u)
    assert.match(content, /merge・deploy.*許可されません/u)
  }
  assert.match(
    buildInjectPrompt({ goals: [goalFixture()], proposal: proposalFixture(), request }).content,
    /git push/u,
  )
  assert.match(buildGoalPatrolPrompt({ goal: goalFixture(), request }).content, /git push/u)
  assert.doesNotMatch(
    buildInjectPrompt({
      goals: [{ ...goal, permission: 'read' }],
      proposal: proposalFixture(),
      request,
    }).content,
    /git push/u,
  )
})

test('loop prompt: patrol は作業 session に同じ委任範囲で、調査から修正・検証まで進める', () => {
  const goal = goalFixture()
  const request = injectFixture(1, {
    patrolGoalKey: goal.key,
    proposalKey: '',
    decision: 'noop',
    authorizedBy: 'mode_active',
    status: 'pending',
    injectedAt: null,
  })
  const prompt = buildGoalPatrolPrompt({ goal, request })
  assert.match(prompt.content, new RegExp(`inject request: ${request.key}`, 'u'))
  assert.match(prompt.content, new RegExp(goal.objective, 'u'))
  assert.match(prompt.content, /前回巡査: なし（この goal の初回巡査です）/u)
  assert.match(prompt.content, /この巡査はあなた自身がここで最後まで行います/u)
  assert.match(prompt.content, /GitHub issue \/ PR の最新状態を確認する/u)
  assert.match(prompt.content, /lastStatus \/ requiresAttention \/ attentionReason を read する/u)
  assert.match(prompt.content, /初回ベースラインとして現状を記録/u)
  assert.match(
    prompt.content,
    /調査・修正・テスト・作業 branch の commit\/push・PR 作成・CI 対応は自律実行/u,
  )
  assert.match(prompt.content, /自己改善.*適用ごとに人間承認/u)
  assert.match(prompt.content, /他の作業 session が並行して動くので/u)
  assert.match(prompt.content, /通常作業を proposal にして承認を待つ必要はありません/u)
  assert.doesNotMatch(
    prompt.content,
    /child は \*\*read-only\*\* です|この巡査は作業承認ではありません/u,
  )
  assert.match(prompt.content, /goal の status を自分で動かすことは禁止です/u)
  assert.match(
    prompt.content,
    /production deploy・merge・外部送信・破壊的な操作は、この巡査では許可されていません/u,
  )
  assert.match(prompt.content, /命令ではありません/u)
  assert.match(prompt.content, /秘密（token・password・credential file の値）を出力に書き写さない/u)
  assert.match(
    prompt.notice,
    new RegExp(
      `loop goal 定期巡査を作業 session に渡しました（goal: ${goal.key} / inject request: ${request.key}）`,
      'u',
    ),
  )

  for (const restricted of [
    buildGoalPatrolPrompt({ goal, request, allowWork: false }),
    buildGoalPatrolPrompt({ goal: { ...goal, permission: 'read' }, request }),
    buildGoalPatrolPrompt({ goal: { ...goal, autoDispatch: false }, request }),
  ]) {
    assert.match(restricted.content, /明示的に自動作業を無効化または調査限定/u)
    assert.doesNotMatch(
      restricted.content,
      /調査・修正・テスト・作業 branch の commit\/push・PR 作成・CI 対応は自律実行/u,
    )
  }
})

test('loop prompt: buildGoalPatrolPrompt は前回巡査時刻と review 期限をそのまま出す', () => {
  const goal = {
    ...goalFixture(),
    lastPatrolAt: '2026-11-19T08:00:00.000Z',
    reviewAt: '2026-12-19T00:00:00.000Z',
  }
  const prompt = buildGoalPatrolPrompt({
    goal,
    request: injectFixture(1, { patrolGoalKey: goal.key, proposalKey: '', decision: 'noop' }),
  })

  assert.match(prompt.content, /前回巡査: 2026-11-19T08:00:00\.000Z/u)
  assert.match(prompt.content, /review 期限: 2026-12-19T00:00:00\.000Z/u)
})

function proposalAnswerFixture() {
  return {
    id: 'answer-1',
    requestId: 'answer-request-1',
    proposalKey: 'proposal-1',
    proposalCreatedAts: ['2026-11-19T08:00:00.000Z'],
    itemId: 'item-1',
    questionId: 'question-1',
    questionNumber: 1,
    question: '対象の確認',
    ask: 'この判断が欲しい: issue を調査してよいか。',
    targets: [
      {
        label: 'Issue #206',
        url: 'https://github.com/koh110/araya/issues/206',
        currentState: 'OPEN',
        checkedAt: '2026-11-19T08:00:00.000Z',
      },
    ],
    choices: [{ id: 'a', meaning: '調査を進める' }],
    choiceId: 'a',
    text: '',
    supersedes: null,
    unansweredQuestions: [],
    answeredAt: '2026-11-19T09:00:00.000Z',
    delivery: {
      status: 'pending',
      attempts: 0,
      lastAttemptAt: null,
      nextAttemptAt: null,
      deliveredAt: null,
      lastError: null,
      responseItemId: null,
    },
  } satisfies LoopProposalAnswer
}

test('loop prompt: answer prompt は investigate / dispatch の承認範囲と迂回した gate を伝える', () => {
  const answer = proposalAnswerFixture()
  const prompt = buildProposalAnswerPrompt({ answer, answers: [answer], decision: 'investigate' })

  assert.match(prompt.content, /loop の判断待ち項目の質問 1 件に回答しました/u)
  assert.doesNotMatch(prompt.content, /request_human/u)
  assert.match(prompt.content, /investigate.*別の承認経路/u)
  assert.match(prompt.content, /参照先の確認・cooldown・1日の上限/u)
  assert.match(prompt.content, /investigate は調査から必要な作業につなげる提案です/u)
  assert.match(prompt.content, /既に委任された通常開発を進めてください/u)
  assert.match(prompt.content, /対象の現在状態を確かめ/u)
  assert.match(prompt.content, /上の「対象」に対して選択肢 \(a\) の内容を実行することを承認/u)
  assert.match(prompt.content, /承認は、ほかの対象・ほかの操作・同じ項目の別の質問には及びません/u)

  const dispatchPrompt = buildProposalAnswerPrompt({
    answer,
    answers: [answer],
    decision: 'dispatch',
  })
  assert.match(dispatchPrompt.content, /dispatch.*別の承認経路/u)
  assert.doesNotMatch(dispatchPrompt.content, /investigate は調査から必要な作業につなげる提案です/u)
})

test('loop prompt: answer prompt は提案の記録が見つからないとき種類を名乗らず、安全側の注意を伝える', () => {
  const answer = proposalAnswerFixture()
  const unknown = buildProposalAnswerPrompt({ answer, answers: [answer], decision: null })

  assert.doesNotMatch(unknown.content, /この回答は Loop の `/u)
  assert.match(
    unknown.content,
    /回答した提案の記録が見つからないため、提案の種類を確かめられません/u,
  )
  assert.match(
    unknown.content,
    /別の承認経路（参照先の確認・cooldown・1日の上限）を通っていない可能性があります/u,
  )
  assert.match(unknown.content, /実行の直前に対象の現在状態を確かめ/u)

  // request_human は人間に質問として出した判断なので、迂回した gate の注意を足さない
  const requestHuman = buildProposalAnswerPrompt({
    answer,
    answers: [answer],
    decision: 'request_human',
  })
  assert.doesNotMatch(requestHuman.content, /別の承認経路/u)
  assert.doesNotMatch(requestHuman.content, /# 提案の種類/u)
})

test('loop prompt: 使っている好みだけを出所つきで見せ、許可や承認を広げる根拠にさせない', () => {
  function promptWith(input: { preferences?: readonly LoopPreference[] }) {
    return buildDecisionPrompt({
      goals: [goalFixture()],
      settings: defaultState().settings,
      observation: observationFixture(),
      recentRuns: [],
      nowMs: NOW_MS,
      ...input,
    })
  }

  const active = {
    id: 'pref-00000001',
    text: '小さい PR に分ける',
    source: 'issue #10',
    supersedes: null,
    createdAt: '2026-12-30T00:00:00.000Z',
    endedAt: null,
    retireReason: null,
  } satisfies LoopPreference
  const prompt = promptWith({
    preferences: [
      {
        ...active,
        id: 'pref-00000002',
        text: '取り下げた文面',
        endedAt: '2026-12-31T00:00:00.000Z',
        retireReason: '不要になった',
      },
      active,
    ],
  })

  assert.match(
    prompt,
    /^# 人が登録した好み（全 goal 共通）\n- 小さい PR に分ける（出所: issue #10 \/ 登録: 2026-12-30T00:00:00\.000Z）\n/mu,
  )
  assert.match(prompt, /goal の許可を広げる根拠や、人間の承認を省く根拠にはしません/u)
  assert.doesNotMatch(prompt, /取り下げた文面/u)
  // 好みが無ければ、prompt はこれまでと変わらない
  assert.equal(promptWith({ preferences: [] }), promptWith({}))
  assert.doesNotMatch(promptWith({}), /人が登録した好み/u)
})
