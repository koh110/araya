import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'vite-plus/test'

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createModels } from '@earendil-works/pi-ai'
import { AssistantEntry, createRegistry, Harness, UserEntry } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'

import { createProvider } from '../../../packages/pi-durable-paseo-provider/server/provider.ts'

const capabilities = ['session.list', 'session.persistence']

type ProviderConnection = Awaited<ReturnType<ReturnType<typeof createProvider>['connect']>>
type ProviderEvent = Parameters<Parameters<ProviderConnection['onEvent']>[0]>[0]
type ProviderInput = Parameters<ProviderConnection['send']>[0]

function persistenceDataObject(data: unknown): Record<string, unknown> {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new Error('persistence.data must be an object')
  }
  const record: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(data)) {
    record[key] = value
  }
  return record
}

function requireEvent<T extends ProviderEvent['type']>(
  event: ProviderEvent | undefined,
  type: T,
): asserts event is Extract<ProviderEvent, { type: T }> {
  if (event === undefined || event.type !== type) {
    throw new Error(`expected ${type} event, got ${event?.type ?? 'none'}`)
  }
}

function requireFirst<T>(items: readonly T[]): T {
  const first = items[0]
  if (first === undefined) {
    throw new Error('expected at least one item')
  }
  return first
}

function requireRow(row: unknown): Record<string, unknown> {
  if (typeof row !== 'object' || row === null || Array.isArray(row)) {
    throw new Error('expected a database row')
  }
  const record: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(row)) {
    record[key] = value
  }
  return record
}

function userMessage(text: string) {
  return {
    role: 'user' as const,
    content: [{ type: 'text' as const, text }],
    timestamp: Date.now(),
  }
}

function assistantMessage(text: string) {
  return {
    role: 'assistant' as const,
    content: [{ type: 'text' as const, text }],
    api: 'openai-completions' as const,
    provider: 'openai',
    model: 'test-model',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop' as const,
    timestamp: Date.now(),
  }
}

function collectEvents(connection: ProviderConnection) {
  const events: ProviderEvent[] = []
  const waiters = new Set<(event: ProviderEvent) => void>()
  connection.onEvent((event) => {
    events.push(event)
    for (const waiter of waiters) waiter(event)
  })
  return {
    events,
    waitFor(predicate: (event: ProviderEvent) => boolean, timeoutMs = 2_000) {
      const existing = events.find(predicate)
      if (existing) return Promise.resolve(existing)
      return new Promise<ProviderEvent>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(check)
          reject(new Error('Timed out waiting for provider event'))
        }, timeoutMs)
        const check = (event: ProviderEvent) => {
          if (!predicate(event)) return
          clearTimeout(timer)
          waiters.delete(check)
          resolve(event)
        }
        waiters.add(check)
      })
    },
  }
}

async function createFixture() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'paseo-pi-durable-'))
  const databasePath = path.join(directory, 'agent.sqlite')
  const writerStorage = await openNodeSqliteStorage(databasePath)
  const writer = await Harness.open(
    writerStorage,
    {
      models: createModels(),
      registry: createRegistry(),
    },
    BACKGROUND_CONTEXT,
  )
  const conversation = await writer.root(BACKGROUND_CONTEXT)
  const firstEntry = await writer.commit((tx) => {
    return tx.appendEntry(UserEntry, conversation.id, {
      model: [userMessage('initial durable message')],
    })
  }, BACKGROUND_CONTEXT)
  return {
    async close() {
      await writer.close(BACKGROUND_CONTEXT)
      await fs.rm(directory, { recursive: true, force: true })
    },
    conversation,
    databasePath,
    firstEntry,
    writer,
  }
}

function readDatabaseSnapshot(databasePath: string) {
  const database = new DatabaseSync(databasePath, { readOnly: true })
  try {
    return {
      schemaVersion: requireRow(
        database.prepare('SELECT version FROM durable_schema WHERE singleton = 1').get(),
      ).version,
      tables: database
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all()
        .map((row) => {
          return row.name
        }),
      metadata: requireRow(
        database
          .prepare('SELECT next_id, next_seq FROM durable_metadata WHERE singleton = 1')
          .get(),
      ),
      conversations: requireRow(
        database.prepare('SELECT COUNT(*) AS count FROM conversations').get(),
      ).count,
      entries: requireRow(database.prepare('SELECT COUNT(*) AS count FROM entries').get()).count,
      recordIds: requireRow(database.prepare('SELECT COUNT(*) AS count FROM record_ids').get())
        .count,
    }
  } finally {
    database.close()
  }
}

function openInput(
  persistence: Extract<ProviderEvent, { type: 'session.persistence' }>['persistence'],
  history: 'replay' | 'skip' = 'replay',
  sessionId = 'paseo-import-1',
  requestId = 'open-1',
): ProviderInput {
  return {
    type: 'session.open',
    requestId,
    sessionId,
    config: {
      cwd: process.cwd(),
      env: {},
      mcpServers: {},
      settings: {},
      persist: false,
    },
    persistence,
    history,
  }
}

test('Pi Durable Provider lists, replays, polls new entries, and refuses prompts', async () => {
  const fixture = await createFixture()
  const connection = await createProvider({
    databasePath: fixture.databasePath,
    pollIntervalMs: 10,
  }).connect({ versions: [1], capabilities })
  const stream = collectEvents(connection)

  try {
    let expectedState
    try {
      await connection.send({ type: 'sessions', requestId: 'list-1', limit: 10 })
      const listed = await stream.waitFor((event) => {
        return event.type === 'sessions' && event.requestId === 'list-1'
      })
      requireEvent(listed, 'sessions')
      assert.equal(listed.sessions.length, 1)
      const firstTitle = requireFirst(listed.sessions).title
      assert.ok(firstTitle !== undefined)
      assert.match(firstTitle, new RegExp(String(fixture.conversation.id)))
      assert.equal(
        persistenceDataObject(requireFirst(listed.sessions).persistence.data).conversationId,
        fixture.conversation.id,
      )
      await connection.send({
        type: 'sessions',
        requestId: 'search-1',
        query: 'Pi Durable',
        limit: 10,
      })
      const searched = await stream.waitFor((event) => {
        return event.type === 'sessions' && event.requestId === 'search-1'
      })
      requireEvent(searched, 'sessions')
      assert.equal(searched.sessions.length, 1)

      await connection.send(openInput(requireFirst(listed.sessions).persistence))
      await stream.waitFor((event) => {
        return event.type === 'session.ready' && event.sessionId === 'paseo-import-1'
      })
      const firstMessage = await stream.waitFor((event) => {
        return (
          event.type === 'timeline.item' &&
          'text' in event.item &&
          event.item.text === 'initial durable message'
        )
      })
      requireEvent(firstMessage, 'timeline.item')
      assert.ok(firstMessage)
      assert.equal(firstMessage.item.type, 'user_message')

      await fixture.writer.commit((tx) => {
        return tx.appendEntry(AssistantEntry, fixture.conversation.id, {
          model: [assistantMessage('written by the session owner')],
        })
      }, BACKGROUND_CONTEXT)
      const liveMessage = await stream.waitFor((event) => {
        return (
          event.type === 'timeline.item' &&
          'text' in event.item &&
          event.item.text === 'written by the session owner'
        )
      })
      requireEvent(liveMessage, 'timeline.item')
      assert.equal(liveMessage.item.type, 'assistant_message')

      await connection.send({
        type: 'session.prompt',
        sessionId: 'paseo-import-1',
        prompt: {
          clientMessageId: 'write-attempt',
          delivery: 'auto',
          input: { type: 'message', content: [{ type: 'text', text: 'must not be written' }] },
        },
      })
      const refused = await stream.waitFor((event) => {
        return event.type === 'session.prompt_result' && event.clientMessageId === 'write-attempt'
      })
      requireEvent(refused, 'session.prompt_result')
      assert.equal(refused.result.type, 'failed')
      assert.equal(refused.result.error.code, 'read_only_session')
      await connection.send({
        type: 'session.interrupt',
        requestId: 'interrupt-attempt',
        sessionId: 'paseo-import-1',
      })
      const interruptRefused = await stream.waitFor((event) => {
        return event.type === 'request.failed' && event.requestId === 'interrupt-attempt'
      })
      requireEvent(interruptRefused, 'request.failed')
      assert.equal(interruptRefused.error.code, 'read_only_session')

      await connection.send({
        type: 'session.close',
        requestId: 'close-1',
        sessionId: 'paseo-import-1',
      })
      await stream.waitFor((event) => {
        return event.type === 'session.closed' && event.sessionId === 'paseo-import-1'
      })
      await fixture.writer.commit((tx) => {
        return tx.appendEntry(AssistantEntry, fixture.conversation.id, {
          model: [assistantMessage('after viewer closed')],
        })
      }, BACKGROUND_CONTEXT)
      await new Promise((resolve) => {
        return setTimeout(resolve, 50)
      })
      assert.equal(
        stream.events.some((event) => {
          return (
            event.type === 'timeline.item' &&
            'text' in event.item &&
            event.item.text === 'after viewer closed'
          )
        }),
        false,
      )
      expectedState = readDatabaseSnapshot(fixture.databasePath)
      assert.equal(expectedState.entries, 3)
    } finally {
      await connection.close()
    }
    assert.deepEqual(readDatabaseSnapshot(fixture.databasePath), expectedState)
  } finally {
    await fixture.close()
  }
})

test('Pi Durable Provider replays string-backed user message content', async () => {
  const fixture = await createFixture()
  await fixture.writer.commit((tx) => {
    return tx.appendEntry(UserEntry, fixture.conversation.id, {
      model: [
        { role: 'user' as const, content: 'plain-string durable message', timestamp: Date.now() },
      ],
    })
  }, BACKGROUND_CONTEXT)
  const connection = await createProvider({ databasePath: fixture.databasePath }).connect({
    versions: [1],
    capabilities,
  })
  const stream = collectEvents(connection)

  try {
    await connection.send({ type: 'sessions', requestId: 'list-string', limit: 10 })
    const listed = await stream.waitFor((event) => {
      return event.type === 'sessions' && event.requestId === 'list-string'
    })
    requireEvent(listed, 'sessions')
    await connection.send(
      openInput(
        requireFirst(listed.sessions).persistence,
        'replay',
        'paseo-string-user',
        'open-string-user',
      ),
    )
    await stream.waitFor((event) => {
      return event.type === 'session.ready' && event.sessionId === 'paseo-string-user'
    })

    const message = await stream.waitFor((event) => {
      return (
        event.type === 'timeline.item' &&
        'text' in event.item &&
        event.item.text === 'plain-string durable message'
      )
    })
    requireEvent(message, 'timeline.item')
    assert.ok(message)
    assert.equal(message.item.type, 'user_message')
  } finally {
    await connection.close()
    await fixture.close()
  }
})

test('Pi Durable Provider honors history skip using the persisted entry cursor', async () => {
  const fixture = await createFixture()
  const connection = await createProvider({
    databasePath: fixture.databasePath,
    pollIntervalMs: 10,
  }).connect({
    versions: [1],
    capabilities,
  })
  const stream = collectEvents(connection)

  try {
    await connection.send({ type: 'sessions', requestId: 'list-skip', limit: 10 })
    const listed = await stream.waitFor((event) => {
      return event.type === 'sessions' && event.requestId === 'list-skip'
    })
    requireEvent(listed, 'sessions')
    await connection.send(
      openInput(requireFirst(listed.sessions).persistence, 'replay', 'paseo-first', 'open-first'),
    )
    await stream.waitFor((event) => {
      return event.type === 'session.ready' && event.sessionId === 'paseo-first'
    })
    const persistenceEvent = [...stream.events].reverse().find((event) => {
      return event.type === 'session.persistence' && event.sessionId === 'paseo-first'
    })
    if (persistenceEvent === undefined) {
      throw new Error('expected a session.persistence event')
    }
    requireEvent(persistenceEvent, 'session.persistence')
    const savedPersistence = persistenceEvent.persistence
    assert.equal(typeof persistenceDataObject(savedPersistence.data).lastEntryId, 'number')

    await connection.send({
      type: 'session.close',
      requestId: 'close-first',
      sessionId: 'paseo-first',
    })
    await stream.waitFor((event) => {
      return event.type === 'session.closed' && event.sessionId === 'paseo-first'
    })
    await fixture.writer.commit((tx) => {
      return tx.appendEntry(AssistantEntry, fixture.conversation.id, {
        model: [assistantMessage('message after saved cursor')],
      })
    }, BACKGROUND_CONTEXT)

    await connection.send(openInput(savedPersistence, 'skip', 'paseo-second', 'open-second'))
    await stream.waitFor((event) => {
      return event.type === 'session.ready' && event.sessionId === 'paseo-second'
    })
    const newMessage = await stream.waitFor((event) => {
      return (
        event.type === 'timeline.item' &&
        'text' in event.item &&
        event.item.text === 'message after saved cursor'
      )
    })
    requireEvent(newMessage, 'timeline.item')
    assert.equal(newMessage.item.type, 'assistant_message')
    assert.equal(
      stream.events.filter((event) => {
        return (
          event.type === 'timeline.item' &&
          'text' in event.item &&
          event.item.text === 'initial durable message'
        )
      }).length,
      1,
    )
  } finally {
    await connection.close()
    await fixture.close()
  }
})

test('Pi Durable Provider presents fork-aware inherited history', async () => {
  const fixture = await createFixture()
  const fork = await fixture.conversation.fork(
    fixture.firstEntry.id,
    { ownership: { kind: 'ownerless' } },
    BACKGROUND_CONTEXT,
  )
  await fixture.writer.commit((tx) => {
    return tx.appendEntry(AssistantEntry, fork.id, {
      model: [assistantMessage('fork-only continuation')],
    })
  }, BACKGROUND_CONTEXT)
  const connection = await createProvider({ databasePath: fixture.databasePath }).connect({
    versions: [1],
    capabilities,
  })
  const stream = collectEvents(connection)

  try {
    await connection.send({ type: 'sessions', requestId: 'list-forks', limit: 10 })
    const listed = await stream.waitFor((event) => {
      return event.type === 'sessions' && event.requestId === 'list-forks'
    })
    requireEvent(listed, 'sessions')
    assert.equal(listed.sessions.length, 2)
    const forkSummary = listed.sessions.find((summary) => {
      return persistenceDataObject(summary.persistence.data).conversationId === fork.id
    })
    assert.ok(forkSummary)

    await connection.send(openInput(forkSummary.persistence, 'replay', 'paseo-fork', 'open-fork'))
    await stream.waitFor((event) => {
      return event.type === 'session.ready' && event.sessionId === 'paseo-fork'
    })
    assert.ok(
      stream.events.some((event) => {
        return (
          event.type === 'timeline.item' &&
          'text' in event.item &&
          event.item.text === 'initial durable message'
        )
      }),
    )
    assert.ok(
      stream.events.some((event) => {
        return (
          event.type === 'timeline.item' &&
          'text' in event.item &&
          event.item.text === 'fork-only continuation'
        )
      }),
    )
  } finally {
    await connection.close()
    await fixture.close()
  }
})

test('Pi Durable Provider rejects persistence bound to a different database', async () => {
  const fixture = await createFixture()
  const connection = await createProvider({ databasePath: fixture.databasePath }).connect({
    versions: [1],
    capabilities,
  })
  const stream = collectEvents(connection)

  try {
    await connection.send({ type: 'sessions', requestId: 'list-identity', limit: 10 })
    const listed = await stream.waitFor((event) => {
      return event.type === 'sessions' && event.requestId === 'list-identity'
    })
    requireEvent(listed, 'sessions')
    const persistence = {
      ...requireFirst(listed.sessions).persistence,
      data: {
        ...persistenceDataObject(requireFirst(listed.sessions).persistence.data),
        databaseIdentity: 'wrong-database',
      },
    }
    await connection.send(openInput(persistence))
    const failure = await stream.waitFor((event) => {
      return event.type === 'request.failed' && event.requestId === 'open-1'
    })
    requireEvent(failure, 'request.failed')
    assert.equal(failure.error.code, 'database_identity_mismatch')
  } finally {
    await connection.close()
    await fixture.close()
  }
})

test('Pi Durable Provider refuses unknown schema and does not create a missing database', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'paseo-pi-durable-schema-'))
  const databasePath = path.join(directory, 'incompatible.sqlite')
  const database = new DatabaseSync(databasePath)
  database.exec(
    'CREATE TABLE durable_schema (singleton INTEGER PRIMARY KEY, version INTEGER NOT NULL) STRICT',
  )
  database.prepare('INSERT INTO durable_schema (singleton, version) VALUES (1, 999)').run()
  database.close()

  const connection = await createProvider({ databasePath }).connect({
    versions: [1],
    capabilities,
  })
  const stream = collectEvents(connection)
  const missingPath = path.join(directory, 'must-not-be-created.sqlite')
  const missingConnection = await createProvider({ databasePath: missingPath }).connect({
    versions: [1],
    capabilities,
  })
  const missingStream = collectEvents(missingConnection)

  try {
    await connection.send({ type: 'sessions', requestId: 'list-schema', limit: 10 })
    const schemaFailure = await stream.waitFor((event) => {
      return event.type === 'request.failed' && event.requestId === 'list-schema'
    })
    requireEvent(schemaFailure, 'request.failed')
    assert.equal(schemaFailure.error.code, 'unsupported_database_schema')

    await missingConnection.send({ type: 'sessions', requestId: 'list-missing', limit: 10 })
    const missingFailure = await missingStream.waitFor((event) => {
      return event.type === 'request.failed' && event.requestId === 'list-missing'
    })
    requireEvent(missingFailure, 'request.failed')
    assert.equal(missingFailure.error.code, 'database_not_found')
    await assert.rejects(fs.access(missingPath), { code: 'ENOENT' })

    const verification = new DatabaseSync(databasePath, { readOnly: true })
    try {
      assert.equal(
        requireRow(
          verification.prepare('SELECT version FROM durable_schema WHERE singleton = 1').get(),
        ).version,
        999,
      )
      assert.deepEqual(
        verification
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
          )
          .all()
          .map((row) => {
            return row.name
          }),
        ['durable_schema'],
      )
    } finally {
      verification.close()
    }
  } finally {
    await connection.close()
    await missingConnection.close()
    await fs.rm(directory, { recursive: true, force: true })
  }
})
