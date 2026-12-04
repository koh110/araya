import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createConnection } from 'node:net'
import { test } from 'vite-plus/test'

import {
  createFrontendBridge,
  FRONTEND_BRIDGE_MAX_RESPONSE_BYTES,
} from '../src/frontend/bridge.ts'
import type { ArayaAgentHistory, ArayaAgentTranscriptItem } from '../src/agent/host.ts'

async function requestFrontendBridge(
  socketPath: string,
  request: unknown,
): Promise<Record<string, any>> {
  return await new Promise<Record<string, any>>((resolve, reject) => {
    const socket = createConnection(socketPath)
    const chunks: Buffer[] = []

    socket.setTimeout(5_000, () => {
      socket.destroy(new Error('frontend bridge response timed out'))
    })
    socket.on('connect', () => {
      socket.write(`${JSON.stringify(request)}\n`)
    })
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
    })
    socket.once('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, any>)
      } catch (error) {
        reject(error)
      }
    })
    socket.once('error', reject)
  })
}

async function createStubHistoryBridge(itemTextBytes: number) {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-frontend-bridge-history-')),
  )
  const items: ArayaAgentTranscriptItem[] = Array.from({ length: 10 }, (_unused, index) => {
    return {
      id: `${1_000 + index}:0`,
      entryId: 1_000 + index,
      role: index % 2 === 0 ? 'user' : 'assistant',
      text: `${'x'.repeat(itemTextBytes)}-${index}`,
    }
  })
  const historyLimits: number[] = []
  const session = {
    describe: () => ({ conversationId: 741 }),
    history: async (_request: { cursor: string | null; limit: number }): Promise<ArayaAgentHistory> => {
      historyLimits.push(_request.limit)
      const taken = items.slice(Math.max(0, items.length - _request.limit))
      return { items: taken, cursor: taken.at(-1)?.id ?? null, hasMore: false }
    },
    submissionStatus: async () => {
      return { status: 'unknown' as const }
    },
  }
  const bridge = createFrontendBridge({ dataDir, session })
  await bridge.start()

  return {
    dataDir,
    socketPath: bridge.socketPath,
    historyLimits,
    close: async () => {
      await bridge.close()
      await fs.rm(dataDir, { recursive: true, force: true })
    },
  }
}

test('frontend bridge history: limit 未指定は 3 件、10 件まで受理し 11 件は拒否する', async () => {
  const harness = await createStubHistoryBridge(40)

  try {
    const defaults = await requestFrontendBridge(harness.socketPath, {
      version: 1,
      id: 'history-default',
      op: 'conversation.history',
      cursor: 'latest',
    })
    assert.equal(defaults.ok, true)
    assert.equal(defaults.result.items.length, 3, 'limit 未指定なら 3 件')
    assert.equal(defaults.result.items.at(-1)?.id, '1009:0')

    const widened = await requestFrontendBridge(harness.socketPath, {
      version: 1,
      id: 'history-ten',
      op: 'conversation.history',
      cursor: 'latest',
      limit: 10,
    })
    assert.equal(widened.ok, true)

    const rejected = await requestFrontendBridge(harness.socketPath, {
      version: 1,
      id: 'history-eleven',
      op: 'conversation.history',
      cursor: 'latest',
      limit: 11,
    })
    assert.equal(rejected.ok, false)
    assert.equal(rejected.error.code, 'invalid_request')

    assert.deepEqual(harness.historyLimits, [3, 10], 'session には limit を渡す')
  } finally {
    await harness.close()
  }
})

test('frontend bridge history: response frame に収まらない場合は新しい item を残して hasMore: true', async () => {
  const harness = await createStubHistoryBridge(12_000)

  try {
    const response = await requestFrontendBridge(harness.socketPath, {
      version: 1,
      id: 'history-budget',
      op: 'conversation.history',
      cursor: 'latest',
      limit: 10,
    })

    assert.equal(response.ok, true)
    assert.equal(response.result.hasMore, true)
    assert.ok(
      response.result.items.length >= 5 && response.result.items.length < 10,
      `byte budget で truncate される: items=${response.result.items.length}`,
    )
    assert.equal(
      response.result.items.at(-1)?.id,
      '1009:0',
      '省略するのは新しい item ではなく古い item',
    )
    assert.ok(
      response.result.items[0].id > '1000:0',
      '古い item から省略されている',
    )
    assert.ok(
      Buffer.byteLength(JSON.stringify(response), 'utf8') <= FRONTEND_BRIDGE_MAX_RESPONSE_BYTES,
      'response frame は FRONTEND_BRIDGE_MAX_RESPONSE_BYTES 以内',
    )
  } finally {
    await harness.close()
  }
})
