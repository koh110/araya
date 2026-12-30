import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { main } from '../main.ts'
import { createNotificationFallbackJournal } from './fallback-store.ts'
import { createReportFloorStore } from './floor-store.ts'
import { createNotificationStore } from './store.ts'

const SECRET = 'rotated-secret-value'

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

type ReportApi = {
  deliverReport: (
    name: string,
    text: string,
    id: string,
    kind: 'task-report' | 'task-abort',
  ) => Promise<void>
  releaseReport: (id: string) => Promise<void>
}

// body が終わったら bot を止め、正常終了を確かめる
async function stopAfter<T>(
  task: Promise<number>,
  controller: AbortController,
  body: () => Promise<T>,
) {
  try {
    return await body()
  } finally {
    controller.abort('test run complete')
    assert.equal(await task, 0)
  }
}

// 1 process 分の bot を起動し、body の中で report 配送を呼ぶ。Discord 送信の成否は呼び出し側が制御する
async function runBot<T>(input: {
  dataDir: string
  nowMs: () => number
  env?: Record<string, string>
  sendText: (content: string) => void
  body: (api: ReportApi) => Promise<T>
}) {
  const controller = new AbortController()
  const entries: Record<string, unknown>[] = []
  let api: ReportApi | undefined
  const ready = Promise.withResolvers<void>()
  return await stopAfter(
    main({
      dataDir: input.dataDir,
      env: discordEnv(input.dataDir, input.env),
      nowMs: input.nowMs,
      stopSignal: controller.signal,
      createChatSession: async (sessionInput) => {
        api = {
          deliverReport: sessionInput.deliverReport,
          releaseReport: async (id) => {
            await sessionInput.releaseReport?.(id)
          },
        }
        return {
          describe: () => {
            return { conversationId: 1 }
          },
          async submit(_content, requestId, onAccepted) {
            onAccepted?.({ requestId, submissionId: 1, conversationId: 1 })
            return 'report floor test'
          },
          async reset() {},
          async close() {},
          async loopDecide() {
            return {
              text: 'DECISION: wait\nREASON: report floor test',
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
        notificationRetryBackoffMs: 50,
        fetch: async () => {
          return new Response(null, { status: 200 })
        },
        createGateway: async (_config, handlers) => {
          return {
            async connect() {
              await handlers.onReady('998877665544332211')
              ready.resolve()
            },
            async sendText(content) {
              input.sendText(content)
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
      assert.ok(api)
      return await input.body(api)
    },
  )
}

async function tempDataDir() {
  return await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'araya-report-floor-')))
}

test('a retry in the same process after the secret was removed does not conflict with the pinned report', async () => {
  const dataDir = await tempDataDir()
  const eventId = 'floor-same-process-retry'
  const reportText = `task result contains ${SECRET}`
  const discordMessages: string[] = []
  let failDiscord = true
  let now = Date.now()
  function nowMs() {
    return now
  }

  try {
    // run 1: 秘密設定あり。Discord 配送を失敗させて report を保持する
    await assert.rejects(
      runBot({
        dataDir,
        nowMs,
        env: { ARAYA_ROTATED_SECRET: SECRET },
        sendText: () => {
          throw new Error('discord send failed')
        },
        body: async (api) => {
          return await api.deliverReport('floor', reportText, eventId, 'task-report')
        },
      }),
      /notification_delivery/u,
    )

    // run 2: 秘密設定を削除して再起動。1 回目の試行は Discord 失敗、同じ process 内の 2 回目で成功する
    await runBot({
      dataDir,
      nowMs,
      sendText: (content) => {
        if (failDiscord) throw new Error('discord send failed')
        discordMessages.push(content)
      },
      body: async (api) => {
        await assert.rejects(
          api.deliverReport('floor', reportText, eventId, 'task-report'),
          /notification_delivery/u,
        )
        failDiscord = false
        // 失敗した sink の backoff（15 秒）が明けてから、同じ process で再試行する
        now += 60_000
        await api.deliverReport('floor', reportText, eventId, 'task-report')
      },
    })

    assert.equal(discordMessages.length, 1)
    assert.ok(discordMessages[0]?.includes('[REDACTED]'))
    assert.ok(
      !discordMessages[0]?.includes(SECRET),
      'a removed secret must not be restored on retry',
    )
    const event = (await createNotificationStore(dataDir).history(null, 100)).events.find(
      (candidate) => {
        return candidate.id === eventId
      },
    )
    assert.ok(event)
    assert.equal(event.body, 'task result contains [REDACTED]')
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('an unreadable history cannot weaken a published redaction through the fallback path', async () => {
  const dataDir = await tempDataDir()
  const eventId = 'floor-history-unreadable'
  const reportText = `task result contains ${SECRET}`
  const discordMessages: string[] = []
  function nowMs() {
    return Date.now()
  }

  try {
    // run 1: 秘密設定あり。Discord 失敗で pin と redaction の下限を残す
    await assert.rejects(
      runBot({
        dataDir,
        nowMs,
        env: { ARAYA_ROTATED_SECRET: SECRET },
        sendText: () => {
          throw new Error('discord send failed')
        },
        body: async (api) => {
          return await api.deliverReport('floor', reportText, eventId, 'task-report')
        },
      }),
      /notification_delivery/u,
    )
    assert.equal(
      (await createReportFloorStore(dataDir).get(eventId))?.body,
      'task result contains [REDACTED]',
    )

    // history が読めない状態で、秘密設定を削除して再試行する
    await fs.writeFile(
      path.join(dataDir, 'notifications', 'history.json'),
      '{ invalid json',
      'utf8',
    )
    await runBot({
      dataDir,
      nowMs,
      sendText: (content) => {
        discordMessages.push(content)
      },
      // history を読めない間は Paseo の queue へ入れられないので、配送は未完了として失敗する
      body: async (api) => {
        return await assert.rejects(
          api.deliverReport('floor', reportText, eventId, 'task-report'),
          /notification_delivery_incomplete/u,
        )
      },
    })

    assert.equal(discordMessages.length, 1)
    assert.ok(discordMessages[0]?.includes('[REDACTED]'))
    assert.ok(
      !discordMessages[0]?.includes(SECRET),
      'the weaker re-redaction must not reach Discord',
    )
    const record = (await createNotificationFallbackJournal(dataDir).load()).find((candidate) => {
      return candidate.event.id === eventId
    })
    assert.ok(record, 'the report must be kept in the fallback journal while history is unreadable')
    assert.ok(!record.event.body.includes(SECRET))
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('an unreadable redaction floor stops report delivery instead of publishing a weaker text', async () => {
  const dataDir = await tempDataDir()
  const eventId = 'floor-store-unreadable'
  const discordMessages: string[] = []
  function nowMs() {
    return Date.now()
  }

  try {
    await fs.mkdir(path.join(dataDir, 'notifications'), { recursive: true })
    await fs.writeFile(
      path.join(dataDir, 'notifications', 'report-floors.json'),
      '{ invalid json',
      'utf8',
    )
    await runBot({
      dataDir,
      nowMs,
      sendText: (content) => {
        discordMessages.push(content)
      },
      body: async (api) => {
        await assert.rejects(
          api.deliverReport('floor', `task result contains ${SECRET}`, eventId, 'task-report'),
          /notification_persistence_failed/u,
        )
      },
    })
    assert.deepEqual(discordMessages, [])
    assert.equal(
      (await createNotificationStore(dataDir).history(null, 100)).events.some((event) => {
        return event.id === eventId
      }),
      false,
    )
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('releasing a report removes its pin and redaction floor', async () => {
  const dataDir = await tempDataDir()
  const eventId = 'floor-release'
  function nowMs() {
    return Date.now()
  }

  try {
    await runBot({
      dataDir,
      nowMs,
      sendText: () => {},
      body: async (api) => {
        await api.deliverReport('floor', 'plain report', eventId, 'task-report')
        assert.equal((await createReportFloorStore(dataDir).get(eventId))?.body, 'plain report')
        await api.releaseReport(eventId)
      },
    })
    assert.equal(await createReportFloorStore(dataDir).get(eventId), undefined)
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
