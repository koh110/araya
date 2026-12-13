import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { defaultState, type LoopGoal, type LoopProposal } from './loop/model.ts'
import { writeLoopState } from './loop/store.ts'
import { listDecisionInbox } from './decision-inbox.ts'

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
    expiresAt: '2026-12-12T00:00:00.000Z',
    status: 'open',
    evidenceOccurrenceKeys: ['loop:2026-12-11T00:00:00.000Z'],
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
      proposals: [proposal(), proposal({ key: 'stale', status: 'expired' })],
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
    assert.equal(result.items[1]?.question, '優先順位を選んでください')
    assert.equal(result.items[2]?.sourceKey, 'stale')
    assert.equal(result.items[0]?.dueAt, '2026-12-12T00:00:00.000Z')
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
