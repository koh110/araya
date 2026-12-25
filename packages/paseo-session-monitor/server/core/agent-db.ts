/**
 * Araya agent DB (`~/.araya/agent/agent.sqlite`) の read-only データアクセス。
 *
 * 開くのは必ず `readOnly: true`。書き込み・WAL cache 生成を防ぐため、
 * journal mode の変更などは行わない。
 *
 * 構造の要点 (packages/araya/src/infrastructure/persistence/schema.ts):
 * - `conversations`: owner_conversation_id が非 null なら child session
 *   (owner_task_id は reporter task)。null でも loop の作業 session と判断 run は child 扱い。
 * - `tasks`: kind "araya-task-report" の input に child session の名前と
 *   main/child conversation id が乘る。status は
 *   pending/running/waiting/sleeping/completing/terminal。
 * - `entries`: pi.* レコード。時刻は `record.model[0].timestamp` (epoch ms) に
 *   格納される (table column ではない)。
 */
import { DatabaseSync } from 'node:sqlite'
import type { StateThresholds } from '../../shared/core/classify.ts'
import { classifySessionState } from '../../shared/core/classify.ts'
import type { SessionSummary, TailEntry, TailEntryKind } from '../../shared/core/types.ts'
import { redactSecrets, truncate } from './redact.ts'

export type { SessionSummary, TailEntry }

const MAX_SUMMARY_CHARS = 240

type RawEntry = {
  readonly id: number
  readonly conversation_id: number
  readonly record: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseRows<T>(rows: readonly unknown[], isRow: (value: unknown) => value is T): T[] {
  return rows.map((row) => {
    if (!isRow(row)) throw new Error('agent DB row has an invalid shape')
    return row
  })
}

function isConversationRow(
  value: unknown,
): value is { id: number; owner_conversation_id: number | null } {
  return (
    isRecord(value) &&
    typeof value.id === 'number' &&
    Number.isSafeInteger(value.id) &&
    (value.owner_conversation_id === null ||
      (typeof value.owner_conversation_id === 'number' &&
        Number.isSafeInteger(value.owner_conversation_id)))
  )
}

function isTaskRow(value: unknown): value is { conversation_id: number; status: string } {
  return (
    isRecord(value) &&
    typeof value.conversation_id === 'number' &&
    Number.isSafeInteger(value.conversation_id) &&
    typeof value.status === 'string'
  )
}

function isActivityRow(
  value: unknown,
): value is { conversation_id: number; last_activity_at: number | null } {
  return (
    isRecord(value) &&
    typeof value.conversation_id === 'number' &&
    Number.isSafeInteger(value.conversation_id) &&
    (value.last_activity_at === null || typeof value.last_activity_at === 'number')
  )
}

function isRawEntry(value: unknown): value is RawEntry {
  return (
    isRecord(value) &&
    typeof value.id === 'number' &&
    Number.isSafeInteger(value.id) &&
    typeof value.conversation_id === 'number' &&
    Number.isSafeInteger(value.conversation_id) &&
    typeof value.record === 'string'
  )
}

function openReadOnly(dbPath: string): DatabaseSync {
  return new DatabaseSync(dbPath, { readOnly: true })
}

function childNamesByConversation(db: DatabaseSync): Map<number, { name: string; main: number }> {
  const rows = db.prepare(`select record from tasks where kind = 'araya-task-report'`).all()
  const result = new Map<number, { name: string; main: number }>()
  for (const row of rows) {
    try {
      const record = row.record
      if (typeof record !== 'string') continue
      const parsed: unknown = JSON.parse(record)
      const input = isRecord(parsed) && isRecord(parsed.input) ? parsed.input : undefined
      if (
        input !== undefined &&
        typeof input.name === 'string' &&
        typeof input.childConversationId === 'number' &&
        Number.isSafeInteger(input.childConversationId) &&
        (input.mainConversationId === undefined ||
          (typeof input.mainConversationId === 'number' &&
            Number.isSafeInteger(input.mainConversationId)))
      ) {
        result.set(input.childConversationId, {
          name: input.name,
          main: input.mainConversationId ?? 0,
        })
      }
    } catch {
      // 壊れた record は無視する
    }
  }
  return result
}

// loop の判断 run は owner も reporter task も持たないので、最初の依頼文で見分ける
function judgmentRunConversations(db: DatabaseSync): Set<number> {
  const rows = db
    .prepare(
      `select record, conversation_id from entries
       where id in (select min(id) from entries group by conversation_id)`,
    )
    .all()
  const result = new Set<number>()
  for (const row of rows) {
    try {
      if (typeof row.record !== 'string' || typeof row.conversation_id !== 'number') continue
      const parsed: unknown = JSON.parse(row.record)
      const model = isRecord(parsed) && Array.isArray(parsed.model) ? parsed.model[0] : undefined
      const content: unknown = isRecord(model) ? model.content : undefined
      const first: unknown = Array.isArray(content) ? content[0] : undefined
      const text = typeof content === 'string' ? content : isRecord(first) ? first.text : undefined
      if (typeof text === 'string' && /^(loop|HOOT) 判断 tick（/.test(text)) {
        result.add(row.conversation_id)
      }
    } catch {
      // 壊れた record は無視する
    }
  }
  return result
}

export function listSessions(
  dbPath: string,
  options: { readonly now: number; readonly thresholds?: StateThresholds } = { now: Date.now() },
): { sessions: SessionSummary[]; warnings: string[] } {
  const warnings: string[] = []
  let db: DatabaseSync
  try {
    db = openReadOnly(dbPath)
  } catch (error) {
    warnings.push(
      `agent DB を開けませんでした: ${error instanceof Error ? error.message : String(error)}`,
    )
    return { sessions: [], warnings }
  }
  try {
    const conversations = parseRows(
      db.prepare(`select id, owner_conversation_id from conversations order by id`).all(),
      isConversationRow,
    )
    const taskRows = parseRows(
      db.prepare(`select conversation_id, status from tasks`).all(),
      isTaskRow,
    )
    const activityRows = parseRows(
      db
        .prepare(
          `select conversation_id, max(cast(json_extract(record, '$.model[0].timestamp') as integer)) as last_activity_at
         from entries group by conversation_id`,
        )
        .all(),
      isActivityRow,
    )
    const childNames = childNamesByConversation(db)
    const judgmentRuns = judgmentRunConversations(db)

    const tasksByConversation = new Map<number, string[]>()
    for (const row of taskRows) {
      const list = tasksByConversation.get(row.conversation_id) ?? []
      list.push(row.status)
      tasksByConversation.set(row.conversation_id, list)
    }
    const activityByConversation = new Map<number, number>()
    for (const row of activityRows) {
      if (row.last_activity_at !== null) {
        activityByConversation.set(row.conversation_id, row.last_activity_at)
      }
    }

    const sessions: SessionSummary[] = conversations.map((conversation) => {
      const taskStatuses = tasksByConversation.get(conversation.id) ?? []
      const lastActivityAt = activityByConversation.get(conversation.id) ?? null
      const child = childNames.get(conversation.id)
      // loop の作業 session は owner を持たないので、reporter task の有無でも子と判定する
      const isJudgmentRun = judgmentRuns.has(conversation.id)
      const isChild =
        conversation.owner_conversation_id !== null || child !== undefined || isJudgmentRun
      return {
        conversationId: conversation.id,
        role: isChild ? 'child' : 'main',
        name: child?.name ?? (isJudgmentRun ? 'loop 判断' : null),
        parentConversationId: conversation.owner_conversation_id ?? child?.main ?? null,
        state: classifySessionState({
          taskStatuses,
          lastActivityAt,
          now: options.now,
          thresholds: options.thresholds,
        }),
        lastActivityAt,
        activeTaskCount: taskStatuses.filter((status) => {
          return !['terminal'].includes(status)
        }).length,
        waitingTaskCount: taskStatuses.filter((status) => {
          return status === 'waiting' || status === 'sleeping'
        }).length,
        terminalTaskCount: taskStatuses.filter((status) => {
          return status === 'terminal'
        }).length,
      }
    })
    // 名前が見つからない child は warning として表面化させる (reporter task 消失時)
    for (const conversation of conversations) {
      if (conversation.owner_conversation_id !== null && !childNames.has(conversation.id)) {
        warnings.push(
          `child conversation ${conversation.id} の名前を reporter task から解決できませんでした`,
        )
      }
    }
    sessions.sort((a, b) => {
      return (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0)
    })
    return { sessions, warnings }
  } catch (error) {
    warnings.push(
      `agent DB の読み込みに失敗しました: ${error instanceof Error ? error.message : String(error)}`,
    )
    return { sessions: [], warnings }
  } finally {
    db.close()
  }
}

function parseEntry(
  entry: RawEntry,
  options: { readonly includeFullText?: boolean } = {},
): TailEntry {
  let kindRaw: string
  let model: unknown
  try {
    const record: unknown = JSON.parse(entry.record)
    if (!isRecord(record)) throw new Error('entry record must be an object')
    kindRaw = typeof record.kind === 'string' ? record.kind : 'unknown'
    model = record.model
  } catch {
    return {
      entryId: entry.id,
      conversationId: entry.conversation_id,
      timestamp: null,
      kind: 'unknown',
      summary: '(壊れた entry)',
      toolName: null,
      isError: null,
    }
  }
  const first = Array.isArray(model) && model.length > 0 && isRecord(model[0]) ? model[0] : null
  const timestamp = first !== null && typeof first.timestamp === 'number' ? first.timestamp : null
  const firstContent = first !== null && first !== undefined ? first.content : undefined
  // 実DBの pi.user は content がプレーンな文字列（pi-durable persistence）のことがある。
  // text block 配列へ正規化して、本文が空要約になるのを防ぐ。
  const content =
    typeof firstContent === 'string'
      ? [{ type: 'text' as const, text: firstContent }]
      : Array.isArray(firstContent)
        ? firstContent.filter(isRecord)
        : []

  const kindMap: Record<string, TailEntryKind> = {
    'pi.assistant': 'assistant',
    'pi.user': 'user',
    'pi.tool-result': 'tool-result',
    'pi.compaction': 'compaction',
    'pi.reset': 'reset',
    'pi.system': 'system',
  }
  const kind = kindMap[kindRaw] ?? 'unknown'

  let toolName: string | null = null
  let isError: boolean | null = null
  let summary = ''
  if (kind === 'assistant') {
    const parts: string[] = []
    for (const block of content) {
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
        const normalizedText = options.includeFullText
          ? block.text.trim()
          : block.text.trim().replace(/\s+/g, ' ')
        const text = redactSecrets(normalizedText)
        parts.push(options.includeFullText ? text : truncate(text, MAX_SUMMARY_CHARS))
      } else if (block.type === 'toolCall') {
        toolName = typeof block.name === 'string' ? block.name : toolName
        const args =
          typeof block.arguments === 'string'
            ? block.arguments
            : JSON.stringify(block.arguments ?? {})
        const safeArgs = redactSecrets(args ?? '')
        parts.push(
          `⚙ ${String(block.name ?? '?')} ${options.includeFullText ? safeArgs : truncate(safeArgs, 120)}`,
        )
      }
      // thinking block は本文に含めない (長さ・秘密露出の抑止)
    }
    summary = parts.length > 0 ? parts.join(' · ') : '(空の assistant entry)'
  } else if (kind === 'tool-result') {
    toolName = first && typeof first.toolName === 'string' ? first.toolName : null
    isError = first && typeof first.isError === 'boolean' ? first.isError : null
    const text = content
      .map((block) => {
        return typeof block.text === 'string' ? block.text : ''
      })
      .filter((part) => {
        return part !== ''
      })
      .join(' ')
      .trim()
    const safeText = redactSecrets(options.includeFullText ? text : text.replace(/\s+/g, ' '))
    summary = options.includeFullText ? safeText : truncate(safeText, MAX_SUMMARY_CHARS)
  } else if (kind === 'user') {
    const text = content
      .map((block) => {
        return typeof block.text === 'string' ? block.text : ''
      })
      .filter((part) => {
        return part !== ''
      })
      .join(' ')
      .trim()
    const safeText = redactSecrets(options.includeFullText ? text : text.replace(/\s+/g, ' '))
    summary = options.includeFullText ? safeText : truncate(safeText, MAX_SUMMARY_CHARS)
  } else if (kind === 'compaction') {
    summary = '会話を圧縮した'
  } else if (kind === 'reset') {
    summary = '履歴をリセットした'
  } else if (kind === 'system') {
    summary = 'システム entry'
  } else {
    summary = `(${kindRaw})`
  }
  return {
    entryId: entry.id,
    conversationId: entry.conversation_id,
    timestamp,
    kind,
    summary,
    toolName,
    isError,
  }
}

export function tailSession(
  dbPath: string,
  conversationId: number,
  options: { readonly limit?: number; readonly beforeEntryId?: number } = {},
): { entries: TailEntry[]; warnings: string[] } {
  const warnings: string[] = []
  const limit = Math.min(Math.max(options.limit ?? 40, 1), 200)
  let db: DatabaseSync
  try {
    db = openReadOnly(dbPath)
  } catch (error) {
    warnings.push(
      `agent DB を開けませんでした: ${error instanceof Error ? error.message : String(error)}`,
    )
    return { entries: [], warnings }
  }
  try {
    const where =
      options.beforeEntryId === undefined
        ? `where conversation_id = ?`
        : `where conversation_id = ? and id < ?`
    const params =
      options.beforeEntryId === undefined
        ? [conversationId]
        : [conversationId, options.beforeEntryId]
    const rows = parseRows(
      db
        .prepare(
          `select id, conversation_id, record from entries ${where} order by id desc limit ?`,
        )
        .all(...params, limit),
      isRawEntry,
    )
    const entries = rows
      .map((entry) => {
        return parseEntry(entry)
      })
      .reverse()
    return { entries, warnings }
  } catch (error) {
    warnings.push(
      `entry の読み込みに失敗しました: ${error instanceof Error ? error.message : String(error)}`,
    )
    return { entries: [], warnings }
  } finally {
    db.close()
  }
}

export function readTailEntryText(
  dbPath: string,
  conversationId: number,
  entryId: number,
): { text: string | null; warnings: string[] } {
  const warnings: string[] = []
  let db: DatabaseSync
  try {
    db = openReadOnly(dbPath)
  } catch (error) {
    warnings.push(
      `agent DB を開けませんでした: ${error instanceof Error ? error.message : String(error)}`,
    )
    return { text: null, warnings }
  }
  try {
    const entry: unknown = db
      .prepare(
        `select id, conversation_id, record from entries where conversation_id = ? and id = ?`,
      )
      .get(conversationId, entryId)
    if (entry === undefined) {
      warnings.push(`conversation ${conversationId} の entry ${entryId} が見つかりません`)
      return { text: null, warnings }
    }
    if (!isRawEntry(entry)) throw new Error('agent DB row has an invalid shape')
    return { text: parseEntry(entry, { includeFullText: true }).summary, warnings }
  } catch (error) {
    warnings.push(
      `entry の読み込みに失敗しました: ${error instanceof Error ? error.message : String(error)}`,
    )
    return { text: null, warnings }
  } finally {
    db.close()
  }
}

/** Main conversation の最新 entryId。開けない・entry がない場合は null。 */
export function latestEntryId(dbPath: string, conversationId: number): number | null {
  let db: DatabaseSync
  try {
    db = openReadOnly(dbPath)
  } catch {
    return null
  }
  try {
    const row: unknown = db
      .prepare(`select max(id) as max_id from entries where conversation_id = ?`)
      .get(conversationId)
    const maxId = isRecord(row) ? row.max_id : undefined
    return typeof maxId === 'number' && Number.isSafeInteger(maxId) ? maxId : null
  } catch {
    return null
  } finally {
    db.close()
  }
}

/**
 * afterEntryId より新しい entry を昇順で読む (watch subscription の差分 push 用)。
 * tailSession と同じ read-only 開き・parseEntry・warnings 返却方式を維持する。
 */
export function tailEntriesAfter(
  dbPath: string,
  conversationId: number,
  afterEntryId: number,
  options: { readonly limit?: number } = {},
): { entries: TailEntry[]; warnings: string[] } {
  const warnings: string[] = []
  const limit = Math.min(Math.max(options.limit ?? 40, 1), 200)
  let db: DatabaseSync
  try {
    db = openReadOnly(dbPath)
  } catch (error) {
    warnings.push(
      `agent DB を開けませんでした: ${error instanceof Error ? error.message : String(error)}`,
    )
    return { entries: [], warnings }
  }
  try {
    const rows = parseRows(
      db
        .prepare(
          `select id, conversation_id, record from entries where conversation_id = ? and id > ? order by id asc limit ?`,
        )
        .all(conversationId, afterEntryId, limit),
      isRawEntry,
    )
    return {
      entries: rows.map((entry) => {
        return parseEntry(entry)
      }),
      warnings,
    }
  } catch (error) {
    warnings.push(
      `entry の読み込みに失敗しました: ${error instanceof Error ? error.message : String(error)}`,
    )
    return { entries: [], warnings }
  } finally {
    db.close()
  }
}
