import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createConnection } from 'node:net'
import { test } from 'vite-plus/test'

import { createFrontendBridge } from '../src/frontend/bridge.ts'
import type { ArayaAgentHistory, ArayaAgentTranscriptItem } from '../src/agent/host.ts'

type FrontendBridgeResponse =
  | { ok: true; result: { items: Array<{ id: string; text: string }>; hasMore: boolean } }
  | { ok: false; error: { code: string } }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFrontendBridgeResponse(value: unknown): value is FrontendBridgeResponse {
  if (!isRecord(value) || typeof value.ok !== 'boolean') {
    return false
  }
  if (value.ok) {
    return (
      isRecord(value.result) &&
      Array.isArray(value.result.items) &&
      value.result.items.every((item) => {
        return isRecord(item) && typeof item.id === 'string' && typeof item.text === 'string'
      }) &&
      typeof value.result.hasMore === 'boolean'
    )
  }
  return isRecord(value.error) && typeof value.error.code === 'string'
}

async function requestFrontendBridge(socketPath: string, request: unknown) {
  return await new Promise<FrontendBridgeResponse>((resolve, reject) => {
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
        const response: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (!isFrontendBridgeResponse(response)) {
          throw new Error('frontend bridge response has an invalid shape')
        }
        resolve(response)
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
  const bridge = createFrontendBridge({
    dataDir,
    session: {
      describe: () => {
        return { conversationId: 741 }
      },
      history: async (_request: { cursor: string | null; limit: number }) => {
        historyLimits.push(_request.limit)
        const taken = items.slice(Math.max(0, items.length - _request.limit))
        return {
          items: taken,
          cursor: taken.at(-1)?.id ?? null,
          hasMore: false,
        } satisfies ArayaAgentHistory
      },
      submissionStatus: async () => {
        return { status: 'unknown' as const }
      },
    },
  })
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
    if (!defaults.ok) throw new Error('expected a successful history response')
    assert.equal(defaults.result.items.length, 3, 'limit 未指定なら 3 件')
    assert.equal(defaults.result.items.at(-1)?.id, '1009:0')

    assert.equal(
      (
        await requestFrontendBridge(harness.socketPath, {
          version: 1,
          id: 'history-ten',
          op: 'conversation.history',
          cursor: 'latest',
          limit: 10,
        })
      ).ok,
      true,
    )

    const rejected = await requestFrontendBridge(harness.socketPath, {
      version: 1,
      id: 'history-eleven',
      op: 'conversation.history',
      cursor: 'latest',
      limit: 11,
    })
    assert.equal(rejected.ok, false)
    if (rejected.ok) throw new Error('expected an invalid-request response')
    assert.equal(rejected.error.code, 'invalid_request')

    assert.deepEqual(harness.historyLimits, [3, 10], 'session には limit を渡す')
  } finally {
    await harness.close()
  }
})

test('frontend bridge history: 大きなresponseでも履歴itemを全件そのまま返す', async () => {
  const itemTextBytes = 20_000
  const harness = await createStubHistoryBridge(itemTextBytes)

  try {
    const response = await requestFrontendBridge(harness.socketPath, {
      version: 1,
      id: 'history-long-response',
      op: 'conversation.history',
      cursor: 'latest',
      limit: 10,
    })

    assert.equal(response.ok, true)
    if (!response.ok) throw new Error('expected a successful history response')
    assert.equal(response.result.hasMore, false)
    assert.deepEqual(
      response.result.items.map((item) => {
        return item.id
      }),
      Array.from({ length: 10 }, (_unused, index) => {
        return `${1_000 + index}:0`
      }),
    )
    assert.deepEqual(
      response.result.items.map((item) => {
        return item.text
      }),
      Array.from({ length: 10 }, (_unused, index) => {
        return `${'x'.repeat(itemTextBytes)}-${index}`
      }),
    )
    assert.ok(Buffer.byteLength(JSON.stringify(response), 'utf8') > 128 * 1024)
  } finally {
    await harness.close()
  }
})
