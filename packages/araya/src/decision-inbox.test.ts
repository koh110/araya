import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import {
  defaultState,
  type LoopGoal,
  type LoopProposal,
  type LoopProposalContext,
} from './loop/model.ts'
import { writeLoopState } from './loop/store.ts'
import {
  archiveDecisionInboxItem,
  listDecisionInbox,
  listPaseoDecisionInbox,
  listPaseoDecisionInboxArchive,
} from './decision-inbox.ts'

const NOW_MS = Date.parse('2026-12-13T12:00:00.000Z')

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

function goal(overrides: Partial<LoopGoal> = {}): LoopGoal {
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
  }
}

function proposal(overrides: Partial<LoopProposal> = {}): LoopProposal {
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
  }
}

function proposalContextFixture(overrides: Partial<LoopProposalContext> = {}): LoopProposalContext {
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
      },
    ],
    ...overrides,
  }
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
      proposals: [
        proposal(),
        proposal({ key: 'stale', expiresAt: '2026-12-12T00:00:00.000Z' }),
      ],
    })
    const result = await listInbox(f)
    assert.equal(result.complete, true)
    assert.equal(result.totalUnresolved, 3)
    assert.deepEqual(
      result.items.map((item) => [item.source, item.status]),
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

    const result = await listInbox(f)
    const item = result.items.find((entry) => entry.source === 'loop-proposal')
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
    const staleQuestion = {
      ...baseQuestion,
      question: '古い PR conflict の判断',
      items: baseQuestion.items.map((item) => ({
        ...item,
        currentState: 'CLOSED・updatedAt 2026-12-13T11:58:00.000Z',
        status: 'stale' as const,
      })),
      status: 'stale' as const,
      statusReason: '対象 PR が更新されました',
    }
    const activeQuestion = {
      ...baseQuestion,
      question: 'issue #199 の flaky test を再調査しますか？',
      items: baseQuestion.items.map((item) => ({
        ...item,
        label: 'Issue #199',
        url: 'https://github.com/koh110/araya/issues/199',
        currentState: 'OPEN・updatedAt 2026-12-13T11:55:00.000Z',
      })),
      choices: [
        { id: 'a' as const, meaning: 'CI を再実行し flaky test の原因を調べる' },
        { id: 'b' as const, meaning: '今回は追加調査をせず次回の失敗を待つ' },
      ],
      recommendation: {
        choiceId: 'a' as const,
        reason: '再発時の原因切り分けを早められるため',
      },
      ask: 'この判断が欲しい: Issue #199 の調査を承認するか。',
    }
    const resolvedQuestion = {
      ...baseQuestion,
      question: '別セッションで解決済みの質問',
      items: baseQuestion.items.map((item) => ({ ...item, status: 'resolved' as const })),
      status: 'resolved' as const,
    }
    await writeLoopState(f.dataDir, {
      ...defaultState(),
      proposals: [
        proposal({
          context: {
            ...base,
            questions: [staleQuestion, activeQuestion, resolvedQuestion],
          },
        }),
      ],
    })

    const result = await listInbox(f)
    const item = result.items.find((entry) => entry.source === 'loop-proposal')
    assert.ok(item)
    assert.equal(item.status, 'pending')
    assert.match(item.context, /質問 Q1 \[stale\]/u)
    assert.match(item.context, /選択肢（この質問は stale のため無効）/u)
    assert.match(item.context, /Q2: Issue #199 の調査を承認するか/u)
    assert.doesNotMatch(item.context, /別セッションで解決済み/u)
    assert.equal(item.choices.length, 2)
    assert.match(item.choices[0]?.id ?? '', /^q2-a$/u)
    assert.doesNotMatch(item.choices.map((choice) => choice.label).join('\n'), /rebase/u)
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('decision inbox: retired / 未到来 goal と resolved proposal は一覧に出さない', async () => {
  const f = await fixture()
  try {
    await writeLoopState(f.dataDir, {
      ...defaultState(),
      goals: [
        goal({ key: 'retired', status: 'retired' }),
        goal({ key: 'future', reviewAt: '2026-12-14T00:00:00.000Z' }),
      ],
      proposals: [proposal({ status: 'resolved' })],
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
      result.items.map((item) => item.status),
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
      result.items.map((item) => item.status),
      ['stale', 'pending'],
    )
    assert.equal(result.items[1]?.owner, 'Hermes agent')
    assert.equal(
      await fs.readFile(path.join(legacyDir, `${agentDecision().id}.json`), 'utf8'),
      JSON.stringify(agentDecision()),
    )
    const imported = path.join(
      f.dataDir,
      'decision-inbox',
      'agent-decisions',
      `${agentDecision().id}.json`,
    )
    assert.equal(JSON.parse(await fs.readFile(imported, 'utf8')).id, agentDecision().id)
    const second = await listInbox(f, input)
    assert.equal(second.totalUnresolved, 2)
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
      result.sources.find((source) => source.source === 'agent-decision')?.available,
      false,
    )
    assert.match(
      result.sources.find((source) => source.source === 'agent-decision')?.warnings[0] ?? '',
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

    const pagedIds = [...first.items, ...second.items].map((item) => item.id)
    assert.equal(new Set(pagedIds).size, 2)
    assert.deepEqual(pagedIds, unpaged.items.map((item) => item.id))
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})

test('decision inbox: archive moves only expired items and preserves source records', async () => {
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
      inbox.items.map((item) => item.sourceKey),
      ['open'],
    )
    assert.equal(inbox.totalUnresolved, 1)

    const archive = await listPaseoDecisionInboxArchive(f.dataDir, { nowMs: NOW_MS })
    assert.equal(archive.totalArchived, 2)
    assert.deepEqual(
      new Set(archive.items.map((entry) => entry.item.id)),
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
    assert.ok(archiveFiles.every((file) => /^[0-9a-f]{64}\.json$/u.test(file)))
    assert.equal((await fs.stat(archiveDirectory)).mode & 0o777, 0o700)
    assert.equal((await fs.stat(path.join(archiveDirectory, archiveFiles[0]!))).mode & 0o777, 0o600)

    const savedLoopState = JSON.parse(
      await fs.readFile(path.join(f.dataDir, 'loop', 'state.json'), 'utf8'),
    )
    assert.equal(
      savedLoopState.proposals.find((item: { key: string }) => item.key === 'expired').status,
      'open',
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
      repeated.items.find((entry) => entry.item.id === loopItemId)?.archivedAt,
      new Date(NOW_MS).toISOString(),
    )

    await assert.rejects(
      archiveDecisionInboxItem(
        f.dataDir,
        'loop-proposal:open:2026-12-11T00:00:00.000Z',
        NOW_MS,
        path.join(f.root, 'no-legacy-paseo'),
      ),
      /期限切れ/u,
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
      proposals: [
        proposal({ key: 'expired', expiresAt: '2026-12-12T00:00:00.000Z' }),
      ],
    })
    const legacyPaseoHome = path.join(f.root, 'no-legacy-paseo')

    await assert.rejects(
      archiveDecisionInboxItem(f.dataDir, 'goal-review:review-me', NOW_MS, legacyPaseoHome),
      /期限切れ/u,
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
    assert.equal(new Set([...first.items, ...second.items].map((entry) => entry.item.id)).size, 2)
  } finally {
    await fs.rm(f.root, { recursive: true, force: true })
  }
})
