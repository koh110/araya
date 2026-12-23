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

const session = {
  describe: () => {
    return { conversationId: 1 }
  },
}

async function requestFrame(socketPath: string, request: Record<string, unknown>) {
  const frame = `${JSON.stringify(request)}\n`
  return await new Promise<unknown>((resolve, reject) => {
    const socket = createConnection(socketPath)
    const chunks: Buffer[] = []
    socket.once('connect', () => {
      return socket.write(frame)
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

type BridgeStateResponse = {
  ok: boolean
  result?: { json?: string; revision: string }
  error?: { code?: string; message?: string }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseBridgeStateResponse(value: unknown): BridgeStateResponse {
  if (!isRecord(value) || typeof value.ok !== 'boolean') {
    throw new Error('bridge state response has an invalid shape')
  }

  let result: BridgeStateResponse['result']
  if (value.result !== undefined) {
    if (
      !isRecord(value.result) ||
      typeof value.result.revision !== 'string' ||
      (value.result.json !== undefined && typeof value.result.json !== 'string')
    ) {
      throw new Error('bridge state result has an invalid shape')
    }
    result = {
      revision: value.result.revision,
      ...(value.result.json === undefined ? {} : { json: value.result.json }),
    }
  }

  let error: BridgeStateResponse['error']
  if (value.error !== undefined) {
    if (
      !isRecord(value.error) ||
      (value.error.code !== undefined && typeof value.error.code !== 'string') ||
      (value.error.message !== undefined && typeof value.error.message !== 'string')
    ) {
      throw new Error('bridge state error has an invalid shape')
    }
    error = {
      ...(value.error.code === undefined ? {} : { code: value.error.code }),
      ...(value.error.message === undefined ? {} : { message: value.error.message }),
    }
  }

  return {
    ok: value.ok,
    ...(result === undefined ? {} : { result }),
    ...(error === undefined ? {} : { error }),
  }
}

function requireStateJsonResult(response: BridgeStateResponse): { json: string; revision: string } {
  if (response.result?.json === undefined) throw new Error('bridge state JSON result is missing')
  return { json: response.result.json, revision: response.result.revision }
}

function requireRevision(response: BridgeStateResponse): string {
  if (response.result === undefined) throw new Error('bridge state revision is missing')
  return response.result.revision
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
      read: () => {
        return readLoopStateJson(dataDir)
      },
      write: ({ json, expectedRevision }) => {
        return replaceLoopStateJson(dataDir, json, expectedRevision)
      },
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
    const readResponse = parseBridgeStateResponse(
      await requestFrame(socketPath, {
        version: 1,
        id: 'read-state',
        op: 'loop.state-json.read',
        statePath,
      }),
    )
    assert.equal(readResponse.ok, true)
    const readResult = requireStateJsonResult(readResponse)
    const editedState = await readLoopState(dataDir)
    assert.equal(readResult.json, `${JSON.stringify(editedState, null, 2)}\n`)
    assert.equal(editedState.version, defaultState().version)
    editedState.settings.enabled = !editedState.settings.enabled
    const editedJson = `${JSON.stringify(editedState, null, 2)}\n${' '.repeat(48 * 1024)}`
    const writeResponse = parseBridgeStateResponse(
      await requestFrame(socketPath, {
        version: 1,
        id: 'write-state',
        op: 'loop.state-json.write',
        statePath,
        json: editedJson,
        expectedRevision: readResult.revision,
      }),
    )
    assert.ok(Buffer.byteLength(editedJson, 'utf8') > 32 * 1024)
    assert.equal(writeResponse.ok, true)
    const writeRevision = requireRevision(writeResponse)
    assert.match(writeRevision, /^[0-9a-f]{64}$/u)
    assert.equal((await readLoopState(dataDir)).settings.enabled, editedState.settings.enabled)

    const invalidJsonResponse = parseBridgeStateResponse(
      await requestFrame(socketPath, {
        version: 1,
        id: 'invalid-json',
        op: 'loop.state-json.write',
        statePath,
        json: '{',
        expectedRevision: writeRevision,
      }),
    )
    assert.equal(invalidJsonResponse.ok, false)
    assert.match(invalidJsonResponse.error?.message ?? '', /有効なJSON/u)
    assert.equal((await readLoopState(dataDir)).settings.enabled, editedState.settings.enabled)

    const staleWriteResponse = parseBridgeStateResponse(
      await requestFrame(socketPath, {
        version: 1,
        id: 'stale-write',
        op: 'loop.state-json.write',
        statePath,
        json: editedJson,
        expectedRevision: readResult.revision,
      }),
    )
    assert.equal(staleWriteResponse.ok, false)
    assert.match(staleWriteResponse.error?.message ?? '', /他の操作で更新/u)

    const guardedSnapshot = await readLoopStateJson(dataDir)
    const guardedState = await readLoopState(dataDir)
    const identityEdited = structuredClone(guardedState)
    assert.ok(identityEdited.goals[0]?.identity)
    const identityGoal = identityEdited.goals[0]
    if (identityGoal === undefined) throw new Error('test fixture goal missing')
    identityGoal.identity = '00000000-0000-4000-8000-000000000001'
    await assert.rejects(() => {
      return replaceLoopStateJson(dataDir, JSON.stringify(identityEdited), guardedSnapshot.revision)
    }, /Goal identity は変更できません/u)
    const goalRemoved = structuredClone(guardedState)
    goalRemoved.goals = []
    await assert.rejects(() => {
      return replaceLoopStateJson(dataDir, JSON.stringify(goalRemoved), guardedSnapshot.revision)
    }, /専用の削除操作/u)
    assert.equal((await readLoopState(dataDir)).goals[0]?.key, 'json-goal')

    const mismatchedPathResponse = parseBridgeStateResponse(
      await requestFrame(socketPath, {
        version: 1,
        id: 'mismatched-path',
        op: 'loop.state-json.read',
        statePath: path.join(dataDir, 'other-state.json'),
      }),
    )
    assert.equal(mismatchedPathResponse.ok, false)
    assert.equal(mismatchedPathResponse.error?.code, 'loop_state_path_mismatch')
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
