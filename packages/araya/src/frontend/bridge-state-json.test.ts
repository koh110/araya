import assert from 'node:assert/strict'
import { createConnection } from 'node:net'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'
import { createFrontendBridge, frontendBridgeSocketPath } from './bridge.ts'
import { defaultState } from '../loop/model.ts'
import {
  loopStateFilePath,
  readLoopState,
  readLoopStateJson,
  replaceLoopStateJson,
  setGoal,
  writeLoopState,
} from '../loop/store.ts'

const session = { describe: () => ({ conversationId: 1 }) }

async function requestFrame(socketPath: string, request: Record<string, unknown>) {
  const frame = `${JSON.stringify(request)}\n`
  return await new Promise<unknown>((resolve, reject) => {
    const socket = createConnection(socketPath)
    const chunks: Buffer[] = []
    socket.once('connect', () => socket.write(frame))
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

test('frontend bridge: Loop state JSON is read and replaced through the locked owner store', async () => {
  const dataDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'araya-state-json-')))
  const socketPath = frontendBridgeSocketPath(dataDir)
  const statePath = loopStateFilePath(dataDir)
  const bridge = createFrontendBridge({
    dataDir,
    session,
    loopStateJson: {
      statePath,
      read: () => readLoopStateJson(dataDir),
      write: ({ json, expectedRevision }) => replaceLoopStateJson(dataDir, json, expectedRevision),
    },
  })

  try {
    await writeLoopState(dataDir, defaultState())
    await setGoal(dataDir, {
      key: 'json-goal',
      objective: 'JSON保存時も保持するGoal',
      scope: [],
      constraints: [],
      reviewAt: null,
    })
    await bridge.start()
    const readResponse = (await requestFrame(socketPath, {
      version: 1,
      id: 'read-state',
      op: 'loop.state-json.read',
      statePath,
    })) as {
      ok: boolean
      result?: { json: string; revision: string }
    }
    assert.equal(readResponse.ok, true)
    assert.ok(readResponse.result)
    const editedState = JSON.parse(readResponse.result.json) as ReturnType<typeof defaultState>
    assert.equal(editedState.version, defaultState().version)
    editedState.settings.enabled = !editedState.settings.enabled
    const editedJson = `${JSON.stringify(editedState, null, 2)}\n${' '.repeat(48 * 1024)}`
    const writeResponse = (await requestFrame(socketPath, {
      version: 1,
      id: 'write-state',
      op: 'loop.state-json.write',
      statePath,
      json: editedJson,
      expectedRevision: readResponse.result.revision,
    })) as { ok: boolean; result?: { revision: string } }
    assert.ok(Buffer.byteLength(editedJson, 'utf8') > 32 * 1024)
    assert.equal(writeResponse.ok, true)
    assert.match(writeResponse.result?.revision ?? '', /^[0-9a-f]{64}$/u)
    assert.equal((await readLoopState(dataDir)).settings.enabled, editedState.settings.enabled)

    const invalidJsonResponse = (await requestFrame(socketPath, {
      version: 1,
      id: 'invalid-json',
      op: 'loop.state-json.write',
      statePath,
      json: '{',
      expectedRevision: writeResponse.result?.revision,
    })) as { ok: boolean; error?: { message?: string } }
    assert.equal(invalidJsonResponse.ok, false)
    assert.match(invalidJsonResponse.error?.message ?? '', /有効なJSON/u)
    assert.equal((await readLoopState(dataDir)).settings.enabled, editedState.settings.enabled)

    const staleWriteResponse = (await requestFrame(socketPath, {
      version: 1,
      id: 'stale-write',
      op: 'loop.state-json.write',
      statePath,
      json: editedJson,
      expectedRevision: readResponse.result.revision,
    })) as { ok: boolean; error?: { message?: string } }
    assert.equal(staleWriteResponse.ok, false)
    assert.match(staleWriteResponse.error?.message ?? '', /他の操作で更新/u)

    const guardedSnapshot = await readLoopStateJson(dataDir)
    const identityEdited = JSON.parse(guardedSnapshot.json) as ReturnType<typeof defaultState>
    assert.ok(identityEdited.goals[0]?.identity)
    identityEdited.goals[0]!.identity = '00000000-0000-4000-8000-000000000001'
    await assert.rejects(
      () =>
        replaceLoopStateJson(
          dataDir,
          JSON.stringify(identityEdited),
          guardedSnapshot.revision,
        ),
      /Goal identity は変更できません/u,
    )
    const goalRemoved = JSON.parse(guardedSnapshot.json) as ReturnType<typeof defaultState>
    goalRemoved.goals = []
    await assert.rejects(
      () =>
        replaceLoopStateJson(dataDir, JSON.stringify(goalRemoved), guardedSnapshot.revision),
      /専用の削除操作/u,
    )
    assert.equal((await readLoopState(dataDir)).goals[0]?.key, 'json-goal')

    const mismatchedPathResponse = (await requestFrame(socketPath, {
      version: 1,
      id: 'mismatched-path',
      op: 'loop.state-json.read',
      statePath: path.join(dataDir, 'other-state.json'),
    })) as { ok: boolean; error?: { code?: string } }
    assert.equal(mismatchedPathResponse.ok, false)
    assert.equal(mismatchedPathResponse.error?.code, 'loop_state_path_mismatch')
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
