import { assertTruthy } from './assert-truthy.ts'
import { createServer } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join } from 'node:path'
import { expect, test } from 'vite-plus/test'
import type { PluginServerContext } from '@getpaseo/plugin/server'
import { registerMainConversationHandlers } from '../server/core/main-conversation.ts'
import {
  insertUserEntry,
  insertConversation,
  insertReporterTask,
  insertTask,
  createFixtureDb,
} from './fixture.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isHistoryPage(value: unknown): value is {
  conversationId: number
  instanceId: string
  hasMore: boolean
  entries: Array<{ entryId: number }>
} {
  return (
    isRecord(value) &&
    typeof value.conversationId === 'number' &&
    typeof value.instanceId === 'string' &&
    typeof value.hasMore === 'boolean' &&
    Array.isArray(value.entries) &&
    value.entries.every((entry) => {
      return isRecord(entry) && typeof entry.entryId === 'number'
    })
  )
}

type TestServerHandler = (input: unknown, context?: unknown) => unknown

function createTestServerContext(handlers: Map<string, TestServerHandler>) {
  return {
    addHook: () => {
      return () => {}
    },
    on: () => {
      return () => {}
    },
    before: () => {
      return () => {}
    },
    registerSettings: () => {
      throw new Error('Settings are not used by this test harness')
    },
    handle(contract: { name: string }, registeredHandler: unknown) {
      if (typeof registeredHandler !== 'function') {
        throw new TypeError(`Handler for ${contract.name} must be a function`)
      }
      handlers.set(contract.name, (input, context) => {
        return Reflect.apply(
          registeredHandler,
          undefined,
          context === undefined ? [input] : [input, context],
        )
      })
    },
    registerProvider: () => {},
    registerUsageSource: () => {},
    registerWorktreeManager: () => {
      return () => {}
    },
    registerTunnelProvider: () => {
      return () => {}
    },
    notifications: {
      send: async () => {
        throw new Error('Notifications are not used by this test harness')
      },
    },
  } satisfies PluginServerContext
}

const identity = { conversationId: 7, instanceId: 'instance-main' }

async function withBridge(
  handler: (request: Record<string, unknown>) => unknown,
  run: (socketPath: string, requests: Record<string, unknown>[]) => Promise<void>,
) {
  const fixture = createFixtureDb()
  const socketPath = join(dirname(fixture.path), 'bridge.sock')
  const requests: Record<string, unknown>[] = []
  const bridge = createServer((socket) => {
    let frame = ''
    socket.on('data', (chunk) => {
      frame += chunk.toString('utf8')
      if (!frame.includes('\n')) return
      const request: unknown = JSON.parse(frame)
      if (!isRecord(request) || typeof request.id !== 'string') {
        socket.destroy(new Error('invalid test request'))
        return
      }
      requests.push(request)
      socket.end(
        `${JSON.stringify({
          version: 1,
          id: request.id,
          ok: true,
          result: handler(request),
        })}\n`,
      )
    })
  })
  await new Promise<void>((resolve, reject) => {
    bridge.once('error', reject)
    bridge.listen(socketPath, resolve)
  })
  try {
    await run(socketPath, requests)
  } finally {
    await new Promise<void>((resolve) => {
      return bridge.close(() => {
        return resolve()
      })
    })
    fixture.close()
  }
}

function registeredHandlers(socketPath: string, dbPath: string) {
  const handlers = new Map<string, TestServerHandler>()
  registerMainConversationHandlers(createTestServerContext(handlers), socketPath, dbPath)
  return handlers
}

test('main conversation history is paged from the attached Araya conversation', async () => {
  const fixture = createFixtureDb()
  const db = new DatabaseSync(fixture.path)
  try {
    insertConversation(db, identity.conversationId)
    for (let id = 1; id <= 42; id++) {
      insertUserEntry(db, {
        id,
        conversationId: identity.conversationId,
        timestamp: id,
        text: `message-${id}`,
      })
    }
  } finally {
    db.close()
  }

  await withBridge(
    (request) => {
      expect(request.op).toBe('conversation.attach')
      return { sessionId: 'araya:main', ...identity }
    },
    async (socketPath) => {
      const history = registeredHandlers(socketPath, fixture.path).get(
        'session-monitor.main-conversation-history',
      )
      assertTruthy(history)
      const first = await history({})
      assertTruthy(isHistoryPage(first))
      expect(first.conversationId).toBe(identity.conversationId)
      expect(first.instanceId).toBe(identity.instanceId)
      expect(first.hasMore).toBe(true)
      expect(
        first.entries.map((entry: { entryId: number }) => {
          return entry.entryId
        }),
      ).toEqual(
        Array.from({ length: 40 }, (_, i) => {
          return i + 3
        }),
      )

      const older = await history({
        conversationId: identity.conversationId,
        instanceId: identity.instanceId,
        beforeEntryId: first.entries[0].entryId,
      })
      assertTruthy(isHistoryPage(older))
      expect(older.hasMore).toBe(false)
      expect(
        older.entries.map((entry: { entryId: number }) => {
          return entry.entryId
        }),
      ).toEqual([1, 2])
    },
  )
  fixture.close()
})

test('main conversation submit is fenced by the attached conversation identity', async () => {
  await withBridge(
    (request) => {
      if (request.op === 'conversation.attach') return { sessionId: 'araya:main', ...identity }
      if (request.op === 'conversation.submit') return { accepted: true }
      throw new Error(`unexpected operation: ${String(request.op)}`)
    },
    async (socketPath, requests) => {
      const submit = registeredHandlers(socketPath, '/unused/agent.sqlite').get(
        'session-monitor.main-conversation-submit',
      )
      assertTruthy(submit)
      await expect(async () => {
        return submit({
          ...identity,
          conversationId: identity.conversationId + 1,
          requestId: 'request-1',
          content: 'hello',
        })
      }).rejects.toThrow(/conversation が切り替わりました/u)
      expect(
        requests.some((request) => {
          return request.op === 'conversation.submit'
        }),
      ).toBe(false)

      expect(await submit({ ...identity, requestId: 'request-2', content: '続けて' })).toEqual({
        accepted: true,
      })
      const sent = requests.find((request) => {
        return request.op === 'conversation.submit'
      })
      expect(sent?.content).toBe('続けて')
      expect(sent?.conversationId).toBe(identity.conversationId)
    },
  )
})

test('main conversation stop is fenced by identity and dispatches Araya stop outside the turn queue', async () => {
  await withBridge(
    (request) => {
      if (request.op === 'conversation.attach') return { sessionId: 'araya:main', ...identity }
      if (request.op === 'control.execute') return { text: '停止を要求しました' }
      throw new Error(`unexpected operation: ${String(request.op)}`)
    },
    async (socketPath, requests) => {
      const stop = registeredHandlers(socketPath, '/unused/agent.sqlite').get(
        'session-monitor.main-conversation-stop',
      )
      assertTruthy(stop)
      await expect(async () => {
        await stop({ ...identity, conversationId: identity.conversationId + 1 })
      }).rejects.toThrow(/conversation が切り替わりました。停止を中止しました。/u)
      expect(
        requests.some((request) => {
          return request.op === 'control.execute'
        }),
      ).toBe(false)

      expect(await stop(identity)).toEqual({ stopped: true })
      const sent = requests.find((request) => {
        return request.op === 'control.execute'
      })
      expect(sent?.commandName).toBe('araya')
      expect(sent?.subcommandGroup).toBe(null)
      expect(sent?.subcommand).toBe('stop')
      expect(sent?.options).toEqual({})
      expect(sent?.conversationId).toBe(identity.conversationId)
      expect(typeof sent?.requestId).toBe('string')
    },
  )
})

test('session stop only dispatches an active child owned by the requested main conversation', async () => {
  const fixture = createFixtureDb()
  const db = new DatabaseSync(fixture.path)
  try {
    insertConversation(db, 7)
    insertConversation(db, 8, { conversationId: 7, taskId: 'report-worker' })
    insertTask(db, {
      id: 'report-worker',
      conversationId: 8,
      kind: 'araya-task-report',
      status: 'running',
      record: { input: { name: 'worker', childConversationId: 8, mainConversationId: 7 } },
    })
  } finally {
    db.close()
  }

  try {
    await withBridge(
      (request) => {
        expect(request.op).toBe('conversation.stop-child')
        return { stopped: true }
      },
      async (socketPath, requests) => {
        const stop = registeredHandlers(socketPath, fixture.path).get(
          'session-monitor.session-stop',
        )
        assertTruthy(stop)

        await expect(async () => {
          await stop({ conversationId: 8, parentConversationId: 6 })
        }).rejects.toThrow(/停止対象のchild session/u)
        expect(requests.length).toBe(0)

        expect(await stop({ conversationId: 8, parentConversationId: 7 })).toEqual({
          stopped: true,
        })
        expect(
          requests.map(({ op, conversationId, ownerConversationId }) => {
            return { op, conversationId, ownerConversationId }
          }),
        ).toEqual([{ op: 'conversation.stop-child', conversationId: 8, ownerConversationId: 7 }])
      },
    )
  } finally {
    fixture.close()
  }
})

test('作業 session への追加の指示は、その作業の依頼 ID を付けて送り、受け付けた結果を返す', async () => {
  const fixture = createFixtureDb()
  const db = new DatabaseSync(fixture.path)
  try {
    insertConversation(db, 7)
    for (const { conversationId, requestId } of [
      { conversationId: 8, requestId: 'loop-patrol:goal-1:1' },
      { conversationId: 9, requestId: undefined },
    ]) {
      const taskId = `report-${conversationId}`
      insertConversation(db, conversationId, { conversationId: 7, taskId })
      insertReporterTask(db, {
        id: taskId,
        conversationId: 7,
        name: `worker-${conversationId}`,
        mainConversationId: 7,
        childConversationId: conversationId,
        requestId,
        goalKeys: ['goal-1'],
      })
    }
  } finally {
    db.close()
  }
  let bridgeStatus = 'accepted'

  try {
    await withBridge(
      () => {
        return { status: bridgeStatus }
      },
      async (socketPath, requests) => {
        const steer = registeredHandlers(socketPath, fixture.path).get(
          'session-monitor.session-steer',
        )
        assertTruthy(steer)
        const input = { conversationId: 8, parentConversationId: 7, content: ' 先に test を直す\n' }

        expect(await steer(input)).toEqual({ status: 'accepted' })
        bridgeStatus = 'stopping'
        expect(await steer(input)).toEqual({ status: 'stopping' })
        expect(
          requests.map(({ op, ownerConversationId, requestId, content }) => {
            return { op, ownerConversationId, requestId, content }
          }),
        ).toEqual(
          Array.from({ length: 2 }, () => {
            return {
              op: 'conversation.steer-worker',
              ownerConversationId: 7,
              requestId: 'loop-patrol:goal-1:1',
              content: '先に test を直す',
            }
          }),
        )

        // 依頼 ID の無い session、別の main の session、空や長すぎる指示は、Bridge へ送らない
        for (const { changes, message } of [
          { changes: { conversationId: 9 }, message: /作業 session が見つかりません/u },
          { changes: { parentConversationId: 6 }, message: /作業 session が見つかりません/u },
          { changes: { content: ' \n' }, message: /指示を入力してください/u },
          { changes: { content: 'あ'.repeat(2_049) }, message: /指示が長すぎます/u },
        ]) {
          await expect(async () => {
            await steer({ ...input, ...changes })
          }).rejects.toThrow(message)
        }
        expect(requests.length).toBe(2)

        bridgeStatus = 'unknown-status'
        await expect(async () => {
          await steer(input)
        }).rejects.toThrow(/応答形式が不正/u)
      },
    )
  } finally {
    fixture.close()
  }
})
