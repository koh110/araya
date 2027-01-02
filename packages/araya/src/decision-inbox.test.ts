import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { test } from 'vite-plus/test'

import {
  defaultState,
  proposalKeyOf,
  proposalQuestionIdOf,
  type LoopGoal,
  type LoopInjectRequest,
  type LoopProposal,
  type LoopProposalContext,
} from './loop/model.ts'
import {
  readLoopState,
  readLoopStateJson,
  replaceLoopStateJson,
  upsertProposal,
  writeLoopState,
} from './loop/store.ts'
import {
  archiveAnsweredLoopDecisionInboxItems,
  answerDecisionInboxQuestion,
  archiveDecisionInboxItem,
  decisionInboxAnswerErrorCodeOf,
  listDecisionInbox,
  listPaseoDecisionInbox,
  listPaseoDecisionInboxArchive,
  type DecisionInboxAnswerInput,
} from './decision-inbox.ts'
import { openProjectActionStore, projectActionStorePath } from './loop/project-actions.ts'
import {
  decisionInboxArchiveSnapshotSchema,
  decisionInboxSnapshotSchema,
} from '../../paseo-session-monitor/shared/monitor.ts'

const NOW_MS = Date.parse('2026-12-13T12:00:00.000Z')
const execFileAsync = promisify(execFile)
const ARCHIVED_PROPOSAL_MIGRATION_SCRIPT = fileURLToPath(
  new URL('../../../scripts/migrate-archived-loop-proposals.mjs', import.meta.url),
)

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-decision-inbox-'))
  const dataDir = path.join(root, 'araya')
  await fs.mkdir(dataDir, { recursive: true })
  return { root, dataDir }
}

function listInbox(
  f: { root: string; dataDir: string },
  input: { cursor?: string | null; limit?: number; legacyPaseoHome?: string } = {},
) {
  return listDecisionInbox(f.dataDir, {
    nowMs: NOW_MS,
    legacyPaseoHome: input.legacyPaseoHome ?? path.join(f.root, 'no-legacy-paseo'),
    ...input,
  })
}

async function assertKeepsLoopState(dataDir: string, expected: unknown, run: () => Promise<void>) {
  await run()
  assert.deepEqual(await readLoopState(dataDir), expected)
}

function goal(overrides: Partial<LoopGoal> = {}) {
  return {
    key: 'review-me',
    objective: 'プロジェクトの継続可否を確認する',
    scope: ['github:koh110/araya'],
    constraints: [],
    status: 'paused',
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    reviewAt: '2026-12-12T00:00:00.000Z',
    lastPatrolAt: null,
    ...overrides,
  } satisfies LoopGoal
}

function proposal(overrides: Partial<LoopProposal> = {}) {
  return {
    key: 'proposal-key',
    decision: 'request_human',
    goalKeys: ['review-me'],
    reason: '優先順位を選んでください',
    createdAt: '2026-12-11T00:00:00.000Z',
    updatedAt: '2026-12-12T00:00:00.000Z',
    lastReminderAt: null,
    reminders: 0,
    expiresAt: '2026-12-14T00:00:00.000Z',
    status: 'open',
    evidenceOccurrenceKeys: ['loop:2026-12-11T00:00:00.000Z'],
    context: proposalContextFixture(),
    ...overrides,
  } satisfies LoopProposal
}

function proposalContextFixture(overrides: Partial<LoopProposalContext> = {}) {
  return {
    observedAt: '2026-12-13T11:00:00.000Z',
    checkedAt: '2026-12-13T11:55:00.000Z',
    questions: [
      {
        question: 'PR #187 の conflict を解消してよいですか？',
        items: [
          {
            label: 'PR #187',
            url: 'https://github.com/koh110/araya/pull/187',
            observedState: 'OPEN',
            currentState: 'OPEN・mergeStateStatus CONFLICTING・updatedAt 2026-12-13T10:00:00.000Z',
            baselineKey: 'baseline-187',
            checkedAt: '2026-12-13T11:55:00.000Z',
            status: 'active',
            verification: {
              status: 'verified',
              lastAttemptAt: '2026-12-13T11:55:00.000Z',
              lastVerifiedAt: '2026-12-13T11:55:00.000Z',
              failureCode: null,
            },
          },
        ],
        choices: [
          { id: 'a', meaning: 'この PR を rebase して conflict を解消する' },
          { id: 'b', meaning: '変更せず author の対応を待つ' },
        ],
        ask: 'この判断が欲しい: PR #187 を rebase してよいか。',
        recommendation: { choiceId: 'a', reason: '変更範囲がこの PR に限定されるため' },
        status: 'active',
        statusReason: null,
        statusReasonCode: null,
        manuallyReviewedAt: null,
      },
    ],
    ...overrides,
  } satisfies LoopProposalContext
}

// 対象の状態を確認できず、すべての質問が stale になった判断文脈（期限内でも応答できない）
function staleProposalContext() {
  const base = proposalContextFixture()
  return {
    ...base,
    questions: base.questions.map((question) => {
      return {
        ...question,
        items: question.items.map((item) => {
          return {
            ...item,
            status: 'stale' as const,
            verification: {
              status: 'review_required' as const,
              lastAttemptAt: item.verification.lastAttemptAt,
              lastVerifiedAt: item.verification.lastVerifiedAt,
              failureCode: null,
            },
          }
        }),
        status: 'stale' as const,
        statusReason: '対象の状態が変化したか、現在状態を再確認できません',
        statusReasonCode: 'manual-review' as const,
      }
    }),
  } satisfies LoopProposalContext
}

function agentDecision(overrides: Record<string, unknown> = {}) {
  return {
    id: 'f7c02ed4-34cb-4d95-8c3f-9c912294a9f9',
    agentName: 'Hermes agent',
    title: '調査対象の確認',
    question: 'この変更を進めてよいですか？',
    context: '実装前の確認です。',
    choices: [{ id: 'yes', label: '進める', reply: '進めてください' }],
    createdAt: '2026-12-11T00:00:00.000Z',
    status: 'pending',
    ...overrides,
  }
}

async function writeAgentDecision(dataDir: string, request: unknown, outcome?: unknown) {
  const directory = path.join(dataDir, 'decision-inbox', 'agent-decisions')
  await fs.mkdir(directory, { recursive: true })
  const id =
    typeof request === 'object' && request !== null && 'id' in request
      ? String(request.id)
      : 'invalid'
  await fs.writeFile(path.join(directory, `${id}.json`), JSON.stringify(request))
  if (outcome !== undefined) {
    await fs.writeFile(path.join(directory, `${id}.outcome.json`), JSON.stringify(outcome))
  }
}

test('decision inbox: open / expired proposal と期限到来 goal review を source key 付きで列挙する', async () => {
  const f = await fixture()
  try {
    await writeLoopState(f.dataDir, {
      ...defaultState(),
      goals: [goal(), goal({ key: 'future', reviewAt: '2026-12-14T00:00:00.000Z' })],
      proposals: [proposal(), proposal({ key: 'stale', expiresAt: '2026-12-12T00:00:00.000Z' })],
    })
    const result = await listInbox(f)
    assert.equal(result.complete, true)
    assert.equal(result.totalUnresolved, 3)
    assert.deepEqual(
      result.items.map((item) => {
        return [item.source, item.status]
      }),
      [
        ['goal-review', 'pending'],
        ['loop-proposal', 'pending'],
        ['loop-proposal', 'stale'],
      ],
    )
    assert.equal(result.items[1]?.question, 'Q1: PR #187 を rebase してよいか。')
    assert.equal(result.items[2]?.sourceKey, 'stale')
    assert.equal(result.items[0]?.dueAt, '2026-12-12T00:00:00.000Z')
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('decision inbox: loop proposal に対象 URL・実測状態・選択肢・推奨・判断依頼を表示する', async () => {
  const f = await fixture()
  try {
    await writeLoopState(f.dataDir, {
      ...defaultState(),
      proposals: [proposal()],
    })

    const item = (await listInbox(f)).items.find((entry) => {
      return entry.source === 'loop-proposal'
    })
    assert.ok(item)
    assert.equal(item.status, 'pending')
    assert.match(item.context, /https:\/\/github\.com\/koh110\/araya\/pull\/187/u)
    assert.match(item.context, /OPEN・mergeStateStatus CONFLICTING/u)
    assert.match(item.context, /\(a\) この PR を rebase して conflict を解消する/u)
    assert.match(item.context, /推奨: \(a\).*変更範囲がこの PR に限定されるため/u)
    assert.match(item.context, /この判断が欲しい: Q1: PR #187 を rebase してよいか/u)
    assert.equal(item.choices.length, 2)
    assert.match(item.choices[0]?.label ?? '', /Q1 \(a\)/u)
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('decision inbox: stale 質問を無効と表示し、resolved 質問の選択肢を除く', async () => {
  const f = await fixture()
  try {
    const base = proposalContextFixture()
    const baseQuestion = base.questions[0]
    assert.ok(baseQuestion)
    await writeLoopState(f.dataDir, {
      ...defaultState(),
      proposals: [
        proposal({
          context: {
            ...base,
            questions: [
              {
                ...baseQuestion,
                question: '古い PR conflict の判断',
                items: baseQuestion.items.map((item) => {
                  return {
                    ...item,
                    currentState: 'CLOSED・updatedAt 2026-12-13T11:58:00.000Z',
                    status: 'stale' as const,
                    verification: {
                      status: 'verified' as const,
                      lastAttemptAt: '2026-12-13T11:58:00.000Z',
                      lastVerifiedAt: '2026-12-13T11:58:00.000Z',
                      failureCode: null,
                    },
                  }
                }),
                status: 'stale' as const,
                statusReason: '対象 PR が更新されました',
                statusReasonCode: 'decision-relevant-change' as const,
              },
              {
                ...baseQuestion,
                question: 'issue #199 の flaky test を再調査しますか？',
                items: baseQuestion.items.map((item) => {
                  return {
                    ...item,
                    label: 'Issue #199',
                    url: 'https://github.com/koh110/araya/issues/199',
                    currentState: 'OPEN・updatedAt 2026-12-13T11:55:00.000Z',
                  }
                }),
                choices: [
                  { id: 'a' as const, meaning: 'CI を再実行し flaky test の原因を調べる' },
                  { id: 'b' as const, meaning: '今回は追加調査をせず次回の失敗を待つ' },
                ],
                recommendation: {
                  choiceId: 'a' as const,
                  reason: '再発時の原因切り分けを早められるため',
                },
                ask: 'この判断が欲しい: Issue #199 の調査を承認するか。',
              },
              {
                ...baseQuestion,
                question: '別セッションで解決済みの質問',
                items: baseQuestion.items.map((item) => {
                  return { ...item, status: 'resolved' as const }
                }),
                status: 'resolved' as const,
              },
            ],
          },
        }),
      ],
    })

    const item = (await listInbox(f)).items.find((entry) => {
      return entry.source === 'loop-proposal'
    })
    assert.ok(item)
    assert.equal(item.status, 'pending')
    assert.match(item.context, /質問 Q1 \[stale\]/u)
    assert.match(item.context, /選択肢（この質問は stale のため無効）/u)
    assert.match(item.context, /Q2: Issue #199 の調査を承認するか/u)
    assert.doesNotMatch(item.context, /別セッションで解決済み/u)
    assert.equal(item.choices.length, 2)
    assert.match(item.choices[0]?.id ?? '', /^q2-a$/u)
    assert.doesNotMatch(
      item.choices
        .map((choice) => {
          return choice.label
        })
        .join('\n'),
      /rebase/u,
    )
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('decision inbox: legacy stale の確認要否と保留中の回答requestを投影する', async () => {
  const f = await fixture()
  try {
    const proposalKey = 'legacy-review-proposal'
    const requestKey = `loop-inject:${proposalKey}:1`
    await writeLoopState(f.dataDir, {
      ...defaultState(),
      proposals: [
        proposal({
          key: proposalKey,
          context: staleProposalContext(),
        }),
      ],
      injectRequests: [
        {
          key: requestKey,
          requestId: requestKey,
          proposalKey,
          decision: 'dispatch',
          goalKeys: ['review-me'],
          authorizedBy: 'human',
          authorizedAt: '2026-12-13T11:58:00.000Z',
          status: 'awaiting_verification',
          attempts: 0,
          createdAt: '2026-12-13T11:58:00.000Z',
          updatedAt: '2026-12-13T11:58:00.000Z',
          injectedAt: null,
          lastError: null,
          deliveredEvidenceKey: null,
          patrolGoalKey: null,
          verificationAcknowledgedAt: null,
        },
      ],
    })

    const item = (await listInbox(f)).items.find((entry) => {
      return entry.source === 'loop-proposal'
    })
    assert.ok(item)
    assert.equal(item.status, 'stale')
    assert.equal(item.verificationStatus, 'review_required')
    assert.equal(item.executionStatus, 'awaiting_verification')
    assert.equal(item.lastAttemptAt, '2026-12-13T11:55:00.000Z')
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('loop state JSON: 明示的に全質問を stale にすると proposal も archived になる', async () => {
  const f = await fixture()
  try {
    await writeLoopState(f.dataDir, {
      ...defaultState(),
      proposals: [proposal()],
    })
    const snapshot = await readLoopStateJson(f.dataDir)
    const edited: {
      proposals: Array<{
        status: string
        context: {
          questions: Array<{
            status: string
            statusReason: string | null
            items: Array<{ status: string }>
          }>
        }
      }>
    } = JSON.parse(snapshot.json)
    const question = edited.proposals[0]!.context.questions[0]!
    question.status = 'stale'
    question.statusReason = 'ユーザーが stale を明示'
    for (const item of question.items) item.status = 'stale'

    assert.equal(
      JSON.parse(
        (await replaceLoopStateJson(f.dataDir, JSON.stringify(edited), snapshot.revision)).json,
      ).proposals[0]?.status,
      'archived',
    )
    assert.equal((await readLoopState(f.dataDir)).proposals[0]?.status, 'archived')
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('decision inbox: retired / 未到来 goal と resolved / archived proposal は一覧に出さない', async () => {
  const f = await fixture()
  try {
    await writeLoopState(f.dataDir, {
      ...defaultState(),
      goals: [
        goal({ key: 'retired', status: 'retired' }),
        goal({ key: 'future', reviewAt: '2026-12-14T00:00:00.000Z' }),
      ],
      proposals: [
        proposal({ status: 'resolved' }),
        proposal({ key: 'archived', status: 'archived' }),
      ],
    })
    const result = await listInbox(f)
    assert.equal(result.complete, true)
    assert.equal(result.totalUnresolved, 0)
    assert.deepEqual(result.items, [])
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('decision inbox: agent の pending / timeout request を列挙し answered は除外する', async () => {
  const f = await fixture()
  try {
    await writeAgentDecision(f.dataDir, agentDecision())
    await writeAgentDecision(
      f.dataDir,
      agentDecision({ id: 'a0b59013-21e5-4b26-9aa6-a2d68846cf3a', title: '期限切れ依頼' }),
      { status: 'expired' },
    )
    await writeAgentDecision(
      f.dataDir,
      agentDecision({ id: '62d42f17-90d3-4a14-a437-e4ffae21ee8d', title: '回答済み' }),
      { status: 'answered', answer: '進めてください' },
    )
    const result = await listInbox(f)
    assert.equal(result.complete, true)
    assert.equal(result.totalUnresolved, 2)
    assert.deepEqual(
      result.items.map((item) => {
        return item.status
      }),
      ['stale', 'pending'],
    )
    assert.equal(result.items[0]?.source, 'agent-decision')
    assert.equal(result.items[0]?.title, '期限切れ依頼')
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('decision inbox: legacy pending / expired / answered records を残したまま import する', async () => {
  const f = await fixture()
  const legacyHome = path.join(f.root, 'legacy-paseo')
  const legacyDir = path.join(legacyHome, 'plugin-data', 'confirmation-center', 'agent-decisions')
  try {
    await fs.mkdir(legacyDir, { recursive: true })
    await fs.writeFile(
      path.join(legacyDir, `${agentDecision().id}.json`),
      JSON.stringify(agentDecision()),
    )
    const expired = agentDecision({
      id: 'a0b59013-21e5-4b26-9aa6-a2d68846cf3a',
      title: '期限切れ依頼',
    })
    await fs.writeFile(path.join(legacyDir, `${expired.id}.json`), JSON.stringify(expired))
    await fs.writeFile(
      path.join(legacyDir, `${expired.id}.outcome.json`),
      JSON.stringify({ status: 'expired' }),
    )
    const answered = agentDecision({
      id: '62d42f17-90d3-4a14-a437-e4ffae21ee8d',
      title: '回答済み',
    })
    await fs.writeFile(path.join(legacyDir, `${answered.id}.json`), JSON.stringify(answered))
    await fs.writeFile(
      path.join(legacyDir, `${answered.id}.outcome.json`),
      JSON.stringify({ status: 'answered', answer: '進めてください' }),
    )
    const input = { legacyPaseoHome: legacyHome }
    const result = await listInbox(f, input)
    assert.equal(result.complete, true)
    assert.equal(result.totalUnresolved, 2)
    assert.deepEqual(
      result.items.map((item) => {
        return item.status
      }),
      ['stale', 'pending'],
    )
    assert.equal(result.items[1]?.owner, 'Hermes agent')
    assert.equal(
      await fs.readFile(path.join(legacyDir, `${agentDecision().id}.json`), 'utf8'),
      JSON.stringify(agentDecision()),
    )
    assert.equal(
      JSON.parse(
        await fs.readFile(
          path.join(f.dataDir, 'decision-inbox', 'agent-decisions', `${agentDecision().id}.json`),
          'utf8',
        ),
      ).id,
      agentDecision().id,
    )
    assert.equal((await listInbox(f, input)).totalUnresolved, 2)
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('decision inbox: malformed source record produces partial/unknown instead of false zero', async () => {
  const f = await fixture()
  try {
    const directory = path.join(f.dataDir, 'decision-inbox', 'agent-decisions')
    await fs.mkdir(directory, { recursive: true })
    await fs.writeFile(path.join(directory, 'broken.json'), '{broken')
    const result = await listInbox(f)
    assert.equal(result.complete, false)
    assert.equal(
      result.sources.find((source) => {
        return source.source === 'agent-decision'
      })?.available,
      false,
    )
    assert.match(
      result.sources.find((source) => {
        return source.source === 'agent-decision'
      })?.warnings[0] ?? '',
      /読み込めません/u,
    )
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('decision inbox: pages stable IDs with a cursor and rejects invalid bounds', async () => {
  const f = await fixture()
  try {
    await writeAgentDecision(f.dataDir, agentDecision())
    await writeAgentDecision(
      f.dataDir,
      agentDecision({
        id: 'a0b59013-21e5-4b26-9aa6-a2d68846cf3a',
        createdAt: '2026-12-12T00:00:00.000Z',
      }),
    )
    const first = await listInbox(f, { limit: 1 })
    assert.equal(first.items.length, 1)
    assert.notEqual(first.nextCursor, null)
    const second = await listInbox(f, { limit: 1, cursor: first.nextCursor })
    assert.equal(second.items.length, 1)
    assert.notEqual(first.items[0]?.id, second.items[0]?.id)
    await assert.rejects(listInbox(f, { limit: 0 }), /decision_inbox_invalid_limit/u)
    await assert.rejects(listInbox(f, { cursor: 'not-a-cursor' }), /decision_inbox_invalid_cursor/u)
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('decision inbox: pagination includes every goal with tied timestamps exactly once', async () => {
  const f = await fixture()
  try {
    await writeLoopState(f.dataDir, {
      ...defaultState(),
      goals: [goal({ key: 'a' }), goal({ key: 'a0' })],
    })

    const unpaged = await listInbox(f)
    assert.equal(unpaged.totalUnresolved, 2)
    assert.equal(unpaged.items.length, 2)
    const first = await listInbox(f, { limit: 1 })
    assert.equal(first.totalUnresolved, 2)
    assert.equal(first.items.length, 1)
    assert.notEqual(first.nextCursor, null)
    const second = await listInbox(f, { limit: 1, cursor: first.nextCursor })
    assert.equal(second.totalUnresolved, 2)
    assert.equal(second.items.length, 1)
    assert.equal(second.nextCursor, null)

    const pagedIds = [...first.items, ...second.items].map((item) => {
      return item.id
    })
    assert.equal(new Set(pagedIds).size, 2)
    assert.deepEqual(
      pagedIds,
      unpaged.items.map((item) => {
        return item.id
      }),
    )
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('decision inbox: archive moves stale items, closes Loop proposals, and preserves request records', async () => {
  const f = await fixture()
  try {
    await writeLoopState(f.dataDir, {
      ...defaultState(),
      proposals: [
        proposal({ key: 'expired', expiresAt: '2026-12-12T00:00:00.000Z' }),
        proposal({ key: 'open', status: 'open' }),
      ],
    })
    const expired = agentDecision({
      id: 'a0b59013-21e5-4b26-9aa6-a2d68846cf3a',
      title: '期限切れ依頼',
    })
    await writeAgentDecision(f.dataDir, expired, { status: 'expired' })

    const loopItemId = 'loop-proposal:expired:2026-12-11T00:00:00.000Z'
    const agentItemId = `agent-decision:${expired.id}`
    await archiveDecisionInboxItem(
      f.dataDir,
      loopItemId,
      NOW_MS,
      path.join(f.root, 'no-legacy-paseo'),
    )
    await archiveDecisionInboxItem(
      f.dataDir,
      agentItemId,
      NOW_MS,
      path.join(f.root, 'no-legacy-paseo'),
    )

    const inbox = await listPaseoDecisionInbox(f.dataDir, {
      nowMs: NOW_MS,
      legacyPaseoHome: path.join(f.root, 'no-legacy-paseo'),
    })
    assert.deepEqual(
      inbox.items.map((item) => {
        return item.sourceKey
      }),
      ['open'],
    )
    assert.equal(inbox.totalUnresolved, 1)

    const archive = await listPaseoDecisionInboxArchive(f.dataDir, { nowMs: NOW_MS })
    assert.equal(archive.totalArchived, 2)
    assert.deepEqual(
      new Set(
        archive.items.map((entry) => {
          return entry.item.id
        }),
      ),
      new Set([loopItemId, agentItemId]),
    )
    assert.equal(archive.items[0]?.archivedAt, new Date(NOW_MS).toISOString())
    const archiveDirectory = path.join(
      f.dataDir,
      'plugin-data',
      'session-monitor',
      'decision-inbox-archive',
    )
    const archiveFiles = await fs.readdir(archiveDirectory)
    assert.equal(archiveFiles.length, 2)
    assert.ok(
      archiveFiles.every((file) => {
        return /^[0-9a-f]{64}\.json$/u.test(file)
      }),
    )
    assert.equal((await fs.stat(archiveDirectory)).mode & 0o777, 0o700)
    assert.equal((await fs.stat(path.join(archiveDirectory, archiveFiles[0]!))).mode & 0o777, 0o600)

    assert.equal(
      JSON.parse(
        await fs.readFile(path.join(f.dataDir, 'loop', 'state.json'), 'utf8'),
      ).proposals.find((item: { key: string }) => {
        return item.key === 'expired'
      }).status,
      'archived',
    )
    assert.equal(
      JSON.parse(
        await fs.readFile(
          path.join(f.dataDir, 'decision-inbox', 'agent-decisions', `${expired.id}.outcome.json`),
          'utf8',
        ),
      ).status,
      'expired',
    )

    await Promise.all([
      archiveDecisionInboxItem(
        f.dataDir,
        loopItemId,
        NOW_MS + 1,
        path.join(f.root, 'no-legacy-paseo'),
      ),
      archiveDecisionInboxItem(
        f.dataDir,
        loopItemId,
        NOW_MS + 2,
        path.join(f.root, 'no-legacy-paseo'),
      ),
    ])
    const repeated = await listPaseoDecisionInboxArchive(f.dataDir, { nowMs: NOW_MS + 1 })
    assert.equal(repeated.totalArchived, 2)
    assert.equal(
      repeated.items.find((entry) => {
        return entry.item.id === loopItemId
      })?.archivedAt,
      new Date(NOW_MS).toISOString(),
    )

    await assert.rejects(
      archiveDecisionInboxItem(
        f.dataDir,
        'loop-proposal:open:2026-12-11T00:00:00.000Z',
        NOW_MS,
        path.join(f.root, 'no-legacy-paseo'),
      ),
      /回答できない/u,
    )
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('decision inbox: archiving an explicitly stale open proposal makes the owner record terminal', async () => {
  const f = await fixture()
  try {
    const context = proposalContextFixture()
    context.questions[0]!.status = 'stale'
    context.questions[0]!.statusReason = 'ユーザーが stale を明示'
    for (const item of context.questions[0]!.items) item.status = 'stale'
    await writeLoopState(f.dataDir, {
      ...defaultState(),
      proposals: [proposal({ key: 'stale-open', context })],
    })

    const itemId = 'loop-proposal:stale-open:2026-12-11T00:00:00.000Z'
    await archiveDecisionInboxItem(f.dataDir, itemId, NOW_MS, path.join(f.root, 'no-legacy-paseo'))

    assert.equal(
      JSON.parse(
        await fs.readFile(path.join(f.dataDir, 'loop', 'state.json'), 'utf8'),
      ).proposals.find((entry: { key: string }) => {
        return entry.key === 'stale-open'
      })?.status,
      'archived',
    )
    assert.equal((await listPaseoDecisionInbox(f.dataDir, { nowMs: NOW_MS })).totalUnresolved, 0)
    assert.ok(
      (await listPaseoDecisionInboxArchive(f.dataDir, { nowMs: NOW_MS })).items.some((entry) => {
        return entry.item.id === itemId
      }),
    )
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('decision inbox: archive rejects unknown sources and fails closed on unavailable or corrupt data', async () => {
  const f = await fixture()
  try {
    await writeLoopState(f.dataDir, {
      ...defaultState(),
      goals: [goal()],
      proposals: [proposal({ key: 'expired', expiresAt: '2026-12-12T00:00:00.000Z' })],
    })
    const legacyPaseoHome = path.join(f.root, 'no-legacy-paseo')

    await assert.rejects(
      archiveDecisionInboxItem(f.dataDir, 'goal-review:review-me', NOW_MS, legacyPaseoHome),
      /回答できない/u,
    )
    await assert.rejects(
      archiveDecisionInboxItem(
        f.dataDir,
        'loop-proposal:missing:2026-12-11T00:00:00.000Z',
        NOW_MS,
        legacyPaseoHome,
      ),
      /確認できない/u,
    )

    await fs.writeFile(path.join(f.dataDir, 'loop', 'state.json'), '{broken')
    await assert.rejects(
      archiveDecisionInboxItem(
        f.dataDir,
        'loop-proposal:expired:2026-12-11T00:00:00.000Z',
        NOW_MS,
        legacyPaseoHome,
      ),
      /確認できない/u,
    )

    const archiveDirectory = path.join(
      f.dataDir,
      'plugin-data',
      'session-monitor',
      'decision-inbox-archive',
    )
    await fs.mkdir(archiveDirectory, { recursive: true })
    await fs.writeFile(path.join(archiveDirectory, 'corrupt.json'), '{broken')
    await assert.rejects(
      listPaseoDecisionInboxArchive(f.dataDir, { nowMs: NOW_MS }),
      /decision_inbox_archive_invalid/u,
    )
    await assert.rejects(
      listPaseoDecisionInbox(f.dataDir, { nowMs: NOW_MS, legacyPaseoHome }),
      /decision_inbox_archive_invalid/u,
    )
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('decision inbox: concurrent archive operations retain every item and pagination is stable', async () => {
  const f = await fixture()
  try {
    await writeLoopState(f.dataDir, {
      ...defaultState(),
      proposals: [
        proposal({ key: 'expired-a', expiresAt: '2026-12-12T00:00:00.000Z' }),
        proposal({ key: 'expired-b', expiresAt: '2026-12-12T00:00:00.000Z' }),
      ],
    })
    const legacyPaseoHome = path.join(f.root, 'no-legacy-paseo')
    await Promise.all([
      archiveDecisionInboxItem(
        f.dataDir,
        'loop-proposal:expired-a:2026-12-11T00:00:00.000Z',
        NOW_MS,
        legacyPaseoHome,
      ),
      archiveDecisionInboxItem(
        f.dataDir,
        'loop-proposal:expired-b:2026-12-11T00:00:00.000Z',
        NOW_MS,
        legacyPaseoHome,
      ),
    ])

    const inbox = await listPaseoDecisionInbox(f.dataDir, { nowMs: NOW_MS, legacyPaseoHome })
    assert.equal(inbox.totalUnresolved, 0)
    assert.deepEqual(inbox.items, [])

    const first = await listPaseoDecisionInboxArchive(f.dataDir, { nowMs: NOW_MS, limit: 1 })
    assert.equal(first.totalArchived, 2)
    assert.equal(first.items.length, 1)
    assert.notEqual(first.nextCursor, null)
    const second = await listPaseoDecisionInboxArchive(f.dataDir, {
      nowMs: NOW_MS,
      limit: 1,
      cursor: first.nextCursor,
    })
    assert.equal(second.items.length, 1)
    assert.equal(second.nextCursor, null)
    assert.equal(
      new Set(
        [...first.items, ...second.items].map((entry) => {
          return entry.item.id
        }),
      ).size,
      2,
    )
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('decision inbox: 同じ proposal key の stale は最新の 1 件へ集約し、古い提案を件数で注記する', async () => {
  const f = await fixture()
  try {
    const key = proposalKeyOf({ goalKeys: ['review-me'], decision: 'investigate' })
    await writeLoopState(f.dataDir, {
      ...defaultState(),
      proposals: [
        // 期限（TTL）が過ぎた提案
        proposal({
          key,
          decision: 'investigate',
          createdAt: '2026-12-08T00:00:00.000Z',
          updatedAt: '2026-12-08T00:00:00.000Z',
          expiresAt: '2026-12-09T00:00:00.000Z',
        }),
        // 期限内だが、対象の状態を確認できず質問が stale になった提案
        proposal({
          key,
          decision: 'investigate',
          createdAt: '2026-12-10T00:00:00.000Z',
          updatedAt: '2026-12-10T00:00:00.000Z',
          context: staleProposalContext(),
        }),
        proposal({
          key,
          decision: 'investigate',
          createdAt: '2026-12-12T00:00:00.000Z',
          updatedAt: '2026-12-12T00:00:00.000Z',
          context: staleProposalContext(),
        }),
      ],
    })

    const result = await listInbox(f)
    assert.equal(result.complete, true)
    assert.equal(result.totalUnresolved, 1)
    assert.deepEqual(
      result.items.map((item) => {
        return [item.id, item.status]
      }),
      [[`loop-proposal:${key}:2026-12-12T00:00:00.000Z`, 'stale']],
    )
    assert.match(result.items[0]?.context ?? '', /過去の提案 2 件/u)
    assert.match(result.items[0]?.context ?? '', /最も古い提案: 2026-12-08T00:00:00\.000Z/u)

    const paged = await listInbox(f, { limit: 1 })
    assert.equal(paged.totalUnresolved, 1)
    assert.equal(paged.nextCursor, null)

    // 集約は一覧の表示だけで、判断元の記録は変更しない
    const saved = JSON.parse(await fs.readFile(path.join(f.dataDir, 'loop', 'state.json'), 'utf8'))
    assert.equal(saved.proposals.length, 3)
    assert.ok(
      saved.proposals.every((entry: { status: string }) => {
        return entry.status === 'open'
      }),
    )
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('decision inbox: 同じ key に応答できる pending があれば隠さず、stale だけを集約する', async () => {
  const f = await fixture()
  try {
    const key = proposalKeyOf({ goalKeys: ['review-me'], decision: 'request_human' })
    await writeLoopState(f.dataDir, {
      ...defaultState(),
      proposals: [
        proposal({
          key,
          createdAt: '2026-12-10T00:00:00.000Z',
          updatedAt: '2026-12-10T00:00:00.000Z',
          context: staleProposalContext(),
        }),
        proposal({
          key,
          createdAt: '2026-12-12T00:00:00.000Z',
          updatedAt: '2026-12-12T00:00:00.000Z',
        }),
      ],
    })
    const newer = await listInbox(f)
    assert.deepEqual(
      newer.items.map((item) => {
        return [item.id, item.status]
      }),
      [[`loop-proposal:${key}:2026-12-12T00:00:00.000Z`, 'pending']],
    )
    assert.equal(newer.items[0]?.choices.length, 2)
    assert.match(newer.items[0]?.context ?? '', /過去の提案 1 件/u)

    // pending より新しい stale があっても、応答できる pending を一覧から外さない
    await writeLoopState(f.dataDir, {
      ...defaultState(),
      proposals: [
        proposal({
          key,
          createdAt: '2026-12-10T00:00:00.000Z',
          updatedAt: '2026-12-10T00:00:00.000Z',
        }),
        proposal({
          key,
          createdAt: '2026-12-12T00:00:00.000Z',
          updatedAt: '2026-12-12T00:00:00.000Z',
          context: staleProposalContext(),
        }),
      ],
    })
    const older = await listInbox(f)
    assert.deepEqual(
      older.items.map((item) => {
        return [item.id, item.status]
      }),
      [[`loop-proposal:${key}:2026-12-10T00:00:00.000Z`, 'pending']],
    )
    assert.equal(older.items[0]?.choices.length, 2)
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('decision inbox: 同じ key・質問・選択肢の pending proposal を1件に集約する', async () => {
  const f = await fixture()
  try {
    const key = proposalKeyOf({ goalKeys: ['review-me'], decision: 'request_human' })
    const base = proposalContextFixture()
    await writeLoopState(f.dataDir, {
      ...defaultState(),
      proposals: [
        proposal({
          key,
          createdAt: '2026-12-10T00:00:00.000Z',
          updatedAt: '2026-12-10T00:00:00.000Z',
        }),
        proposal({
          key,
          createdAt: '2026-12-11T00:00:00.000Z',
          updatedAt: '2026-12-11T00:00:00.000Z',
          context: {
            ...base,
            questions: base.questions.map((question, index) => {
              if (index !== 0) return question
              return { ...question, ask: 'この判断が欲しい: PR #187 を  rebase してよいか。' }
            }),
          },
        }),
      ],
    })

    const result = await listInbox(f)
    assert.equal(result.totalUnresolved, 1)
    assert.deepEqual(
      result.items.map((item) => {
        return [item.id, item.status]
      }),
      [[`loop-proposal:${key}:2026-12-11T00:00:00.000Z`, 'pending']],
    )
    assert.equal(result.items[0]?.choices.length, 2)
    assert.match(result.items[0]?.context ?? '', /過去の提案 1 件/u)
    assert.match(result.items[0]?.context ?? '', /最も古い提案: 2026-12-10T00:00:00\.000Z/u)

    const saved = JSON.parse(await fs.readFile(path.join(f.dataDir, 'loop', 'state.json'), 'utf8'))
    assert.equal(saved.proposals.length, 2)
    assert.ok(
      saved.proposals.every((entry: { status: string }) => {
        return entry.status === 'open'
      }),
    )
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('decision inbox: 同じ key でも質問または順序付き選択肢が違う pending proposal はまとめない', async () => {
  const f = await fixture()
  try {
    const key = proposalKeyOf({ goalKeys: ['review-me'], decision: 'request_human' })
    const base = proposalContextFixture()
    const question = base.questions[0]
    if (question === undefined) throw new Error('proposal fixture needs an active question')
    await writeLoopState(f.dataDir, {
      ...defaultState(),
      proposals: [
        base,
        {
          ...base,
          questions: [
            {
              ...question,
              choices: [
                { id: 'a' as const, meaning: 'この PR を merge する' },
                { id: 'b' as const, meaning: 'author の対応を待つ' },
              ],
            },
          ],
        },
        {
          ...base,
          questions: [
            {
              ...question,
              choices: [...question.choices].reverse(),
            },
          ],
        },
        {
          ...base,
          questions: [
            {
              ...question,
              question: 'PR #187 を close してもよいですか？',
              ask: 'この判断が欲しい: PR #187 を close してよいか。',
            },
          ],
        },
      ].map((context, index) => {
        const createdAt = `2026-12-${String(10 + index).padStart(2, '0')}T00:00:00.000Z`
        return proposal({ key, createdAt, updatedAt: createdAt, context })
      }),
    })

    const result = await listInbox(f)
    assert.equal(result.totalUnresolved, 4)
    assert.deepEqual(
      result.items.map((item) => {
        return item.status
      }),
      ['pending', 'pending', 'pending', 'pending'],
    )
    assert.ok(
      result.items.every((item) => {
        return !/集約/u.test(item.context)
      }),
    )
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('decision inbox: key が違う確認は、同じ対象を指していても統合しない', async () => {
  const f = await fixture()
  try {
    // どれも同じ PR #187 を指す stale だが、decision または goal 集合が違うので別の確認
    const keys = [
      proposalKeyOf({ goalKeys: ['review-me'], decision: 'investigate' }),
      proposalKeyOf({ goalKeys: ['review-me'], decision: 'request_human' }),
      proposalKeyOf({ goalKeys: ['review-me', 'other'], decision: 'request_human' }),
    ]
    assert.equal(new Set(keys).size, 3)
    await writeLoopState(f.dataDir, {
      ...defaultState(),
      proposals: [
        proposal({
          key: keys[0],
          decision: 'investigate',
          goalKeys: ['review-me'],
          context: staleProposalContext(),
        }),
        proposal({
          key: keys[1],
          decision: 'request_human',
          goalKeys: ['review-me'],
          context: staleProposalContext(),
        }),
        proposal({
          key: keys[2],
          decision: 'request_human',
          goalKeys: ['review-me', 'other'],
          context: staleProposalContext(),
        }),
      ],
    })

    const result = await listInbox(f)
    assert.equal(result.totalUnresolved, 3)
    assert.deepEqual(
      new Set(
        result.items.map((item) => {
          return item.sourceKey
        }),
      ),
      new Set(keys),
    )
    assert.ok(
      result.items.every((item) => {
        return !/集約/u.test(item.context)
      }),
    )
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('decision inbox: resolved の提案は集約の件数に含めず、open の stale を隠さない', async () => {
  const f = await fixture()
  try {
    const key = proposalKeyOf({ goalKeys: ['review-me'], decision: 'dispatch' })
    await writeLoopState(f.dataDir, {
      ...defaultState(),
      proposals: [
        proposal({
          key,
          decision: 'dispatch',
          createdAt: '2026-12-10T00:00:00.000Z',
          context: staleProposalContext(),
        }),
        proposal({
          key,
          decision: 'dispatch',
          createdAt: '2026-12-12T00:00:00.000Z',
          status: 'resolved',
        }),
      ],
    })

    const result = await listInbox(f)
    assert.deepEqual(
      result.items.map((item) => {
        return item.id
      }),
      [`loop-proposal:${key}:2026-12-10T00:00:00.000Z`],
    )
    assert.doesNotMatch(result.items[0]?.context ?? '', /集約/u)
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('decision inbox: 集約した確認をアーカイブしても古い提案は戻らず、取り直された提案は表示される', async () => {
  const f = await fixture()
  try {
    const key = proposalKeyOf({ goalKeys: ['review-me'], decision: 'investigate' })
    const legacyPaseoHome = path.join(f.root, 'no-legacy-paseo')
    function stale(createdAt: string) {
      return proposal({
        key,
        decision: 'investigate',
        createdAt,
        updatedAt: createdAt,
        context: staleProposalContext(),
      })
    }
    await writeLoopState(f.dataDir, {
      ...defaultState(),
      proposals: [stale('2026-12-10T00:00:00.000Z'), stale('2026-12-12T00:00:00.000Z')],
    })

    await archiveDecisionInboxItem(
      f.dataDir,
      `loop-proposal:${key}:2026-12-12T00:00:00.000Z`,
      NOW_MS,
      legacyPaseoHome,
    )
    const archived = await listPaseoDecisionInbox(f.dataDir, { nowMs: NOW_MS, legacyPaseoHome })
    assert.equal(archived.totalUnresolved, 0)
    assert.deepEqual(archived.items, [])

    // 同じ確認が取り直されたら、新しい提案としてもう一度表示する
    await writeLoopState(f.dataDir, {
      ...defaultState(),
      proposals: [
        stale('2026-12-10T00:00:00.000Z'),
        stale('2026-12-12T00:00:00.000Z'),
        stale('2026-12-13T06:00:00.000Z'),
      ],
    })
    const reasked = await listPaseoDecisionInbox(f.dataDir, { nowMs: NOW_MS, legacyPaseoHome })
    assert.deepEqual(
      reasked.items.map((item) => {
        return item.id
      }),
      [`loop-proposal:${key}:2026-12-13T06:00:00.000Z`],
    )
    // アーカイブ済みの 12-12 は一覧に出ていなかったので数えず、集約した 12-10 だけを注記する
    assert.match(reasked.items[0]?.context ?? '', /過去の提案 1 件/u)
    assert.match(reasked.items[0]?.context ?? '', /最も古い提案: 2026-12-10T00:00:00\.000Z/u)
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('decision inbox: アーカイブ済みの提案は集約の件数に数えず、代表のアーカイブで同じ確認をまとめて隠す', async () => {
  const f = await fixture()
  try {
    const key = proposalKeyOf({ goalKeys: ['review-me'], decision: 'investigate' })
    function idOf(createdAt: string) {
      return `loop-proposal:${key}:${createdAt}`
    }
    function stale(createdAt: string) {
      return proposal({
        key,
        decision: 'investigate',
        createdAt,
        updatedAt: createdAt,
        context: staleProposalContext(),
      })
    }
    await writeLoopState(f.dataDir, {
      ...defaultState(),
      proposals: [
        stale('2026-12-08T00:00:00.000Z'),
        stale('2026-12-10T00:00:00.000Z'),
        stale('2026-12-12T00:00:00.000Z'),
      ],
    })
    function list(archivedCreatedAts: string[]) {
      return listDecisionInbox(f.dataDir, {
        nowMs: NOW_MS,
        legacyPaseoHome: path.join(f.root, 'no-legacy-paseo'),
        archivedItemIds: new Set(archivedCreatedAts.map(idOf)),
      })
    }

    // 一覧に出ていた重複だけを数える。古い提案を個別にアーカイブ済みなら、その分は件数に含めない
    const oneArchived = await list(['2026-12-08T00:00:00.000Z'])
    assert.deepEqual(
      oneArchived.items.map((item) => {
        return item.id
      }),
      [idOf('2026-12-12T00:00:00.000Z')],
    )
    assert.match(oneArchived.items[0]?.context ?? '', /過去の提案 1 件/u)
    assert.match(oneArchived.items[0]?.context ?? '', /最も古い提案: 2026-12-10T00:00:00\.000Z/u)

    // 集約する提案がすべてアーカイブ済みなら、集約の注記は付けない
    const allOlderArchived = await list(['2026-12-08T00:00:00.000Z', '2026-12-10T00:00:00.000Z'])
    assert.deepEqual(
      allOlderArchived.items.map((item) => {
        return item.id
      }),
      [idOf('2026-12-12T00:00:00.000Z')],
    )
    assert.doesNotMatch(allOlderArchived.items[0]?.context ?? '', /集約/u)

    // 代表をアーカイブしたら、古い提案を個別にアーカイブしていなくても同じ確認はまとめて隠れる
    const representativeArchived = await list(['2026-12-12T00:00:00.000Z'])
    assert.equal(representativeArchived.totalUnresolved, 0)
    assert.deepEqual(representativeArchived.items, [])
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('decision inbox: アーカイブ済みの stale 提案は再利用せず、新しい提案を別記録として表示する', async () => {
  const f = await fixture()
  try {
    const key = proposalKeyOf({ goalKeys: ['review-me'], decision: 'investigate' })
    const legacyPaseoHome = path.join(f.root, 'no-legacy-paseo')
    const createdAt = '2026-12-12T00:00:00.000Z'
    await writeLoopState(f.dataDir, {
      ...defaultState(),
      proposals: [
        proposal({
          key,
          decision: 'investigate',
          createdAt,
          updatedAt: createdAt,
          context: staleProposalContext(),
        }),
      ],
    })
    await archiveDecisionInboxItem(
      f.dataDir,
      `loop-proposal:${key}:${createdAt}`,
      NOW_MS,
      legacyPaseoHome,
    )
    const archivedProposal = (await readLoopState(f.dataDir)).proposals[0]
    assert.equal(archivedProposal?.status, 'archived')
    assert.ok(archivedProposal)

    // 実際の producer（upsertProposal）で再提案する。同じ時刻を評価時刻にして一覧を読む
    function repropose(context: LoopProposalContext, nowMs: number) {
      return upsertProposal(f.dataDir, {
        key,
        decision: 'investigate',
        goalKeys: ['review-me'],
        reason: '再確認',
        occurrenceKey: `loop:${new Date(nowMs).toISOString()}`,
        nowMs,
        context,
      })
    }
    function list(nowMs: number) {
      return listPaseoDecisionInbox(f.dataDir, { nowMs, legacyPaseoHome })
    }

    // stale な再提案も archived record を変更せず、新しい record として作る
    const quietMs = NOW_MS + 60_000
    assert.equal((await repropose(staleProposalContext(), quietMs)).created, true)
    const afterQuietState = await readLoopState(f.dataDir)
    assert.equal(afterQuietState.proposals.length, 2)
    assert.equal(afterQuietState.proposals[0]?.status, 'archived')
    assert.equal(afterQuietState.proposals[0]?.updatedAt, archivedProposal.updatedAt)
    assert.deepEqual(
      (await list(quietMs)).items.map((item) => {
        return [item.id, item.status]
      }),
      [[`loop-proposal:${key}:${new Date(quietMs).toISOString()}`, 'stale']],
    )

    // 有効な質問を持つ再提案はさらに別 record となり、新しい確認として表示される。archived record は集約しない
    const answerableMs = NOW_MS + 120_000
    assert.equal((await repropose(proposalContextFixture(), answerableMs)).created, true)
    assert.equal((await readLoopState(f.dataDir)).proposals.length, 3)
    const afterAnswerable = await list(answerableMs)
    assert.deepEqual(
      afterAnswerable.items.map((item) => {
        return [item.id, item.status]
      }),
      [[`loop-proposal:${key}:${new Date(answerableMs).toISOString()}`, 'pending']],
    )
    assert.match(afterAnswerable.items[0]?.context ?? '', /過去の提案 1 件/u)
    assert.doesNotMatch(afterAnswerable.items[0]?.context ?? '', /2026-12-12T00:00:00\.000Z/u)
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('decision inbox: 同じ文面の agent decision は依頼ごとに回答・アーカイブが必要なので集約しない', async () => {
  const f = await fixture()
  try {
    // 同じ title・question の依頼を、pending 2 件と期限切れ 2 件で用意する。依頼ごとに待っている producer が違う
    const requests = [
      {
        id: 'f7c02ed4-34cb-4d95-8c3f-9c912294a9f9',
        status: 'pending',
        createdAt: '2026-12-09T00:00:00.000Z',
      },
      {
        id: 'a0b59013-21e5-4b26-9aa6-a2d68846cf3a',
        status: 'pending',
        createdAt: '2026-12-10T00:00:00.000Z',
      },
      {
        id: '0d2c7b1e-8a41-4e6b-9f10-5a3c6d7e8f90',
        status: 'expired',
        createdAt: '2026-12-11T00:00:00.000Z',
      },
      {
        id: '5e9f3a22-7c14-4b8d-a6e0-1b2c3d4e5f60',
        status: 'expired',
        createdAt: '2026-12-12T00:00:00.000Z',
      },
    ]
    for (const request of requests) {
      await writeAgentDecision(f.dataDir, agentDecision(request))
    }

    const result = await listInbox(f)
    assert.equal(result.totalUnresolved, 4)
    assert.deepEqual(
      result.items.map((item) => {
        return [item.sourceKey, item.status]
      }),
      requests.map((request) => {
        return [request.id, request.status === 'expired' ? 'stale' : 'pending']
      }),
    )
    assert.ok(
      result.items.every((item) => {
        return !/集約/u.test(item.context)
      }),
    )
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('decision inbox: 回答で閉じた項目は answered に載り、Paseo monitor が検証する共有 schema を通る', async () => {
  const f = await fixture()
  try {
    await writeLoopState(f.dataDir, { ...defaultState(), proposals: [proposal()] })
    const item = (await listInbox(f)).items.find((entry) => {
      return entry.source === 'loop-proposal'
    })
    const question = item?.questions?.[0]
    assert.ok(item && question)

    // 回答は記録直後は未配送で、Main 会話への配送は非同期に進む
    assert.equal(
      (
        await answerDecisionInboxQuestion(f.dataDir, {
          itemId: item.id,
          questionId: question.id,
          choiceId: 'a',
          text: '',
          requestId: 'paseo-answer:contract',
          correctsAnswerId: null,
          nowMs: NOW_MS,
        })
      ).answer.delivery.status,
      'pending',
    )

    const after = await listDecisionInbox(f.dataDir, {
      nowMs: NOW_MS + 1_000,
      legacyPaseoHome: path.join(f.root, 'no-legacy-paseo'),
    })
    assert.equal(after.items.length, 0, '全質問に回答した項目は未解決の一覧から外れる')
    assert.deepEqual(
      after.answered.map((entry) => {
        return [
          entry.id,
          entry.status,
          entry.questions?.map((answeredQuestion) => {
            return answeredQuestion.answer?.delivery.status
          }),
        ]
      }),
      [[item.id, 'answered', ['pending']]],
    )

    // monitor server は bridge の応答をこの schema で検証し、通らないと一覧全体を「不正」として落とす。
    // 回答のたびに判断待ちの一覧が読めなくなり、配送状況も確認できなくなる
    const parsed = decisionInboxSnapshotSchema.safeParse(JSON.parse(JSON.stringify(after)))
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues))
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('decision inbox: 全質問への回答はアーカイブへ移り、回答本文を保存しない', async () => {
  const f = await fixture()
  try {
    await writeLoopState(f.dataDir, { ...defaultState(), proposals: [proposal()] })
    const item = (await listInbox(f)).items.find((entry) => {
      return entry.source === 'loop-proposal'
    })
    const question = item?.questions?.[0]
    assert.ok(item && question)

    await answerDecisionInboxQuestion(f.dataDir, {
      itemId: item.id,
      questionId: question.id,
      choiceId: 'a',
      text: '',
      requestId: 'paseo-answer:archive-contract',
      correctsAnswerId: null,
      nowMs: NOW_MS,
    })

    const active = await listPaseoDecisionInbox(f.dataDir, {
      nowMs: NOW_MS + 1_000,
      legacyPaseoHome: path.join(f.root, 'no-legacy-paseo'),
    })
    assert.equal(active.totalUnresolved, 0)
    assert.equal(active.answered.length, 0)

    const archive = await listPaseoDecisionInboxArchive(f.dataDir, { nowMs: NOW_MS + 1_000 })
    assert.equal(archive.totalArchived, 1)
    assert.equal(archive.items[0]?.item.id, item.id)
    assert.equal(archive.items[0]?.item.status, 'answered')
    assert.equal(archive.items[0]?.item.questions, undefined)
    assert.equal(
      await archiveAnsweredLoopDecisionInboxItems(f.dataDir, { nowMs: NOW_MS + 1_000 }),
      0,
      '既に archive 済みの回答は再度追加しない',
    )
    const parsedArchive = decisionInboxArchiveSnapshotSchema.safeParse(
      JSON.parse(JSON.stringify(archive)),
    )
    assert.equal(parsedArchive.success, true, JSON.stringify(parsedArchive.error?.issues))
    assert.equal(
      decisionInboxArchiveSnapshotSchema.safeParse({
        ...archive,
        items: archive.items.map((entry) => {
          return { ...entry, item: { ...entry.item, questions: [] } }
        }),
      }).success,
      false,
    )
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('decision inbox: deploy migration は既存回答を移し、旧pluginの判断内容を読まない', async () => {
  const f = await fixture()
  try {
    const migrationNowMs = Date.now()
    const createdAt = new Date(migrationNowMs - 60_000).toISOString()
    await writeLoopState(f.dataDir, {
      ...defaultState(),
      proposals: [
        proposal({
          createdAt,
          updatedAt: createdAt,
          expiresAt: new Date(migrationNowMs + 60_000).toISOString(),
        }),
      ],
    })
    const item = (await listInbox(f)).items.find((entry) => {
      return entry.source === 'loop-proposal'
    })
    const question = item?.questions?.[0]
    assert.ok(item && question)
    await answerDecisionInboxQuestion(f.dataDir, {
      itemId: item.id,
      questionId: question.id,
      choiceId: 'a',
      text: '',
      requestId: 'paseo-answer:archive-migration',
      correctsAnswerId: null,
      nowMs: migrationNowMs,
    })

    await fs.rm(path.join(f.dataDir, 'plugin-data', 'session-monitor', 'decision-inbox-archive'), {
      recursive: true,
      force: true,
    })
    const legacyPaseoHome = path.join(f.root, 'legacy-paseo')
    const legacyDecisions = path.join(
      legacyPaseoHome,
      'plugin-data',
      'confirmation-center',
      'agent-decisions',
    )
    await fs.mkdir(legacyDecisions, { recursive: true })
    await fs.writeFile(path.join(legacyDecisions, 'unread.json'), '{not-json')

    await assertKeepsLoopState(f.dataDir, await readLoopState(f.dataDir), async () => {
      await execFileAsync(process.execPath, [ARCHIVED_PROPOSAL_MIGRATION_SCRIPT, f.dataDir], {
        env: { ...process.env, PASEO_HOME: legacyPaseoHome },
      })
    })

    const archive = await listPaseoDecisionInboxArchive(f.dataDir, {
      nowMs: migrationNowMs + 1_000,
    })
    assert.equal(archive.totalArchived, 1)
    assert.equal(archive.items[0]?.item.id, item.id)
    assert.equal(archive.items[0]?.item.status, 'answered')

    assert.equal(
      (
        await listPaseoDecisionInbox(f.dataDir, {
          nowMs: migrationNowMs + 1_000,
          legacyPaseoHome: path.join(f.root, 'no-legacy-paseo'),
        })
      ).answered.length,
      0,
    )
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

// ---- 判断待きへの回答: Loop の investigate / dispatch 提案（Issue #252）----

function dispatchProposal(
  decision: 'investigate' | 'dispatch',
  overrides: Partial<LoopProposal> = {},
) {
  return proposal({
    key: proposalKeyOf({ goalKeys: ['review-me'], decision }),
    decision,
    ...overrides,
  })
}

test('decision inbox: investigate / dispatch の提案も有効な質問を回答できる質問として出す', async () => {
  const f = await fixture()
  try {
    await writeLoopState(f.dataDir, {
      ...defaultState(),
      proposals: [dispatchProposal('investigate'), dispatchProposal('dispatch')],
    })

    const result = await listInbox(f)
    function questionsOf(title: string) {
      return result.items
        .find((item) => {
          return item.title === title
        })
        ?.questions?.map((question) => {
          return {
            number: question.number,
            ask: question.ask,
            choiceIds: question.choices.map((choice) => {
              return choice.id
            }),
            answer: question.answer,
          }
        })
    }
    const expected = [
      { number: 1, ask: 'PR #187 を rebase してよいか。', choiceIds: ['a', 'b'], answer: null },
    ]
    assert.deepEqual(questionsOf('Loop proposal: investigate'), expected)
    assert.deepEqual(questionsOf('Loop proposal: dispatch'), expected)
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

// 一覧（回答で閉じた項目を含む）に出た項目の最初の質問へ、一覧と同じ item ID・質問 ID で回答する
async function answerFirstQuestion(
  f: { root: string; dataDir: string },
  record: LoopProposal,
  input: Pick<DecisionInboxAnswerInput, 'requestId'> &
    Partial<Pick<DecisionInboxAnswerInput, 'choiceId' | 'correctsAnswerId'>>,
) {
  const listed = await listInbox(f)
  const item = [...listed.items, ...listed.answered].find((candidate) => {
    return candidate.sourceKey === record.key
  })
  const question = item?.questions?.[0]
  assert.ok(item !== undefined && question !== undefined, '一覧に回答できる質問がありません')
  return await answerDecisionInboxQuestion(f.dataDir, {
    itemId: item.id,
    questionId: question.id,
    choiceId: input.choiceId === undefined ? 'a' : input.choiceId,
    text: '',
    requestId: input.requestId,
    correctsAnswerId: input.correctsAnswerId ?? null,
    nowMs: NOW_MS,
  })
}

test('decision inbox: investigate / dispatch の提案への回答を記録する', async () => {
  for (const decision of ['investigate', 'dispatch'] as const) {
    const f = await fixture()
    try {
      const record = dispatchProposal(decision)
      await writeLoopState(f.dataDir, { ...defaultState(), proposals: [record] })

      const result = await answerFirstQuestion(f, record, { requestId: `request-${decision}` })

      assert.equal(result.created, true)
      assert.equal(result.answer.choiceId, 'a')
      assert.equal(result.answer.delivery.status, 'pending')
      const state = await readLoopState(f.dataDir)
      assert.deepEqual(
        (state.proposalAnswers ?? []).map((answer) => {
          return { proposalKey: answer.proposalKey, choiceId: answer.choiceId }
        }),
        [{ proposalKey: record.key, choiceId: 'a' }],
      )
      // 唯一の質問に回答したので、人間の回答で閉じる（request_human と同じ）
      assert.deepEqual(
        state.proposals.map((entry) => {
          return { status: entry.status, closedBy: entry.closure?.by }
        }),
        [{ status: 'resolved', closedBy: 'human' }],
      )
    } finally {
      await fs.rm(f.root, { recursive: true, force: true })
    }
  }
})

test('decision inbox: 同じ key で質問が違う investigate の提案は、回答した record だけに適用する', async () => {
  const f = await fixture()
  try {
    const base = proposalContextFixture()
    const [question] = base.questions
    if (question === undefined) throw new Error('proposal fixture needs an active question')
    const older = dispatchProposal('investigate', {
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
    })
    const newer = dispatchProposal('investigate', {
      createdAt: '2026-12-11T00:00:00.000Z',
      context: {
        ...base,
        questions: [
          {
            ...question,
            question: 'PR #187 の CI 失敗を調べてよいですか？',
            ask: 'この判断が欲しい: PR #187 の CI 失敗を調べてよいか。',
          },
        ],
      },
    })
    await writeLoopState(f.dataDir, { ...defaultState(), proposals: [older, newer] })
    const target = (await listInbox(f)).items.find((item) => {
      return item.questions?.[0]?.ask === 'PR #187 の CI 失敗を調べてよいか。'
    })
    const targetQuestion = target?.questions?.[0]
    assert.ok(target !== undefined && targetQuestion !== undefined)

    assert.equal(
      (
        await answerDecisionInboxQuestion(f.dataDir, {
          itemId: target.id,
          questionId: targetQuestion.id,
          choiceId: 'b',
          text: '',
          requestId: 'request-newer',
          correctsAnswerId: null,
          nowMs: NOW_MS,
        })
      ).created,
      true,
    )
    const state = await readLoopState(f.dataDir)
    assert.deepEqual(
      (state.proposalAnswers ?? []).map((answer) => {
        return answer.proposalCreatedAts
      }),
      [[newer.createdAt]],
    )
    assert.deepEqual(
      state.proposals.map((entry) => {
        return [entry.createdAt, entry.status, entry.closure?.by]
      }),
      [
        [older.createdAt, 'open', undefined],
        [newer.createdAt, 'resolved', 'human'],
      ],
    )
    // 回答しなかった質問は未回答のまま、回答できる項目として残る
    assert.deepEqual(
      (await listInbox(f)).items.map((item) => {
        return [item.questions?.[0]?.ask, item.questions?.[0]?.answer]
      }),
      [['PR #187 を rebase してよいか。', null]],
    )
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('decision inbox: 回答で閉じた investigate / dispatch の提案は訂正期間中に訂正できる', async () => {
  for (const decision of ['investigate', 'dispatch'] as const) {
    const f = await fixture()
    try {
      const record = dispatchProposal(decision)
      await writeLoopState(f.dataDir, { ...defaultState(), proposals: [record] })
      const first = await answerFirstQuestion(f, record, { requestId: `first-${decision}` })

      const answered = (await listInbox(f)).answered.find((item) => {
        return item.sourceKey === record.key
      })
      assert.equal(answered?.status, 'answered')
      assert.equal(answered?.questions?.[0]?.answer?.id, first.answer.id)

      const corrected = await answerFirstQuestion(f, record, {
        requestId: `correct-${decision}`,
        choiceId: 'b',
        correctsAnswerId: first.answer.id,
      })
      assert.equal(corrected.created, true)
      assert.equal(corrected.answer.choiceId, 'b')
      assert.equal(corrected.answer.supersedes, first.answer.id)
    } finally {
      await fs.rm(f.root, { recursive: true, force: true })
    }
  }
})

// `araya loop dispatch` または自動承認で作られた、提案を Main へ渡す実行 request
function injectRequestOf(record: LoopProposal, status: LoopInjectRequest['status']) {
  const key = `loop-inject:${record.key}:1`
  return {
    key,
    requestId: key,
    proposalKey: record.key,
    decision: record.decision,
    goalKeys: [...record.goalKeys],
    authorizedBy: 'human',
    authorizedAt: '2026-12-13T11:58:00.000Z',
    status,
    attempts: 0,
    createdAt: '2026-12-13T11:58:00.000Z',
    updatedAt: '2026-12-13T11:58:00.000Z',
    injectedAt: null,
    lastError: null,
    deliveredEvidenceKey: null,
    patrolGoalKey: null,
    verificationAcknowledgedAt: null,
  } satisfies LoopInjectRequest
}

const EXECUTION_STATUS_CASES = [
  { status: 'pending', answerable: false },
  { status: 'awaiting_verification', answerable: false },
  // 実行が失敗で終わった後は、回答で判断を返せる
  { status: 'failed', answerable: true },
] as const

test('decision inbox: Main へ渡す実行が実行待ち・参照先の確認待ちの提案には回答欄を出さない', async () => {
  for (const { status, answerable } of EXECUTION_STATUS_CASES) {
    const f = await fixture()
    try {
      const record = dispatchProposal('dispatch')
      await writeLoopState(f.dataDir, {
        ...defaultState(),
        proposals: [record],
        injectRequests: [injectRequestOf(record, status)],
      })

      const item = (await listInbox(f)).items.find((candidate) => {
        return candidate.sourceKey === record.key
      })

      assert.deepEqual(
        { executionStatus: item?.executionStatus, answerable: item?.questions !== undefined },
        { executionStatus: status, answerable },
      )
    } finally {
      await fs.rm(f.root, { recursive: true, force: true })
    }
  }
})

test('decision inbox: Main へ渡す実行が実行待ち・参照先の確認待ちの提案への回答は記録しない', async () => {
  for (const { status, answerable } of EXECUTION_STATUS_CASES) {
    const f = await fixture()
    try {
      const record = dispatchProposal('investigate')
      await writeLoopState(f.dataDir, {
        ...defaultState(),
        proposals: [record],
        injectRequests: [injectRequestOf(record, status)],
      })
      const question = record.context.questions[0]
      assert.ok(question !== undefined)
      // 一覧は回答欄を出さないので、古い画面や別 client からの回答を item ID・質問 ID で直接送る
      const answering = answerDecisionInboxQuestion(f.dataDir, {
        itemId: `loop-proposal:${record.key}:${record.createdAt}`,
        questionId: proposalQuestionIdOf(question),
        choiceId: 'a',
        text: '',
        requestId: `request-${status}`,
        correctsAnswerId: null,
        nowMs: NOW_MS,
      })

      if (answerable) {
        assert.equal((await answering).created, true)
        continue
      }
      await assert.rejects(answering, (error: unknown) => {
        return decisionInboxAnswerErrorCodeOf(error) === 'decision_changed'
      })
      const state = await readLoopState(f.dataDir)
      assert.deepEqual(state.proposalAnswers ?? [], [])
      assert.equal(state.proposals[0]?.status, 'open')
    } finally {
      await fs.rm(f.root, { recursive: true, force: true })
    }
  }
})

const PROJECT_ACTION_ITEM = {
  id: 'PVTI_123',
  url: 'https://github.com/example/repo/issues/42',
  title: '調査する',
  revision: 'rev-a',
}

const PROJECT_ACTION_QUESTION = {
  ask: '移行してよいですか',
  context: '設計は完了している',
  choices: [
    { id: 'yes', label: '移行する', meaning: '残作業を新 issue へ移行する' },
    { id: 'no', label: '移行しない', meaning: 'この issue に残す' },
  ],
}

// awaiting_human の project-action record を seed し、key と question id を返す
function seedProjectActionAwaitingHuman(dataDir: string) {
  const store = openProjectActionStore(projectActionStorePath(dataDir))
  try {
    store.sync('example/1', [PROJECT_ACTION_ITEM], NOW_MS - 20_000)
    const reviewing = store.claimReview(NOW_MS - 10_000)
    assert.ok(reviewing !== null && reviewing.requestId !== null)
    const awaiting = store.finishReview({
      key: reviewing.key,
      requestId: reviewing.requestId,
      result: 'awaiting_human',
      sourceRevision: 'src-1',
      question: PROJECT_ACTION_QUESTION,
      nowMs: NOW_MS,
    })
    assert.equal(awaiting.state, 'awaiting_human')
    const question = awaiting.question
    assert.ok(question !== null)
    return { key: awaiting.key, questionId: question.id }
  } finally {
    store.close()
  }
}

test('decision inbox: Project item の人間質問を project-action として投影する', async () => {
  const f = await fixture()
  try {
    const seeded = seedProjectActionAwaitingHuman(f.dataDir)
    const snapshot = await listInbox(f)
    assert.equal(snapshot.totalUnresolved, 1)
    assert.equal(snapshot.items.length, 1)
    const item = snapshot.items[0]
    assert.equal(item?.source, 'project-action')
    assert.equal(item?.id, `project-action:${seeded.key}`)
    assert.equal(item?.sourceKey, seeded.key)
    assert.equal(item?.question, PROJECT_ACTION_QUESTION.ask)
    assert.deepEqual(item?.choices, [
      { id: 'yes', label: '移行する', reply: '残作業を新 issue へ移行する' },
      { id: 'no', label: '移行しない', reply: 'この issue に残す' },
    ])
    assert.deepEqual(item?.questions, [
      {
        id: seeded.questionId,
        number: 1,
        ask: PROJECT_ACTION_QUESTION.ask,
        choices: [
          { id: 'yes', meaning: '残作業を新 issue へ移行する' },
          { id: 'no', meaning: 'この issue に残す' },
        ],
        answer: null,
      },
    ])
    assert.deepEqual(
      snapshot.sources.find((source) => {
        return source.source === 'project-action'
      }),
      { source: 'project-action', available: true, checkedAt: snapshot.checkedAt, warnings: [] },
    )
    // monitor 側の schema でも受ける形であること
    decisionInboxSnapshotSchema.parse(snapshot)
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('decision inbox: project-action の回答は durable record に残り一覧から消える', async () => {
  const f = await fixture()
  try {
    const seeded = seedProjectActionAwaitingHuman(f.dataDir)
    const input: DecisionInboxAnswerInput & { nowMs: number } = {
      itemId: `project-action:${seeded.key}`,
      questionId: seeded.questionId,
      choiceId: 'yes',
      text: '移行する',
      requestId: 'project-action-answer-1',
      correctsAnswerId: null,
      nowMs: NOW_MS,
    }
    const first = await answerDecisionInboxQuestion(f.dataDir, input)
    assert.equal(first.created, true)
    assert.equal(first.answer.choiceId, 'yes')
    assert.equal(first.answer.text, '移行する')

    const store = openProjectActionStore(projectActionStorePath(f.dataDir))
    try {
      const record = store.get(seeded.key)
      assert.equal(record?.state, 'queued')
      assert.deepEqual(record?.answer, {
        requestId: 'project-action-answer-1',
        choiceId: 'yes',
        text: '移行する',
        answeredAt: NOW_MS,
      })
    } finally {
      store.close()
    }

    const snapshot = await listInbox(f)
    assert.equal(snapshot.totalUnresolved, 0)
    assert.equal(
      snapshot.items.some((item) => {
        return item.id === input.itemId
      }),
      false,
    )

    const replay = await answerDecisionInboxQuestion(f.dataDir, input)
    assert.equal(replay.created, false)
    assert.equal(replay.answer.id, first.answer.id)

    await assert.rejects(
      answerDecisionInboxQuestion(f.dataDir, {
        ...input,
        questionId: 'other-question',
        requestId: 'project-action-answer-2',
      }),
      (error: unknown) => {
        return decisionInboxAnswerErrorCodeOf(error) === 'decision_changed'
      },
    )
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('decision inbox: project-action store が無くても利用可能として扱う', async () => {
  const f = await fixture()
  try {
    const snapshot = await listInbox(f)
    assert.deepEqual(
      snapshot.sources.find((source) => {
        return source.source === 'project-action'
      }),
      { source: 'project-action', available: true, checkedAt: snapshot.checkedAt, warnings: [] },
    )
    assert.equal(snapshot.complete, true)
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})
