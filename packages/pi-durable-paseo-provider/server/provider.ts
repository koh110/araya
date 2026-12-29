import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { databasePathFromEnvironment } from './config.ts'

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import {
  AssistantEntry,
  CompactionEntry,
  ResetEntry,
  SystemEntry,
  ToolResultEntry,
  UserEntry,
} from '@earendil-works/pi-durable'
import type {
  ConversationId,
  ConversationRecord,
  Cursor,
  EntryId,
  EntryRecord,
  Storage,
} from '@earendil-works/pi-durable'
import { CURRENT_SQLITE_SCHEMA_VERSION } from '@earendil-works/pi-durable/storage/sqlite'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import type {
  ProviderCapability,
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
  ProviderPersistence,
  ProviderRegistration,
  ProviderSessionSummary,
  ProviderTimelineItem,
} from '@getpaseo/plugin/server/provider'

const PROVIDER_ID = 'pi-durable'
const PROVIDER_PROTOCOL_VERSION = 1
const SUPPORTED_CAPABILITIES = [
  'session.list',
  'session.persistence',
] as const satisfies readonly ProviderCapability[]
const PAGE_SIZE = 100
const MAX_SESSION_LIMIT = 500
const MAX_CONVERSATION_SCAN = 20_000
const MAX_POLL_INTERVAL_MS = 30_000
const MAX_CONSECUTIVE_POLL_ERRORS = 5
const DEFAULT_POLL_INTERVAL_MS = 2_000
const SQLITE_BUSY_TIMEOUT_MS = 5_000
const SQLITE_WAL_AUTOCHECKPOINT_PAGES = 0
const PERSISTENCE_VERSION = 1

type ProviderOptions = {
  databasePath?: string
  pollIntervalMs?: number
}

type ReadStorage = Pick<
  Storage,
  'close' | 'conversation' | 'entry' | 'scanConversations' | 'scanEntries'
>

type DurablePersistence = {
  databaseIdentity: string
  conversationId: ConversationId
  lastEntryId?: EntryId
}

type PiDurableProviderError = Error & { code: string; kind: 'PiDurableProviderError' }

function createPiDurableProviderError(code: string, message: string) {
  const error: PiDurableProviderError = Object.assign(new Error(message), {
    code,
    kind: 'PiDurableProviderError' as const,
  })
  error.name = 'PiDurableProviderError'
  return error
}

function isPiDurableProviderError(error: unknown): error is PiDurableProviderError {
  return error instanceof Error && 'kind' in error && error.kind === 'PiDurableProviderError'
}

async function identifyPiDurableDatabase(databasePath: string) {
  if (!path.isAbsolute(databasePath)) {
    throw createPiDurableProviderError(
      'database_path_invalid',
      'PI_DURABLE_DATABASE_PATH must be an absolute path to an existing database.',
    )
  }

  let resolvedPath: string
  try {
    resolvedPath = await fs.realpath(databasePath)
  } catch {
    throw createPiDurableProviderError(
      'database_not_found',
      'The configured Pi Durable database does not exist or is not accessible.',
    )
  }

  let stat: Awaited<ReturnType<typeof fs.stat>>
  try {
    stat = await fs.stat(resolvedPath)
  } catch {
    throw createPiDurableProviderError(
      'database_not_found',
      'The configured Pi Durable database does not exist or is not accessible.',
    )
  }
  if (!stat.isFile()) {
    throw createPiDurableProviderError(
      'database_not_found',
      'The configured Pi Durable database must be an existing file.',
    )
  }

  return createHash('sha256').update(`${resolvedPath}\0${stat.dev}\0${stat.ino}`).digest('hex')
}

async function openPiDurableReadModel(databasePath: string) {
  if (!path.isAbsolute(databasePath)) {
    throw createPiDurableProviderError(
      'database_path_invalid',
      'PI_DURABLE_DATABASE_PATH must be an absolute path to an existing database.',
    )
  }

  let resolvedPath: string
  try {
    resolvedPath = await fs.realpath(databasePath)
  } catch {
    throw createPiDurableProviderError(
      'database_not_found',
      'The configured Pi Durable database does not exist or is not accessible.',
    )
  }

  let stat: Awaited<ReturnType<typeof fs.stat>>
  try {
    stat = await fs.stat(resolvedPath)
  } catch {
    throw createPiDurableProviderError(
      'database_not_found',
      'The configured Pi Durable database does not exist or is not accessible.',
    )
  }
  if (!stat.isFile()) {
    throw createPiDurableProviderError(
      'database_not_found',
      'The configured Pi Durable database must be an existing file.',
    )
  }

  const databaseIdentity = createHash('sha256')
    .update(`${resolvedPath}\0${stat.dev}\0${stat.ino}`)
    .digest('hex')
  let database: DatabaseSync
  try {
    database = new DatabaseSync(resolvedPath, { readOnly: true })
  } catch {
    throw createPiDurableProviderError(
      'database_unreadable',
      'The configured Pi Durable database could not be opened for schema validation.',
    )
  }

  let schemaVersion: number | undefined
  try {
    const row: { version?: unknown } | undefined = database
      .prepare('SELECT version FROM durable_schema WHERE singleton = 1')
      .get()
    schemaVersion = typeof row?.version === 'number' ? row.version : undefined
  } catch {
    throw createPiDurableProviderError(
      'database_schema_invalid',
      'The configured file does not contain a readable Pi Durable schema.',
    )
  } finally {
    database.close()
  }

  if (schemaVersion !== CURRENT_SQLITE_SCHEMA_VERSION) {
    throw createPiDurableProviderError(
      'unsupported_database_schema',
      'The Pi Durable database schema does not match the version supported by this provider.',
    )
  }

  let storage: Awaited<ReturnType<typeof openNodeSqliteStorage>>
  try {
    storage = await openNodeSqliteStorage(resolvedPath, {
      busyTimeoutMs: SQLITE_BUSY_TIMEOUT_MS,
      walAutoCheckpointPages: SQLITE_WAL_AUTOCHECKPOINT_PAGES,
    })
  } catch {
    throw createPiDurableProviderError(
      'database_open_failed',
      'The validated Pi Durable database could not be opened.',
    )
  }

  return createPiDurableReadModel(storage, databaseIdentity)
}

function createPiDurableReadModel(storage: ReadStorage, databaseIdentity: string) {
  async function conversation(id: ConversationId) {
    return await storage.conversation(id, BACKGROUND_CONTEXT)
  }

  async function listConversations(limit: number, query?: string) {
    const matching: ConversationRecord[] = []
    let cursor: Cursor | undefined
    let scanned = 0
    const normalizedQuery = query?.trim().toLocaleLowerCase()

    do {
      const pageLimit = Math.min(
        PAGE_SIZE,
        normalizedQuery ? MAX_CONVERSATION_SCAN - scanned : limit - matching.length,
      )
      if (pageLimit <= 0) break
      const page = await storage.scanConversations(
        { order: 'descending' },
        pageLimit,
        cursor,
        BACKGROUND_CONTEXT,
      )
      scanned += page.items.length
      for (const conversation of page.items) {
        const searchableText = [
          `Pi Durable ${conversation.id}`,
          conversationDescription(conversation),
          conversation.id,
          conversation.parent?.conversationId,
          conversation.owner?.conversationId,
          conversation.owner?.taskId,
        ]
          .filter((value) => {
            return value !== undefined
          })
          .join(' ')
          .toLocaleLowerCase()
        if (normalizedQuery !== undefined && !searchableText.includes(normalizedQuery)) {
          continue
        }
        matching.push(conversation)
        if (matching.length >= limit) break
      }
      cursor = page.next
    } while (cursor !== undefined && matching.length < limit && scanned < MAX_CONVERSATION_SCAN)

    return matching
  }

  async function visibleEntry(conversationId: ConversationId, entryId: EntryId) {
    return await storage.entry(conversationId, entryId, BACKGROUND_CONTEXT)
  }

  async function* entries(conversationId: ConversationId, minEntryId?: EntryId) {
    let cursor: Cursor | undefined
    do {
      const page = await storage.scanEntries(
        {
          conversationId,
          order: 'ascending',
          ...(minEntryId === undefined ? {} : { minEntryId }),
        },
        PAGE_SIZE,
        cursor,
        BACKGROUND_CONTEXT,
      )
      yield page.items
      cursor = page.next
    } while (cursor !== undefined)
  }

  async function close() {
    await storage.close(BACKGROUND_CONTEXT)
  }
  return {
    databaseIdentity,
    conversation,
    listConversations,
    visibleEntry,
    entries,
    close,
  }
}

type PiDurableReadModel = ReturnType<typeof createPiDurableReadModel>

type ProviderSession = {
  sessionId: string
  conversationId: ConversationId
  databaseIdentity: string
  lastEntryId?: EntryId
  controller: AbortController
  pollTask?: Promise<void>
  toolCalls: Map<string, { id: string; name: string; input: unknown }>
}

function persistenceFor(session: ProviderSession) {
  return {
    version: PERSISTENCE_VERSION,
    data: {
      databaseIdentity: session.databaseIdentity,
      conversationId: session.conversationId,
      ...(session.lastEntryId === undefined ? {} : { lastEntryId: session.lastEntryId }),
    },
  } satisfies ProviderPersistence
}

function parsePersistence(persistence: ProviderPersistence | undefined) {
  const data = persistence?.data
  if (persistence?.version !== PERSISTENCE_VERSION || !isRecord(data)) {
    throw createPiDurableProviderError(
      'persistence_invalid',
      'This is not a valid Pi Durable session reference. Re-import the conversation from the session list.',
    )
  }

  const record = data
  const databaseIdentity = record.databaseIdentity
  const conversationId = record.conversationId
  const lastEntryId = record.lastEntryId
  if (
    typeof databaseIdentity !== 'string' ||
    !isDurableId<ConversationId>(conversationId) ||
    (lastEntryId !== undefined && !isDurableId<EntryId>(lastEntryId))
  ) {
    throw createPiDurableProviderError(
      'persistence_invalid',
      'This is not a valid Pi Durable session reference. Re-import the conversation from the session list.',
    )
  }

  return {
    databaseIdentity,
    conversationId,
    ...(lastEntryId === undefined ? {} : { lastEntryId }),
  } satisfies DurablePersistence
}

function isDurableId<I extends number>(value: unknown): value is I {
  return typeof value === 'number' && Number.isSafeInteger(value)
}

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

function safeJson(value: unknown) {
  try {
    const serialized = JSON.stringify(value)
    if (serialized === undefined) return null
    const parsed: JsonValue = JSON.parse(serialized)
    return parsed
  } catch {
    return null
  }
}

function isTextBlock(block: unknown): block is { type: 'text'; text: string } {
  return isRecord(block) && block.type === 'text' && typeof block.text === 'string'
}

function textContent(message: unknown) {
  if (!isRecord(message)) return ''
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return ''
  return message.content
    .filter(isTextBlock)
    .map((block) => {
      return block.text
    })
    .join('')
}

function messageContentBlocks(message: unknown) {
  return isRecord(message) && Array.isArray(message.content) ? message.content : []
}

function timelineId(entryId: string | number, suffix: string) {
  return `pi-durable:${entryId}:${suffix}`
}

function projectMessage(
  session: ProviderSession,
  entry: EntryRecord,
  message: unknown,
  messageIndex: number,
  role: 'user' | 'assistant',
) {
  const items: ProviderTimelineItem[] = []
  const blocks = messageContentBlocks(message)
  const text = textContent(message)
  const imageCount = blocks.filter((block) => {
    return isRecord(block) && block.type === 'image'
  }).length
  const imageNotice =
    imageCount > 0 ? `[${imageCount} image${imageCount === 1 ? '' : 's'} omitted]` : ''
  const displayText = [text, imageNotice].filter(Boolean).join('\n\n')
  if (displayText !== '') {
    items.push({
      id: timelineId(entry.id, `message-${messageIndex}`),
      messageId: String(entry.id),
      type: role === 'user' ? 'user_message' : 'assistant_message',
      text: displayText,
    })
  }

  for (const [blockIndex, block] of blocks.entries()) {
    if (!isRecord(block) || block.type !== 'toolCall') continue
    if (typeof block.id !== 'string' || typeof block.name !== 'string') continue
    const id = timelineId(entry.id, `tool-${messageIndex}-${blockIndex}`)
    const input = safeJson(block.arguments)
    session.toolCalls.set(block.id, { id, name: block.name, input })
    items.push({
      id,
      callId: block.id,
      name: block.name,
      detail: { type: 'unknown', input: safeJson(input), output: null },
      status: 'running',
      error: null,
      type: 'tool_call',
    })
  }

  return items
}

function projectToolResult(
  session: ProviderSession,
  entry: EntryRecord,
  message: unknown,
  messageIndex: number,
) {
  if (!isRecord(message) || typeof message.toolCallId !== 'string') return []
  const call = session.toolCalls.get(message.toolCallId)
  const text = textContent(message)
  const isError = message.isError === true
  const errorText = isError ? text || 'Tool call failed.' : null
  const item = {
    id: call?.id ?? timelineId(entry.id, `tool-result-${messageIndex}`),
    callId: message.toolCallId,
    name: call?.name ?? (typeof message.toolName === 'string' ? message.toolName : 'tool'),
    detail: {
      type: 'unknown' as const,
      input: safeJson(call?.input ?? null),
      output: safeJson(text),
    },
    type: 'tool_call' as const,
  }
  session.toolCalls.delete(message.toolCallId)
  return isError
    ? ([
        { ...item, status: 'failed', error: { message: errorText ?? 'Tool call failed.' } },
      ] satisfies ProviderTimelineItem[])
    : ([{ ...item, status: 'completed', error: null }] satisfies ProviderTimelineItem[])
}

function projectEntry(session: ProviderSession, entry: EntryRecord) {
  const messages = entry.model ?? []
  const result: ProviderTimelineItem[] = []

  if (ToolResultEntry.is(entry)) {
    for (const [index, message] of messages.entries()) {
      result.push(...projectToolResult(session, entry, message, index))
    }
    return result
  }

  if (SystemEntry.is(entry)) return result

  const isCompaction = CompactionEntry.is(entry)
  const isUser = UserEntry.is(entry) || ResetEntry.is(entry)
  const isAssistant = AssistantEntry.is(entry) || isCompaction
  if (!isUser && !isAssistant) return result

  for (const [index, message] of messages.entries()) {
    if (!isRecord(message)) continue
    const role = isCompaction ? 'assistant' : isUser ? 'user' : 'assistant'
    const messageRole: unknown = message.role
    if (messageRole === 'user' || messageRole === 'assistant') {
      result.push(...projectMessage(session, entry, message, index, role))
    } else if (messageRole === 'toolResult') {
      result.push(...projectToolResult(session, entry, message, index))
    }
  }

  return result
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function conversationDescription(conversation: ConversationRecord) {
  if (conversation.parent !== undefined) {
    return `Fork of ${conversation.parent.conversationId} at ${conversation.parent.at}`
  }
  if (conversation.owner !== undefined) {
    return `Owned by task ${conversation.owner.taskId} in ${conversation.owner.conversationId}`
  }
  return 'Pi Durable conversation'
}

function sessionSummary(conversation: ConversationRecord, databaseIdentity: string, cwd: string) {
  return {
    persistence: {
      version: PERSISTENCE_VERSION,
      data: {
        databaseIdentity,
        conversationId: conversation.id,
      },
    },
    cwd,
    title: `Pi Durable ${conversation.id}`,
    description: conversationDescription(conversation),
  } satisfies ProviderSessionSummary
}

function readDatabasePath(
  options: ProviderOptions,
  launchEnvironment?: Readonly<Record<string, string>>,
) {
  return (
    options.databasePath ??
    launchEnvironment?.PI_DURABLE_DATABASE_PATH ??
    databasePathFromEnvironment()
  )
}

function providerError(error: unknown) {
  if (isPiDurableProviderError(error)) {
    return { code: error.code, message: error.message }
  }
  return {
    code: 'database_read_failed',
    message: 'Pi Durable data could not be read. Check the database and its schema version.',
  }
}

export function createProvider(options: ProviderOptions = {}): ProviderRegistration {
  const pollIntervalMs = Math.max(10, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS)

  return {
    id: PROVIDER_ID,
    label: 'Pi Durable',
    description: 'Read existing Pi Durable conversations without creating or continuing sessions.',
    async connect(request): Promise<ProviderConnection> {
      if (!request.versions.includes(PROVIDER_PROTOCOL_VERSION)) {
        throw new Error('pi_durable_provider_protocol_unsupported')
      }

      const capabilities = SUPPORTED_CAPABILITIES.filter((capability) => {
        return request.capabilities.includes(capability)
      })
      const listeners = new Set<(event: ProviderEvent) => void>()
      const sessions = new Map<string, ProviderSession>()
      let readerPromise: Promise<PiDurableReadModel> | undefined
      let closed = false

      function getDatabasePath() {
        const databasePath = readDatabasePath(options, request.launch?.env)
        if (databasePath === undefined || databasePath === '') {
          throw createPiDurableProviderError(
            'database_path_not_configured',
            'Set PI_DURABLE_DATABASE_PATH to an existing Pi Durable database file.',
          )
        }
        return databasePath
      }

      function emit(event: ProviderEvent) {
        if (closed) return
        for (const listener of listeners) {
          try {
            listener(event)
          } catch {
            // A listener failure must not stop delivery to other Paseo listeners.
          }
        }
      }

      function getReader() {
        if (readerPromise === undefined) {
          readerPromise = openPiDurableReadModel(getDatabasePath()).catch((error: unknown) => {
            readerPromise = undefined
            throw error
          })
        }
        return readerPromise
      }

      function emitPersistence(session: ProviderSession) {
        emit({
          type: 'session.persistence',
          sessionId: session.sessionId,
          persistence: persistenceFor(session),
        })
      }

      async function readEntries(
        reader: PiDurableReadModel,
        session: ProviderSession,
        minEntryId?: EntryId,
      ) {
        let emitted = 0
        for await (const page of reader.entries(session.conversationId, minEntryId)) {
          if (session.controller.signal.aborted || sessions.get(session.sessionId) !== session)
            return emitted
          for (const entry of page) {
            if (session.controller.signal.aborted || sessions.get(session.sessionId) !== session)
              return emitted
            if (minEntryId !== undefined && entry.id === minEntryId) continue
            for (const item of projectEntry(session, entry)) {
              emit({ type: 'timeline.item', sessionId: session.sessionId, item })
            }
            session.lastEntryId = entry.id
            emitted += 1
          }
          if (emitted > 0) emitPersistence(session)
        }
        return emitted
      }

      async function waitForPoll(delayMs: number, signal: AbortSignal) {
        if (signal.aborted) return
        await new Promise<void>((resolve) => {
          function finish() {
            clearTimeout(timer)
            signal.removeEventListener('abort', finish)
            resolve()
          }
          const timer = setTimeout(finish, delayMs)
          signal.addEventListener('abort', finish, { once: true })
          if (signal.aborted) finish()
        })
      }

      async function pollSession(session: ProviderSession, reader: PiDurableReadModel) {
        let delayMs = pollIntervalMs
        let consecutiveErrors = 0
        while (!closed && !session.controller.signal.aborted) {
          await waitForPoll(delayMs, session.controller.signal)
          if (closed || session.controller.signal.aborted) return
          try {
            await readEntries(reader, session, session.lastEntryId)
            consecutiveErrors = 0
            delayMs = pollIntervalMs
          } catch {
            consecutiveErrors += 1
            if (consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
              emit({
                type: 'session.runtime_failed',
                sessionId: session.sessionId,
                error: {
                  code: 'storage_poll_failed',
                  message: 'Pi Durable updates stopped after repeated storage read failures.',
                },
              })
              return
            }
            delayMs = Math.min(delayMs * 2, MAX_POLL_INTERVAL_MS)
          }
        }
      }

      async function closeSession(sessionId: string) {
        const session = sessions.get(sessionId)
        if (session === undefined) {
          emit({ type: 'session.closed', sessionId })
          return
        }
        sessions.delete(sessionId)
        session.controller.abort()
        await session.pollTask
        emit({ type: 'session.closed', sessionId })
      }

      async function handleList(input: Extract<ProviderInput, { type: 'sessions' }>) {
        try {
          const reader = await getReader()
          const requestedLimit = Number.isInteger(input.limit)
            ? Math.max(1, Math.min(input.limit ?? 100, MAX_SESSION_LIMIT))
            : 100
          const records = await reader.listConversations(requestedLimit, input.query)
          emit({
            type: 'sessions',
            requestId: input.requestId,
            sessions: records.map((record) => {
              return sessionSummary(record, reader.databaseIdentity, input.cwd ?? process.cwd())
            }),
          })
        } catch (error) {
          emit({ type: 'request.failed', requestId: input.requestId, error: providerError(error) })
        }
      }

      async function handleOpen(input: Extract<ProviderInput, { type: 'session.open' }>) {
        let session: ProviderSession | undefined
        try {
          const persisted = parsePersistence(input.persistence)
          const databaseIdentity = await identifyPiDurableDatabase(getDatabasePath())
          if (persisted.databaseIdentity !== databaseIdentity) {
            throw createPiDurableProviderError(
              'database_identity_mismatch',
              'This session reference belongs to a different Pi Durable database. Re-import it from the current database.',
            )
          }
          const reader = await getReader()
          if (databaseIdentity !== reader.databaseIdentity) {
            throw createPiDurableProviderError(
              'database_identity_mismatch',
              'This session reference belongs to a different Pi Durable database. Re-import it from the current database.',
            )
          }

          const conversationId = persisted.conversationId
          const conversation = await reader.conversation(conversationId)
          if (conversation === undefined) {
            throw createPiDurableProviderError(
              'conversation_not_found',
              'The referenced Pi Durable conversation no longer exists.',
            )
          }

          const previous = sessions.get(input.sessionId)
          if (previous !== undefined) await closeSession(input.sessionId)

          const lastEntryId = input.history === 'skip' ? persisted.lastEntryId : undefined
          if (
            lastEntryId !== undefined &&
            (await reader.visibleEntry(conversationId, lastEntryId)) === undefined
          ) {
            throw createPiDurableProviderError(
              'persistence_cursor_invalid',
              'The saved history cursor is not visible in this Pi Durable conversation. Re-import the conversation.',
            )
          }

          session = {
            sessionId: input.sessionId,
            conversationId,
            databaseIdentity: reader.databaseIdentity,
            ...(lastEntryId === undefined ? {} : { lastEntryId }),
            controller: new AbortController(),
            toolCalls: new Map(),
          }
          sessions.set(session.sessionId, session)
          emit({
            type: 'session.opened',
            requestId: input.requestId,
            sessionId: session.sessionId,
            capabilities,
            restoration: 'core',
            persistence: persistenceFor(session),
            title: input.config.title ?? `Pi Durable ${conversation.id}`,
            description: conversationDescription(conversation),
            cwd: input.config.cwd,
          })

          const replayFrom =
            input.history === 'skip' && lastEntryId !== undefined ? lastEntryId : undefined
          await readEntries(reader, session, replayFrom)
          if (session.controller.signal.aborted || sessions.get(session.sessionId) !== session)
            return
          emitPersistence(session)
          emit({ type: 'session.ready', requestId: input.requestId, sessionId: session.sessionId })
          session.pollTask = pollSession(session, reader)
        } catch (error) {
          if (session !== undefined) {
            sessions.delete(session.sessionId)
            session.controller.abort()
          }
          emit({ type: 'request.failed', requestId: input.requestId, error: providerError(error) })
        }
      }

      async function handleInput(input: ProviderInput) {
        if (closed) return
        if (input.type === 'catalog') {
          emit({ type: 'catalog', requestId: input.requestId, catalog: { models: [], modes: [] } })
          return
        }
        if (input.type === 'sessions') {
          await handleList(input)
          return
        }
        if (input.type === 'session.open') {
          await handleOpen(input)
          return
        }
        if (input.type === 'session.close') {
          await closeSession(input.sessionId)
          return
        }
        if (input.type === 'session.prompt') {
          emit({
            type: 'session.prompt_result',
            sessionId: input.sessionId,
            clientMessageId: input.prompt.clientMessageId,
            result: {
              type: 'failed',
              error: {
                code: 'read_only_session',
                message:
                  'Pi Durable imported sessions are read-only. Use the session owner to continue this conversation.',
              },
            },
          })
          return
        }
        if ('requestId' in input) {
          emit({
            type: 'request.failed',
            requestId: input.requestId,
            error: {
              code: 'read_only_session',
              message:
                'This Pi Durable provider does not support session writes or control operations.',
            },
          })
        }
      }

      return {
        version: PROVIDER_PROTOCOL_VERSION,
        capabilities,
        async send(input) {
          await handleInput(input)
        },
        onEvent(listener) {
          listeners.add(listener)
          return () => {
            return listeners.delete(listener)
          }
        },
        async close() {
          if (closed) return
          const activeSessions = [...sessions.keys()]
          for (const sessionId of activeSessions) await closeSession(sessionId)
          closed = true
          listeners.clear()
          if (readerPromise !== undefined) {
            try {
              await (await readerPromise).close()
            } catch {
              // The connection is already closing; do not expose local storage details.
            }
          }
        },
      } satisfies ProviderRegistration
    },
  }
}
