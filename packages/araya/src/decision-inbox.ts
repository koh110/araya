import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { readLoopState, updateLoopState } from './loop/store.ts'
import {
  MAX_PROPOSAL_CONTEXT_CHOICES,
  MAX_PROPOSAL_CONTEXT_QUESTIONS,
  isLoopProposalExpired,
  isLoopProposalPending,
  type LoopGoal,
  type LoopInjectRequest,
  type LoopProposal,
  type LoopProposalReference,
} from './loop/model.ts'
import { renderProposalContext } from './loop/proposal-context.ts'

export const DECISION_INBOX_MAX_LIMIT = 100
export const DECISION_INBOX_DEFAULT_LIMIT = 50

type DecisionInboxStatus = 'pending' | 'stale'
type DecisionInboxSource = 'loop-proposal' | 'goal-review' | 'agent-decision'

type DecisionInboxChoice = {
  id: string
  label: string
  reply: string
}

type DecisionInboxItem = {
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
  verificationStatus?: 'verified' | 'unavailable' | 'unsupported' | 'review_required' | null
  lastAttemptAt?: string | null
  lastVerifiedAt?: string | null
  failureCode?: LoopProposalReference['verification']['failureCode']
  executionStatus?: LoopInjectRequest['status'] | null
  goalKeys: string[]
  evidenceOccurrenceKeys: string[]
}

type DecisionInboxSourceHealth = {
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

type DecisionInboxArchiveEntry = {
  item: DecisionInboxItem
  archivedAt: string
}

export type DecisionInboxArchiveSnapshot = {
  items: DecisionInboxArchiveEntry[]
  totalArchived: number
  nextCursor: string | null
  checkedAt: string
}

type Cursor = { createdAt: string; id: string }
type ArchiveCursor = { archivedAt: string; id: string }
type DecisionInboxListInput = {
  nowMs: number
  cursor?: string | null
  limit?: number
  legacyPaseoHome?: string
  archivedItemIds?: ReadonlySet<string>
}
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

const MAX_DECISION_INBOX_ARCHIVE_RECORD_BYTES = 128 * 1024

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

function paseoDecisionInboxArchiveDirectory(dataDir: string): string {
  return path.join(dataDir, 'plugin-data', 'session-monitor', 'decision-inbox-archive')
}

function decisionInboxArchiveFileName(itemId: string): string {
  const hash = createHash('sha256').update(itemId, 'utf8').digest('hex')
  return `${hash}.json`
}

function parseDecisionInboxArchiveItem(value: unknown): DecisionInboxItem | null {
  if (
    !recordOf(value) ||
    (value.source !== 'loop-proposal' && value.source !== 'agent-decision') ||
    value.status !== 'stale' ||
    !stringOf(value.id) ||
    !stringOf(value.sourceKey) ||
    !stringOf(value.title) ||
    !stringOf(value.question) ||
    !stringOf(value.context) ||
    !stringOf(value.createdAt) ||
    !stringOf(value.updatedAt) ||
    (value.owner !== null && !stringOf(value.owner)) ||
    (value.dueAt !== null && !stringOf(value.dueAt)) ||
    !Array.isArray(value.choices) ||
    !Array.isArray(value.goalKeys) ||
    !Array.isArray(value.evidenceOccurrenceKeys)
  ) {
    return null
  }
  if (
    Buffer.byteLength(value.id, 'utf8') > 512 ||
    value.sourceKey === '' ||
    (value.source === 'loop-proposal' &&
      value.id !== `loop-proposal:${value.sourceKey}:${value.createdAt}`) ||
    (value.source === 'agent-decision' && value.id !== `agent-decision:${value.sourceKey}`)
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
    choices.push({ id: choice.id, label: choice.label, reply: choice.reply })
  }
  const maxChoices =
    value.source === 'loop-proposal'
      ? MAX_PROPOSAL_CONTEXT_CHOICES * MAX_PROPOSAL_CONTEXT_QUESTIONS
      : 12
  if (
    choices.length > maxChoices ||
    !value.goalKeys.every(stringOf) ||
    !value.evidenceOccurrenceKeys.every(stringOf)
  ) {
    return null
  }
  return {
    id: value.id,
    source: value.source,
    sourceKey: value.sourceKey,
    owner: value.owner,
    status: 'stale',
    title: value.title,
    question: value.question,
    context: value.context,
    choices,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    dueAt: value.dueAt,
    goalKeys: value.goalKeys,
    evidenceOccurrenceKeys: value.evidenceOccurrenceKeys,
  }
}

async function readDecisionInboxArchiveRecord(
  directory: string,
  fileName: string,
): Promise<DecisionInboxArchiveEntry> {
  if (!/^[0-9a-f]{64}\.json$/u.test(fileName)) {
    throw new Error('decision_inbox_archive_invalid')
  }
  const filePath = path.join(directory, fileName)
  const stats = await fs.lstat(filePath)
  if (!stats.isFile() || stats.size > MAX_DECISION_INBOX_ARCHIVE_RECORD_BYTES) {
    throw new Error('decision_inbox_archive_invalid')
  }
  const value: unknown = JSON.parse(await fs.readFile(filePath, 'utf8'))
  if (
    !recordOf(value) ||
    value.version !== 1 ||
    !stringOf(value.archivedAt) ||
    !Number.isFinite(Date.parse(value.archivedAt))
  ) {
    throw new Error('decision_inbox_archive_invalid')
  }
  const item = parseDecisionInboxArchiveItem(value.item)
  if (item === null || decisionInboxArchiveFileName(item.id) !== fileName) {
    throw new Error('decision_inbox_archive_invalid')
  }
  return { item, archivedAt: value.archivedAt }
}

async function readPaseoDecisionInboxArchive(
  dataDir: string,
): Promise<DecisionInboxArchiveEntry[]> {
  const directory = paseoDecisionInboxArchiveDirectory(dataDir)
  let entries: string[]
  try {
    entries = await fs.readdir(directory)
  } catch (error) {
    if (isEnoent(error)) return []
    throw error
  }
  const archive: DecisionInboxArchiveEntry[] = []
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue
    archive.push(await readDecisionInboxArchiveRecord(directory, entry))
  }
  return archive
}

async function persistPaseoDecisionInboxArchiveEntry(
  dataDir: string,
  entry: DecisionInboxArchiveEntry,
): Promise<void> {
  const directory = paseoDecisionInboxArchiveDirectory(dataDir)
  await fs.mkdir(directory, { recursive: true, mode: 0o700 })
  await fs.chmod(directory, 0o700)
  const fileName = decisionInboxArchiveFileName(entry.item.id)
  const filePath = path.join(directory, fileName)
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  try {
    await fs.writeFile(temporary, JSON.stringify({ version: 1, ...entry }), {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    })
    await fs.chmod(temporary, 0o600)
    try {
      await fs.link(temporary, filePath)
    } catch (error) {
      if (!recordOf(error) || error.code !== 'EEXIST') throw error
      const existing = await readDecisionInboxArchiveRecord(directory, fileName)
      if (existing.item.id !== entry.item.id) {
        throw new Error('decision_inbox_archive_id_collision')
      }
    }
  } finally {
    await fs.rm(temporary, { force: true })
  }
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

// 集約した過去の提案の件数と最も古い提案の時刻を context に残す。一覧から消えた提案を黙って隠さないため。
function withSupersededNote(
  item: DecisionInboxItem,
  superseded: readonly DecisionInboxItem[],
): DecisionInboxItem {
  const oldest = superseded[0]
  if (oldest === undefined) return item
  const note = `同じ確認の過去の提案 ${superseded.length} 件をこの項目に集約しています。最も古い提案: ${oldest.createdAt}`
  return { ...item, context: item.context === '' ? note : `${item.context}\n\n${note}` }
}

function normalizedConfirmationText(value: string): string {
  return value.normalize('NFC').replace(/\s+/gu, ' ').trim()
}

// proposal key は goal 集合と decision の範囲を決める。pending 同士をまとめるときは、
// 質問と選択肢も一致させ、同じ PR に触れていても別の判断を隠さない。
function proposalQuestionContentKey(item: DecisionInboxItem): string {
  return JSON.stringify([
    normalizedConfirmationText(item.question),
    item.choices.map((choice) => {
      return [normalizedConfirmationText(choice.label), normalizedConfirmationText(choice.reply)]
    }),
  ])
}

// 同じ proposal key の期限切れ・stale 提案は従来どおり代表へ畳む。
// 同じ key の pending は、質問と選択肢まで同じものだけ最新1件へ畳む。
// 表示だけの集約で source record は変更せず、注記で畳んだ件数と最古時刻を残す。
// 集約はアーカイブの絞り込みより前に行い、アーカイブ済みの項目は注記件数に含めない。
function foldSupersededProposalItems(
  items: readonly DecisionInboxItem[],
  archivedItemIds: ReadonlySet<string> | undefined,
): DecisionInboxItem[] {
  const groups = new Map<string, DecisionInboxItem[]>()
  for (const item of items) {
    const group = groups.get(item.sourceKey)
    if (group === undefined) groups.set(item.sourceKey, [item])
    else group.push(item)
  }

  const folded: DecisionInboxItem[] = []
  for (const group of groups.values()) {
    group.sort(compareDecisionInboxPosition)
    const pending = group.filter((item) => {
      return item.status === 'pending'
    })
    // pending 以外は応答できない提案として畳む。status が増えても、項目が一覧から黙って消えないようにする
    const stale = group.filter((item) => {
      return item.status !== 'pending'
    })
    if (pending.length === 0) {
      const representative = stale.at(-1)
      if (representative === undefined) continue
      const superseded = stale.slice(0, -1).filter((item) => {
        return archivedItemIds?.has(item.id) !== true
      })
      folded.push(withSupersededNote(representative, superseded))
      continue
    }

    const pendingGroups = new Map<string, DecisionInboxItem[]>()
    for (const item of pending) {
      const key = proposalQuestionContentKey(item)
      const matching = pendingGroups.get(key)
      if (matching === undefined) pendingGroups.set(key, [item])
      else matching.push(item)
    }

    const latestPending = pending.at(-1)
    for (const matching of pendingGroups.values()) {
      const representative = matching.at(-1)
      if (representative === undefined) continue
      const superseded = [
        ...matching.slice(0, -1),
        ...(representative.id === latestPending?.id ? stale : []),
      ]
        .sort(compareDecisionInboxPosition)
        .filter((item) => {
          return archivedItemIds?.has(item.id) !== true
        })
      folded.push(withSupersededNote(representative, superseded))
    }
  }
  return folded
}

function loopDecisionItems(
  goals: readonly LoopGoal[],
  proposals: readonly LoopProposal[],
  injectRequests: readonly LoopInjectRequest[],
  nowMs: number,
  archivedItemIds: ReadonlySet<string> | undefined,
): DecisionInboxItem[] {
  const proposalItems: DecisionInboxItem[] = []
  for (const proposal of proposals) {
    const isArchived = proposal.status === 'archived'
    if (proposal.status !== 'open' && !isArchived) continue
    const context =
      isArchived || isLoopProposalExpired(proposal, nowMs)
        ? {
            ...proposal.context,
            questions: proposal.context.questions.map((question) => {
              if (question.status !== 'active') return question
              return {
                ...question,
                items: question.items.map((item) => {
                  return item.status === 'active' ? { ...item, status: 'stale' as const } : item
                }),
                status: 'stale' as const,
                statusReason: question.statusReason ?? '提案は期限切れのため、以前の判断は無効です',
              }
            }),
          }
        : proposal.context
    const activeQuestions =
      proposal.status === 'open'
        ? context.questions.flatMap((question, index) => {
            return question.status === 'active' ? [{ question, questionNumber: index + 1 }] : []
          })
        : []
    const status = activeQuestions.length > 0 ? 'pending' : 'stale'
    const choices = activeQuestions.flatMap(({ question, questionNumber }) => {
      return question.choices.map((choice) => {
        return {
          id: `q${questionNumber}-${choice.id}`,
          label: `Q${questionNumber} (${choice.id}): ${choice.meaning}`,
          reply: `Q${questionNumber} (${choice.id}): ${choice.meaning}`,
        }
      })
    })
    const references = context.questions.flatMap((question) => {
      return question.items
    })
    const verificationStatus = (
      ['review_required', 'unavailable', 'unsupported', 'verified'] as const
    ).find((status) => {
      return references.some((reference) => {
        return reference.verification.status === status
      })
    })
    const lastAttemptAt = references
      .map((reference) => {
        return reference.verification.lastAttemptAt
      })
      .filter((value): value is string => {
        return value !== null
      })
      .sort()
      .at(-1)
    const lastVerifiedAt = references
      .map((reference) => {
        return reference.verification.lastVerifiedAt
      })
      .filter((value): value is string => {
        return value !== null
      })
      .sort()
      .at(-1)
    const failureCode = references.find((reference) => {
      return reference.verification.failureCode !== null
    })?.verification.failureCode
    const executionRequest = injectRequests
      .filter((request) => {
        return request.proposalKey === proposal.key
      })
      .sort((left, right) => {
        return right.updatedAt.localeCompare(left.updatedAt)
      })[0]
    const isQuestion = proposal.decision === 'request_human'
    proposalItems.push({
      id: `loop-proposal:${proposal.key}:${proposal.createdAt}`,
      source: 'loop-proposal',
      sourceKey: proposal.key,
      owner: null,
      status,
      title: `Loop proposal: ${proposal.decision}`,
      question:
        activeQuestions.length > 0
          ? activeQuestions
              .map(({ question, questionNumber }) => {
                return `Q${questionNumber}: ${question.ask.replace(/^この判断が欲しい[:：]\s*/u, '')}`
              })
              .join(' / ')
          : isQuestion
            ? proposal.reason
            : `${proposal.decision} の提案（有効な判断質問なし）`,
      context: renderProposalContext(context),
      choices,
      createdAt: proposal.createdAt,
      updatedAt: proposal.updatedAt,
      dueAt: proposal.expiresAt,
      verificationStatus: verificationStatus ?? null,
      lastAttemptAt: lastAttemptAt ?? null,
      lastVerifiedAt: lastVerifiedAt ?? null,
      failureCode: failureCode ?? null,
      executionStatus: executionRequest?.status ?? null,
      goalKeys: [...proposal.goalKeys],
      evidenceOccurrenceKeys: [...proposal.evidenceOccurrenceKeys],
    })
  }
  const items = foldSupersededProposalItems(proposalItems, archivedItemIds)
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
  input: DecisionInboxListInput,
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
    items.push(
      ...loopDecisionItems(
        state.goals,
        state.proposals,
        state.injectRequests,
        input.nowMs,
        input.archivedItemIds,
      ),
    )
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

  items = items.filter((item) => {
    return item.status !== 'stale' || !input.archivedItemIds?.has(item.id)
  })
  items.sort(compareDecisionInboxPosition)
  const totalUnresolved = items.length
  if (cursor !== null) {
    items = items.filter((item) => {
      return compareDecisionInboxPosition(item, cursor) > 0
    })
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

export async function listPaseoDecisionInbox(
  dataDir: string,
  input: Omit<DecisionInboxListInput, 'archivedItemIds'>,
): Promise<DecisionInboxSnapshot> {
  const archive = await readPaseoDecisionInboxArchive(dataDir)
  return await listDecisionInbox(dataDir, {
    ...input,
    archivedItemIds: new Set(
      archive.map((entry) => {
        return entry.item.id
      }),
    ),
  })
}

function decodeArchiveCursor(cursor: string | null | undefined): ArchiveCursor | null {
  if (cursor === undefined || cursor === null || cursor === '') return null
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (recordOf(value) && stringOf(value.archivedAt) && stringOf(value.id)) {
      return { archivedAt: value.archivedAt, id: value.id }
    }
  } catch {
    // An invalid cursor is an input error, not an empty archive.
  }
  throw new Error('decision_inbox_archive_invalid_cursor')
}

function encodeArchiveCursor(cursor: ArchiveCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')
}

function compareArchivePosition(
  left: Pick<DecisionInboxArchiveEntry, 'item' | 'archivedAt'>,
  right: ArchiveCursor | Pick<DecisionInboxArchiveEntry, 'item' | 'archivedAt'>,
): number {
  if (left.archivedAt !== right.archivedAt) return left.archivedAt > right.archivedAt ? -1 : 1
  const rightId = 'item' in right ? right.item.id : right.id
  return left.item.id < rightId ? -1 : left.item.id > rightId ? 1 : 0
}

export async function listPaseoDecisionInboxArchive(
  dataDir: string,
  input: { nowMs: number; cursor?: string | null; limit?: number },
): Promise<DecisionInboxArchiveSnapshot> {
  const limit = input.limit ?? DECISION_INBOX_DEFAULT_LIMIT
  if (!Number.isInteger(limit) || limit < 1 || limit > DECISION_INBOX_MAX_LIMIT) {
    throw new Error('decision_inbox_invalid_limit')
  }
  const cursor = decodeArchiveCursor(input.cursor)
  const archive = await readPaseoDecisionInboxArchive(dataDir)
  archive.sort(compareArchivePosition)
  const afterCursor =
    cursor === null
      ? archive
      : archive.filter((entry) => {
          return compareArchivePosition(entry, cursor) > 0
        })
  const items = afterCursor.slice(0, limit)
  const hasMore = afterCursor.length > items.length
  const last = items.at(-1)
  return {
    items,
    totalArchived: archive.length,
    nextCursor:
      hasMore && last !== undefined
        ? encodeArchiveCursor({ archivedAt: last.archivedAt, id: last.item.id })
        : null,
    checkedAt: new Date(input.nowMs).toISOString(),
  }
}

export async function archiveDecisionInboxItem(
  dataDir: string,
  itemId: string,
  nowMs = Date.now(),
  legacyPaseoHome?: string,
): Promise<void> {
  if (itemId.length < 1 || Buffer.byteLength(itemId, 'utf8') > 512) {
    throw new Error('decision_inbox_archive_id_invalid')
  }
  const expectedSource = itemId.startsWith('agent-decision:')
    ? 'agent-decision'
    : itemId.startsWith('loop-proposal:')
      ? 'loop'
      : null
  if (expectedSource === null) {
    throw new Error('回答できない判断待ちだけをアーカイブできます。')
  }
  if (
    (await readPaseoDecisionInboxArchive(dataDir)).some((entry) => {
      return entry.item.id === itemId
    })
  ) {
    return
  }

  let cursor: string | null = null
  const seenCursors = new Set<string>()
  for (let pageNumber = 0; pageNumber < 1_000; pageNumber += 1) {
    const snapshot = await listDecisionInbox(dataDir, {
      nowMs,
      cursor,
      limit: DECISION_INBOX_MAX_LIMIT,
      legacyPaseoHome,
    })
    const sourceHealth = snapshot.sources.find((source) => {
      return source.source === expectedSource
    })
    const item = snapshot.items.find((candidate) => {
      return candidate.id === itemId
    })
    if (item !== undefined) {
      if (sourceHealth?.available !== true) {
        throw new Error('判断元を確認できないため、アーカイブできません。')
      }
      if (item.status !== 'stale') {
        throw new Error('回答できない判断待ちだけをアーカイブできます。')
      }
      if (item.source === 'loop-proposal') {
        await updateLoopState(dataDir, (state) => {
          const proposal = state.proposals.find((candidate) => {
            return candidate.key === item.sourceKey && candidate.createdAt === item.createdAt
          })
          if (proposal === undefined) {
            throw new Error('判断元のproposalが更新済み、または存在しません。')
          }
          if (proposal.status === 'archived') return
          if (proposal.status !== 'open') {
            throw new Error('判断元のproposalが更新済み、または存在しません。')
          }
          if (isLoopProposalPending(proposal, nowMs)) {
            throw new Error('有効な判断質問があるため、アーカイブできません。')
          }
          proposal.status = 'archived'
          proposal.updatedAt = new Date(nowMs).toISOString()
        })
      }
      await persistPaseoDecisionInboxArchiveEntry(dataDir, {
        item,
        archivedAt: new Date(nowMs).toISOString(),
      })
      return
    }
    if (sourceHealth?.available !== true) {
      throw new Error('判断元を確認できないため、アーカイブできません。')
    }
    if (snapshot.nextCursor === null) break
    if (seenCursors.has(snapshot.nextCursor)) {
      throw new Error('decision_inbox_pagination_invalid')
    }
    seenCursors.add(snapshot.nextCursor)
    cursor = snapshot.nextCursor
  }

  throw new Error('判断待ちの項目を確認できないため、アーカイブできません。')
}
