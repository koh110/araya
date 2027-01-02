import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

import { readLoopState, updateLoopState } from './loop/store.ts'
import { paseoHomeFromEnvironment } from './config/config.ts'
import {
  MAX_PROPOSAL_ANSWERS_KEPT,
  MAX_PROPOSAL_ANSWER_TEXT_CHARS,
  MAX_PROPOSAL_CONTEXT_CHOICES,
  MAX_PROPOSAL_CONTEXT_QUESTIONS,
  PROPOSAL_ANSWER_REQUEST_ID_PATTERN,
  PROPOSAL_DECISIONS,
  effectiveProposalAnswersOf,
  isLoopProposalExpired,
  isLoopProposalFullyAnswered,
  isLoopProposalPending,
  isoUtc,
  proposalQuestionIdOf,
  type LoopInjectRequest,
  type LoopProposal,
  type LoopProposalAnswer,
  type LoopProposalReference,
  type LoopState,
} from './loop/model.ts'
import { renderProposalContext } from './loop/proposal-context.ts'
import {
  openProjectActionStore,
  projectActionStorePath,
  type ProjectActionRecord,
} from './loop/project-actions.ts'

export const DECISION_INBOX_MAX_LIMIT = 100
export const DECISION_INBOX_DEFAULT_LIMIT = 50
// 回答で閉じた項目を、訂正できるよう一覧の「回答済み」に残す期間（最後の回答から）
const DECISION_INBOX_ANSWERED_WINDOW_MS = 24 * 3_600_000
const DECISION_INBOX_ANSWERED_MAX_ITEMS = 20

type DecisionInboxStatus = 'pending' | 'stale' | 'answered'
type DecisionInboxSource = 'loop-proposal' | 'goal-review' | 'agent-decision' | 'project-action'

type DecisionInboxChoice = {
  id: string
  label: string
  reply: string
}

// 質問への有効な（訂正後の）回答と、Main 会話への配送状況
export type DecisionInboxAnswer = {
  id: string
  // Loop の提案は a/b/c だが、Project item の選択肢は review が決める自由な id を使う
  choiceId: string | null
  text: string
  answeredAt: string
  supersedes: string | null
  delivery: Pick<
    LoopProposalAnswer['delivery'],
    'status' | 'attempts' | 'deliveredAt' | 'lastError' | 'responseItemId'
  >
}

// 回答できる質問。id は内容の fingerprint で、表示番号（number）が変わっても同じ質問を指す
type DecisionInboxQuestion = {
  id: string
  number: number
  ask: string
  // Loop の提案は a/b/c だが、Project item の選択肢は自由な id を使う
  choices: { id: string; meaning: string }[]
  answer: DecisionInboxAnswer | null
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
  // Main へ回答を送れる質問（Loop の request_human・investigate・dispatch の有効な質問だけ）。回答できない項目には無い
  questions?: DecisionInboxQuestion[]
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
  // 回答で閉じた最近の項目（訂正用）。未解決件数には数えない。先頭 page（cursor なし）にだけ入る
  answered: DecisionInboxItem[]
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

function boundedText(value: string, maxChars: number) {
  return [...value].slice(0, maxChars).join('')
}

function parseDecisionRequest(value: unknown) {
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
  } satisfies AgentDecisionRequest
}

function decodeCursor(cursor: string | null | undefined) {
  if (cursor === undefined || cursor === null || cursor === '') return null
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (recordOf(value) && stringOf(value.createdAt) && stringOf(value.id)) {
      return { createdAt: value.createdAt, id: value.id } satisfies Cursor
    }
  } catch {
    // Invalid cursor is reported as a source-independent input error below.
  }
  throw new Error('decision_inbox_invalid_cursor')
}

function encodeCursor(cursor: Cursor) {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')
}

function agentDecisionDirectory(dataDir: string) {
  return path.join(dataDir, 'decision-inbox', 'agent-decisions')
}

function paseoDecisionInboxArchiveDirectory(dataDir: string) {
  return path.join(dataDir, 'plugin-data', 'session-monitor', 'decision-inbox-archive')
}

function decisionInboxArchiveFileName(itemId: string) {
  return `${createHash('sha256').update(itemId, 'utf8').digest('hex')}.json`
}

function parseDecisionInboxArchiveItem(value: unknown) {
  if (
    !recordOf(value) ||
    (value.source !== 'loop-proposal' && value.source !== 'agent-decision') ||
    (value.status !== 'stale' && value.status !== 'answered') ||
    (value.status === 'answered' &&
      (value.source !== 'loop-proposal' || value.questions !== undefined)) ||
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
  if (
    choices.length >
      (value.source === 'loop-proposal'
        ? MAX_PROPOSAL_CONTEXT_CHOICES * MAX_PROPOSAL_CONTEXT_QUESTIONS
        : 12) ||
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
    status: value.status,
    title: value.title,
    question: value.question,
    context: value.context,
    choices,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    dueAt: value.dueAt,
    goalKeys: value.goalKeys,
    evidenceOccurrenceKeys: value.evidenceOccurrenceKeys,
  } satisfies DecisionInboxItem
}

async function readDecisionInboxArchiveRecord(directory: string, fileName: string) {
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
  return { item, archivedAt: value.archivedAt } satisfies DecisionInboxArchiveEntry
}

async function readPaseoDecisionInboxArchive(dataDir: string) {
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
) {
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
      if ((await readDecisionInboxArchiveRecord(directory, fileName)).item.id !== entry.item.id) {
        throw new Error('decision_inbox_archive_id_collision')
      }
    }
  } finally {
    await fs.rm(temporary, { force: true })
  }
}

function legacyAgentDecisionDirectory(legacyPaseoHome?: string) {
  return path.join(
    legacyPaseoHome ?? paseoHomeFromEnvironment(),
    'plugin-data',
    'confirmation-center',
    'agent-decisions',
  )
}

function isEnoent(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

async function copyIfMissing(source: string, target: string) {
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

async function importLegacyAgentDecisions(dataDir: string, legacyPaseoHome?: string) {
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

async function readAgentDecisions(dataDir: string, legacyPaseoHome?: string) {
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

// Project item の人間質問は durable record の projection として出す。
// store が未作成なら判断なしとして扱い、一覧の読み取りで store を作らない（読み取りは変更しない）
async function readProjectActionDecisions(
  dataDir: string,
): Promise<{ items: DecisionInboxItem[]; warnings: string[] }> {
  const storePath = projectActionStorePath(dataDir)
  try {
    await fs.access(storePath)
  } catch (error) {
    return isEnoent(error)
      ? { items: [], warnings: [] }
      : { items: [], warnings: ['Project item の判断依頼の保存先を読み込めませんでした'] }
  }
  let store: ReturnType<typeof openProjectActionStore> | undefined
  try {
    store = openProjectActionStore(storePath)
    const items: DecisionInboxItem[] = []
    for (const record of store.list()) {
      if (record.state !== 'awaiting_human' || record.question === null) continue
      const question = record.question
      items.push({
        id: `project-action:${record.key}`,
        source: 'project-action',
        sourceKey: record.key,
        owner: null,
        status: 'pending',
        title: record.title,
        question: question.ask,
        context: `${question.context}\n${record.url}`,
        choices: question.choices.map((choice) => {
          return { id: choice.id, label: choice.label, reply: choice.meaning }
        }),
        createdAt: isoUtc(record.createdAt),
        updatedAt: isoUtc(record.updatedAt),
        dueAt: null,
        questions: [
          {
            id: question.id,
            number: 1,
            ask: question.ask,
            choices: question.choices.map((choice) => {
              return { id: choice.id, meaning: choice.meaning }
            }),
            answer: null,
          },
        ],
        goalKeys: [],
        evidenceOccurrenceKeys: [],
      })
    }
    return { items, warnings: [] }
  } catch {
    return { items: [], warnings: ['Project item の判断依頼を読み込めませんでした'] }
  } finally {
    store?.close()
  }
}

// 集約した過去の提案の件数と最も古い提案の時刻を context に残す。一覧から消えた提案を黙って隠さないため。
function withSupersededNote(item: DecisionInboxItem, superseded: readonly DecisionInboxItem[]) {
  const oldest = superseded[0]
  if (oldest === undefined) return item
  const note = `同じ確認の過去の提案 ${superseded.length} 件をこの項目に集約しています。最も古い提案: ${oldest.createdAt}`
  return { ...item, context: item.context === '' ? note : `${item.context}\n\n${note}` }
}

function normalizedConfirmationText(value: string) {
  return value.normalize('NFC').replace(/\s+/gu, ' ').trim()
}

// proposal key は goal 集合と decision の範囲を決める。pending 同士をまとめるときは、
// 質問と選択肢も一致させ、同じ PR に触れていても別の判断を隠さない。
function proposalQuestionContentKey(item: DecisionInboxItem) {
  return JSON.stringify([
    normalizedConfirmationText(item.question),
    item.choices.map((choice) => {
      return [normalizedConfirmationText(choice.label), normalizedConfirmationText(choice.reply)]
    }),
  ])
}

type ProposalFoldGroup = {
  representative: DecisionInboxItem
  // 代表に畳んだ過去の提案（古い順）。アーカイブ済みの項目も含む
  superseded: DecisionInboxItem[]
}

// 同じ proposal key の期限切れ・stale 提案は従来どおり代表へ畳む。
// 同じ key の pending は、質問と選択肢まで同じものだけ最新1件へ畳む。
// 表示だけの集約で source record は変更しない。回答の適用先も同じ集約から決める
// （代表だけに回答すると、畳まれていた record が未回答の項目として戻るため）。
function groupSupersededProposalItems(items: readonly DecisionInboxItem[]) {
  const groups = new Map<string, DecisionInboxItem[]>()
  for (const item of items) {
    const group = groups.get(item.sourceKey)
    if (group === undefined) groups.set(item.sourceKey, [item])
    else group.push(item)
  }

  const folded: ProposalFoldGroup[] = []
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
      folded.push({ representative, superseded: stale.slice(0, -1) })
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
      folded.push({
        representative,
        superseded: [
          ...matching.slice(0, -1),
          ...(representative.id === latestPending?.id ? stale : []),
        ].sort(compareDecisionInboxPosition),
      })
    }
  }
  return folded
}

// 畳んだ件数と最古時刻を注記で残す。集約はアーカイブの絞り込みより前に行い、
// アーカイブ済みの項目は注記件数に含めない。
function foldSupersededProposalItems(
  items: readonly DecisionInboxItem[],
  archivedItemIds: ReadonlySet<string> | undefined,
) {
  return groupSupersededProposalItems(items).map(({ representative, superseded }) => {
    return withSupersededNote(
      representative,
      superseded.filter((item) => {
        return archivedItemIds?.has(item.id) !== true
      }),
    )
  })
}

function askTextOf(ask: string) {
  return ask.replace(/^この判断が欲しい[:：]\s*/u, '')
}

function proposalItemIdOf(proposal: Pick<LoopProposal, 'key' | 'createdAt'>) {
  return `loop-proposal:${proposal.key}:${proposal.createdAt}`
}

function isNonNullString(value: string | null): value is string {
  return value !== null
}

function inboxAnswerOf(answer: LoopProposalAnswer) {
  return {
    id: answer.id,
    choiceId: answer.choiceId,
    text: answer.text,
    answeredAt: answer.answeredAt,
    supersedes: answer.supersedes,
    delivery: {
      status: answer.delivery.status,
      attempts: answer.delivery.attempts,
      deliveredAt: answer.delivery.deliveredAt,
      lastError: answer.delivery.lastError,
      responseItemId: answer.delivery.responseItemId,
    },
  } satisfies DecisionInboxAnswer
}

// proposal record 1 件を一覧の項目にする。answered は回答で閉じた項目（訂正用）として、
// 閉じる前の有効な質問と回答をそのまま見せる
function proposalItemOf(
  proposal: LoopProposal,
  input: {
    injectRequests: readonly LoopInjectRequest[]
    answers: readonly LoopProposalAnswer[] | undefined
    nowMs: number
    answered: boolean
  },
) {
  const { injectRequests, nowMs } = input
  const context =
    !input.answered && (proposal.status === 'archived' || isLoopProposalExpired(proposal, nowMs))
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
    input.answered || proposal.status === 'open'
      ? context.questions.flatMap((question, index) => {
          return question.status === 'active' ? [{ question, questionNumber: index + 1 }] : []
        })
      : []
  const status: DecisionInboxStatus = input.answered
    ? 'answered'
    : activeQuestions.length > 0
      ? 'pending'
      : 'stale'
  const references = context.questions.flatMap((question) => {
    return question.items
  })
  const executionRequest = injectRequests
    .filter((request) => {
      return request.proposalKey === proposal.key
    })
    .sort((left, right) => {
      return right.updatedAt.localeCompare(left.updatedAt)
    })[0]
  // 回答できるのは人間の応答を待つ提案（request_human・investigate・dispatch）。investigate / dispatch
  // への回答は loop dispatch の承認経路（参照先の確認・cooldown・1日の上限）を通らないため、
  // Main への文面で作業の直前に対象の現在状態を確かめさせる
  const effectiveAnswers = effectiveProposalAnswersOf(input.answers, proposal)
  const questions =
    PROPOSAL_DECISIONS.includes(proposal.decision) &&
    !(
      executionRequest?.status === 'pending' || executionRequest?.status === 'awaiting_verification'
    ) &&
    status !== 'stale'
      ? activeQuestions.map(({ question, questionNumber }) => {
          const questionId = proposalQuestionIdOf(question)
          const answer = effectiveAnswers.get(questionId)
          return {
            id: questionId,
            number: questionNumber,
            ask: askTextOf(question.ask),
            choices: question.choices.map((choice) => {
              return { id: choice.id, meaning: choice.meaning }
            }),
            answer: answer === undefined ? null : inboxAnswerOf(answer),
          }
        })
      : undefined
  return {
    id: proposalItemIdOf(proposal),
    source: 'loop-proposal',
    sourceKey: proposal.key,
    owner: null,
    status,
    title: `Loop proposal: ${proposal.decision}`,
    question:
      activeQuestions.length > 0
        ? activeQuestions
            .map(({ question, questionNumber }) => {
              return `Q${questionNumber}: ${askTextOf(question.ask)}`
            })
            .join(' / ')
        : proposal.decision === 'request_human'
          ? proposal.reason
          : `${proposal.decision} の提案（有効な判断質問なし）`,
    context: renderProposalContext(context),
    choices: activeQuestions.flatMap(({ question, questionNumber }) => {
      return question.choices.map((choice) => {
        return {
          id: `q${questionNumber}-${choice.id}`,
          label: `Q${questionNumber} (${choice.id}): ${choice.meaning}`,
          reply: `Q${questionNumber} (${choice.id}): ${choice.meaning}`,
        }
      })
    }),
    createdAt: proposal.createdAt,
    updatedAt: proposal.updatedAt,
    dueAt: proposal.expiresAt,
    verificationStatus:
      (['review_required', 'unavailable', 'unsupported', 'verified'] as const).find(
        (verification) => {
          return references.some((reference) => {
            return reference.verification.status === verification
          })
        },
      ) ?? null,
    lastAttemptAt:
      references
        .map((reference) => {
          return reference.verification.lastAttemptAt
        })
        .filter(isNonNullString)
        .sort()
        .at(-1) ?? null,
    lastVerifiedAt:
      references
        .map((reference) => {
          return reference.verification.lastVerifiedAt
        })
        .filter(isNonNullString)
        .sort()
        .at(-1) ?? null,
    failureCode:
      references.find((reference) => {
        return reference.verification.failureCode !== null
      })?.verification.failureCode ?? null,
    executionStatus: executionRequest?.status ?? null,
    ...(questions === undefined ? {} : { questions }),
    goalKeys: [...proposal.goalKeys],
    evidenceOccurrenceKeys: [...proposal.evidenceOccurrenceKeys],
  } satisfies DecisionInboxItem
}

type LoopInboxState = Pick<LoopState, 'goals' | 'proposals' | 'injectRequests' | 'proposalAnswers'>

// open と archived を先に同じ確認単位で畳み、archived は一覧の回答待ちから除く。
function loopProposalItems(state: LoopInboxState, nowMs: number) {
  return state.proposals.flatMap((proposal) => {
    if (proposal.status !== 'open' && proposal.status !== 'archived') return []
    return [
      proposalItemOf(proposal, {
        injectRequests: state.injectRequests,
        answers: state.proposalAnswers,
        nowMs,
        answered: false,
      }),
    ]
  })
}

function loopDecisionItems(
  state: LoopInboxState,
  nowMs: number,
  archivedItemIds: ReadonlySet<string> | undefined,
) {
  const sourceArchivedIds = new Set(
    state.proposals
      .filter((proposal) => {
        return proposal.status === 'archived'
      })
      .map(proposalItemIdOf),
  )
  const items: DecisionInboxItem[] = foldSupersededProposalItems(
    loopProposalItems(state, nowMs),
    new Set([...(archivedItemIds ?? []), ...sourceArchivedIds]),
  ).filter((item) => {
    return !sourceArchivedIds.has(item.id)
  })
  for (const goal of state.goals) {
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

// 訂正を受け付ける回答済みの項目なら、最後の回答時刻を返す。人間の回答で閉じた提案の
// 代表 record（回答した一覧の項目そのもの）で、最後の回答から一定期間内のものだけを対象にする。
// 同じ確認として畳まれていた record は代表の項目に含まれるので、別の項目として出さない
function answeredWindowLatestMs(
  proposal: LoopProposal,
  answers: readonly LoopProposalAnswer[] | undefined,
  nowMs: number,
) {
  if (
    proposal.status !== 'resolved' ||
    !PROPOSAL_DECISIONS.includes(proposal.decision) ||
    proposal.closure?.by !== 'human'
  ) {
    return null
  }
  const itemId = proposalItemIdOf(proposal)
  const effective = [...effectiveProposalAnswersOf(answers, proposal).values()]
  if (
    !effective.some((answer) => {
      return answer.itemId === itemId
    })
  ) {
    return null
  }
  const latestMs = Math.max(
    ...effective.map((answer) => {
      return Date.parse(answer.answeredAt)
    }),
  )
  return Number.isFinite(latestMs) && nowMs - latestMs <= DECISION_INBOX_ANSWERED_WINDOW_MS
    ? latestMs
    : null
}

function answeredProposalItems(state: LoopInboxState, nowMs: number) {
  return state.proposals
    .flatMap((proposal) => {
      const latestMs = answeredWindowLatestMs(proposal, state.proposalAnswers, nowMs)
      if (latestMs === null) return []
      return [
        {
          latestMs,
          item: proposalItemOf(proposal, {
            injectRequests: state.injectRequests,
            answers: state.proposalAnswers,
            nowMs,
            answered: true,
          }),
        },
      ]
    })
    .sort((left, right) => {
      return right.latestMs - left.latestMs || compareDecisionInboxPosition(left.item, right.item)
    })
    .slice(0, DECISION_INBOX_ANSWERED_MAX_ITEMS)
    .map(({ item }) => {
      return item
    })
}

function answeredArchiveItemOf(item: DecisionInboxItem) {
  const archived = { ...item }
  delete archived.questions
  return archived
}

// Sorting and cursor seeking must share the same locale-independent total order.
function compareDecisionInboxPosition(left: Cursor, right: Cursor) {
  if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

export async function listDecisionInbox(dataDir: string, input: DecisionInboxListInput) {
  const checkedAt = new Date(input.nowMs).toISOString()
  const limit = input.limit ?? DECISION_INBOX_DEFAULT_LIMIT
  if (!Number.isInteger(limit) || limit < 1 || limit > DECISION_INBOX_MAX_LIMIT) {
    throw new Error('decision_inbox_invalid_limit')
  }
  const cursor = decodeCursor(input.cursor)
  const sources: DecisionInboxSourceHealth[] = []
  const warnings: string[] = []
  let items: DecisionInboxItem[] = []
  let answered: DecisionInboxItem[] = []

  try {
    const state = await readLoopState(dataDir)
    items.push(...loopDecisionItems(state, input.nowMs, input.archivedItemIds))
    // 回答済みは先頭 page にだけ入れる（page をまたいで重複させない）
    if (cursor === null) answered = answeredProposalItems(state, input.nowMs)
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

  const projectActions = await readProjectActionDecisions(dataDir)
  items.push(...projectActions.items)
  sources.push({
    source: 'project-action',
    available: projectActions.warnings.length === 0,
    checkedAt,
    warnings: projectActions.warnings,
  })
  if (projectActions.warnings.length > 0) warnings.push('project-action')

  items = items.filter((item) => {
    return item.status !== 'stale' || !input.archivedItemIds?.has(item.id)
  })
  answered = answered.filter((item) => {
    return !input.archivedItemIds?.has(item.id)
  })
  items.sort(compareDecisionInboxPosition)
  // cursor で絞り込む前の件数
  const { length: totalUnresolved } = items
  if (cursor !== null) {
    items = items.filter((item) => {
      return compareDecisionInboxPosition(item, cursor) > 0
    })
  }
  const page = items.slice(0, limit)
  const last = page.at(-1)

  return {
    items: page,
    answered,
    totalUnresolved,
    nextCursor:
      items.length > page.length && last !== undefined
        ? encodeCursor({ createdAt: last.createdAt, id: last.id })
        : null,
    checkedAt,
    complete: warnings.length === 0,
    sources,
  } satisfies DecisionInboxSnapshot
}

async function listDecisionInboxExcluding(
  dataDir: string,
  input: Omit<DecisionInboxListInput, 'archivedItemIds'>,
  archive: readonly DecisionInboxArchiveEntry[],
) {
  return await listDecisionInbox(dataDir, {
    ...input,
    archivedItemIds: new Set(
      archive.map((entry) => {
        return entry.item.id
      }),
    ),
  })
}

export async function listPaseoDecisionInbox(
  dataDir: string,
  input: Omit<DecisionInboxListInput, 'archivedItemIds'>,
) {
  return await listDecisionInboxExcluding(
    dataDir,
    input,
    await readPaseoDecisionInboxArchive(dataDir),
  )
}

function decodeArchiveCursor(cursor: string | null | undefined) {
  if (cursor === undefined || cursor === null || cursor === '') return null
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (recordOf(value) && stringOf(value.archivedAt) && stringOf(value.id)) {
      return { archivedAt: value.archivedAt, id: value.id } satisfies ArchiveCursor
    }
  } catch {
    // An invalid cursor is an input error, not an empty archive.
  }
  throw new Error('decision_inbox_archive_invalid_cursor')
}

function encodeArchiveCursor(cursor: ArchiveCursor) {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')
}

function compareArchivePosition(
  left: Pick<DecisionInboxArchiveEntry, 'item' | 'archivedAt'>,
  right: ArchiveCursor | Pick<DecisionInboxArchiveEntry, 'item' | 'archivedAt'>,
) {
  if (left.archivedAt !== right.archivedAt) return left.archivedAt > right.archivedAt ? -1 : 1
  const rightId = 'item' in right ? right.item.id : right.id
  return left.item.id < rightId ? -1 : left.item.id > rightId ? 1 : 0
}

export async function listPaseoDecisionInboxArchive(
  dataDir: string,
  input: { nowMs: number; cursor?: string | null; limit?: number },
) {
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
  const last = items.at(-1)
  return {
    items,
    totalArchived: archive.length,
    nextCursor:
      afterCursor.length > items.length && last !== undefined
        ? encodeArchiveCursor({ archivedAt: last.archivedAt, id: last.item.id })
        : null,
    checkedAt: new Date(input.nowMs).toISOString(),
  } satisfies DecisionInboxArchiveSnapshot
}

export async function archiveAnsweredLoopDecisionInboxItems(
  dataDir: string,
  input: { nowMs: number; answerId?: string },
) {
  const answered = answeredProposalItems(await readLoopState(dataDir), input.nowMs).filter(
    (item) => {
      return (
        input.answerId === undefined ||
        item.questions?.some((question) => {
          return question.answer?.id === input.answerId
        }) === true
      )
    },
  )
  if (answered.length === 0) return 0

  const archivedIds = new Set(
    (await readPaseoDecisionInboxArchive(dataDir)).map((entry) => {
      return entry.item.id
    }),
  )
  const archivedAt = new Date(input.nowMs).toISOString()
  let added = 0
  for (const item of answered) {
    if (archivedIds.has(item.id)) continue
    await persistPaseoDecisionInboxArchiveEntry(dataDir, {
      item: answeredArchiveItemOf(item),
      archivedAt,
    })
    archivedIds.add(item.id)
    added += 1
  }
  return added
}

export async function archiveDecisionInboxItem(
  dataDir: string,
  itemId: string,
  nowMs = Date.now(),
  legacyPaseoHome?: string,
) {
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

// ---- 判断待ちへの回答（Issue #239）----
// 回答は判断を持つ source（Loop state）に、回答記録と Main 会話への配送待ちを 1 回の書き込みで残す。
// 質問は表示番号ではなく内容の fingerprint で指定し、一覧で畳んだ record 集合全体へ適用する。
// Main 会話への配送は Loop runner が回答 ID 由来の requestId で行う（loop の enabled 設定には依存しない）

const DECISION_INBOX_ANSWER_ERROR_CODES = [
  // 回答できない項目（Loop の request_human・investigate・dispatch 以外、期限切れ・解決済み、
  // Main へ渡す実行が実行待ち・参照先の確認待ち、訂正期間を過ぎた回答済み）
  'decision_not_answerable',
  // 表示後に質問・一覧が更新された（読み直して再確認が必要）
  'decision_changed',
  // 訂正しようとした回答が最新の有効な回答ではない
  'answer_changed',
  // 同じ requestId で別の回答が記録済み
  'answer_request_conflict',
  // Main へ未配送の回答が保持上限に達している（配送が進むまで新しい回答を記録しない）
  'answer_capacity_exceeded',
  'invalid_answer',
] as const
type DecisionInboxAnswerErrorCode = (typeof DECISION_INBOX_ANSWER_ERROR_CODES)[number]

function answerError(code: DecisionInboxAnswerErrorCode, message: string) {
  return Object.assign(new Error(message), { code })
}

// UI に理由を返してよい回答の失敗なら code を返す。それ以外（state の破損など）は null
export function decisionInboxAnswerErrorCodeOf(error: unknown) {
  if (!(error instanceof Error) || !('code' in error)) return null
  return (
    DECISION_INBOX_ANSWER_ERROR_CODES.find((code) => {
      return code === error.code
    }) ?? null
  )
}

export type DecisionInboxAnswerInput = {
  itemId: string
  questionId: string
  choiceId: string | null
  text: string
  // client が決める冪等 key。同じ requestId の再送には同じ回答を返す
  requestId: string
  // 訂正する回答 ID（最初の回答は null）。最新の有効な回答と一致しなければ拒否する
  correctsAnswerId: string | null
}

type AnswerTarget = {
  // 人間が回答した一覧の項目の record
  proposal: LoopProposal
  questionIndex: number
  // 回答を適用する record（先頭が proposal）。同じ確認として畳んだ pending のうち同じ質問を持つもの
  appliesTo: LoopProposal[]
  // 回答を適用しない、畳んでいたほかの open record（応答できない record など）。
  // 項目の全質問が回答で閉じるとき一緒に閉じる（残すと次の代表として未回答の項目に戻る）
  otherMembers: LoopProposal[]
  // false は回答で閉じた項目の訂正
  pending: boolean
}

function activeQuestionIndexOf(proposal: LoopProposal, questionId: string) {
  return proposal.context.questions.findIndex((question) => {
    return question.status === 'active' && proposalQuestionIdOf(question) === questionId
  })
}

function answerTargetOf(state: LoopState, input: DecisionInboxAnswerInput & { nowMs: number }) {
  function recordOf(item: DecisionInboxItem) {
    return state.proposals.find((proposal) => {
      return proposal.key === item.sourceKey && proposal.createdAt === item.createdAt
    })
  }
  // 一覧と同じ集約で、回答した項目に畳まれている record を求める
  const group = groupSupersededProposalItems(loopProposalItems(state, input.nowMs)).find(
    ({ representative }) => {
      return representative.id === input.itemId
    },
  )

  if (group !== undefined && group.representative.status === 'pending') {
    const proposal = recordOf(group.representative)
    if (
      state.injectRequests.some((request) => {
        return (
          request.proposalKey === group.representative.sourceKey &&
          (request.status === 'pending' || request.status === 'awaiting_verification')
        )
      })
    ) {
      throw answerError(
        'decision_changed',
        'Main へ渡す実行が保留中です。実行結果を確認してから判断してください',
      )
    }
    if (
      proposal === undefined ||
      !PROPOSAL_DECISIONS.includes(proposal.decision) ||
      !isLoopProposalPending(proposal, input.nowMs)
    ) {
      throw answerError(
        'decision_not_answerable',
        'この判断待ちには回答できません（期限切れ・解決済み、または回答を受け付けない種類です）',
      )
    }
    const questionIndex = activeQuestionIndexOf(proposal, input.questionId)
    if (questionIndex < 0) {
      throw answerError(
        'decision_changed',
        '質問が更新されています。一覧を読み直して確認してください',
      )
    }
    const members = group.superseded.flatMap((item) => {
      const record = recordOf(item)
      return record === undefined || record.status !== 'open' ? [] : [record]
    })
    const sameQuestionMembers = members.filter((member) => {
      return (
        isLoopProposalPending(member, input.nowMs) &&
        activeQuestionIndexOf(member, input.questionId) >= 0
      )
    })
    return {
      proposal,
      questionIndex,
      pending: true,
      appliesTo: [proposal, ...sameQuestionMembers],
      otherMembers: members.filter((member) => {
        return !sameQuestionMembers.includes(member)
      }),
    } satisfies AnswerTarget
  }

  const proposal = state.proposals.find((candidate) => {
    return proposalItemIdOf(candidate) === input.itemId
  })
  // 一覧の代表が新しい提案に替わった（同じ key の新しい record に畳まれた）ときは、読み直しを求める
  if (proposal?.status === 'open' && group === undefined) {
    throw answerError(
      'decision_changed',
      '判断待ちが更新されています。一覧を読み直して確認してください',
    )
  }
  // 回答で閉じた項目は、訂正期間内に有効な回答を訂正することだけを受け付ける
  if (
    proposal === undefined ||
    input.correctsAnswerId === null ||
    answeredWindowLatestMs(proposal, state.proposalAnswers, input.nowMs) === null
  ) {
    throw answerError(
      'decision_not_answerable',
      'この判断待ちには回答できません（期限切れ・解決済み、または回答の訂正期間を過ぎています）',
    )
  }
  const questionIndex = activeQuestionIndexOf(proposal, input.questionId)
  if (questionIndex < 0) {
    throw answerError(
      'decision_changed',
      '質問が更新されています。一覧を読み直して確認してください',
    )
  }
  return {
    proposal,
    questionIndex,
    pending: false,
    appliesTo: [proposal],
    otherMembers: [],
  } satisfies AnswerTarget
}

// 保持上限を超えた古い回答を整理する。配送待ちと、open な提案の有効な回答は消さない
// （消すと回答が Main 会話へ届かなくなる、または質問が未回答に戻る）
function pruneProposalAnswers(state: LoopState) {
  const answers = state.proposalAnswers ?? []
  const excess = answers.length - MAX_PROPOSAL_ANSWERS_KEPT
  if (excess <= 0) return
  const protectedIds = new Set<string>()
  for (const proposal of state.proposals) {
    if (proposal.status !== 'open') continue
    for (const answer of effectiveProposalAnswersOf(answers, proposal).values()) {
      protectedIds.add(answer.id)
    }
  }
  const removeIds = new Set(
    answers
      .filter((answer) => {
        return answer.delivery.status !== 'pending' && !protectedIds.has(answer.id)
      })
      .slice(0, excess)
      .map((answer) => {
        return answer.id
      }),
  )
  state.proposalAnswers = answers.filter((answer) => {
    return !removeIds.has(answer.id)
  })
  if (state.proposalAnswers.length > MAX_PROPOSAL_ANSWERS_KEPT) {
    throw answerError(
      'answer_capacity_exceeded',
      'Main へ未配送の回答が多すぎるため、新しい回答を記録できません。配送が進んでから回答してください',
    )
  }
}

// Project item の回答は source owner（durable record）へ直接残す。
// 配送は intake dispatch が claimWork で行うので、ここでは Main 会話への配送はしない
function projectActionAnswerOf(
  record: ProjectActionRecord,
  input: DecisionInboxAnswerInput & { nowMs: number },
): DecisionInboxAnswer {
  const stored = record.answer
  return {
    id: input.requestId,
    choiceId: stored?.choiceId ?? input.choiceId,
    text: stored?.text ?? input.text.trim(),
    answeredAt: isoUtc(stored?.answeredAt ?? input.nowMs),
    supersedes: null,
    delivery: {
      status: 'pending',
      attempts: 0,
      deliveredAt: null,
      lastError: null,
      responseItemId: null,
    },
  }
}

function projectActionAnswerError(error: unknown): Error {
  if (!(error instanceof Error)) return new Error('project_action_answer_failed')
  switch (error.message) {
    case 'project_action_answer_changed':
      return answerError(
        'decision_changed',
        '質問が更新されています。一覧を読み直して確認してください',
      )
    case 'project_action_invalid_answer':
      return answerError(
        'invalid_answer',
        '回答の内容が不正です。選択肢を選ぶか、自由記述を入力してください',
      )
    case 'project_action_answer_conflict':
      return answerError('answer_request_conflict', '同じ requestId で別の回答が記録されています')
    case 'project_action_not_found':
      return answerError('decision_not_answerable', 'この判断待ちは一覧にありません')
    default:
      return error
  }
}

function answerProjectActionQuestion(
  dataDir: string,
  input: DecisionInboxAnswerInput & { nowMs: number },
): { answer: DecisionInboxAnswer; created: boolean } {
  if (input.correctsAnswerId !== null) {
    throw answerError(
      'decision_not_answerable',
      'Project item の回答の訂正は一覧から行えません。作業をやり直してください',
    )
  }
  const key = input.itemId.slice('project-action:'.length)
  if (key === '') {
    throw answerError('decision_not_answerable', 'この判断待ちは一覧にありません')
  }
  let store: ReturnType<typeof openProjectActionStore> | undefined
  try {
    store = openProjectActionStore(projectActionStorePath(dataDir))
    const before = store.get(key)
    if (before === undefined) {
      throw answerError('decision_not_answerable', 'この判断待ちは一覧にありません')
    }
    if (before.answer?.requestId === input.requestId) {
      if (before.answer.choiceId === input.choiceId && before.answer.text === input.text.trim()) {
        return { answer: projectActionAnswerOf(before, input), created: false }
      }
      throw answerError('answer_request_conflict', '同じ requestId で別の回答が記録されています')
    }
    return {
      answer: projectActionAnswerOf(
        store.answer({
          key,
          revision: before.revision,
          questionId: input.questionId,
          requestId: input.requestId,
          choiceId: input.choiceId,
          text: input.text.trim(),
          nowMs: input.nowMs,
        }),
        input,
      ),
      created: true,
    }
  } catch (error) {
    throw projectActionAnswerError(error)
  } finally {
    store?.close()
  }
}

export async function answerDecisionInboxQuestion(
  dataDir: string,
  input: DecisionInboxAnswerInput & { nowMs: number },
) {
  const text = input.text.trim()
  if (
    !PROPOSAL_ANSWER_REQUEST_ID_PATTERN.test(input.requestId) ||
    text.length > MAX_PROPOSAL_ANSWER_TEXT_CHARS ||
    (input.choiceId === null && text === '')
  ) {
    throw answerError(
      'invalid_answer',
      '回答の内容が不正です。選択肢を選ぶか、自由記述を入力してください',
    )
  }
  if (input.itemId.startsWith('project-action:')) {
    return answerProjectActionQuestion(dataDir, input)
  }
  if (!input.itemId.startsWith('loop-proposal:')) {
    throw answerError('decision_not_answerable', 'Main へ回答を送れるのは Loop の判断待ちだけです')
  }

  const result = await updateLoopState(dataDir, (state) => {
    const answers = state.proposalAnswers ?? []
    const replay = answers.find((answer) => {
      return answer.requestId === input.requestId
    })
    if (replay !== undefined) {
      if (
        replay.itemId === input.itemId &&
        replay.questionId === input.questionId &&
        replay.choiceId === input.choiceId &&
        replay.text === text &&
        replay.supersedes === input.correctsAnswerId
      ) {
        return { answer: inboxAnswerOf(replay), created: false }
      }
      throw answerError('answer_request_conflict', '同じ requestId で別の回答が記録されています')
    }

    const target = answerTargetOf(state, input)
    const { proposal, questionIndex } = target
    const question = proposal.context.questions[questionIndex]
    if (question === undefined) {
      throw answerError(
        'decision_changed',
        '質問が更新されています。一覧を読み直して確認してください',
      )
    }
    if (
      input.choiceId !== null &&
      !question.choices.some((choice) => {
        return choice.id === input.choiceId
      })
    ) {
      throw answerError('invalid_answer', '選択肢がこの質問にありません')
    }
    const effectiveBefore = effectiveProposalAnswersOf(answers, proposal)
    const previous = effectiveBefore.get(input.questionId) ?? null
    if ((previous?.id ?? null) !== input.correctsAnswerId) {
      throw answerError(
        'answer_changed',
        previous === null
          ? '訂正する回答が見つかりません。一覧を読み直してください'
          : 'この質問の回答が更新されています。一覧を読み直してください',
      )
    }

    const nowIso = isoUtc(input.nowMs)
    const answer: LoopProposalAnswer = {
      id: `answer-${randomUUID()}`,
      requestId: input.requestId,
      proposalKey: proposal.key,
      proposalCreatedAts: [
        ...new Set([
          proposal.createdAt,
          ...target.appliesTo.map((record) => {
            return record.createdAt
          }),
          ...(previous?.proposalCreatedAts ?? []),
        ]),
      ],
      itemId: input.itemId,
      questionId: input.questionId,
      questionNumber: questionIndex + 1,
      question: question.question,
      ask: question.ask,
      targets: question.items.map((item) => {
        return {
          label: item.label,
          url: item.url,
          currentState: item.currentState,
          checkedAt: item.checkedAt,
        }
      }),
      choices: question.choices.map((choice) => {
        return { id: choice.id, meaning: choice.meaning }
      }),
      // ここまでの検証で choiceId はこの質問の選択肢（Loop は a/b/c）のいずれか
      choiceId:
        input.choiceId === null
          ? null
          : (question.choices.find((choice) => {
              return choice.id === input.choiceId
            })?.id ?? null),
      text,
      supersedes: input.correctsAnswerId,
      // 同じ項目に残る未回答の質問。Main 会話が推測で補わないよう文面に列挙する
      unansweredQuestions: target.pending
        ? proposal.context.questions.flatMap((candidate, index) => {
            if (candidate.status !== 'active' || index === questionIndex) return []
            const questionId = proposalQuestionIdOf(candidate)
            return effectiveBefore.has(questionId)
              ? []
              : [{ questionId, questionNumber: index + 1, ask: candidate.ask }]
          })
        : [],
      answeredAt: nowIso,
      delivery: {
        status: 'pending',
        attempts: 0,
        lastAttemptAt: null,
        nextAttemptAt: null,
        deliveredAt: null,
        lastError: null,
        responseItemId: null,
      },
    }

    // まだ Main 会話へ渡していない前の回答は送らない（訂正だけを届ける）
    if (
      previous !== null &&
      previous.delivery.status === 'pending' &&
      previous.delivery.attempts === 0
    ) {
      previous.delivery.status = 'superseded'
    }
    state.proposalAnswers = [...answers, answer]
    pruneProposalAnswers(state)

    if (target.pending) {
      for (const record of target.appliesTo) {
        if (
          record.status === 'open' &&
          isLoopProposalFullyAnswered(state.proposalAnswers, record)
        ) {
          record.status = 'resolved'
          record.updatedAt = nowIso
          record.closure = {
            at: nowIso,
            by: 'human',
            reason: `有効な質問はすべて人間が回答済み（最新の回答 ${answer.id}）`,
          }
        }
      }
      // 代表を閉じたら、同じ確認として畳んでいたほかの record も閉じる（次の代表として再表示しない）
      if (proposal.status === 'resolved') {
        for (const record of [...target.appliesTo, ...target.otherMembers]) {
          if (record.status !== 'open') continue
          record.status = 'resolved'
          record.updatedAt = nowIso
          record.closure = {
            at: nowIso,
            by: 'human',
            reason: `同じ確認として畳んだ項目に人間が回答済み（最新の回答 ${answer.id}）`,
          }
        }
      }
    }

    return { answer: inboxAnswerOf(answer), created: true }
  })
  await archiveAnsweredLoopDecisionInboxItems(dataDir, {
    nowMs: input.nowMs,
    answerId: result.answer.id,
  })
  return result
}
