import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { createConnection } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { createFrontendBridge, frontendBridgeSocketPath } from './bridge.ts'

const session = { describe: () => ({ conversationId: 1 }) }

async function requestFrame(socketPath: string, frame: string) {
  return await new Promise((resolve, reject) => {
    const socket = createConnection(socketPath)
    const chunks: Buffer[] = []

    socket.on('connect', () => socket.write(frame))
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

test('frontend bridge: forwards a structured Paseo control command to the injected kernel', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-bridge-control-')),
  )
  const socketPath = frontendBridgeSocketPath(dataDir)
  const resultText = '長'.repeat(50_000)
  const calls: unknown[] = []
  const bridge = createFrontendBridge({
    dataDir,
    session,
    control: async (request) => {
      calls.push(request)
      return { text: resultText }
    },
  })

  try {
    await bridge.start()
    const response = await requestFrame(
      socketPath,
      `${JSON.stringify({
        version: 1,
        id: 'rpc-1',
        op: 'control.execute',
        requestId: 'paseo-client-command-1',
        commandName: 'araya',
        conversationId: 1,
        subcommandGroup: null,
        subcommand: 'status',
        options: {},
      })}\n`,
    )
    assert.deepEqual(response, {
      version: 1,
      id: 'rpc-1',
      ok: true,
      result: { text: resultText },
    })
    assert.ok(Buffer.byteLength(JSON.stringify(response), 'utf8') > 128 * 1024)
    assert.deepEqual(calls, [
      {
        requestId: 'paseo-client-command-1',
        commandName: 'araya',
        conversationId: 1,
        subcommandGroup: null,
        subcommand: 'status',
        options: {},
      },
    ])
    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({
          version: 1,
          id: 'rpc-stale-conversation',
          op: 'control.execute',
          requestId: 'paseo-client-command-2',
          commandName: 'araya',
          conversationId: 2,
          subcommandGroup: null,
          subcommand: 'stop',
          options: {},
        })}\n`,
      ),
      {
        version: 1,
        id: 'rpc-stale-conversation',
        ok: false,
        error: { code: 'conversation_identity_changed' },
      },
    )
    assert.equal(calls.length, 1, 'stale control requests do not reach the command handler')
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('frontend bridge: passes a structured control card through to the response result', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-bridge-control-card-')),
  )
  const socketPath = frontendBridgeSocketPath(dataDir)
  const card = {
    kind: 'model-list',
    total: 2,
    shown: 2,
    overflow: 0,
    current: { provider: 'faux', id: 'current-model' },
    groups: [
      { provider: 'faux', models: [{ id: 'current-model', current: true }] },
    ],
  }
  const bridge = createFrontendBridge({
    dataDir,
    session,
    control: async () => {
      return { text: '一覧', card }
    },
  })

  try {
    await bridge.start()
    const response = await requestFrame(
      socketPath,
      `${JSON.stringify({
        version: 1,
        id: 'rpc-card',
        op: 'control.execute',
        requestId: 'paseo-client-command-card',
        commandName: 'araya',
        conversationId: 1,
        subcommandGroup: null,
        subcommand: 'model',
        options: {},
      })}\n`,
    )
    // text 契約は不変。card は追加 payload としてそのまま載る（検証は plugin 側の責任）
    assert.deepEqual(response, {
      version: 1,
      id: 'rpc-card',
      ok: true,
      result: { text: '一覧', card },
    })
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('frontend bridge: control.execute の validation error は code だけでなく message も運ぶ', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-bridge-control-message-')),
  )
  const socketPath = frontendBridgeSocketPath(dataDir)
  const bridge = createFrontendBridge({
    dataDir,
    session,
    control: async () => {
      throw new Error('loop_invalid_argument: /loop list は知りません（/araya help で一覧）')
    },
  })

  try {
    await bridge.start()
    const response = await requestFrame(
      socketPath,
      `${JSON.stringify({
        version: 1,
        id: 'rpc-control-message',
        op: 'control.execute',
        requestId: 'paseo-client-command-message',
        commandName: 'loop',
        conversationId: 1,
        subcommandGroup: null,
        subcommand: 'list',
        options: {},
      })}\n`,
    )
    // command handler の validation message（Discord 側と同じ原因）をそのまま載せる。
    // code は機械判定で従来どおり control_failed
    assert.deepEqual(response, {
      version: 1,
      id: 'rpc-control-message',
      ok: false,
      error: {
        code: 'control_failed',
        message: 'loop_invalid_argument: /loop list は知りません（/araya help で一覧）',
      },
    })
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
