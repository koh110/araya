import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { createConnection } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { createFrontendBridge, frontendBridgeSocketPath } from './bridge.ts'
import { readLoopState, setGoal, setGoalStatus, writeLoopState } from '../loop/store.ts'

const session = {
  describe: () => {
    return { conversationId: 1 }
  },
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function requestFrame(socketPath: string, request: Record<string, unknown>) {
  return await new Promise<unknown>((resolve, reject) => {
    const socket = createConnection(socketPath)
    const chunks: Buffer[] = []
    socket.once('connect', () => {
      return socket.write(`${JSON.stringify(request)}\n`)
    })
    socket.on('data', (chunk: Buffer) => {
      return chunks.push(chunk)
    })
    socket.once('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch (error) {
        reject(error)
      }
    })
    socket.once('error', reject)
    socket.setTimeout(5_000, () => {
      return socket.destroy(new Error('bridge response timeout'))
    })
  })
}

test('frontend Bridge exposes identity-fenced Goal retirement and purge through the owner store', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-bridge-goal-delete-')),
  )
  const bridge = createFrontendBridge({ dataDir, session })
  const socketPath = frontendBridgeSocketPath(dataDir)
  const capability = 'loop.goal.delete.receipt.v1'

  try {
    await setGoal(dataDir, {
      key: 'goal-delete',
      objective: '削除対象',
      scope: [],
      constraints: [],
      reviewAt: null,
    })
    await bridge.start()

    const prepared = await requestFrame(socketPath, {
      version: 1,
      id: 'goal-prepare',
      op: 'loop.goal.delete.prepare',
      key: 'goal-delete',
      requiredCapability: capability,
    })
    assert.ok(isRecord(prepared))
    assert.equal(prepared.ok, true)
    assert.ok(isRecord(prepared.result))
    const preparedResult = prepared.result
    assert.ok(isRecord(preparedResult.goal))
    const preparedGoal = preparedResult.goal
    assert.equal(preparedGoal.status, 'active')
    assert.ok(typeof preparedGoal.identity === 'string')
    assert.ok(typeof preparedResult.revision === 'string')
    assert.match(preparedGoal.identity, /^[0-9a-f-]{36}$/u)
    assert.match(preparedResult.revision, /^[0-9a-f]{64}$/u)

    assert.deepEqual(
      await requestFrame(socketPath, {
        version: 1,
        id: 'goal-delete-malformed-identity',
        op: 'loop.goal.delete.retire',
        key: 'goal-delete',
        identity: 'not-an-identity',
        revision: preparedResult.revision,
        requiredCapability: capability,
      }),
      {
        version: 1,
        id: 'goal-delete-malformed-identity',
        ok: false,
        error: { code: 'invalid_request' },
      },
    )
    assert.equal((await readLoopState(dataDir)).goals[0]?.status, 'active')

    const retired = await requestFrame(socketPath, {
      version: 1,
      id: 'goal-retire',
      op: 'loop.goal.delete.retire',
      key: 'goal-delete',
      identity: preparedGoal.identity,
      revision: preparedResult.revision,
      requiredCapability: capability,
    })
    assert.ok(isRecord(retired))
    assert.equal(retired.ok, true)
    assert.ok(isRecord(retired.result))
    assert.equal(retired.result.goalRetiredPersisted, true)
    assert.equal((await readLoopState(dataDir)).goals[0]?.status, 'retired')

    const stalePurge = await requestFrame(socketPath, {
      version: 1,
      id: 'goal-stale-purge',
      op: 'loop.goal.delete.purge',
      key: 'goal-delete',
      identity: preparedGoal.identity,
      revision: preparedResult.revision,
      requiredCapability: capability,
    })
    assert.ok(isRecord(stalePurge))
    assert.equal(stalePurge.ok, false)
    assert.equal((await readLoopState(dataDir)).goals.length, 1)

    const current = await requestFrame(socketPath, {
      version: 1,
      id: 'goal-prepare-retired',
      op: 'loop.goal.delete.prepare',
      key: 'goal-delete',
      requiredCapability: capability,
    })
    assert.ok(isRecord(current))
    assert.ok(isRecord(current.result))
    const currentResult = current.result
    assert.ok(isRecord(currentResult.goal))
    const currentGoal = currentResult.goal
    assert.equal(currentGoal.status, 'retired')
    assert.ok(typeof currentGoal.identity === 'string')
    assert.ok(typeof currentResult.revision === 'string')

    const purged = await requestFrame(socketPath, {
      version: 1,
      id: 'goal-purge',
      op: 'loop.goal.delete.purge',
      key: 'goal-delete',
      identity: currentGoal.identity,
      revision: currentResult.revision,
      requiredCapability: capability,
    })
    assert.ok(isRecord(purged))
    assert.equal(purged.ok, true)
    assert.ok(isRecord(purged.result))
    assert.equal(purged.result.goalPurgedPersisted, true)
    assert.equal((await readLoopState(dataDir)).goals.length, 0)

    assert.deepEqual(
      await requestFrame(socketPath, {
        version: 1,
        id: 'goal-invalid-capability',
        op: 'loop.goal.delete.prepare',
        key: 'goal-delete',
        requiredCapability: 'loop.goal.delete.receipt.v0',
      }),
      {
        version: 1,
        id: 'goal-invalid-capability',
        ok: false,
        error: { code: 'invalid_request' },
      },
    )
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('frontend Bridge は、CLI と同じ処理で Goal を一時停止・再開し、退役した Goal は戻さない', async () => {
  const dataDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'araya-bridge-goal-')))
  const bridge = createFrontendBridge({ dataDir, session })
  const socketPath = frontendBridgeSocketPath(dataDir)

  async function switchGoal(action: 'pause' | 'resume', fields: Record<string, unknown> = {}) {
    return await requestFrame(socketPath, {
      version: 1,
      id: `goal-${action}`,
      op: `loop.goal.${action}`,
      key: 'goal-switch',
      ...fields,
    })
  }

  async function currentGoal() {
    const goal = (await readLoopState(dataDir)).goals[0]
    assert.ok(goal !== undefined)
    return goal
  }

  try {
    await setGoal(dataDir, {
      key: 'goal-switch',
      objective: '切り替えの対象',
      scope: [],
      constraints: [],
      reviewAt: null,
    })
    // CLI の resume と同じく、過ぎた review 期限は再開で伸びる
    const state = await readLoopState(dataDir)
    await writeLoopState(dataDir, {
      ...state,
      settings: { ...state.settings, goalReviewDays: 14 },
      goals: state.goals.map((goal) => {
        return { ...goal, reviewAt: '2026-01-01T00:00:00.000Z' }
      }),
    })
    await bridge.start()

    assert.deepEqual(await switchGoal('pause'), {
      version: 1,
      id: 'goal-pause',
      ok: true,
      result: { goalStatusPersisted: true, key: 'goal-switch', status: 'paused' },
    })
    assert.equal((await currentGoal()).status, 'paused')
    assert.equal((await currentGoal()).reviewAt, '2026-01-01T00:00:00.000Z')

    assert.deepEqual(await switchGoal('resume'), {
      version: 1,
      id: 'goal-resume',
      ok: true,
      result: { goalStatusPersisted: true, key: 'goal-switch', status: 'active' },
    })
    assert.equal((await currentGoal()).status, 'active')
    assert.ok(Date.parse((await currentGoal()).reviewAt ?? '') > Date.now())

    // 知らない field と、一覧にない key は、何も変えずに拒否する
    assert.deepEqual(await switchGoal('pause', { status: 'retired' }), {
      version: 1,
      id: 'goal-pause',
      ok: false,
      error: { code: 'invalid_request' },
    })
    assert.deepEqual(await switchGoal('pause', { key: '../state' }), {
      version: 1,
      id: 'goal-pause',
      ok: false,
      error: { code: 'invalid_request' },
    })
    const missing = await switchGoal('pause', { key: 'missing-goal' })
    assert.ok(isRecord(missing) && isRecord(missing.error))
    assert.match(String(missing.error.message), /loop_goal_not_found/u)
    assert.equal((await currentGoal()).status, 'active')

    await setGoalStatus(dataDir, 'goal-switch', 'retired')
    for (const action of ['pause', 'resume'] as const) {
      const refused = await switchGoal(action)
      assert.ok(isRecord(refused) && isRecord(refused.error))
      assert.equal(refused.error.code, 'loop_goal_action_failed')
      assert.match(String(refused.error.message), /loop_goal_changed: .*status retired/u)
    }
    assert.equal((await currentGoal()).status, 'retired')
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
