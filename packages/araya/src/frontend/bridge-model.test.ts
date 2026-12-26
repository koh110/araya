import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { createConnection } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'vite-plus/test'

import { createFrontendBridge } from './bridge.ts'

const CURRENT = { provider: 'faux', id: 'current' }
const AVAILABLE = [CURRENT, { provider: 'faux', id: 'other' }]

// 会話をつないだ Bridge へ conversation.model を 1 回ずつ送り、応答を順に返す
async function requestModel(
  session: Omit<Parameters<typeof createFrontendBridge>[0]['session'], 'describe'>,
  parameters: Record<string, unknown>[],
) {
  const dataDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'araya-bridge-model-')))
  const bridge = createFrontendBridge({
    dataDir,
    session: {
      describe: () => {
        return { conversationId: 741 }
      },
      ...session,
    },
  })

  try {
    await bridge.start()
    const responses: unknown[] = []
    for (const body of parameters) {
      const socket = createConnection(bridge.socketPath)
      socket.write(
        `${JSON.stringify({ version: 1, id: 'model-1', op: 'conversation.model', ...body })}\n`,
      )
      for await (const line of createInterface({ input: socket })) responses.push(JSON.parse(line))
    }
    return responses
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
}

function succeeded(result: Record<string, unknown>) {
  return { version: 1, id: 'model-1', ok: true, result: { conversationId: 741, ...result } }
}

function failed(code: string) {
  return { version: 1, id: 'model-1', ok: false, error: { code } }
}

test('frontend bridge: conversation.model は使用中の model を返し、一覧は求められたときだけ添える', async () => {
  assert.deepEqual(
    await requestModel(
      {
        currentModel: async () => {
          return CURRENT
        },
        listModels: async () => {
          return AVAILABLE
        },
      },
      [
        {},
        { includeAvailable: false },
        { includeAvailable: true },
        { includeAvailable: 'yes' },
        { model: 'faux/other' },
      ],
    ),
    [
      succeeded({ current: CURRENT }),
      succeeded({ current: CURRENT }),
      succeeded({ current: CURRENT, available: AVAILABLE }),
      failed('invalid_request'),
      failed('invalid_request'),
    ],
  )
})

test('frontend bridge: conversation.model は model を読めない session を model_unavailable で拒否する', async () => {
  async function listModels() {
    return AVAILABLE
  }

  assert.deepEqual(await requestModel({ listModels }, [{}]), [failed('model_unavailable')])
  assert.deepEqual(
    await requestModel(
      {
        currentModel: async () => {
          throw new Error('conversation is closed')
        },
        listModels,
      },
      [{}],
    ),
    [failed('model_unavailable')],
  )
})
