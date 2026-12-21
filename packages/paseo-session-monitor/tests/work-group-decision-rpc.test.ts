import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vite-plus/test'
import type { PluginServerContext } from '@getpaseo/plugin/server'
import { registerMonitorHandlers } from '../server/monitor.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

type TestServerHandler = (input: unknown) => unknown

function createTestServerContext(handlers: Map<string, TestServerHandler>): PluginServerContext {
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
      handlers.set(contract.name, (input) => {
        return Reflect.apply(registeredHandler, undefined, [input])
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

async function withFakeBridge(
  respond: (request: Record<string, unknown>) => Record<string, unknown>,
  run: (handlers: Map<string, TestServerHandler>, received: unknown[]) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), 'araya-work-group-rpc-'))
  const socketPath = join(directory, 'bridge.sock')
  const previousPath = process.env.ARAYA_FRONTEND_BRIDGE_SOCKET
  const received: unknown[] = []
  const bridge = createServer((socket) => {
    let buffer = ''
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      const request: unknown = JSON.parse(buffer.slice(0, newline))
      if (!isRecord(request) || typeof request.id !== 'string') {
        socket.destroy(new Error('invalid test request'))
        return
      }
      received.push(request)
      socket.end(`${JSON.stringify({ version: 1, id: request.id, ...respond(request) })}\n`)
    })
  })
  const handlers = new Map<string, TestServerHandler>()

  try {
    await mkdir(directory, { recursive: true })
    await new Promise<void>((resolve, reject) => {
      bridge.once('error', reject)
      bridge.listen(socketPath, resolve)
    })
    process.env.ARAYA_FRONTEND_BRIDGE_SOCKET = socketPath
    registerMonitorHandlers(createTestServerContext(handlers))
    await run(handlers, received)
  } finally {
    if (previousPath === undefined) delete process.env.ARAYA_FRONTEND_BRIDGE_SOCKET
    else process.env.ARAYA_FRONTEND_BRIDGE_SOCKET = previousPath
    await new Promise<void>((resolve, reject) => {
      bridge.close((error) => {
        if (error !== undefined) reject(error)
        else resolve()
      })
    })
    await rm(directory, { recursive: true, force: true })
  }
}

const group = {
  workGroupId: 'group-1',
  revision: 2,
  target: {
    repositoryId: '123456',
    repository: 'koh110/araya',
    branch: 'refs/heads/feature/work-groups',
    headSha: '0123456789abcdef0123456789abcdef01234567',
    pullRequestUrl: 'https://github.com/koh110/araya/pull/123',
  },
  questions: [
    {
      questionId: 'question-1',
      question: '対象の運用を変更しますか？',
      context: '変更は次回起動から適用されます。',
      allowFreeText: false,
      choices: [{ id: 'keep', label: '現状維持', meaning: '既存値を変えない' }],
    },
  ],
  createdAt: 1_700_000_000_000,
}

const answerInput = {
  workGroupId: 'group-1',
  expectedRevision: 2,
  answerRequestId: 'session-monitor-submit-1',
  answers: [{ questionId: 'question-1', choiceId: 'keep', text: null }],
}

test('Araya の判断待ち画面 RPC が作業グループを読み、一括回答を owner Bridge へ渡す', async () => {
  await withFakeBridge(
    (request) => {
      if (request.op === 'decision.work-groups.list') {
        return { ok: true, result: { groups: [group] } }
      }
      return { ok: true, result: { answered: true, answerSetId: 'answer-set-1', created: true } }
    },
    async (handlers, received) => {
      const listHandler = handlers.get('session-monitor.decision-work-groups-list')
      assert.ok(listHandler)
      assert.deepEqual(await Promise.resolve(listHandler({})), {
        available: true,
        items: [
          {
            id: 'work-group:group-1',
            kind: 'work-group-decision',
            workGroupId: 'group-1',
            revision: 2,
            target: {
              repository: 'koh110/araya',
              pullRequestUrl: 'https://github.com/koh110/araya/pull/123',
              branch: 'refs/heads/feature/work-groups',
              headSha: '0123456789abcdef0123456789abcdef01234567',
            },
            questions: group.questions,
            createdAt: '2023-11-14T22:13:20.000Z',
          },
        ],
        warnings: [],
      })

      const answerHandler = handlers.get('session-monitor.decision-work-groups-answer')
      assert.ok(answerHandler)
      assert.deepEqual(await Promise.resolve(answerHandler(answerInput)), {
        answered: true,
        answerSetId: 'answer-set-1',
        created: true,
      })
      assert.deepEqual(
        received.map((request) => {
          assert.ok(isRecord(request))
          return {
            op: request.op,
            workGroupId: request.workGroupId,
            expectedRevision: request.expectedRevision,
            answerRequestId: request.answerRequestId,
            answers: request.answers,
          }
        }),
        [
          {
            op: 'decision.work-groups.list',
            workGroupId: undefined,
            expectedRevision: undefined,
            answerRequestId: undefined,
            answers: undefined,
          },
          { op: 'decision.work-groups.answer', ...answerInput },
        ],
      )
    },
  )
})

test('Araya の判断待ち画面は未対応の作業グループ一覧を0件と誤認しない', async () => {
  await withFakeBridge(
    () => {
      return { ok: false, error: { code: 'unsupported_operation' } }
    },
    async (handlers) => {
      const listHandler = handlers.get('session-monitor.decision-work-groups-list')
      assert.ok(listHandler)
      assert.deepEqual(await Promise.resolve(listHandler({})), {
        available: false,
        items: [],
        warnings: ['Araya Bridgeが作業グループ操作に未対応です。Araya側を更新してください。'],
      })
    },
  )
})
