import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createConnection } from 'node:net'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import type { createDefaultArayaAgentSession } from '../agent/host.ts'
import { main } from '../main.ts'
import { frontendBridgeSocketPath } from '../frontend/bridge.ts'
import { updateSettings } from '../loop/store.ts'

test('tool progress reaches the real Discord and Paseo adapters with one stable event identity', async () => {
  const dataDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'araya-progress-adapters-')))
  const stopController = new AbortController()
  const eventId = `araya-progress-${'b'.repeat(32)}`
  const body = 'integration tool progress'
  const abortEventId = `araya-abort-${'c'.repeat(32)}`
  const abortBody = 'task was interrupted'
  const discordMessages: { content: string; nonce: string }[] = []
  let deliverReport: Parameters<typeof createDefaultArayaAgentSession>[0]['deliverReport'] | undefined
  let deliverProgress: Parameters<typeof createDefaultArayaAgentSession>[0]['deliverProgress'] | undefined
  let resolveDelivered = () => {}
  let rejectDelivered = (_error: unknown) => {}
  const delivered = new Promise<void>((resolve, reject) => {
    resolveDelivered = resolve
    rejectDelivered = reject
  })
  let task: Promise<number> | undefined

  try {
    await updateSettings(dataDir, { enabled: false, tickMinutes: 5, digestHourUtc: null })
    task = main({
      dataDir,
      env: {
        ARAYA_DISCORD_BOT_TOKEN: 'synthetic-token',
        ARAYA_DISCORD_APPLICATION_ID: '12345678901234567',
        ARAYA_DISCORD_GUILD_ID: '22345678901234567',
        ARAYA_DISCORD_CHANNEL_ID: '32345678901234567',
        ARAYA_DISCORD_ALLOWED_USER_IDS: '42345678901234567',
        ARAYA_FRONTEND_BRIDGE_ENABLED: '1',
        HOME: dataDir,
      },
      stopSignal: stopController.signal,
      createChatSession: async (sessionInput) => {
        deliverReport = sessionInput.deliverReport
        deliverProgress = sessionInput.deliverProgress
        return {
          describe: () => ({ conversationId: 3 }),
          async submit() {
            return 'main response'
          },
          async reset() {},
          async close() {},
        }
      },
      log: () => {},
      discord: {
        verifyUnit: false,
        notificationRetryBackoffMs: 50,
        fetch: async () => new Response(null, { status: 200 }),
        createGateway: async (_config, handlers) => ({
          async connect() {
            try {
              await handlers.onReady('998877665544332211')
              if (deliverProgress === undefined) {
                throw new Error('tool progress transport unavailable')
              }
              await deliverProgress(body, eventId)
              if (deliverReport === undefined) {
                throw new Error('task report transport unavailable')
              }
              await deliverReport('worker', abortBody, abortEventId, 'task-abort')
              resolveDelivered()
            } catch (error) {
              rejectDelivered(error)
              throw error
            }
          },
          async sendText(content, nonce) {
            discordMessages.push({ content, nonce })
          },
          async registerCommands() {
            return 0
          },
          async close() {},
        }),
      },
    })

    await delivered
    const response = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const socket = createConnection(frontendBridgeSocketPath(dataDir))
      let serialized = ''
      socket.setTimeout(5_000, () => socket.destroy(new Error('frontend Bridge request timed out')))
      socket.once('connect', () => {
        socket.write(
          `${JSON.stringify({
            version: 1,
            id: 'progress-adapter-history',
            op: 'notifications.history',
            cursor: null,
            limit: 100,
          })}\n`,
        )
      })
      socket.on('data', (chunk) => {
        serialized += chunk.toString('utf8')
        const newline = serialized.indexOf('\n')
        if (newline < 0) return
        socket.end()
        try {
          resolve(JSON.parse(serialized.slice(0, newline)) as Record<string, unknown>)
        } catch (error) {
          reject(error)
        }
      })
      socket.once('error', reject)
    })

    assert.equal(response.ok, true)
    const result = response.result as { events?: { id: string; kind: string; body: string }[] } | undefined
    const event = result?.events?.find((candidate) => candidate.id === eventId)
    assert.equal(event?.id, eventId)
    assert.equal(event?.kind, 'progress')
    assert.equal(event?.body, body)
    const abortEvent = result?.events?.find((candidate) => candidate.id === abortEventId)
    assert.equal(abortEvent?.id, abortEventId)
    assert.equal(abortEvent?.kind, 'task-abort')
    assert.equal(abortEvent?.body, abortBody)
    assert.deepEqual(discordMessages, [
      {
        content: body,
        nonce: createHash('sha256').update(eventId).digest('hex').slice(0, 20),
      },
      {
        content: abortBody,
        nonce: createHash('sha256').update(abortEventId).digest('hex').slice(0, 20),
      },
    ])
  } finally {
    stopController.abort('progress adapter integration complete')
    await task
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
