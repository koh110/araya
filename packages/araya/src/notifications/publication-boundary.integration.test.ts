import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { createDiscordPlugin, type DiscordPluginOptions } from '../discord/transport.ts'
import type { DiscordGatewayHandlers } from '../discord/gateway.ts'
import { frontendBridgeSocketPath, type FrontendBridge } from '../frontend/bridge.ts'
import { readDiscordBotState } from '../discord/state.ts'
import { main } from '../main.ts'
import { createNotificationPersistenceError } from './delivery.ts'
import { createNotificationFallbackJournal } from './fallback-store.ts'
import { createNotificationStore } from './store.ts'

const SHORT_SECRET = 'abcdefgh'

async function tempDataDir() {
  return await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'araya-publication-')))
}

function sleepUnlessAborted(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(resolve, ms)
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
  })
}

// Discord Gateway を持たない Paseo-only の transport を prepare だけして、通知の port を返す
async function preparePaseoOnly(input: {
  dataDir: string
  nowMs?: () => number
  options?: DiscordPluginOptions
}) {
  const controller = new AbortController()
  const ctx = {
    dataDir: input.dataDir,
    env: { HOME: input.dataDir },
    log: () => {},
    nowMs:
      input.nowMs ??
      (() => {
        return Date.now()
      }),
    sleep: sleepUnlessAborted,
    stopSignal: controller.signal,
  }
  const prepared = await createDiscordPlugin(ctx, {
    paseoOnly: true,
    verifyUnit: false,
    ...input.options,
  }).prepare(ctx)
  assert.equal(prepared.ok, true)
  if (!prepared.ok) throw new Error('prepare failed')
  return {
    core: prepared.core,
    stop: () => {
      return controller.abort('test complete')
    },
  }
}

// Discord を有効にした transport を prepare だけして、通知の port を返す（Gateway へは接続しない）
async function prepareWithDiscord(input: { dataDir: string; options?: DiscordPluginOptions }) {
  const controller = new AbortController()
  const ctx = {
    dataDir: input.dataDir,
    env: {
      HOME: input.dataDir,
      ARAYA_DISCORD_BOT_TOKEN: 'synthetic-token',
      ARAYA_DISCORD_APPLICATION_ID: '12345678901234567',
      ARAYA_DISCORD_GUILD_ID: '22345678901234567',
      ARAYA_DISCORD_CHANNEL_ID: '32345678901234567',
      ARAYA_DISCORD_ALLOWED_USER_IDS: '42345678901234567',
    },
    log: () => {},
    nowMs: () => {
      return Date.now()
    },
    sleep: sleepUnlessAborted,
    stopSignal: controller.signal,
  }
  const prepared = await createDiscordPlugin(ctx, {
    verifyUnit: false,
    ...input.options,
  }).prepare(ctx)
  assert.equal(prepared.ok, true)
  if (!prepared.ok) throw new Error('prepare failed')
  return {
    core: prepared.core,
    stop: () => {
      return controller.abort('test complete')
    },
  }
}

function fakeBridge(
  dataDir: string,
  captured?: { deps?: Parameters<NonNullable<DiscordPluginOptions['frontendBridgeFactory']>>[0] },
) {
  return ((deps) => {
    if (captured !== undefined) captured.deps = deps
    return {
      socketPath: frontendBridgeSocketPath(dataDir),
      start: async () => {},
      stopAccepting() {},
      close: async () => {},
    } satisfies FrontendBridge
  }) satisfies NonNullable<DiscordPluginOptions['frontendBridgeFactory']>
}

// body の後に、bot が正常終了することを確かめる
async function exitsCleanlyAfter(task: Promise<number>, body: () => Promise<void>) {
  await body()
  assert.equal(await task, 0)
}

// body の成否にかかわらず bot を止め、正常終了を確かめる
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

// body の成否にかかわらず stop を呼び、bot の終了を待つ
async function settleAfter(task: Promise<number>, stop: () => void, body: () => Promise<void>) {
  try {
    await body()
  } finally {
    stop()
    await task
  }
}

test('loop notice: 履歴へ受け付けた通知は、sink 別の未配送が残っても成功として返す', async () => {
  const dataDir = await tempDataDir()
  let appendCalls = 0
  const { core, stop } = await preparePaseoOnly({
    dataDir,
    options: {
      // 1 回目（受付）は成功し、2 回目（Paseo sink 自身の append）は失敗する
      notificationStoreFactory: (dir, deps) => {
        const real = createNotificationStore(dir, deps)
        return {
          ...real,
          append: async (...args: Parameters<typeof real.append>) => {
            appendCalls += 1
            if (appendCalls >= 2) throw new Error('paseo sink append failed')
            return await real.append(...args)
          },
        }
      },
    },
  })

  try {
    await core.loop.publishNotice('loop の通知本文', 'loop-notice-accepted')
    assert.ok(
      (await createNotificationStore(dataDir).history(null, 100)).events.some((event) => {
        return event.id === 'loop-notice-accepted'
      }),
    )
  } finally {
    stop()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('loop notice: 履歴にも journal にも受け付けられなかった通知は失敗として返す', async () => {
  const dataDir = await tempDataDir()
  const { core, stop } = await preparePaseoOnly({
    dataDir,
    options: {
      notificationStoreFactory: (dir, deps) => {
        return {
          ...createNotificationStore(dir, deps),
          append: async () => {
            throw createNotificationPersistenceError()
          },
        }
      },
      notificationFallbackJournalFactory: (dir) => {
        return {
          ...createNotificationFallbackJournal(dir),
          replace: async () => {
            throw new Error('journal write failed')
          },
        }
      },
    },
  })

  try {
    await assert.rejects(
      core.loop.publishNotice('loop の通知本文', 'loop-notice-rejected'),
      /notification_persistence_failed/u,
    )
    assert.equal(
      (await createNotificationStore(dataDir).history(null, 100)).events.some((event) => {
        return event.id === 'loop-notice-rejected'
      }),
      false,
    )
  } finally {
    stop()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('journal を読めなくても、通知の履歴への受付は妨げない', async () => {
  const dataDir = await tempDataDir()
  await fs.mkdir(path.join(dataDir, 'notifications'), { recursive: true })
  await fs.writeFile(path.join(dataDir, 'notifications', 'fallback.json'), '{ invalid json', 'utf8')
  const { core, stop } = await preparePaseoOnly({ dataDir })

  try {
    await core.transport.deliverProgress('進捗の本文', 'progress-journal-unreadable')
    assert.ok(
      (await createNotificationStore(dataDir).history(null, 100)).events.some((event) => {
        return event.id === 'progress-journal-unreadable'
      }),
    )
    // 読めなかった journal は空の集合で上書きされない
    assert.equal(
      await fs.readFile(path.join(dataDir, 'notifications', 'fallback.json'), 'utf8'),
      '{ invalid json',
    )
  } finally {
    stop()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('fallback の未追跡配送で作る履歴行は、受付時の配送義務を現在の sink 構成で増やさない', async () => {
  const dataDir = await tempDataDir()
  // 1) Paseo-only で受け付けた通知が、履歴へ書けないまま fallback journal へ退避される
  const paseoOnly = await preparePaseoOnly({
    dataDir,
    options: {
      notificationStoreFactory: (dir, deps) => {
        return {
          ...createNotificationStore(dir, deps),
          append: async () => {
            throw createNotificationPersistenceError()
          },
        }
      },
    },
  })

  try {
    await assert.rejects(
      paseoOnly.core.transport.deliverProgress('進捗の本文', 'progress-obligation'),
    )
  } finally {
    paseoOnly.stop()
  }
  const [record] = await createNotificationFallbackJournal(dataDir).load()
  assert.deepEqual(record?.requiredSinks, ['paseo'], '受付時の義務は Paseo だけ')

  // 2) Discord を有効にして再起動し、producer が同じ通知を再送する。受付の append だけが失敗し、
  //    Paseo sink 自身の append は成功する
  let appendCalls = 0
  const restarted = await prepareWithDiscord({
    dataDir,
    options: {
      notificationStoreFactory: (dir, deps) => {
        const real = createNotificationStore(dir, deps)
        return {
          ...real,
          append: async (...args: Parameters<typeof real.append>) => {
            appendCalls += 1
            if (appendCalls === 1) throw createNotificationPersistenceError()
            return await real.append(...args)
          },
        }
      },
    },
  })

  try {
    await restarted.core.transport.deliverProgress('進捗の本文', 'progress-obligation')
    const store = createNotificationStore(dataDir)
    assert.ok(
      (await store.history(null, 100)).events.some((event) => {
        return event.id === 'progress-obligation'
      }),
      'Paseo の履歴へは受け付けられる',
    )
    assert.deepEqual(
      (await store.pendingDeliveries('discord')).filter((event) => {
        return event.id === 'progress-obligation'
      }),
      [],
      '受付時に義務のなかった Discord の未配送行を作らない',
    )
  } finally {
    restarted.stop()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('fallback journal の最初の sink 失敗にも backoff（15 秒）を置く', async () => {
  const dataDir = await tempDataDir()
  const nowMs = 1_700_000_000_000
  const { core, stop } = await preparePaseoOnly({
    dataDir,
    nowMs: () => {
      return nowMs
    },
    options: {
      notificationStoreFactory: (dir, deps) => {
        return {
          ...createNotificationStore(dir, deps),
          append: async () => {
            throw createNotificationPersistenceError()
          },
        }
      },
    },
  })

  try {
    await assert.rejects(core.transport.deliverProgress('進捗の本文', 'progress-backoff'))
    const record = (await createNotificationFallbackJournal(dataDir).load()).find((candidate) => {
      return candidate.event.id === 'progress-backoff'
    })
    assert.ok(record, '履歴へ受け付けられなかった通知は journal に残る')
    assert.equal(record.attempts, 1)
    assert.equal(record.retryAtMs, nowMs + 15_000)
  } finally {
    stop()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('Bridge の公開では、伏せ直した title と body も provider の検証上限に収める', async () => {
  const dataDir = await tempDataDir()
  const captured: {
    deps?: Parameters<NonNullable<DiscordPluginOptions['frontendBridgeFactory']>>[0]
  } = {}
  // 保存時は上限内でも、後から追加された秘密で伏せ直すと [REDACTED] の分だけ長くなる
  await createNotificationStore(dataDir).append(
    {
      id: 'big-history',
      kind: 'loop',
      createdAtMs: 1_700_000_000_000,
      title: `${SHORT_SECRET} `.repeat(110),
      body: `${SHORT_SECRET} `.repeat(7000),
    },
    ['paseo'],
  )
  const controller = new AbortController()
  const entries: Record<string, unknown>[] = []
  try {
    await stopAfter(
      main({
        dataDir,
        env: { HOME: dataDir, ARAYA_ROTATED_SECRET: SHORT_SECRET },
        stopSignal: controller.signal,
        createChatSession: async () => {
          return {
            describe: () => {
              return { conversationId: 1 }
            },
            async submit() {
              return ''
            },
            async reset() {},
            async close() {},
          }
        },
        log: (entry) => {
          return entries.push(entry)
        },
        discord: {
          paseoOnly: true,
          verifyUnit: false,
          frontendBridgeFactory: fakeBridge(dataDir, captured),
        },
      }),
      controller,
      async () => {
        for (let attempt = 0; attempt < 200 && captured.deps === undefined; attempt += 1) {
          await new Promise((resolve) => {
            return setTimeout(resolve, 10)
          })
        }
        assert.ok(captured.deps?.notificationHistory, JSON.stringify(entries))
        const event = (await captured.deps.notificationHistory(null, 100)).events.find(
          (candidate) => {
            return candidate.id === 'big-history'
          },
        )
        assert.ok(event)
        assert.ok(Buffer.byteLength(event.body, 'utf8') <= 64 * 1024)
        assert.ok(Buffer.byteLength(event.title ?? '', 'utf8') <= 1024)
        assert.ok(event.body.includes('[REDACTED]'))
        assert.ok(!event.body.includes(SHORT_SECRET))
        assert.ok(!(event.title ?? '').includes(SHORT_SECRET))
      },
    )
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('停止中の Gateway 待ちでは transport を ready にせず、loop を起動させない', async () => {
  const dataDir = await tempDataDir()
  const controller = new AbortController()
  const entries: Record<string, unknown>[] = []
  let readyResult: boolean | undefined
  const creationStarted = Promise.withResolvers<void>()
  await exitsCleanlyAfter(
    main({
      dataDir,
      env: {
        HOME: dataDir,
        ARAYA_DISCORD_BOT_TOKEN: 'synthetic-token',
        ARAYA_DISCORD_APPLICATION_ID: '12345678901234567',
        ARAYA_DISCORD_GUILD_ID: '22345678901234567',
        ARAYA_DISCORD_CHANNEL_ID: '32345678901234567',
        ARAYA_DISCORD_ALLOWED_USER_IDS: '42345678901234567',
      },
      stopSignal: controller.signal,
      createChatSession: async () => {
        return {
          describe: () => {
            return { conversationId: 1 }
          },
          async submit() {
            return ''
          },
          async reset() {},
          async close() {},
        }
      },
      log: (entry) => {
        entries.push(entry)
        if (entry.type === 'loop_state') readyResult = true
      },
      discord: {
        verifyUnit: false,
        pollMs: 10,
        fetch: async () => {
          return new Response(null, { status: 200 })
        },
        frontendBridgeFactory: fakeBridge(dataDir),
        // Gateway の生成が終わらないまま停止する
        createGateway: async () => {
          creationStarted.resolve()
          return await new Promise(() => {})
        },
      },
    }),
    async () => {
      await creationStarted.promise
      controller.abort('stop during gateway creation')
    },
  )
  await fs.rm(dataDir, { recursive: true, force: true })
  assert.equal(
    readyResult,
    undefined,
    `停止中に loop が起動した: ${JSON.stringify(
      entries.map((entry) => {
        return entry.type
      }),
    )}`,
  )
})

test('READY の後、connect の完了待ちで停止した場合は、起動完了を Discord へ投稿しない', async () => {
  const dataDir = await tempDataDir()
  const controller = new AbortController()
  const entries: Record<string, unknown>[] = []
  let restPosts = 0
  const ready = Promise.withResolvers<void>()
  try {
    await exitsCleanlyAfter(
      main({
        dataDir,
        env: {
          HOME: dataDir,
          ARAYA_DISCORD_BOT_TOKEN: 'synthetic-token',
          ARAYA_DISCORD_APPLICATION_ID: '12345678901234567',
          ARAYA_DISCORD_GUILD_ID: '22345678901234567',
          ARAYA_DISCORD_CHANNEL_ID: '32345678901234567',
          ARAYA_DISCORD_ALLOWED_USER_IDS: '42345678901234567',
        },
        stopSignal: controller.signal,
        createChatSession: async () => {
          return {
            describe: () => {
              return { conversationId: 1 }
            },
            async submit() {
              return ''
            },
            async reset() {},
            async close() {},
          }
        },
        log: (entry) => {
          return entries.push(entry)
        },
        discord: {
          verifyUnit: false,
          pollMs: 10,
          // 起動完了の投稿は REST で送る。ここへ届いた回数を数える
          fetch: async () => {
            restPosts += 1
            return new Response(null, { status: 200 })
          },
          frontendBridgeFactory: fakeBridge(dataDir),
          createGateway: async (_config, handlers) => {
            return {
              async connect() {
                await handlers.onReady('998877665544332211')
                ready.resolve()
                // READY の後も connect は完了しない
                await new Promise(() => {})
              },
              async sendText() {},
              async registerCommands() {
                return 0
              },
              async close() {},
            }
          },
        },
      }),
      async () => {
        await Promise.race([
          ready.promise,
          new Promise<never>((_resolve, reject) => {
            return setTimeout(() => {
              return reject(new Error(`Discord did not become ready: ${JSON.stringify(entries)}`))
            }, 5_000)
          }),
        ])
        controller.abort('stop after READY while connect is pending')
      },
    )
    assert.equal(restPosts, 0, '停止の要求後は起動完了を投稿しない')
    assert.equal(
      entries.some((entry) => {
        return entry.type === 'discord_restart_notice'
      }),
      false,
    )
  } finally {
    controller.abort('test complete')
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('Discord live message arriving after shutdown starts remains unfinished for the next run', async () => {
  const dataDir = await tempDataDir()
  const controller = new AbortController()
  const entries: Record<string, unknown>[] = []
  const messageId = '523456789012345678'
  let handlers: DiscordGatewayHandlers | undefined
  let submits = 0
  const ready = Promise.withResolvers<void>()
  const retryStarted = Promise.withResolvers<void>()
  const retryGate = Promise.withResolvers<void>()
  try {
    await settleAfter(
      main({
        dataDir,
        env: {
          HOME: dataDir,
          ARAYA_DISCORD_BOT_TOKEN: 'synthetic-token',
          ARAYA_DISCORD_APPLICATION_ID: '12345678901234567',
          ARAYA_DISCORD_GUILD_ID: '22345678901234567',
          ARAYA_DISCORD_CHANNEL_ID: '32345678901234567',
          ARAYA_DISCORD_ALLOWED_USER_IDS: '42345678901234567',
        },
        stopSignal: controller.signal,
        createChatSession: async () => {
          return {
            describe: () => {
              return { conversationId: 1 }
            },
            async submit() {
              submits += 1
              return 'unexpected response'
            },
            async reset() {},
            async close() {},
          }
        },
        log: (entry) => {
          return entries.push(entry)
        },
        discord: {
          verifyUnit: false,
          pollMs: 10,
          shutdownWaits: {
            notificationRetryMs: 2_000,
            loopMs: 20,
            drainMs: 20,
            drainNoticeMs: 20,
            gatewayMs: 20,
            sessionMs: 20,
          },
          notificationStoreFactory: (storeDataDir, options) => {
            return {
              ...createNotificationStore(storeDataDir, options),
              async pendingDeliveries() {
                retryStarted.resolve()
                await retryGate.promise
                return []
              },
            }
          },
          fetch: async () => {
            return new Response(null, { status: 200 })
          },
          createGateway: async (_config, gatewayHandlers) => {
            handlers = gatewayHandlers
            return {
              async connect() {
                await gatewayHandlers.onReady('998877665544332211')
                ready.resolve()
              },
              async sendText() {},
              async registerCommands() {
                return 0
              },
              async close() {},
            }
          },
        },
      }),
      () => {
        retryGate.resolve()
        controller.abort('test cleanup')
      },
      async () => {
        await Promise.race([
          ready.promise,
          new Promise<never>((_resolve, reject) => {
            return setTimeout(() => {
              return reject(new Error(`Discord did not become ready: ${JSON.stringify(entries)}`))
            }, 5_000)
          }),
        ])
        await retryStarted.promise
        controller.abort('test shutdown')
        await new Promise((resolve) => {
          return setTimeout(resolve, 25)
        })
        const activeHandlers = handlers
        assert.ok(activeHandlers)
        await activeHandlers.onMessage(
          {
            messageId,
            guildId: '22345678901234567',
            channelId: '32345678901234567',
            userId: '42345678901234567',
            isBot: false,
            isWebhook: false,
            isSystem: false,
            mentionsBot: true,
            content: '<@998877665544332211> hello',
          },
          async () => {},
        )

        assert.equal(submits, 0, 'shutdown must not start a new conversation turn')
        assert.ok(
          entries.some((entry) => {
            return entry.type === 'chat_ignored' && entry.reason === 'shutting_down'
          }),
          `shutdown rejection was not logged: ${JSON.stringify(
            entries.map((entry) => {
              return entry.type
            }),
          )}`,
        )
        assert.ok(
          readDiscordBotState(dataDir)?.unfinishedMessageIds?.includes(messageId),
          'the message must remain eligible for restart backfill',
        )
      },
    )
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
