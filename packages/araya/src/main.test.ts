// main（process の composition root）の test。
// 組み立ての所有権（prepare 失敗なら app host を作らずに exitCode、成功なら
// runtime の戻り値をそのまま終了 code にする）を main 経由で確認する。
// 正常系の gateway・chat・shutdown の Details は discord-bot.test.ts（main 経由）が所有する

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { main } from '../src/main.ts'

const BOT_TOKEN = 'synthetic-token'
const APPLICATION_ID = '12345678901234567'
const GUILD_ID = '22345678901234567'
const CHANNEL_ID = '32345678901234567'
const USER_ID = '42345678901234567'

const VALID_ENV = {
  ARAYA_DISCORD_BOT_TOKEN: BOT_TOKEN,
  ARAYA_DISCORD_APPLICATION_ID: APPLICATION_ID,
  ARAYA_DISCORD_GUILD_ID: GUILD_ID,
  ARAYA_DISCORD_CHANNEL_ID: CHANNEL_ID,
  ARAYA_DISCORD_ALLOWED_USER_IDS: USER_ID,
}

async function createInertChatSession(closeCount: { value: number }) {
  return {
    async submit() {
      return ''
    },
    describe: () => {
      return { conversationId: 1 }
    },
    async reset() {},
    async close() {
      closeCount.value += 1
    },
  }
}

async function makeDataDir() {
  return await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'araya-main-test-')))
}

test('main: Discord が未設定なら app host を作らずに終了 code 1 を返す', async () => {
  const dataDir = await makeDataDir()
  const controller = new AbortController()
  const entries: Record<string, unknown>[] = []
  let sessionCreated = false

  try {
    const exitCode = await main({
      dataDir,
      env: {},
      stopSignal: controller.signal,
      discord: { verifyUnit: false },
      log: (entry) => {
        entries.push(entry)
      },
      createChatSession: async () => {
        sessionCreated = true

        return await createInertChatSession({ value: 0 })
      },
    })

    assert.equal(exitCode, 1)
    assert.deepEqual(
      entries.map((entry) => {
        return entry.type
      }),
      ['discord_disabled'],
    )
    assert.equal(
      sessionCreated,
      false,
      'prepare が fail したのに session が作られた（組み立てスキップの破綻）',
    )
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('main: config が壊れていれば session を作らずに終了 code 1 を返す', async () => {
  const dataDir = await makeDataDir()
  const controller = new AbortController()
  const entries: Record<string, unknown>[] = []
  let sessionCreated = false

  try {
    const exitCode = await main({
      dataDir,
      // token だけが在って残り absent → validate が reject する
      env: { ARAYA_DISCORD_BOT_TOKEN: BOT_TOKEN },
      stopSignal: controller.signal,
      discord: { verifyUnit: false },
      log: (entry) => {
        entries.push(entry)
      },
      createChatSession: async () => {
        sessionCreated = true

        return await createInertChatSession({ value: 0 })
      },
    })

    assert.equal(exitCode, 1)
    assert.deepEqual(
      entries.map((entry) => {
        return entry.type
      }),
      ['discord_config_failed'],
    )
    assert.equal(
      sessionCreated,
      false,
      'prepare が fail したのに session が作られた（組み立てスキップの破綻）',
    )
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('main: gateway 生成に失敗すれば session を閉じて runtime の終了 code 1 を返す', async () => {
  const dataDir = await makeDataDir()
  const controller = new AbortController()
  const entries: Record<string, unknown>[] = []
  const closeCount = { value: 0 }

  try {
    const exitCode = await main({
      dataDir,
      env: VALID_ENV,
      stopSignal: controller.signal,
      discord: {
        verifyUnit: false,
        fetch: async () => {
          return { ok: true } as const
        },
        createGateway: async () => {
          throw new Error('synthetic gateway failure')
        },
      },
      log: (entry) => {
        entries.push(entry)
      },
      createChatSession: async () => {
        return await createInertChatSession(closeCount)
      },
    })

    assert.equal(exitCode, 1)
    assert.ok(
      entries.some((entry) => {
        return entry.type === 'discord_chat_ready'
      }),
      'session が ready なのに discord_chat_ready が無いため assembly の start 結果が runtime に渡っていない',
    )
    assert.ok(
      entries.some((entry) => {
        return entry.type === 'discord_gateway_failed'
      }),
    )
    assert.equal(closeCount.value, 1, 'gateway 失敗後に session が閉じられていない')
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
