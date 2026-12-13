import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createServer } from 'node:net'
import { test } from 'node:test'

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
              }
            : { items: [], cursor: null, hasMore: false }
      socket.end(`${JSON.stringify({ version: 1, id: request.id, ok: true, result })}\n`)
    })
  })
  await new Promise((resolve) => server.listen(socketPath, resolve))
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
    await stream.waitFor((event) => event.type === 'session.ready')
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
    assert.equal(requests.find((request) => request.op === 'notifications.history')?.cursor, 0)
  } finally {
    await connection.close()
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
    await fs.rm(directory, { recursive: true, force: true })
  }
})
