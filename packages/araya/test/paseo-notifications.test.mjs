import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createConnection, createServer } from 'node:net'
import { test } from 'vite-plus/test'

import { frontendBridgeSocketPath } from '../src/frontend/bridge.ts'
import { main } from '../src/main.ts'
import { createProvider } from '../../araya-main-paseo-provider/server/provider.ts'

function eventCollector(connection) {
  const events = []
  const waiters = new Set()
  connection.onEvent((event) => {
    events.push(event)
    for (const waiter of waiters) waiter(event)
  })
  return {
    events,
    waitFor(predicate, timeoutMs = 5_000) {
      const existing = events.find(predicate)
      if (existing) return Promise.resolve(existing)
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(check)
          reject(
            new Error(
              `Timed out waiting for provider event; observed events: ${events
                .map((event) => {
                  return `${event.type}${event.error?.code ? `:${event.error.code}` : ''}${event.error?.message ? `:${event.error.message}` : ''}`
                })
                .join(', ')}`,
            ),
          )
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

function requestUnixSocket(socketPath, request) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath)
    let response = ''
    socket.on('connect', () => {
      return socket.write(`${JSON.stringify(request)}\n`)
    })
    socket.on('data', (chunk) => {
      response += chunk.toString('utf8')
      const newline = response.indexOf('\n')
      if (newline < 0) return
      socket.end()
      resolve(JSON.parse(response.slice(0, newline)))
    })
    socket.on('error', reject)
  })
}

test('Paseo Provider replays notification events as timeline items and persists cursor', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-paseo-notification-'))
  const socketPath = path.join(directory, 'bridge.sock')
  const requests = []
  const server = createServer((socket) => {
    let buffer = ''
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      const request = JSON.parse(buffer.slice(0, newline))
      requests.push(request)
      const result =
        request.op === 'conversation.attach'
          ? {
              sessionId: 'araya:main',
              conversationId: 741,
              instanceId: 'c'.repeat(64),
              cwd: '/tmp',
              progress: null,
            }
          : request.op === 'notifications.history'
            ? {
                events: [
                  {
                    sequence: 1,
                    id: 'report-1',
                    kind: 'task-report',
                    createdAtMs: 10,
                    title: 'task[build] の報告',
                    body: '完了',
                  },
                ],
                nextCursor: 1,
                oldestCursor: 1,
                droppedThrough: 0,
                reset: false,
                conversationId: 741,
                instanceId: 'c'.repeat(64),
              }
            : { items: [], cursor: null, hasMore: false }
      socket.end(`${JSON.stringify({ version: 1, id: request.id, ok: true, result })}\n`)
    })
  })
  await new Promise((resolve) => {
    return server.listen(socketPath, resolve)
  })
  const connection = await createProvider().connect({
    versions: [1],
    capabilities: ['prompt.message', 'session.list', 'session.persistence', 'timeline.plugin'],
  })
  const stream = eventCollector(connection)

  try {
    await connection.send({
      type: 'session.open',
      requestId: 'open-notification-session',
      sessionId: 'paseo-notification-session',
      config: {
        cwd: '/tmp',
        env: {},
        mcpServers: {},
        settings: {},
        providerOptions: { socketPath },
        persist: true,
      },
      history: 'skip',
    })
    await stream.waitFor((event) => {
      return event.type === 'session.ready'
    })
    const notification = await stream.waitFor((event) => {
      return event.type === 'timeline.item' && event.item.kind === 'notification'
    })

    assert.equal(notification.item.type, 'plugin')
    assert.equal(notification.item.id, 'notification:report-1')
    assert.deepEqual(notification.item.data, {
      notificationId: 'report-1',
      sequence: 1,
      kind: 'task-report',
      createdAtMs: 10,
      title: 'task[build] の報告',
      body: '完了',
    })
    const persistence = await stream.waitFor((event) => {
      return event.type === 'session.persistence' && event.persistence.version === 3
    })
    assert.equal(persistence.persistence.data.notificationCursor, 1)
    assert.equal(
      requests.find((request) => {
        return request.op === 'notifications.history'
      })?.cursor,
      0,
    )
  } finally {
    await connection.close()
    await new Promise((resolve, reject) => {
      return server.close((error) => {
        return error ? reject(error) : resolve()
      })
    })
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test('Paseo Provider omits a notification already represented by its source transcript item', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-paseo-notification-source-'))
  const socketPath = path.join(directory, 'bridge.sock')
  const sourceItemId = '17:2'
  const server = createServer((socket) => {
    let buffer = ''
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      const request = JSON.parse(buffer.slice(0, newline))
      const result =
        request.op === 'conversation.attach'
          ? {
              sessionId: 'araya:main',
              conversationId: 741,
              instanceId: 'c'.repeat(64),
              cwd: '/tmp',
              progress: null,
            }
          : request.op === 'conversation.history'
            ? {
                items: [
                  {
                    id: sourceItemId,
                    entryId: 17,
                    role: 'assistant',
                    text: 'task completed',
                  },
                ],
                cursor: sourceItemId,
                hasMore: false,
              }
            : request.op === 'notifications.history'
              ? {
                  events: [
                    {
                      sequence: 1,
                      id: 'report-duplicate',
                      kind: 'task-report',
                      createdAtMs: 10,
                      title: 'task report',
                      body: 'task completed',
                      sourceItemIds: [sourceItemId],
                    },
                  ],
                  nextCursor: 1,
                  oldestCursor: 1,
                  droppedThrough: 0,
                  reset: false,
                  conversationId: 741,
                  instanceId: 'c'.repeat(64),
                }
              : { items: [], cursor: null, hasMore: false }
      socket.end(`${JSON.stringify({ version: 1, id: request.id, ok: true, result })}\n`)
    })
  })
  await new Promise((resolve) => {
    return server.listen(socketPath, resolve)
  })
  const connection = await createProvider().connect({
    versions: [1],
    capabilities: ['prompt.message', 'session.list', 'session.persistence', 'timeline.plugin'],
  })
  const stream = eventCollector(connection)

  try {
    await connection.send({
      type: 'session.open',
      requestId: 'open-notification-source-session',
      sessionId: 'paseo-notification-source-session',
      config: {
        cwd: '/tmp',
        env: {},
        mcpServers: {},
        settings: {},
        providerOptions: { socketPath },
        persist: true,
      },
      history: 'replay',
    })
    await stream.waitFor((event) => {
      return event.type === 'session.ready'
    })
    const transcriptItem = await stream.waitFor((event) => {
      return event.type === 'timeline.item' && event.item.id === sourceItemId
    })
    assert.equal(transcriptItem.item.type, 'assistant_message')
    await stream.waitFor((event) => {
      return event.type === 'session.persistence' && event.persistence.data.notificationCursor === 1
    })
    assert.equal(
      stream.events.some((event) => {
        return (
          event.type === 'timeline.item' &&
          event.sessionId === 'paseo-notification-source-session' &&
          event.item.id === 'notification:report-duplicate'
        )
      }),
      false,
      'the same durable source must be projected only once',
    )

    await connection.send({
      type: 'session.open',
      requestId: 'open-notification-source-lookup-session',
      sessionId: 'paseo-notification-source-lookup-session',
      config: {
        cwd: '/tmp',
        env: {},
        mcpServers: {},
        settings: {},
        providerOptions: { socketPath },
        persist: true,
      },
      history: 'skip',
    })
    await stream.waitFor((event) => {
      return (
        event.type === 'session.ready' &&
        event.requestId === 'open-notification-source-lookup-session'
      )
    })
    const lookedUpTranscriptItem = await stream.waitFor((event) => {
      return (
        event.type === 'timeline.item' &&
        event.sessionId === 'paseo-notification-source-lookup-session' &&
        event.item.id === sourceItemId
      )
    })
    assert.equal(lookedUpTranscriptItem.item.type, 'assistant_message')
    await stream.waitFor((event) => {
      return (
        event.type === 'session.persistence' &&
        event.sessionId === 'paseo-notification-source-lookup-session' &&
        event.persistence.data.notificationCursor === 1
      )
    })
    assert.equal(
      stream.events.some((event) => {
        return (
          event.type === 'timeline.item' &&
          event.sessionId === 'paseo-notification-source-lookup-session' &&
          event.item.id === 'notification:report-duplicate'
        )
      }),
      false,
      'a source found during notification sync must replace the duplicate notification card',
    )
  } finally {
    await connection.close()
    await new Promise((resolve, reject) => {
      return server.close((error) => {
        return error ? reject(error) : resolve()
      })
    })
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test('Paseo Provider omits notification cards for sources replayed beyond the retained transcript window', async () => {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), 'araya-paseo-notification-long-replay-'),
  )
  const socketPath = path.join(directory, 'bridge.sock')
  // 最新 256 件に絞る transcriptItemIds を超える長さの履歴（先頭の 44 件が window の外になる）
  const transcript = Array.from({ length: 300 }, (_, index) => {
    return {
      id: `${index + 1}:1`,
      entryId: index + 1,
      role: index % 2 === 0 ? 'user' : 'assistant',
      text: `message ${index + 1}`,
    }
  })
  const oldSourceItemId = '2:1'
  const recentSourceItemId = '300:1'
  const event = (sequence, id, sourceItemIds) => {
    return {
      sequence,
      id,
      kind: 'task-report',
      createdAtMs: sequence,
      title: 'task report',
      body: `body ${id}`,
      ...(sourceItemIds === undefined ? {} : { sourceItemIds }),
    }
  }
  const transcriptPage = (request) => {
    if (request.cursor === 'latest') {
      const items = transcript.slice(-request.limit)
      return { items, cursor: items.at(-1)?.id ?? null, hasMore: false }
    }
    const start =
      request.cursor === null
        ? 0
        : transcript.findIndex((item) => {
            return item.id === request.cursor
          }) + 1
    const items = transcript.slice(start, start + request.limit)
    return {
      items,
      cursor: items.at(-1)?.id ?? request.cursor,
      hasMore: start + request.limit < transcript.length,
    }
  }
  const server = createServer((socket) => {
    let buffer = ''
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      const request = JSON.parse(buffer.slice(0, newline))
      const result =
        request.op === 'conversation.attach'
          ? {
              sessionId: 'araya:main',
              conversationId: 741,
              instanceId: 'c'.repeat(64),
              cwd: '/tmp',
              progress: null,
            }
          : request.op === 'conversation.history'
            ? transcriptPage(request)
            : request.op === 'notifications.history'
              ? {
                  events: [
                    event(1, 'report-old', [oldSourceItemId]),
                    event(2, 'report-recent', [recentSourceItemId]),
                    event(3, 'report-orphan', ['9999:1']),
                    event(4, 'report-plain'),
                  ],
                  nextCursor: 4,
                  oldestCursor: 1,
                  droppedThrough: 0,
                  reset: false,
                  conversationId: 741,
                  instanceId: 'c'.repeat(64),
                }
              : { items: [], cursor: null, hasMore: false }
      socket.end(`${JSON.stringify({ version: 1, id: request.id, ok: true, result })}\n`)
    })
  })
  await new Promise((resolve) => {
    return server.listen(socketPath, resolve)
  })
  const connection = await createProvider().connect({
    versions: [1],
    capabilities: ['prompt.message', 'session.list', 'session.persistence', 'timeline.plugin'],
  })
  const stream = eventCollector(connection)

  try {
    await connection.send({
      type: 'session.open',
      requestId: 'open-notification-long-replay-session',
      sessionId: 'paseo-notification-long-replay-session',
      config: {
        cwd: '/tmp',
        env: {},
        mcpServers: {},
        settings: {},
        providerOptions: { socketPath },
        persist: true,
      },
      history: 'replay',
    })
    await stream.waitFor((event) => {
      return event.type === 'session.ready'
    })
    await stream.waitFor((event) => {
      return event.type === 'session.persistence' && event.persistence.data.notificationCursor === 4
    })
    const timelineIds = stream.events
      .filter((event) => {
        return event.type === 'timeline.item'
      })
      .map((event) => {
        return event.item.id
      })

    assert.equal(
      timelineIds.filter((id) => {
        return id === oldSourceItemId
      }).length,
      1,
      'the old source transcript item is replayed exactly once',
    )
    assert.equal(
      timelineIds.includes('notification:report-old'),
      false,
      'a source replayed outside the retained window must not also appear as a card',
    )
    assert.equal(timelineIds.includes('notification:report-recent'), false)
    // 履歴に無い source と source の無い通知は、card として残す
    assert.equal(timelineIds.includes('notification:report-orphan'), true)
    assert.equal(timelineIds.includes('notification:report-plain'), true)
  } finally {
    await connection.close()
    await new Promise((resolve, reject) => {
      return server.close((error) => {
        return error ? reject(error) : resolve()
      })
    })
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test('Paseo Provider does not import notification history from a different Araya main instance', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-paseo-identity-'))
  const socketPath = path.join(directory, 'bridge.sock')
  const requests = []
  const server = createServer((socket) => {
    let buffer = ''
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      const request = JSON.parse(buffer.slice(0, newline))
      requests.push(request)
      const result =
        request.op === 'conversation.attach'
          ? {
              sessionId: 'araya:main',
              conversationId: 741,
              instanceId: 'c'.repeat(64),
              cwd: '/tmp',
              progress: null,
            }
          : request.op === 'notifications.history'
            ? {
                events: [
                  {
                    sequence: 1,
                    id: 'foreign-report',
                    kind: 'task-report',
                    createdAtMs: 10,
                    title: null,
                    body: '別の Araya main の通知',
                  },
                ],
                nextCursor: 1,
                oldestCursor: 1,
                droppedThrough: 0,
                reset: false,
                // 自動再接続で別の instance へ繋がった状態
                conversationId: 741,
                instanceId: 'd'.repeat(64),
              }
            : { items: [], cursor: null, hasMore: false }
      socket.end(`${JSON.stringify({ version: 1, id: request.id, ok: true, result })}\n`)
    })
  })
  await new Promise((resolve) => {
    return server.listen(socketPath, resolve)
  })
  const connection = await createProvider().connect({
    versions: [1],
    capabilities: ['prompt.message', 'session.list', 'session.persistence', 'timeline.plugin'],
  })
  const stream = eventCollector(connection)

  try {
    await connection.send({
      type: 'session.open',
      requestId: 'open-identity-session',
      sessionId: 'paseo-identity-session',
      config: {
        cwd: '/tmp',
        env: {},
        mcpServers: {},
        settings: {},
        providerOptions: { socketPath },
        persist: true,
      },
      history: 'skip',
    })
    await stream.waitFor((event) => {
      return event.type === 'session.ready'
    })
    for (
      let attempt = 0;
      attempt < 200 &&
      !requests.some((request) => {
        return request.op === 'notifications.history'
      });
      attempt += 1
    ) {
      await new Promise((resolve) => {
        return setTimeout(resolve, 10)
      })
    }
    await new Promise((resolve) => {
      return setTimeout(resolve, 100)
    })

    assert.ok(
      requests.some((request) => {
        return request.op === 'notifications.history'
      }),
    )
    assert.equal(
      stream.events.some((event) => {
        return event.type === 'timeline.item' && event.item.kind === 'notification'
      }),
      false,
      '別の instance の通知を旧 session へ取り込まない',
    )
    assert.equal(
      stream.events.some((event) => {
        return (
          event.type === 'session.persistence' && event.persistence.data?.notificationCursor === 1
        )
      }),
      false,
      '別の instance の cursor を保存しない',
    )
  } finally {
    await connection.close()
    await new Promise((resolve, reject) => {
      return server.close((error) => {
        return error ? reject(error) : resolve()
      })
    })
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test('Paseo Provider projects a source transcript item with the redacted notification body', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-paseo-projection-'))
  const socketPath = path.join(directory, 'bridge.sock')
  const sourceItemId = '17:2'
  const server = createServer((socket) => {
    let buffer = ''
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      const request = JSON.parse(buffer.slice(0, newline))
      const result =
        request.op === 'conversation.attach'
          ? {
              sessionId: 'araya:main',
              conversationId: 741,
              instanceId: 'c'.repeat(64),
              cwd: '/tmp',
              progress: null,
            }
          : request.op === 'conversation.history'
            ? {
                items: [
                  {
                    id: sourceItemId,
                    entryId: 17,
                    role: 'assistant',
                    // transcript 側の表現。通知の本文（共通の伏せ字処理後）とは一致が保証されない
                    text: 'transcript 側の表現 secret-value',
                  },
                ],
                cursor: sourceItemId,
                hasMore: false,
              }
            : request.op === 'notifications.history'
              ? {
                  events: [
                    {
                      sequence: 1,
                      id: 'report-projection',
                      kind: 'task-report',
                      createdAtMs: 10,
                      title: 'task report',
                      body: '通知の本文 [REDACTED]',
                      sourceItemIds: [sourceItemId],
                    },
                  ],
                  nextCursor: 1,
                  oldestCursor: 1,
                  droppedThrough: 0,
                  reset: false,
                  conversationId: 741,
                  instanceId: 'c'.repeat(64),
                }
              : { items: [], cursor: null, hasMore: false }
      socket.end(`${JSON.stringify({ version: 1, id: request.id, ok: true, result })}\n`)
    })
  })
  await new Promise((resolve) => {
    return server.listen(socketPath, resolve)
  })
  const connection = await createProvider().connect({
    versions: [1],
    capabilities: ['prompt.message', 'session.list', 'session.persistence', 'timeline.plugin'],
  })
  const stream = eventCollector(connection)

  try {
    await connection.send({
      type: 'session.open',
      requestId: 'open-projection-session',
      sessionId: 'paseo-projection-session',
      config: {
        cwd: '/tmp',
        env: {},
        mcpServers: {},
        settings: {},
        providerOptions: { socketPath },
        persist: true,
      },
      history: 'skip',
    })
    await stream.waitFor((event) => {
      return event.type === 'session.ready'
    })
    const projected = await stream.waitFor((event) => {
      return event.type === 'timeline.item' && event.item.id === sourceItemId
    })

    // 投影される item の本文は、全 transport が共通に受け取る伏せ字処理後の通知本文
    assert.equal(projected.item.type, 'assistant_message')
    assert.equal(projected.item.text, '通知の本文 [REDACTED]')
    assert.equal(
      stream.events.some((event) => {
        return event.type === 'timeline.item' && event.item.id === 'notification:report-projection'
      }),
      false,
    )
  } finally {
    await connection.close()
    await new Promise((resolve, reject) => {
      return server.close((error) => {
        return error ? reject(error) : resolve()
      })
    })
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test('Paseo Provider emits nothing from a session closed during the supplementary transcript fetch', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-paseo-closed-'))
  const socketPath = path.join(directory, 'bridge.sock')
  const sourceItemId = '17:2'
  let releaseTranscript = () => {}
  const transcriptReleased = new Promise((resolve) => {
    releaseTranscript = resolve
  })
  let transcriptRequested = () => {}
  const transcriptRequestSeen = new Promise((resolve) => {
    transcriptRequested = resolve
  })
  const server = createServer((socket) => {
    let buffer = ''
    // 閉じた session の要求は provider 側から中断される。保留した応答を書くときの EPIPE は無視する
    socket.on('error', () => {})
    socket.on('data', async (chunk) => {
      buffer += chunk.toString('utf8')
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      const request = JSON.parse(buffer.slice(0, newline))
      if (request.op === 'conversation.history') {
        transcriptRequested()
        // 補助 transcript の応答を、session を閉じるまで保留する
        await transcriptReleased
      }
      const result =
        request.op === 'conversation.attach'
          ? {
              sessionId: 'araya:main',
              conversationId: 741,
              instanceId: 'c'.repeat(64),
              cwd: '/tmp',
              progress: null,
            }
          : request.op === 'conversation.history'
            ? {
                items: [
                  { id: sourceItemId, entryId: 17, role: 'assistant', text: 'task completed' },
                ],
                cursor: sourceItemId,
                hasMore: false,
              }
            : request.op === 'notifications.history'
              ? {
                  events: [
                    {
                      sequence: 1,
                      id: 'report-closed',
                      kind: 'task-report',
                      createdAtMs: 10,
                      title: null,
                      body: 'task completed',
                      sourceItemIds: [sourceItemId],
                    },
                  ],
                  nextCursor: 1,
                  oldestCursor: 1,
                  droppedThrough: 0,
                  reset: false,
                  conversationId: 741,
                  instanceId: 'c'.repeat(64),
                }
              : { items: [], cursor: null, hasMore: false }
      if (!socket.destroyed) {
        socket.end(`${JSON.stringify({ version: 1, id: request.id, ok: true, result })}\n`)
      }
    })
  })
  await new Promise((resolve) => {
    return server.listen(socketPath, resolve)
  })
  const connection = await createProvider().connect({
    versions: [1],
    capabilities: ['prompt.message', 'session.list', 'session.persistence', 'timeline.plugin'],
  })
  const stream = eventCollector(connection)

  try {
    await connection.send({
      type: 'session.open',
      requestId: 'open-closed-session',
      sessionId: 'paseo-closed-session',
      config: {
        cwd: '/tmp',
        env: {},
        mcpServers: {},
        settings: {},
        providerOptions: { socketPath },
        persist: true,
      },
      history: 'skip',
    })
    await stream.waitFor((event) => {
      return event.type === 'session.ready'
    })
    await transcriptRequestSeen
    const eventsBeforeClose = stream.events.length
    await connection.send({
      type: 'session.close',
      requestId: 'close-closed-session',
      sessionId: 'paseo-closed-session',
    })
    await stream.waitFor((event) => {
      return event.type === 'session.closed'
    })
    releaseTranscript()
    await new Promise((resolve) => {
      return setTimeout(resolve, 150)
    })

    const afterClose = stream.events.slice(eventsBeforeClose).filter((event) => {
      return event.type === 'timeline.item' || event.type === 'session.persistence'
    })
    assert.deepEqual(afterClose, [], '閉じた session から通知・transcript・persistence を出さない')
  } finally {
    releaseTranscript()
    await connection.close()
    await new Promise((resolve, reject) => {
      return server.close((error) => {
        return error ? reject(error) : resolve()
      })
    })
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test('Paseo Provider catches up after reconnect and signals a retention gap', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-paseo-reconnect-'))
  const socketPath = path.join(directory, 'bridge.sock')
  const requests = []
  const historyEvents = [
    {
      sequence: 1,
      id: 'report-1',
      kind: 'task-report',
      createdAtMs: 10,
      title: null,
      body: 'first',
    },
  ]
  let droppedThrough = 0
  let connection
  const server = createServer((socket) => {
    let buffer = ''
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      const request = JSON.parse(buffer.slice(0, newline))
      requests.push(request)
      const cursor = typeof request.cursor === 'number' ? request.cursor : 0
      const result =
        request.op === 'conversation.attach'
          ? {
              sessionId: 'araya:main',
              conversationId: 741,
              instanceId: 'c'.repeat(64),
              cwd: '/tmp',
              progress: null,
            }
          : request.op === 'notifications.history'
            ? {
                events: historyEvents
                  .filter((event) => {
                    return event.sequence > cursor
                  })
                  .slice(0, 100),
                nextCursor:
                  historyEvents.filter((event) => {
                    return event.sequence > cursor
                  }).length > 100
                    ? (historyEvents.filter((event) => {
                        return event.sequence > cursor
                      })[99]?.sequence ?? cursor)
                    : Math.max(cursor, historyEvents.at(-1)?.sequence ?? cursor),
                oldestCursor: historyEvents[0]?.sequence ?? cursor,
                droppedThrough,
                reset: cursor < droppedThrough,
                conversationId: 741,
                instanceId: 'c'.repeat(64),
              }
            : { items: [], cursor: null, hasMore: false }
      socket.end(`${JSON.stringify({ version: 1, id: request.id, ok: true, result })}\n`)
    })
  })
  await new Promise((resolve) => {
    return server.listen(socketPath, resolve)
  })

  async function connect() {
    return await createProvider().connect({
      versions: [1],
      capabilities: ['prompt.message', 'session.list', 'session.persistence', 'timeline.plugin'],
    })
  }

  async function open(currentConnection, persistence) {
    const stream = eventCollector(currentConnection)
    await currentConnection.send({
      type: 'session.open',
      requestId: 'open-notification-session',
      sessionId: 'paseo-notification-session',
      config: {
        cwd: '/tmp',
        env: {},
        mcpServers: {},
        settings: {},
        providerOptions: { socketPath },
        persist: true,
      },
      ...(persistence === undefined ? {} : { persistence }),
      history: 'skip',
    })
    await stream.waitFor((event) => {
      return event.type === 'session.ready'
    })
    return stream
  }

  try {
    connection = await connect()
    const firstStream = await open(connection)
    await firstStream.waitFor((event) => {
      return event.type === 'timeline.item' && event.item.id === 'notification:report-1'
    })
    const firstPersistence = await firstStream.waitFor((event) => {
      return event.type === 'session.persistence' && event.persistence.version === 3
    })
    assert.equal(firstPersistence.persistence.data.notificationCursor, 1)
    await connection.close()

    historyEvents.push({
      sequence: 2,
      id: 'report-2',
      kind: 'task-report',
      createdAtMs: 20,
      title: null,
      body: 'caught up',
    })
    connection = await connect()
    const secondStream = await open(connection, firstPersistence.persistence)
    const secondNotification = await secondStream.waitFor((event) => {
      return event.type === 'timeline.item' && event.item.id === 'notification:report-2'
    })
    assert.equal(secondNotification.item.data.body, 'caught up')
    assert.equal(
      secondStream.events.some((event) => {
        return event.type === 'timeline.item' && event.item.id === 'notification:report-1'
      }),
      false,
      'reconnect must not replay a notification at or before the persisted cursor',
    )
    const secondPersistence = await secondStream.waitFor((event) => {
      return event.type === 'session.persistence' && event.persistence.data.notificationCursor === 2
    })
    await connection.close()

    droppedThrough = 3
    historyEvents.push({
      sequence: 4,
      id: 'report-4',
      kind: 'task-report',
      createdAtMs: 40,
      title: null,
      body: 'after gap',
    })
    connection = await connect()
    const thirdStream = await open(connection, secondPersistence.persistence)
    const gap = await thirdStream.waitFor((event) => {
      return event.type === 'timeline.item' && event.item.kind === 'notification-gap'
    })
    assert.deepEqual(gap.item.data, {
      fromSequence: 3,
      throughSequence: 3,
      reason: 'notification_history_retention',
    })
    await thirdStream.waitFor((event) => {
      return event.type === 'timeline.item' && event.item.id === 'notification:report-4'
    })
    const historyCursors = requests
      .filter((request) => {
        return request.op === 'notifications.history'
      })
      .map((request) => {
        return request.cursor
      })
    assert.ok(historyCursors.includes(0))
    assert.ok(historyCursors.includes(1))
    assert.ok(historyCursors.includes(2))

    await connection.close()
    historyEvents.splice(
      0,
      historyEvents.length,
      ...Array.from({ length: 101 }, (_, index) => {
        const sequence = index < 100 ? index + 1 : 102
        return {
          sequence,
          id: `sparse-${sequence}`,
          kind: 'task-report',
          createdAtMs: sequence,
          title: null,
          body: `event ${sequence}`,
        }
      }),
    )
    droppedThrough = 101
    connection = await connect()
    const sparseStream = await open(connection)
    await sparseStream.waitFor((event) => {
      return event.type === 'timeline.item' && event.item.id === 'notification:sparse-102'
    })
    const sparseGaps = sparseStream.events.filter((event) => {
      return event.type === 'timeline.item' && event.item.kind === 'notification-gap'
    })
    assert.deepEqual(
      sparseGaps.map((event) => {
        return event.item.data
      }),
      [
        {
          fromSequence: 101,
          throughSequence: 101,
          reason: 'notification_history_retention',
        },
      ],
      'a sparse deletion must not claim retained sequences or repeat a gap across pages',
    )
  } finally {
    await connection?.close()
    await new Promise((resolve, reject) => {
      return server.close((error) => {
        return error ? reject(error) : resolve()
      })
    })
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test('Paseo notification gap copy covers all retained notification kinds', async () => {
  const clientSource = await fs.readFile(
    new URL('../../araya-main-paseo-provider/index.client.tsx', import.meta.url),
    'utf8',
  )

  assert.match(clientSource, /reason: z\.literal\("notification_history_retention"\)/u)
  assert.match(clientSource, /通知履歴の保持上限により、一部の通知が省略されました/u)
  assert.doesNotMatch(clientSource, /古い進捗通知は保持期間/u)
})

test('Paseo-only main conversation accepts a prompt through the real Provider and Bridge', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-paseo-main-provider-'))
  const dataDir = await fs.realpath(directory)
  const socketPath = frontendBridgeSocketPath(dataDir)
  const controller = new AbortController()
  const submitted = []
  const entries = []
  let connection
  let mainTask

  try {
    mainTask = main({
      dataDir,
      env: {},
      stopSignal: controller.signal,
      discord: { paseoOnly: true, verifyUnit: false },
      log: (entry) => {
        return entries.push(entry)
      },
      createChatSession: async () => {
        return {
          async submit(content, requestId, onAccepted) {
            submitted.push(content)
            onAccepted?.({ requestId, submissionId: 1, conversationId: 1 })
            return 'Paseo response'
          },
          describe: () => {
            return { conversationId: 1 }
          },
          async reset() {},
          async close() {},
        }
      },
    })

    const deadline = Date.now() + 5_000
    while (
      !entries.some((entry) => {
        return entry.type === 'paseo_only_ready'
      }) &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => {
        return setTimeout(resolve, 20)
      })
    }
    assert.ok(
      entries.some((entry) => {
        return entry.type === 'paseo_only_ready'
      }),
    )
    await fs.access(socketPath)
    const attached = await requestUnixSocket(socketPath, {
      version: 1,
      id: 'paseo-main-attach-probe',
      op: 'conversation.attach',
    })
    assert.equal(attached.ok, true, `Bridge attach failed: ${attached.error?.code ?? 'unknown'}`)

    connection = await createProvider().connect({
      versions: [1],
      capabilities: ['prompt.message', 'session.list', 'session.persistence', 'timeline.plugin'],
    })
    const stream = eventCollector(connection)
    await connection.send({
      type: 'session.open',
      requestId: 'paseo-main-open',
      sessionId: 'paseo-main-session',
      config: {
        cwd: dataDir,
        env: {},
        mcpServers: {},
        settings: {},
        providerOptions: { socketPath },
        persist: true,
      },
      history: 'skip',
    })
    const ready = await stream.waitFor((event) => {
      return event.type === 'session.ready'
    })
    assert.equal(ready.sessionId, 'paseo-main-session')

    await connection.send({
      type: 'session.prompt',
      sessionId: 'paseo-main-session',
      prompt: {
        clientMessageId: 'paseo-main-message-1',
        delivery: 'auto',
        input: {
          type: 'message',
          content: [{ type: 'text', text: 'continue the main conversation' }],
        },
      },
    })
    const promptResult = await stream.waitFor((event) => {
      return (
        event.type === 'session.prompt_result' && event.clientMessageId === 'paseo-main-message-1'
      )
    })
    assert.equal(promptResult.result.type, 'turn')
    assert.deepEqual(submitted, ['Paseo user said:\ncontinue the main conversation'])
  } finally {
    await connection?.close()
    controller.abort('test complete')
    await mainTask
    await fs.rm(directory, { recursive: true, force: true })
  }
})
