import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { main } from '../main.ts'
import { createNotificationStore } from './store.ts'

function discordEnv(dataDir: string, extra: Record<string, string> = {}) {
  return {
    HOME: dataDir,
    ARAYA_DISCORD_BOT_TOKEN: 'synthetic-token',
    ARAYA_DISCORD_APPLICATION_ID: '12345678901234567',
    ARAYA_DISCORD_GUILD_ID: '22345678901234567',
    ARAYA_DISCORD_CHANNEL_ID: '32345678901234567',
    ARAYA_DISCORD_ALLOWED_USER_IDS: '42345678901234567',
    ...extra,
  }
}

// body が終わったら bot を止め、正常終了を確かめる
async function stopAfter(
  task: Promise<number>,
  controller: AbortController,
  body: () => Promise<void>,
) {
  try {
    await body()
  } finally {
    controller.abort('test run complete')
    assert.equal(await task, 0)
  }
}

test('a changed redaction setting reuses the pinned durable report without an ID conflict', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-report-redaction-')),
  )
  const eventId = 'stable-redaction-report'
  const reportText = 'task result contains rotated-secret-value'
  const discordMessages: string[] = []
  let nowMs = Date.now()

  async function runReport(extraEnv: Record<string, string> = {}) {
    const controller = new AbortController()
    const entries: Record<string, unknown>[] = []
    let deliverReport:
      | ((
          name: string,
          text: string,
          id: string,
          kind: 'task-report' | 'task-abort',
        ) => Promise<void>)
      | undefined
    const ready = Promise.withResolvers<void>()
    await stopAfter(
      main({
        dataDir,
        env: discordEnv(dataDir, extraEnv),
        nowMs: () => {
          return nowMs
        },
        stopSignal: controller.signal,
        createChatSession: async (sessionInput) => {
          deliverReport = sessionInput.deliverReport
          return {
            describe: () => {
              return { conversationId: 1 }
            },
            async submit(_content, requestId, onAccepted) {
              onAccepted?.({ requestId, submissionId: 1, conversationId: 1 })
              return 'report redaction restart test'
            },
            async reset() {},
            async close() {},
            async loopDecide() {
              return {
                text: 'DECISION: wait\nREASON: report redaction restart test',
                conversationId: 1,
                conversationReads: { calls: 0, entries: 0, chars: 0 },
              }
            },
          }
        },
        log: (entry) => {
          return entries.push(entry)
        },
        discord: {
          verifyUnit: false,
          // 起動通知の REST は外部の Discord へ送らない
          fetch: async () => {
            return new Response(null, { status: 200 })
          },
          notificationRetryBackoffMs: 50,
          createGateway: async (_config, handlers) => {
            return {
              async connect() {
                await handlers.onReady('998877665544332211')
                ready.resolve()
              },
              async sendText(content) {
                discordMessages.push(content)
              },
              async registerCommands() {
                return 0
              },
              async close() {},
            }
          },
        },
      }),
      controller,
      async () => {
        await Promise.race([
          ready.promise,
          new Promise<never>((_resolve, reject) => {
            return setTimeout(() => {
              return reject(new Error(`Discord did not become ready: ${JSON.stringify(entries)}`))
            }, 5_000)
          }),
        ])
        assert.ok(deliverReport)
        await deliverReport('redaction', reportText, eventId, 'task-report')
      },
    )
  }

  try {
    await runReport()
    const firstEvent = (await createNotificationStore(dataDir).history(null, 100)).events.find(
      (event) => {
        return event.id === eventId
      },
    )
    assert.ok(firstEvent)
    assert.equal(firstEvent.body, reportText)
    assert.ok(discordMessages.length > 0, 'the initial report must be delivered to Discord')

    nowMs += 60_000
    await runReport({ ARAYA_ROTATED_SECRET: 'rotated-secret-value' })

    const event = (await createNotificationStore(dataDir).history(null, 100)).events.find(
      (candidate) => {
        return candidate.id === eventId
      },
    )
    assert.ok(event)
    assert.equal(event.body, 'task result contains [REDACTED]')
    assert.equal(event.sequence, firstEvent.sequence)
    assert.equal(discordMessages.length, 1, 'completed sinks must not receive the report again')
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('removing a redaction setting keeps a pinned report redacted in store and delivery', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-report-redaction-')),
  )
  const eventId = 'stable-redaction-removal'
  const reportText = 'task result contains rotated-secret-value'
  const discordMessages: string[] = []
  let failDiscord = true
  let nowMs = Date.now()

  async function runReport(extraEnv: Record<string, string> = {}) {
    const controller = new AbortController()
    const entries: Record<string, unknown>[] = []
    let deliverReport:
      | ((
          name: string,
          text: string,
          id: string,
          kind: 'task-report' | 'task-abort',
        ) => Promise<void>)
      | undefined
    const ready = Promise.withResolvers<void>()
    await stopAfter(
      main({
        dataDir,
        env: discordEnv(dataDir, extraEnv),
        nowMs: () => {
          return nowMs
        },
        stopSignal: controller.signal,
        createChatSession: async (sessionInput) => {
          deliverReport = sessionInput.deliverReport
          return {
            describe: () => {
              return { conversationId: 1 }
            },
            async submit(_content, requestId, onAccepted) {
              onAccepted?.({ requestId, submissionId: 1, conversationId: 1 })
              return 'report redaction removal test'
            },
            async reset() {},
            async close() {},
            async loopDecide() {
              return {
                text: 'DECISION: wait\nREASON: report redaction removal test',
                conversationId: 1,
                conversationReads: { calls: 0, entries: 0, chars: 0 },
              }
            },
          }
        },
        log: (entry) => {
          return entries.push(entry)
        },
        discord: {
          verifyUnit: false,
          // 起動通知の REST は外部の Discord へ送らない
          fetch: async () => {
            return new Response(null, { status: 200 })
          },
          notificationRetryBackoffMs: 50,
          createGateway: async (_config, handlers) => {
            return {
              async connect() {
                await handlers.onReady('998877665544332211')
                ready.resolve()
              },
              async sendText(content) {
                if (failDiscord) throw new Error('discord send failed')
                discordMessages.push(content)
              },
              async registerCommands() {
                return 0
              },
              async close() {},
            }
          },
        },
      }),
      controller,
      async () => {
        await Promise.race([
          ready.promise,
          new Promise<never>((_resolve, reject) => {
            return setTimeout(() => {
              return reject(new Error(`Discord did not become ready: ${JSON.stringify(entries)}`))
            }, 5_000)
          }),
        ])
        assert.ok(deliverReport)
        await deliverReport('redaction', reportText, eventId, 'task-report')
      },
    )
  }

  try {
    // run 1: 秘密設定あり。Discord 配送を失敗させ、event を retry 保持（retainForRetry）にする
    await assert.rejects(
      runReport({ ARAYA_ROTATED_SECRET: 'rotated-secret-value' }),
      /notification_delivery/u,
    )
    const firstEvent = (await createNotificationStore(dataDir).history(null, 100)).events.find(
      (event) => {
        return event.id === eventId
      },
    )
    assert.ok(firstEvent)
    assert.equal(firstEvent.body, 'task result contains [REDACTED]')
    assert.equal(discordMessages.length, 0)

    // run 2: 秘密設定を削除して restart。durable retry はより弱い再 redaction 内容を持たない
    nowMs += 60_000
    failDiscord = false
    await runReport()

    const event = (await createNotificationStore(dataDir).history(null, 100)).events.find(
      (candidate) => {
        return candidate.id === eventId
      },
    )
    assert.ok(event)
    assert.equal(event.body, 'task result contains [REDACTED]', 'stored redaction must not weaken')
    assert.equal(discordMessages.length, 1, 'the pinned report must be delivered exactly once')
    const delivered = discordMessages[0]
    assert.ok(delivered !== undefined)
    assert.ok(delivered.includes('[REDACTED]'))
    assert.ok(
      !delivered.includes('rotated-secret-value'),
      'delivered content must not contain the secret',
    )
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('swapping one redaction setting for another keeps both the old and the new secret redacted', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-report-redaction-')),
  )
  const eventId = 'stable-redaction-swap'
  const reportText = 'task result contains old-secret-value and new-secret-value'
  const discordMessages: string[] = []
  let failDiscord = true
  let nowMs = Date.now()

  async function runReport(extraEnv: Record<string, string>) {
    const controller = new AbortController()
    const entries: Record<string, unknown>[] = []
    let deliverReport:
      | ((
          name: string,
          text: string,
          id: string,
          kind: 'task-report' | 'task-abort',
        ) => Promise<void>)
      | undefined
    const ready = Promise.withResolvers<void>()
    await stopAfter(
      main({
        dataDir,
        env: discordEnv(dataDir, extraEnv),
        nowMs: () => {
          return nowMs
        },
        stopSignal: controller.signal,
        createChatSession: async (sessionInput) => {
          deliverReport = sessionInput.deliverReport
          return {
            describe: () => {
              return { conversationId: 1 }
            },
            async submit(_content, requestId, onAccepted) {
              onAccepted?.({ requestId, submissionId: 1, conversationId: 1 })
              return 'report redaction swap test'
            },
            async reset() {},
            async close() {},
            async loopDecide() {
              return {
                text: 'DECISION: wait\nREASON: report redaction swap test',
                conversationId: 1,
                conversationReads: { calls: 0, entries: 0, chars: 0 },
              }
            },
          }
        },
        log: (entry) => {
          return entries.push(entry)
        },
        discord: {
          verifyUnit: false,
          // 起動通知の REST は外部の Discord へ送らない
          fetch: async () => {
            return new Response(null, { status: 200 })
          },
          notificationRetryBackoffMs: 50,
          createGateway: async (_config, handlers) => {
            return {
              async connect() {
                await handlers.onReady('998877665544332211')
                ready.resolve()
              },
              async sendText(content) {
                if (failDiscord) throw new Error('discord send failed')
                discordMessages.push(content)
              },
              async registerCommands() {
                return 0
              },
              async close() {},
            }
          },
        },
      }),
      controller,
      async () => {
        await Promise.race([
          ready.promise,
          new Promise<never>((_resolve, reject) => {
            return setTimeout(() => {
              return reject(new Error(`Discord did not become ready: ${JSON.stringify(entries)}`))
            }, 5_000)
          }),
        ])
        assert.ok(deliverReport)
        await deliverReport('redaction', reportText, eventId, 'task-report')
      },
    )
  }

  try {
    // run 1: 古い秘密だけが設定されている。Discord 配送を失敗させ、event を retry 保持にする
    await assert.rejects(
      runReport({ ARAYA_ROTATED_SECRET: 'old-secret-value' }),
      /notification_delivery/u,
    )
    const firstEvent = (await createNotificationStore(dataDir).history(null, 100)).events.find(
      (event) => {
        return event.id === eventId
      },
    )
    assert.ok(firstEvent)
    assert.ok(!firstEvent.body.includes('old-secret-value'))

    // run 2: 古い秘密を外し、別の秘密を足して restart する。伏せ字の数は run 1 と同じ 1 つになる。
    // すでに伏せた古い秘密を平文に戻さず、現在の秘密も伏せる
    nowMs += 60_000
    failDiscord = false
    await runReport({ ARAYA_ROTATED_SECRET: 'new-secret-value' })

    const event = (await createNotificationStore(dataDir).history(null, 100)).events.find(
      (candidate) => {
        return candidate.id === eventId
      },
    )
    assert.ok(event)
    assert.equal(event.body, 'task result contains [REDACTED] and [REDACTED]')
    assert.equal(discordMessages.length, 1, 'the pinned report must be delivered exactly once')
    const delivered = discordMessages[0]
    assert.ok(delivered !== undefined)
    assert.ok(
      !delivered.includes('old-secret-value'),
      'delivered content must not contain the old secret',
    )
    assert.ok(
      !delivered.includes('new-secret-value'),
      'delivered content must not contain the new secret',
    )
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
