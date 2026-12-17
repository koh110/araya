import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createConnection } from 'node:net'
import { test } from 'vite-plus/test'

import { createFrontendBridge, frontendBridgeSocketPath } from '../frontend/bridge.ts'
import { main } from '../main.ts'
import { createNotificationStore } from './store.ts'

async function requestBridge(socketPath: string, request: Record<string, unknown>) {
  return await new Promise<Record<string, unknown>>((resolve, reject) => {
    const socket = createConnection(socketPath)
    let response = ''
    socket.setTimeout(5_000, () => {
      socket.destroy(new Error('bridge request timed out'))
    })
    socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`))
    socket.on('data', (chunk) => {
      response += chunk.toString('utf8')
      const newline = response.indexOf('\n')
      if (newline < 0) return
      socket.end()
      resolve(JSON.parse(response.slice(0, newline)) as Record<string, unknown>)
    })
    socket.on('error', reject)
  })
}

test('Paseo notification history re-redacts stored bodies after a new secret is configured', async () => {
  const dataDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'araya-history-redaction-')))
  const nowMs = Date.now()
  const secret = 'rotated-secret-value'
  const secretEnvName = 'ARAYA_ROTATED_SECRET'
  const eventId = 'history-redaction-event'

  try {
    // 秘密が設定される前に保存された durable 通知を再現する。本文にはまだ秘密の値が残る
    await createNotificationStore(dataDir, { nowMs: () => nowMs }).append(
      {
        id: eventId,
        kind: 'task-report',
        createdAtMs: nowMs - 1_000,
        title: `${secret} summary`,
        body: `task result contains ${secret}`,
        sourceItemIds: ['1:1'],
      },
      [],
    )

    const controller = new AbortController()
    const entries: Record<string, unknown>[] = []
    const mainTask = main({
      dataDir,
      env: {
        HOME: dataDir,
        ARAYA_FRONTEND_BRIDGE_ENABLED: '1',
        [secretEnvName]: secret,
      },
      nowMs: () => nowMs,
      stopSignal: controller.signal,
      log: (entry) => entries.push(entry),
      createChatSession: async () => ({
        async submit(content, requestId, onAccepted) {
          onAccepted?.({ requestId, submissionId: 1, conversationId: 1 })
          return 'Paseo response'
        },
        describe: () => ({ conversationId: 1 }),
        async reset() {},
        async close() {},
      }),
      discord: {
        paseoOnly: true,
        verifyUnit: false,
        // 起動通知の REST は外部の Discord へ送らない
        fetch: async () => new Response(null, { status: 200 }),
        notificationRetryBackoffMs: 50,
        createGateway: async () => {
          throw new Error('Paseo-only mode must not create a Discord gateway')
        },
        frontendBridgeFactory: (dependencies) => createFrontendBridge(dependencies),
      },
    })

    try {
      const socketPath = frontendBridgeSocketPath(dataDir)
      let status: Record<string, unknown> | undefined
      const deadline = Date.now() + 5_000
      while (status === undefined && Date.now() < deadline) {
        try {
          const response = await requestBridge(socketPath, {
            version: 1,
            id: 'history-redaction-status',
            op: 'bridge.status',
          })
          if (response.ok === true) status = response
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
      }
      assert.equal(status?.ok, true, 'Paseo-only mode did not start the Bridge')

      const response = await requestBridge(socketPath, {
        version: 1,
        id: 'history-redaction-read',
        op: 'notifications.history',
        cursor: null,
        limit: 100,
      })
      assert.equal(response.ok, true, `notifications.history failed: ${JSON.stringify(response)}`)
      const result = response.result as {
        events: { id: string; title: string | null; body: string }[]
      }
      const event = result.events.find((candidate) => candidate.id === eventId)
      assert.ok(event, 'the seeded durable notification must be present in history')
      assert.equal(event.body, 'task result contains [REDACTED]')
      assert.equal(event.title, '[REDACTED] summary')
    } finally {
      controller.abort('test run complete')
      await mainTask
    }
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
