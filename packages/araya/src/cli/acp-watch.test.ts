import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { client } from '@agentclientprotocol/sdk'
import { createAcpAgent } from './acp.ts'
import { createFrontendBridge } from '../frontend/bridge.ts'

async function waitUntil(condition: () => boolean, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (condition()) return true
    await new Promise((resolve) => {
      return setTimeout(resolve, 5)
    })
  }
  return condition()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function matchesUpdate(
  event: unknown,
  expected: { sessionUpdate: string; status?: string; messageId?: string },
) {
  if (!isRecord(event) || !isRecord(event['update'])) return false

  const update = event['update']

  return (
    update['sessionUpdate'] === expected.sessionUpdate &&
    (expected.status === undefined || update['status'] === expected.status) &&
    (expected.messageId === undefined || update['messageId'] === expected.messageId)
  )
}

async function assertUnchangedAfter(
  initial: number,
  current: () => number,
  delayMs: number,
  message: string,
) {
  await new Promise((resolve) => {
    return setTimeout(resolve, delayMs)
  })
  assert.equal(current(), initial, message)
}

test('ACP agent reads history on Pi Durable watch changes instead of polling', async () => {
  const dataDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'araya-acp-watch-')))
  const updates: unknown[] = []
  let historyCalls = 0
  const historyCursors: (string | null)[] = []
  let toolStarted = false
  let toolOutput: string | null = null
  let disconnectedEntryAdded = false
  const historyListeners = new Set<() => void>()
  const pendingRefresh = Promise.withResolvers<void>()
  const watchedSession = {
    describe: () => {
      return { conversationId: 741 }
    },
    history: async ({ cursor }: { cursor: string | null }) => {
      historyCalls += 1
      historyCursors.push(cursor)
      if (cursor === null) return { items: [], cursor: '0:-1', hasMore: false }
      if (cursor === '1:-1' && toolOutput === null) pendingRefresh.resolve()
      if (cursor === '0:-1' && !toolStarted) return { items: [], cursor, hasMore: false }
      if (cursor === '1:0' && disconnectedEntryAdded) {
        return {
          items: [
            {
              id: '2:0',
              entryId: 2,
              role: 'assistant' as const,
              text: 'arrived during disconnect',
              toolCalls: [],
            },
          ],
          cursor: '2:0',
          hasMore: false,
        }
      }
      if (cursor === '2:0') return { items: [], cursor, hasMore: false }
      if (cursor !== '0:-1' && cursor !== '1:-1') return { items: [], cursor, hasMore: false }
      return {
        items: [
          {
            id: '1:0',
            entryId: 1,
            role: 'assistant' as const,
            text: '',
            toolCalls: [
              {
                id: 'tool-1',
                name: 'bash',
                input: { command: 'echo watched' },
                output: toolOutput,
                isError: false,
              },
            ],
          },
        ],
        cursor: '1:0',
        hasMore: false,
      }
    },
    subscribeHistory: async (listener: () => void) => {
      historyListeners.add(listener)
      return () => {
        return historyListeners.delete(listener)
      }
    },
  }
  let bridge = createFrontendBridge({ dataDir, session: watchedSession })
  let connection: ReturnType<ReturnType<typeof client>['connect']> | undefined

  try {
    await bridge.start()
    connection = client()
      .onNotification('session/update', ({ params }) => {
        updates.push(params)
      })
      .connect(createAcpAgent(bridge.socketPath))
    await connection.agent.request('initialize', {
      protocolVersion: 2,
      clientInfo: { name: 'watch-test', version: '1.0.0' },
      clientCapabilities: {},
    })
    const { sessionId } = await connection.agent.request('session/new', {
      cwd: dataDir,
      mcpServers: [],
    })
    assert.ok(
      await waitUntil(() => {
        return historyListeners.size > 0
      }, 3_000),
      'ACP attaches a Pi Durable history watch',
    )
    assert.ok(
      await waitUntil(() => {
        return historyCalls >= 2
      }, 3_000),
      'watch ready catch-up reads history',
    )
    await assertUnchangedAfter(
      historyCalls,
      () => {
        return historyCalls
      },
      100,
      'idle ACP session does not poll history',
    )

    toolStarted = true
    toolOutput = null
    for (const listener of historyListeners) listener()
    assert.ok(
      await waitUntil(() => {
        return updates.some((event) => {
          return matchesUpdate(event, { sessionUpdate: 'tool_call', status: 'in_progress' })
        })
      }, 3_000),
      'watch event emits the in-progress command as an ACP tool call',
    )
    await pendingRefresh.promise

    toolOutput = 'watched output'
    const callsBeforeReconnect = historyCalls
    await bridge.close()
    assert.ok(
      await waitUntil(() => {
        return historyListeners.size === 0
      }, 3_000),
      'disconnect removes the prior watch subscription',
    )
    disconnectedEntryAdded = true
    bridge = createFrontendBridge({ dataDir, session: watchedSession })
    await bridge.start()
    assert.ok(
      await waitUntil(() => {
        return historyListeners.size > 0 && historyCalls > callsBeforeReconnect
      }, 3_000),
      'ACP reconnects and reads history without session/load or a changed notification',
    )
    assert.ok(
      await waitUntil(() => {
        return updates.some((event) => {
          return matchesUpdate(event, {
            sessionUpdate: 'tool_call_update',
            status: 'completed',
          })
        })
      }, 3_000),
      'reconnect catch-up completes the existing ACP tool call',
    )
    assert.ok(historyCursors.includes('1:0'), 'reconnect resumes from the last delivered cursor')
    function recoveredEntryUpdates() {
      return updates.filter((event) => {
        return matchesUpdate(event, { sessionUpdate: 'agent_message_chunk', messageId: '2:0' })
      })
    }
    assert.ok(
      await waitUntil(() => {
        return recoveredEntryUpdates().length === 1
      }, 3_000),
      'reconnect catch-up delivers an entry added while disconnected',
    )
    const callsBeforeDuplicateChange = historyCalls
    for (const listener of historyListeners) listener()
    assert.ok(
      await waitUntil(() => {
        return historyCalls > callsBeforeDuplicateChange
      }, 3_000),
      'a subsequent watch notification performs another cursor sync',
    )
    assert.equal(
      recoveredEntryUpdates().length,
      1,
      'cursor sync does not redeliver the recovered entry',
    )
    assert.equal(sessionId, 'araya:main')
  } finally {
    connection?.close()
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
