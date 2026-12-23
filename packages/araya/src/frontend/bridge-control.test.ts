import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { createConnection } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { runLoopCommand } from '../cli/loop-commands.ts'
import { createDiscordChatHandler } from '../discord/chat.ts'
import { createFrontendBridge, frontendBridgeSocketPath } from './bridge.ts'
import { createRedactor } from '../infrastructure/redaction.ts'
import { readLoopState } from '../loop/store.ts'
import { updateLoopGoalThroughBridge } from '../../../paseo-session-monitor/server/core/loop-control.ts'

const session = {
  describe: () => {
    return { conversationId: 1 }
  },
}

async function requestFrame(socketPath: string, frame: string) {
  return await new Promise((resolve, reject) => {
    const socket = createConnection(socketPath)
    const chunks: Buffer[] = []

    socket.on('connect', () => {
      return socket.write(frame)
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

test('frontend bridge: goal update accepts bounded full-length text and list options', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-bridge-goal-update-')),
  )
  const socketPath = frontendBridgeSocketPath(dataDir)
  const objective = '🪴'.repeat(1_500)
  const scope = Array.from({ length: 12 }, (_value, index) => {
    return `github:owner${index}/repo`
  })
  const constraints = Array.from({ length: 12 }, (_value, index) => {
    return `${index}${'🌿'.repeat(299)}`
  })
  const options = {
    key: 'araya-quality',
    objective,
    scope: JSON.stringify(scope),
    constraint: JSON.stringify(constraints),
    'review-at': 'none',
  }
  const request = {
    version: 1,
    id: 'rpc-goal-update',
    op: 'control.execute',
    requestId: 'paseo-goal-update-1',
    commandName: 'loop',
    conversationId: 1,
    subcommandGroup: 'goal',
    subcommand: 'update',
    options,
  }
  const frame = `${JSON.stringify(request)}\n`
  const calls: unknown[] = []
  const bridge = createFrontendBridge({
    dataDir,
    session,
    control: async (input) => {
      calls.push(input)
      return { text: 'updated' }
    },
  })

  try {
    assert.ok(Buffer.byteLength(frame, 'utf8') > 16 * 1024)
    assert.ok(Buffer.byteLength(frame, 'utf8') < 32 * 1024)
    await bridge.start()
    const response = await requestFrame(socketPath, frame)

    assert.deepEqual(response, {
      version: 1,
      id: 'rpc-goal-update',
      ok: true,
      result: { text: 'updated', goalUpdatePersisted: true },
    })
    assert.deepEqual(calls, [
      {
        requestId: 'paseo-goal-update-1',
        commandName: 'loop',
        conversationId: 1,
        subcommandGroup: 'goal',
        subcommand: 'update',
        options,
      },
    ])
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
    groups: [{ provider: 'faux', models: [{ id: 'current-model', current: true }] }],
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

test('frontend bridge: plugin 形式の goal update を実 CLI に渡し、失敗は保存せず RPC error にする', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-bridge-loop-save-')),
  )
  const socketPath = frontendBridgeSocketPath(dataDir)
  await runLoopCommand(['goal', 'add', '--key', 'bridge-goal', '--objective', 'before'], {
    dataDir,
    stdout: () => {},
    nowMs: () => {
      return Date.parse('2026-12-11T00:00:00.000Z')
    },
  })
  const chatHandler = createDiscordChatHandler({
    config: {
      botToken: 'synthetic-token',
      applicationId: '12345678901234567',
      guildId: '22345678901234567',
      channelId: '32345678901234567',
      allowedUserIds: ['42345678901234567'],
    },
    botUserId: '12345678901234567',
    dataDir,
    redactor: createRedactor([]),
    session: {
      submit: async () => {
        return 'ok'
      },
      reset: async () => {},
      describe: () => {
        return { conversationId: 1 }
      },
    },
    log: () => {},
  })
  const bridge = createFrontendBridge({
    dataDir,
    session,
    control: async (input) => {
      return await chatHandler.runControl(
        {
          interactionId: input.requestId,
          commandName: input.commandName,
          userId: 'paseo-local',
          guildId: null,
          channelId: null,
          subcommandGroup: input.subcommandGroup,
          subcommand: input.subcommand,
          options: input.options,
        },
        input.conversationId,
        { propagateErrors: true },
      )
    },
  })

  try {
    await bridge.start()
    await updateLoopGoalThroughBridge(socketPath, {
      key: 'bridge-goal',
      objective: 'after',
    })
    assert.equal((await readLoopState(dataDir)).goals[0]?.objective, 'after')

    const beforeRejectedSave = await readLoopState(dataDir)
    await assert.rejects(
      updateLoopGoalThroughBridge(socketPath, {
        key: 'bridge-goal',
        objective: '   ',
      }),
      /loop_invalid_argument/u,
    )
    assert.deepEqual((await readLoopState(dataDir)).goals, beforeRejectedSave.goals)
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('frontend bridge: review-at の raw UTF-8 長を CLI dispatch 前に制限する', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-bridge-loop-review-at-limit-')),
  )
  const socketPath = frontendBridgeSocketPath(dataDir)
  let controlCalls = 0
  const bridge = createFrontendBridge({
    dataDir,
    session,
    control: async () => {
      controlCalls += 1
      return { text: 'unexpected' }
    },
  })

  try {
    await bridge.start()
    const response = await requestFrame(
      socketPath,
      `${JSON.stringify({
        version: 1,
        id: 'rpc-review-at-limit',
        op: 'control.execute',
        requestId: 'paseo-client-review-at-limit',
        commandName: 'loop',
        subcommandGroup: 'goal',
        subcommand: 'update',
        requiredCapability: 'loop.goal.update.receipt.v1',
        options: { key: 'goal', 'review-at': `${' '.repeat(65)}2026-12-31` },
      })}\n`,
    )

    assert.deepEqual(response, {
      version: 1,
      id: 'rpc-review-at-limit',
      ok: false,
      error: { code: 'invalid_request' },
    })
    assert.equal(controlCalls, 0)
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('frontend bridge: unknown Goal update capability を実行前に拒否する', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-bridge-loop-capability-')),
  )
  const socketPath = frontendBridgeSocketPath(dataDir)
  let controlCalls = 0
  const bridge = createFrontendBridge({
    dataDir,
    session,
    control: async () => {
      controlCalls += 1
      return { text: 'unexpected' }
    },
  })

  try {
    await bridge.start()
    const response = await requestFrame(
      socketPath,
      `${JSON.stringify({
        version: 1,
        id: 'rpc-unknown-loop-capability',
        op: 'control.execute',
        requestId: 'paseo-client-unknown-loop-capability',
        commandName: 'loop',
        subcommandGroup: 'goal',
        subcommand: 'update',
        requiredCapability: 'loop.goal.update.receipt.v2',
        options: { key: 'goal', objective: 'changed' },
      })}\n`,
    )

    assert.deepEqual(response, {
      version: 1,
      id: 'rpc-unknown-loop-capability',
      ok: false,
      error: { code: 'invalid_request' },
    })
    assert.equal(controlCalls, 0)
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
