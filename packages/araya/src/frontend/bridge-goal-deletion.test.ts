import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { createConnection } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { createFrontendBridge, frontendBridgeSocketPath } from './bridge.ts'
import { readLoopState, setGoal } from '../loop/store.ts'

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
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        resolve(parsed)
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

    const malformedRetire = await requestFrame(socketPath, {
      version: 1,
      id: 'goal-delete-malformed-identity',
      op: 'loop.goal.delete.retire',
      key: 'goal-delete',
      identity: 'not-an-identity',
      revision: preparedResult.revision,
      requiredCapability: capability,
    })
    assert.deepEqual(malformedRetire, {
      version: 1,
      id: 'goal-delete-malformed-identity',
      ok: false,
      error: { code: 'invalid_request' },
    })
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

    const invalidCapability = await requestFrame(socketPath, {
      version: 1,
      id: 'goal-invalid-capability',
      op: 'loop.goal.delete.prepare',
      key: 'goal-delete',
      requiredCapability: 'loop.goal.delete.receipt.v0',
    })
    assert.deepEqual(invalidCapability, {
      version: 1,
      id: 'goal-invalid-capability',
      ok: false,
      error: { code: 'invalid_request' },
    })
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
