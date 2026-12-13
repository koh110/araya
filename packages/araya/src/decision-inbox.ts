import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { readLoopState } from './loop/store.ts'
import type { LoopGoal, LoopProposal } from './loop/model.ts'

export const DECISION_INBOX_MAX_LIMIT = 100
export const DECISION_INBOX_DEFAULT_LIMIT = 50

export type DecisionInboxStatus = 'pending' | 'stale'
export type DecisionInboxSource = 'loop-proposal' | 'goal-review' | 'agent-decision'

export type DecisionInboxChoice = {
  id: string
  label: string
  reply: string
}

export type DecisionInboxItem = {
  id: string
  source: DecisionInboxSource
  sourceKey: string
  owner: string | null
  status: DecisionInboxStatus
  title: string
  question: string
  context: string
  choices: DecisionInboxChoice[]
  createdAt: string
  updatedAt: string
  dueAt: string | null
  goalKeys: string[]
  evidenceOccurrenceKeys: string[]
}

export type DecisionInboxSourceHealth = {
  source: DecisionInboxSource | 'loop'
  available: boolean
  checkedAt: string
  warnings: string[]
}

export type DecisionInboxSnapshot = {
  items: DecisionInboxItem[]
  totalUnresolved: number
  nextCursor: string | null
  checkedAt: string
  complete: boolean
  sources: DecisionInboxSourceHealth[]
}

type Cursor = { createdAt: string; id: string }
type AgentDecisionRequest = {
  id: string
  agentName: string
  title: string
  question: string
  context: string
  choices: DecisionInboxChoice[]
  createdAt: string
  status: 'pending' | 'answered' | 'expired'
}

function recordOf(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringOf(value: unknown): value is string {
  return typeof value === 'string'
}

function boundedText(value: string, maxChars: number): string {
  return [...value].slice(0, maxChars).join('')
}

function parseDecisionRequest(value: unknown): AgentDecisionRequest | null {
  if (!recordOf(value)) return null
  if (
    !stringOf(value.id) ||
    !stringOf(value.agentName) ||
    !stringOf(value.title) ||
    !stringOf(value.question) ||
    !stringOf(value.context) ||
    !stringOf(value.createdAt) ||
    (value.status !== 'pending' && value.status !== 'answered' && value.status !== 'expired') ||
    !Array.isArray(value.choices)
  ) {
    return null
  }
  const choices: DecisionInboxChoice[] = []
  for (const choice of value.choices) {
    if (
      !recordOf(choice) ||
      !stringOf(choice.id) ||
      !stringOf(choice.label) ||
      !stringOf(choice.reply)
    ) {
      return null
    }
    choices.push({
      id: boundedText(choice.id, 80),
      label: boundedText(choice.label, 180),
      reply: boundedText(choice.reply, 2000),
    })
  }
  if (choices.length > 12) return null
  return {
    id: value.id,
    agentName: boundedText(value.agentName, 240),
    title: boundedText(value.title, 240),
    question: boundedText(value.question, 1200),
    context: boundedText(value.context, 6000),
    choices,
    createdAt: value.createdAt,
    status: value.status,
  }
}

function decodeCursor(cursor: string | null | undefined): Cursor | null {
  if (cursor === undefined || cursor === null || cursor === '') return null
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (recordOf(value) && stringOf(value.createdAt) && stringOf(value.id)) {
      return { createdAt: value.createdAt, id: value.id }
    }
  } catch {
    // Invalid cursor is reported as a source-independent input error below.
  }
  throw new Error('decision_inbox_invalid_cursor')
}

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')
}

function agentDecisionDirectory(dataDir: string): string {
  return path.join(dataDir, 'decision-inbox', 'agent-decisions')
}

function legacyAgentDecisionDirectory(legacyPaseoHome?: string): string {
  return path.join(
    legacyPaseoHome ?? process.env.PASEO_HOME ?? path.join(os.homedir(), '.paseo'),
    'plugin-data',
    'confirmation-center',
    'agent-decisions',
  )
}

function isEnoent(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

async function copyIfMissing(source: string, target: string): Promise<void> {
  const temp = `${target}.${process.pid}.${randomUUID()}.tmp`
  try {
    await fs.copyFile(source, temp)
    await fs.chmod(temp, 0o600)
    try {
      await fs.link(temp, target)
    } catch (error) {
      if (!recordOf(error) || error.code !== 'EEXIST') throw error
    }
  } finally {
    await fs.rm(temp, { force: true })
  }
}

async function importLegacyAgentDecisions(
  dataDir: string,
  legacyPaseoHome?: string,
): Promise<void> {
  const targetDirectory = agentDecisionDirectory(dataDir)
  const marker = path.join(targetDirectory, '.legacy-imported-v1')
  try {
    await fs.access(marker)
    return
  } catch (error) {
    if (!isEnoent(error)) throw error
  }

  await fs.mkdir(targetDirectory, { recursive: true, mode: 0o700 })
  await fs.chmod(targetDirectory, 0o700)
  const legacyDirectory = legacyAgentDecisionDirectory(legacyPaseoHome)
  let entries: string[]
  try {
    entries = await fs.readdir(legacyDirectory)
  } catch (error) {
    if (!isEnoent(error)) throw error
    entries = []
  }

  for (const entry of entries) {
    if (!entry.endsWith('.json') || entry.endsWith('.outcome.json')) {
      continue
    }
    const source = path.join(legacyDirectory, entry)
    const request = parseDecisionRequest(JSON.parse(await fs.readFile(source, 'utf8')))
    if (request === null) throw new Error('legacy_decision_request_invalid')
    await copyIfMissing(source, path.join(targetDirectory, entry))
    const outcomeName = `${request.id}.outcome.json`
    try {
      await copyIfMissing(
        path.join(legacyDirectory, outcomeName),
        path.join(targetDirectory, outcomeName),
      )
    } catch (error) {
      if (!isEnoent(error)) throw error
    }
  }

  const markerTemp = `${marker}.${process.pid}.${randomUUID()}.tmp`
  try {
    await fs.writeFile(markerTemp, new Date().toISOString(), { encoding: 'utf8', mode: 0o600 })
    try {
      await fs.link(markerTemp, marker)
    } catch (error) {
      if (!recordOf(error) || error.code !== 'EEXIST') throw error
    }
  } finally {
    await fs.rm(markerTemp, { force: true })
  }
}

async function readAgentDecisions(
  dataDir: string,
  legacyPaseoHome?: string,
): Promise<{
  items: DecisionInboxItem[]
  warnings: string[]
}> {
  const directory = agentDecisionDirectory(dataDir)
  const warnings: string[] = []
  try {
    await importLegacyAgentDecisions(dataDir, legacyPaseoHome)
  } catch {
    warnings.push('旧判断依頼の移行を完了できませんでした')
  }

  let entries: string[]
  try {
    entries = await fs.readdir(directory)
  } catch (error) {
    if (isEnoent(error)) return { items: [], warnings }
    return { items: [], warnings: [...warnings, '判断依頼の保存先を読み込めませんでした'] }
  }

  const items: DecisionInboxItem[] = []
  for (const entry of entries) {
    if (!entry.endsWith('.json') || entry.endsWith('.outcome.json')) {
      continue
    }
    try {
      const request = parseDecisionRequest(
        JSON.parse(await fs.readFile(path.join(directory, entry), 'utf8')),
      )
      if (request === null) {
        warnings.push(`判断依頼 ${boundedText(entry, 120)} の形式が不正です`)
        continue
      }
      let status = request.status
      let updatedAt = request.createdAt
      if (request.status === 'pending') {
        try {
          const outcomePath = path.join(directory, `${request.id}.outcome.json`)
          const outcome: unknown = JSON.parse(await fs.readFile(outcomePath, 'utf8'))
          if (recordOf(outcome) && outcome.status === 'answered' && stringOf(outcome.answer)) {
            status = 'answered'
            updatedAt = (await fs.stat(outcomePath)).mtime.toISOString()
          } else if (recordOf(outcome) && outcome.status === 'expired') {
            status = 'expired'
            updatedAt = (await fs.stat(outcomePath)).mtime.toISOString()
          } else {
            warnings.push(`判断依頼 ${boundedText(entry, 120)} の回答状態が不正です`)
          }
        } catch (error) {
          if (!isEnoent(error)) {
            warnings.push(`判断依頼 ${boundedText(entry, 120)} の回答状態を読めませんでした`)
          }
        }
      }
      if (status === 'pending' || status === 'expired') {
        items.push({
          id: `agent-decision:${request.id}`,
          source: 'agent-decision',
          sourceKey: request.id,
          owner: request.agentName,
          status: status === 'expired' ? 'stale' : 'pending',
          title: request.title,
          question: request.question,
          context: request.context,
          choices: request.choices,
          createdAt: request.createdAt,
          updatedAt,
          dueAt: null,
          goalKeys: [],
          evidenceOccurrenceKeys: [],
        })
      }
    } catch {
      warnings.push(`判断依頼 ${boundedText(entry, 120)} を読み込めませんでした`)
    }
  }
  return { items, warnings }
}

function loopDecisionItems(
  goals: readonly LoopGoal[],
  proposals: readonly LoopProposal[],
  nowMs: number,
): DecisionInboxItem[] {
  const items: DecisionInboxItem[] = []
  for (const proposal of proposals) {
    if (proposal.status !== 'open' && proposal.status !== 'expired') continue
    const status = proposal.status === 'expired' ? 'stale' : 'pending'
    const isQuestion = proposal.decision === 'request_human'
    items.push({
      id: `loop-proposal:${proposal.key}:${proposal.createdAt}`,
      source: 'loop-proposal',
      sourceKey: proposal.key,
      owner: null,
      status,
      title: `Loop proposal: ${proposal.decision}`,
      question: isQuestion ? proposal.reason : `${proposal.decision} の提案をどうしますか？`,
      context: isQuestion ? '' : proposal.reason,
      choices: [],
      createdAt: proposal.createdAt,
      updatedAt: proposal.updatedAt,
      dueAt: proposal.expiresAt,
      goalKeys: [...proposal.goalKeys],
      evidenceOccurrenceKeys: [...proposal.evidenceOccurrenceKeys],
    })
  }
  for (const goal of goals) {
    if (goal.status === 'retired' || goal.reviewAt === null) continue
    const dueMs = Date.parse(goal.reviewAt)
    if (!Number.isFinite(dueMs) || dueMs > nowMs) continue
    items.push({
      id: `goal-review:${goal.key}:${goal.reviewAt}`,
      source: 'goal-review',
      sourceKey: goal.key,
      owner: null,
      status: 'pending',
      title: `Goal review: ${goal.key}`,
      question: `この goal を継続・見直し・終了しますか？期限は ${goal.reviewAt} です。`,
      context: goal.objective,
      choices: [],
      createdAt: goal.createdAt,
      updatedAt: goal.updatedAt,
      dueAt: goal.reviewAt,
      goalKeys: [goal.key],
      evidenceOccurrenceKeys: [],
    })
  }
  return items
}

// Sorting and cursor seeking must share the same locale-independent total order.
function compareDecisionInboxPosition(left: Cursor, right: Cursor): number {
  if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

export async function listDecisionInbox(
  dataDir: string,
  input: { nowMs: number; cursor?: string | null; limit?: number; legacyPaseoHome?: string },
): Promise<DecisionInboxSnapshot> {
  const checkedAt = new Date(input.nowMs).toISOString()
  const limit = input.limit ?? DECISION_INBOX_DEFAULT_LIMIT
  if (!Number.isInteger(limit) || limit < 1 || limit > DECISION_INBOX_MAX_LIMIT) {
    throw new Error('decision_inbox_invalid_limit')
  }
  const cursor = decodeCursor(input.cursor)
  const sources: DecisionInboxSourceHealth[] = []
  const warnings: string[] = []
  let items: DecisionInboxItem[] = []

  try {
    const state = await readLoopState(dataDir)
    items.push(...loopDecisionItems(state.goals, state.proposals, input.nowMs))
    sources.push({ source: 'loop', available: true, checkedAt, warnings: [] })
  } catch {
    sources.push({
      source: 'loop',
      available: false,
      checkedAt,
      warnings: ['Loop の判断状態を読み込めませんでした'],
    })
    warnings.push('loop')
  }

  const agentDecisions = await readAgentDecisions(dataDir, input.legacyPaseoHome)
  items.push(...agentDecisions.items)
  sources.push({
    source: 'agent-decision',
    available: agentDecisions.warnings.length === 0,
    checkedAt,
    warnings: agentDecisions.warnings,
  })
  if (agentDecisions.warnings.length > 0) warnings.push('agent-decision')

  items.sort(compareDecisionInboxPosition)
  const totalUnresolved = items.length
  if (cursor !== null) {
    items = items.filter((item) => compareDecisionInboxPosition(item, cursor) > 0)
  }
  const page = items.slice(0, limit)
  const hasMore = items.length > page.length
  const last = page.at(-1)

  return {
    items: page,
    totalUnresolved,
    nextCursor:
      hasMore && last !== undefined
        ? encodeCursor({ createdAt: last.createdAt, id: last.id })
        : null,
    checkedAt,
    complete: warnings.length === 0,
    sources,
  }
}
