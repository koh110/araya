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

function collectEvents(connection) {
  const events = []
  const waiters = new Set()
  connection.onEvent((event) => {
    events.push(event)
    for (const waiter of waiters) waiter(event)
  })
  return {
    events,
    waitFor(predicate, timeoutMs = 2_000) {
      const existing = events.find(predicate)
      if (existing) return Promise.resolve(existing)
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(check)
          reject(new Error('Timed out waiting for provider event'))
        }, timeoutMs)
        const check = (event) => {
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
      model: [{ role: 'user', content: [{ type: 'text', text: 'initial durable message' }] }],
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

function readDatabaseSnapshot(databasePath) {
  const database = new DatabaseSync(databasePath, { readOnly: true })
  try {
    return {
      schemaVersion: database
        .prepare('SELECT version FROM durable_schema WHERE singleton = 1')
        .get().version,
      tables: database
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all()
        .map((row) => {
          return row.name
        }),
      metadata: database
        .prepare('SELECT next_id, next_seq FROM durable_metadata WHERE singleton = 1')
        .get(),
      conversations: database.prepare('SELECT COUNT(*) AS count FROM conversations').get().count,
      entries: database.prepare('SELECT COUNT(*) AS count FROM entries').get().count,
      recordIds: database.prepare('SELECT COUNT(*) AS count FROM record_ids').get().count,
    }
  } finally {
    database.close()
  }
}

function openInput(
  persistence,
  history = 'replay',
  sessionId = 'paseo-import-1',
  requestId = 'open-1',
) {
  return {
    type: 'session.open',
    requestId,
    sessionId,
    config: {
      cwd: process.cwd(),
      env: {},
      mcpServers: {},
      settings: {},
      persist: true,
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
      assert.equal(listed.sessions.length, 1)
      assert.match(listed.sessions[0].title, new RegExp(fixture.conversation.id))
      assert.equal(listed.sessions[0].persistence.data.conversationId, fixture.conversation.id)
      await connection.send({
        type: 'sessions',
        requestId: 'search-1',
        query: 'Pi Durable',
        limit: 10,
      })
      const searched = await stream.waitFor((event) => {
        return event.type === 'sessions' && event.requestId === 'search-1'
      })
      assert.equal(searched.sessions.length, 1)

      await connection.send(openInput(listed.sessions[0].persistence))
      await stream.waitFor((event) => {
        return event.type === 'session.ready' && event.sessionId === 'paseo-import-1'
      })
      const firstMessage = stream.events.find((event) => {
        return event.type === 'timeline.item' && event.item.text === 'initial durable message'
      })
      assert.ok(firstMessage)
      assert.equal(firstMessage.item.type, 'user_message')

      await fixture.writer.commit((tx) => {
        return tx.appendEntry(AssistantEntry, fixture.conversation.id, {
          model: [
            {
              role: 'assistant',
              content: [{ type: 'text', text: 'written by the session owner' }],
            },
          ],
        })
      }, BACKGROUND_CONTEXT)
      const liveMessage = await stream.waitFor((event) => {
        return event.type === 'timeline.item' && event.item.text === 'written by the session owner'
      })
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
          model: [{ role: 'assistant', content: [{ type: 'text', text: 'after viewer closed' }] }],
        })
      }, BACKGROUND_CONTEXT)
      await new Promise((resolve) => {
        return setTimeout(resolve, 50)
      })
      assert.equal(
        stream.events.some((event) => {
          return event.type === 'timeline.item' && event.item.text === 'after viewer closed'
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
      model: [{ role: 'user', content: 'plain-string durable message' }],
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
    await connection.send(
      openInput(listed.sessions[0].persistence, 'replay', 'paseo-string-user', 'open-string-user'),
    )
    await stream.waitFor((event) => {
      return event.type === 'session.ready' && event.sessionId === 'paseo-string-user'
    })

    const message = stream.events.find((event) => {
      return event.type === 'timeline.item' && event.item.text === 'plain-string durable message'
    })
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
    await connection.send(
      openInput(listed.sessions[0].persistence, 'replay', 'paseo-first', 'open-first'),
    )
    await stream.waitFor((event) => {
      return event.type === 'session.ready' && event.sessionId === 'paseo-first'
    })
    const savedPersistence = [...stream.events].reverse().find((event) => {
      return event.type === 'session.persistence' && event.sessionId === 'paseo-first'
    }).persistence
    assert.equal(typeof savedPersistence.data.lastEntryId, 'number')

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
        model: [
          { role: 'assistant', content: [{ type: 'text', text: 'message after saved cursor' }] },
        ],
      })
    }, BACKGROUND_CONTEXT)

    await connection.send(openInput(savedPersistence, 'skip', 'paseo-second', 'open-second'))
    await stream.waitFor((event) => {
      return event.type === 'session.ready' && event.sessionId === 'paseo-second'
    })
    const newMessage = await stream.waitFor((event) => {
      return event.type === 'timeline.item' && event.item.text === 'message after saved cursor'
    })
    assert.equal(newMessage.item.type, 'assistant_message')
    assert.equal(
      stream.events.filter((event) => {
        return event.type === 'timeline.item' && event.item.text === 'initial durable message'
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
      model: [{ role: 'assistant', content: [{ type: 'text', text: 'fork-only continuation' }] }],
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
    assert.equal(listed.sessions.length, 2)
    const forkSummary = listed.sessions.find((summary) => {
      return summary.persistence.data.conversationId === fork.id
    })
    assert.ok(forkSummary)

    await connection.send(openInput(forkSummary.persistence, 'replay', 'paseo-fork', 'open-fork'))
    await stream.waitFor((event) => {
      return event.type === 'session.ready' && event.sessionId === 'paseo-fork'
    })
    assert.ok(
      stream.events.some((event) => {
        return event.type === 'timeline.item' && event.item.text === 'initial durable message'
      }),
    )
    assert.ok(
      stream.events.some((event) => {
        return event.type === 'timeline.item' && event.item.text === 'fork-only continuation'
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
    const persistence = {
      ...listed.sessions[0].persistence,
      data: { ...listed.sessions[0].persistence.data, databaseIdentity: 'wrong-database' },
    }
    await connection.send(openInput(persistence))
    const failure = await stream.waitFor((event) => {
      return event.type === 'request.failed' && event.requestId === 'open-1'
    })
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
    assert.equal(schemaFailure.error.code, 'unsupported_database_schema')

    await missingConnection.send({ type: 'sessions', requestId: 'list-missing', limit: 10 })
    const missingFailure = await missingStream.waitFor((event) => {
      return event.type === 'request.failed' && event.requestId === 'list-missing'
    })
    assert.equal(missingFailure.error.code, 'database_not_found')
    await assert.rejects(fs.access(missingPath), { code: 'ENOENT' })

    const verification = new DatabaseSync(databasePath, { readOnly: true })
    try {
      assert.equal(
        verification.prepare('SELECT version FROM durable_schema WHERE singleton = 1').get()
          .version,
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
