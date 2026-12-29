import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { main } from '../main.ts'

function discordEnv(dataDir: string) {
  return {
    HOME: dataDir,
    ARAYA_DISCORD_BOT_TOKEN: 'synthetic-token',
    ARAYA_DISCORD_APPLICATION_ID: '12345678901234567',
    ARAYA_DISCORD_GUILD_ID: '22345678901234567',
    ARAYA_DISCORD_CHANNEL_ID: '32345678901234567',
    ARAYA_DISCORD_ALLOWED_USER_IDS: '42345678901234567',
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
    controller.abort('test complete')
    assert.equal(await task, 0)
  }
}

test('durable task report の Discord nonce は、旧版の araya-report-<8 桁> と一致する', async () => {
  const dataDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'araya-report-nonce-')))
  // 旧版の event ID は sha256(taskId:tag) の先頭 8 桁、今の event ID は同じ digest の先頭 32 桁
  const digest = '0123456789abcdef0123456789abcdef'
  const legacyNonce = `araya-report-${digest.slice(0, 8)}`
  const sent: { content: string; nonce: string }[] = []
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
  try {
    await stopAfter(
      main({
        dataDir,
        env: discordEnv(dataDir),
        stopSignal: controller.signal,
        createChatSession: async (sessionInput) => {
          deliverReport = sessionInput.deliverReport
          return {
            describe: () => {
              return { conversationId: 1 }
            },
            async submit(_content, requestId, onAccepted) {
              onAccepted?.({ requestId, submissionId: 1, conversationId: 1 })
              return 'report nonce test'
            },
            async reset() {},
            async close() {},
            async loopDecide() {
              return {
                text: 'DECISION: wait\nREASON: report nonce test',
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
          createGateway: async (_config, handlers) => {
            return {
              async connect() {
                await handlers.onReady('998877665544332211')
                ready.resolve()
              },
              async sendText(content, nonce) {
                sent.push({ content, nonce })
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
        // 2000 字を超える報告は複数 chunk になる
        await deliverReport(
          'nonce',
          `${'報告の本文\n'.repeat(700)}`,
          `araya-report-${digest}`,
          'task-report',
        )
        const reportMessages = sent.filter((message) => {
          return message.content.includes('報告の本文')
        })

        assert.equal(reportMessages.length, 3, '1900 字上限で 3 chunk に分かれる')
        assert.deepEqual(
          reportMessages.map((message) => {
            return message.nonce
          }),
          [legacyNonce, `${legacyNonce}-1`, `${legacyNonce}-2`],
          '更新をまたいでも旧版と同じ nonce（chunk suffix 付き）になる',
        )
        for (const message of reportMessages) assert.ok(message.nonce.length <= 25)
      },
    )
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
