import { createServer } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vite-plus/test'

import {
  prepareLoopGoalDeletionThroughBridge,
  purgeLoopGoalThroughBridge,
  retireLoopGoalThroughBridge,
  switchLoopGoalThroughBridge,
} from '../server/core/loop-control.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// 応答に ok: false を書くと、Bridge が拒否したときの応答になる
async function withBridgeStub(
  responseFor: (request: Record<string, unknown>) => Record<string, unknown>,
  run: (socketPath: string, requests: Record<string, unknown>[]) => Promise<void>,
) {
  const directory = await mkdtemp(join(tmpdir(), 'session-monitor-goal-delete-'))
  const socketPath = join(directory, 'bridge.sock')
  const requests: Record<string, unknown>[] = []
  const server = createServer((socket) => {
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
      requests.push(request)
      const response = responseFor(request)
      socket.end(
        `${JSON.stringify({
          version: 1,
          id: request.id,
          ...(response.ok === false ? response : { ok: true, result: response }),
        })}\n`,
      )
    })
  })

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(socketPath, resolve)
    })
    await run(socketPath, requests)
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        return error ? reject(error) : resolve()
      })
    })
    await rm(directory, { recursive: true, force: true })
  }
}

const goal = {
  identity: '4c145ad8-646c-4c58-9102-16dd8959d25b',
  key: 'araya-quality',
  objective: 'CI品質を保つ',
  scope: ['github:koh110/araya'],
  constraints: [],
  status: 'retired',
  createdAt: '2026-11-19T00:00:00.000Z',
  updatedAt: '2026-12-14T00:00:00.000Z',
  reviewAt: null,
  lastPatrolAt: null,
}
const revision = 'a'.repeat(64)
const expectation = { key: goal.key, identity: goal.identity, revision }
const references = {
  runs: 1,
  proposals: 2,
  injectRequests: 1,
  pendingInjectRequests: 0,
  injectedDeliveries: 1,
}

test('Goal deletion Bridge client validates preview and persisted retire/purge receipts', async () => {
  await withBridgeStub(
    (request) => {
      if (request.op === 'loop.goal.delete.prepare') return { goal, revision }
      if (request.op === 'loop.goal.delete.retire') {
        return { goalRetiredPersisted: true, key: goal.key, identity: goal.identity }
      }
      return {
        goalPurgedPersisted: true,
        key: goal.key,
        identity: goal.identity,
        purge: { key: goal.key, status: 'retired', goalsBefore: 1, goalsAfter: 0, references },
      }
    },
    async (socketPath, requests) => {
      const preview = await prepareLoopGoalDeletionThroughBridge(socketPath, goal.key)
      expect(preview.goal.identity).toBe(goal.identity)
      expect(preview.revision).toBe(revision)
      expect(await retireLoopGoalThroughBridge(socketPath, expectation)).toEqual({ retired: true })
      expect(await purgeLoopGoalThroughBridge(socketPath, expectation)).toEqual({
        purged: true,
        references,
      })
      expect(
        requests.map(({ op, requiredCapability }) => {
          return { op, requiredCapability }
        }),
      ).toEqual([
        { op: 'loop.goal.delete.prepare', requiredCapability: 'loop.goal.delete.receipt.v1' },
        { op: 'loop.goal.delete.retire', requiredCapability: 'loop.goal.delete.receipt.v1' },
        { op: 'loop.goal.delete.purge', requiredCapability: 'loop.goal.delete.receipt.v1' },
      ])
      expect(requests[1]).toEqual({
        version: 1,
        id: requests[1]?.id,
        op: 'loop.goal.delete.retire',
        requiredCapability: 'loop.goal.delete.receipt.v1',
        ...expectation,
      })
    },
  )
})

test('Goal deletion Bridge client rejects a legacy success without the persisted receipt', async () => {
  await withBridgeStub(
    () => {
      return { text: 'ok' }
    },
    async (socketPath) => {
      await expect(async () => {
        return retireLoopGoalThroughBridge(socketPath, expectation)
      }).rejects.toThrow(/退役確認に対応していません/u)
    },
  )
})

test('Goal deletion Bridge client rejects a purge receipt for another identity', async () => {
  await withBridgeStub(
    () => {
      return {
        goalPurgedPersisted: true,
        key: goal.key,
        identity: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        purge: { references },
      }
    },
    async (socketPath) => {
      await expect(async () => {
        return purgeLoopGoalThroughBridge(socketPath, expectation)
      }).rejects.toThrow(/削除確認に対応していません/u)
    },
  )
})

test('Goal の一時停止と再開は、key だけを Bridge に渡し、保存された状態を返す', async () => {
  await withBridgeStub(
    (request) => {
      return {
        goalStatusPersisted: true,
        key: goal.key,
        status: request.op === 'loop.goal.pause' ? 'paused' : 'active',
      }
    },
    async (socketPath, requests) => {
      expect(
        await switchLoopGoalThroughBridge(socketPath, { key: goal.key, action: 'pause' }),
      ).toEqual({ status: 'paused' })
      expect(
        await switchLoopGoalThroughBridge(socketPath, { key: goal.key, action: 'resume' }),
      ).toEqual({ status: 'active' })
      expect(requests).toEqual([
        { version: 1, id: requests[0]?.id, op: 'loop.goal.pause', key: goal.key },
        { version: 1, id: requests[1]?.id, op: 'loop.goal.resume', key: goal.key },
      ])
    },
  )
})

test('Goal の切り替えは、保存を確認できない応答を成功にしない', async () => {
  for (const response of [
    { text: 'ok' },
    { goalStatusPersisted: true, key: 'other-goal', status: 'paused' },
    // 一時停止を頼んだのに、動いたまま
    { goalStatusPersisted: true, key: goal.key, status: 'active' },
  ]) {
    await withBridgeStub(
      () => {
        return response
      },
      async (socketPath) => {
        await expect(async () => {
          return switchLoopGoalThroughBridge(socketPath, { key: goal.key, action: 'pause' })
        }).rejects.toThrow(/Goal の切り替えを確認できませんでした/u)
      },
    )
  }
})

test('Goal の切り替えを拒否されたときは、理由を伝える', async () => {
  for (const [error, message] of [
    [
      {
        code: 'loop_goal_action_failed',
        message: 'loop_goal_changed: goal は status retired です',
      },
      /status retired です/u,
    ],
    // plugin だけが新しいとき
    [{ code: 'unsupported_operation' }, /Araya がこの操作に対応していません/u],
  ] as const) {
    await withBridgeStub(
      () => {
        return { ok: false, error }
      },
      async (socketPath) => {
        await expect(async () => {
          return switchLoopGoalThroughBridge(socketPath, { key: goal.key, action: 'resume' })
        }).rejects.toThrow(message)
      },
    )
  }
})
