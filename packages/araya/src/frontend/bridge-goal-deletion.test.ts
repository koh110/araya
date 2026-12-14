import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { createConnection } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { createFrontendBridge, frontendBridgeSocketPath } from './bridge.ts'
import { readLoopState, setGoal } from '../loop/store.ts'

const session = { describe: () => ({ conversationId: 1 }) }

async function requestFrame(socketPath: string, request: Record<string, unknown>) {
  return await new Promise<unknown>((resolve, reject) => {
    const socket = createConnection(socketPath)
    const chunks: Buffer[] = []
    socket.once('connect', () => socket.write(`${JSON.stringify(request)}\n`))
    socket.on('data', (chunk: Buffer) => chunks.push(chunk))
    socket.once('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown)
      } catch (error) {
        reject(error)
      }
    })
    socket.once('error', reject)
    socket.setTimeout(5_000, () => socket.destroy(new Error('bridge response timeout')))
  })
}

test('frontend Bridge exposes identity-fenced Goal retirement and purge through the owner store', async () => {
  const dataDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'araya-bridge-goal-delete-')))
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

    const prepared = (await requestFrame(socketPath, {
      version: 1,
      id: 'goal-prepare',
      op: 'loop.goal.delete.prepare',
      key: 'goal-delete',
      requiredCapability: capability,
    })) as {
      ok: boolean
      result?: { goal: { identity: string; status: string }; revision: string }
    }
    assert.equal(prepared.ok, true)
    assert.equal(prepared.result?.goal.status, 'active')
    assert.match(prepared.result?.goal.identity ?? '', /^[0-9a-f-]{36}$/u)
    assert.match(prepared.result?.revision ?? '', /^[0-9a-f]{64}$/u)

    const malformedRetire = await requestFrame(socketPath, {
      version: 1,
      id: 'goal-delete-malformed-identity',
      op: 'loop.goal.delete.retire',
      key: 'goal-delete',
      identity: 'not-an-identity',
      revision: prepared.result!.revision,
      requiredCapability: capability,
    })
    assert.deepEqual(malformedRetire, {
      version: 1,
      id: 'goal-delete-malformed-identity',
      ok: false,
      error: { code: 'invalid_request' },
    })
    assert.equal((await readLoopState(dataDir)).goals[0]?.status, 'active')

    const retired = (await requestFrame(socketPath, {
      version: 1,
      id: 'goal-retire',
      op: 'loop.goal.delete.retire',
      key: 'goal-delete',
      identity: prepared.result!.goal.identity,
      revision: prepared.result!.revision,
      requiredCapability: capability,
    })) as { ok: boolean; result?: { goalRetiredPersisted: boolean } }
    assert.equal(retired.ok, true)
    assert.equal(retired.result?.goalRetiredPersisted, true)
    assert.equal((await readLoopState(dataDir)).goals[0]?.status, 'retired')

    const stalePurge = (await requestFrame(socketPath, {
      version: 1,
      id: 'goal-stale-purge',
      op: 'loop.goal.delete.purge',
      key: 'goal-delete',
      identity: prepared.result!.goal.identity,
      revision: prepared.result!.revision,
      requiredCapability: capability,
    })) as { ok: boolean }
    assert.equal(stalePurge.ok, false)
    assert.equal((await readLoopState(dataDir)).goals.length, 1)

    const current = (await requestFrame(socketPath, {
      version: 1,
      id: 'goal-prepare-retired',
      op: 'loop.goal.delete.prepare',
      key: 'goal-delete',
      requiredCapability: capability,
    })) as { ok: boolean; result?: { goal: { identity: string; status: string }; revision: string } }
    assert.equal(current.result?.goal.status, 'retired')

    const purged = (await requestFrame(socketPath, {
      version: 1,
      id: 'goal-purge',
      op: 'loop.goal.delete.purge',
      key: 'goal-delete',
      identity: current.result!.goal.identity,
      revision: current.result!.revision,
      requiredCapability: capability,
    })) as { ok: boolean; result?: { goalPurgedPersisted: boolean } }
    assert.equal(purged.ok, true)
    assert.equal(purged.result?.goalPurgedPersisted, true)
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
