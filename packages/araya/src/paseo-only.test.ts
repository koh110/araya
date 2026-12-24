import { runControlCommand } from './cli/control-commands.ts'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createConnection } from 'node:net'
import { test } from 'vite-plus/test'

import { createFrontendBridge, frontendBridgeSocketPath } from './frontend/bridge.ts'
import { main } from './main.ts'
import { createDiscordPlugin } from './discord/transport.ts'
import {
  createNotificationFallbackJournal,
  type NotificationFallbackRecord,
} from './notifications/fallback-store.ts'
import { createNotificationStore } from './notifications/store.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function requestBridge(socketPath: string, request: Record<string, unknown>) {
  return await new Promise<Record<string, unknown>>((resolve, reject) => {
    const socket = createConnection(socketPath)
    let response = ''
    socket.setTimeout(5_000, () => {
      socket.destroy(new Error('bridge request timed out'))
    })
    socket.on('connect', () => {
      return socket.write(`${JSON.stringify(request)}\n`)
    })
    socket.on('data', (chunk) => {
      response += chunk.toString('utf8')
      const newline = response.indexOf('\n')
      if (newline < 0) return
      socket.end()
      const parsed: unknown = JSON.parse(response.slice(0, newline))
      if (!isRecord(parsed)) {
        reject(new Error('bridge response must be a record'))
        return
      }
      resolve(parsed)
    })
    socket.on('error', reject)
  })
}

test('Paseo-only mode runs the main conversation without Discord configuration', async () => {
  const dataDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'araya-paseo-only-')))
  const controller = new AbortController()
  const entries: Record<string, unknown>[] = []
  const submitted: string[] = []
  let gatewayCreated = false
  let mainTask: Promise<number> | undefined
  let notifyBridgeCloseStarted = () => {}
  let releaseBridgeClose = () => {}
  const bridgeCloseStarted = new Promise<void>((resolve) => {
    notifyBridgeCloseStarted = resolve
  })
  const bridgeCloseGate = new Promise<void>((resolve) => {
    releaseBridgeClose = resolve
  })

  try {
    mainTask = main({
      dataDir,
      env: {},
      stopSignal: controller.signal,
      discord: {
        paseoOnly: true,
        verifyUnit: false,
        // 起動通知の REST は外部の Discord へ送らない
        fetch: async () => {
          return new Response(null, { status: 200 })
        },
        frontendBridgeFactory: (dependencies) => {
          const bridge = createFrontendBridge(dependencies)
          return {
            ...bridge,
            async close() {
              notifyBridgeCloseStarted()
              await bridgeCloseGate
              await bridge.close()
            },
          }
        },
        createGateway: async () => {
          gatewayCreated = true
          throw new Error('Paseo-only mode must not create a Discord gateway')
        },
      },
      log: (entry) => {
        return entries.push(entry)
      },
      createChatSession: async () => {
        return {
          async submit(content, requestId, onAccepted) {
            submitted.push(content)
            onAccepted?.({ requestId, submissionId: 1, conversationId: 1 })
            return 'Paseo response'
          },
          describe: () => {
            return { conversationId: 1 }
          },
          async reset() {},
          async close() {},
        }
      },
    })

    const socketPath = frontendBridgeSocketPath(dataDir)
    let status: Record<string, unknown> | undefined
    const deadline = Date.now() + 5_000
    while (status === undefined && Date.now() < deadline) {
      try {
        const response = await requestBridge(socketPath, {
          version: 1,
          id: 'paseo-only-status',
          op: 'bridge.status',
        })
        if (response.ok === true) status = response
      } catch {
        await new Promise((resolve) => {
          return setTimeout(resolve, 20)
        })
      }
    }

    assert.equal(status?.ok, true, 'Paseo-only mode did not start the Bridge')
    const response = await requestBridge(socketPath, {
      version: 1,
      id: 'paseo-only-submit',
      op: 'conversation.submit',
      requestId: 'paseo-request-1',
      content: 'continue the main conversation',
    })
    assert.equal(response.ok, true)

    // CLI の control も Discord なしで受け付ける
    const outputs: string[] = []
    await runControlCommand(['reset'], {
      dataDir,
      env: {},
      stdout: (text) => {
        outputs.push(text)
      },
      nowMs: () => {
        return Date.now()
      },
      waitMs: 5_000,
      pollMs: 20,
    })
    assert.notEqual(outputs.join(''), '')
    assert.equal(gatewayCreated, false)
    assert.deepEqual(submitted, ['Paseo user said:\ncontinue the main conversation'])
    assert.ok(
      entries.some((entry) => {
        return entry.type === 'paseo_only_ready'
      }),
    )

    const run = mainTask
    assert.ok(run)
    controller.abort('test shutdown')
    await bridgeCloseStarted
    const settledBeforeBridgeClose = await Promise.race([
      run.then(
        () => {
          return true
        },
        () => {
          return true
        },
      ),
      new Promise<boolean>((resolve) => {
        return setTimeout(() => {
          return resolve(false)
        }, 25)
      }),
    ])
    assert.equal(settledBeforeBridgeClose, false)
  } finally {
    controller.abort('test complete')
    releaseBridgeClose()
    await mainTask
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('Paseo Bridge remains available when Discord configuration or state is invalid', async () => {
  const cases = [
    {
      name: 'config',
      env: {
        ARAYA_DISCORD_BOT_TOKEN: 'synthetic-token',
        ARAYA_DISCORD_APPLICATION_ID: 'invalid-id',
        ARAYA_DISCORD_GUILD_ID: '22345678901234567',
        ARAYA_DISCORD_CHANNEL_ID: '32345678901234567',
        ARAYA_DISCORD_ALLOWED_USER_IDS: '42345678901234567',
        ARAYA_FRONTEND_BRIDGE_ENABLED: '1',
      },
      corruptState: false,
    },
    {
      name: 'state',
      env: {
        ARAYA_DISCORD_BOT_TOKEN: 'synthetic-token',
        ARAYA_DISCORD_APPLICATION_ID: '12345678901234567',
        ARAYA_DISCORD_GUILD_ID: '22345678901234567',
        ARAYA_DISCORD_CHANNEL_ID: '32345678901234567',
        ARAYA_DISCORD_ALLOWED_USER_IDS: '42345678901234567',
        ARAYA_FRONTEND_BRIDGE_ENABLED: '1',
      },
      corruptState: true,
    },
  ]

  for (const testCase of cases) {
    const dataDir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), `araya-paseo-discord-${testCase.name}-`)),
    )
    const controller = new AbortController()
    const entries: Record<string, unknown>[] = []
    let gatewayCreated = false
    let mainTask: Promise<number> | undefined

    try {
      if (testCase.corruptState) {
        const stateDir = path.join(dataDir, 'discord')
        await fs.mkdir(stateDir, { recursive: true })
        await fs.writeFile(path.join(stateDir, 'state.json'), '{invalid json', 'utf8')
      }

      mainTask = main({
        dataDir,
        env: { ...testCase.env, HOME: dataDir },
        stopSignal: controller.signal,
        discord: {
          verifyUnit: false,
          // 起動通知の REST は外部の Discord へ送らない
          fetch: async () => {
            return new Response(null, { status: 200 })
          },
          pollMs: 10,
          createGateway: async () => {
            gatewayCreated = true
            throw new Error('Discord gateway must be disabled after prepare failure')
          },
        },
        log: (entry) => {
          return entries.push(entry)
        },
        createChatSession: async () => {
          return {
            async submit(_content, requestId, onAccepted) {
              onAccepted?.({ requestId, submissionId: 1, conversationId: 1 })
              return 'main response'
            },
            describe: () => {
              return { conversationId: 1 }
            },
            async reset() {},
            async close() {},
          }
        },
      })

      const socketPath = frontendBridgeSocketPath(dataDir)
      let status: Record<string, unknown> | undefined
      const deadline = Date.now() + 2_000
      while (status === undefined && Date.now() < deadline) {
        try {
          const response = await requestBridge(socketPath, {
            version: 1,
            id: `fallback-${testCase.name}-status`,
            op: 'bridge.status',
          })
          if (response.ok === true) status = response
        } catch {
          await new Promise((resolve) => {
            return setTimeout(resolve, 10)
          })
        }
      }

      assert.equal(status?.ok, true, `Bridge was unavailable for invalid Discord ${testCase.name}`)
      assert.equal(gatewayCreated, false, 'invalid Discord transport must not create a gateway')
      assert.ok(
        entries.some((entry) => {
          return entry.type === `discord_${testCase.name}_failed`
        }),
      )

      controller.abort('test shutdown')
      assert.equal(await mainTask, 0)
      mainTask = undefined
    } finally {
      controller.abort('test cleanup')
      await mainTask
      await fs.rm(dataDir, { recursive: true, force: true })
    }
  }
})

test('Discord state failure registers only the Paseo notification sink', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-paseo-sink-state-')),
  )
  const stateDir = path.join(dataDir, 'discord')
  const controller = new AbortController()
  const env = {
    HOME: dataDir,
    ARAYA_DISCORD_BOT_TOKEN: 'synthetic-token',
    ARAYA_DISCORD_APPLICATION_ID: '12345678901234567',
    ARAYA_DISCORD_GUILD_ID: '22345678901234567',
    ARAYA_DISCORD_CHANNEL_ID: '32345678901234567',
    ARAYA_DISCORD_ALLOWED_USER_IDS: '42345678901234567',
    ARAYA_FRONTEND_BRIDGE_ENABLED: '1',
  }

  try {
    await fs.mkdir(stateDir, { recursive: true })
    await fs.writeFile(path.join(stateDir, 'state.json'), '{invalid json', 'utf8')
    const plugin = createDiscordPlugin(
      {
        dataDir,
        env,
        log: () => {},
        nowMs: () => {
          return 1_700_000_000_000
        },
        sleep: async (ms, signal) => {
          if (signal.aborted) return
          await new Promise((resolve) => {
            return setTimeout(resolve, ms)
          })
        },
        stopSignal: controller.signal,
      },
      { verifyUnit: false },
    )
    const prepared = await plugin.prepare({
      dataDir,
      env,
      log: () => {},
      nowMs: () => {
        return 1_700_000_000_000
      },
      sleep: async (ms, signal) => {
        if (signal.aborted) return
        await new Promise((resolve) => {
          return setTimeout(resolve, ms)
        })
      },
      stopSignal: controller.signal,
    })

    assert.equal(prepared.ok, true)
    if (!prepared.ok) return
    await prepared.core.transport
      .deliverReport('state-degraded', 'Paseo-only report', 'state-degraded-report', 'task-report')
      .catch(() => {})

    const stored = JSON.parse(
      await fs.readFile(path.join(dataDir, 'notifications', 'history.json'), 'utf8'),
    )
    assert.deepEqual(Object.keys(stored.events[0].deliveries), ['paseo'])
    assert.equal(
      (await createNotificationStore(dataDir).deliveryState('state-degraded-report', 'paseo'))
        ?.status,
      'queued',
    )
  } finally {
    controller.abort('test complete')
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('a stalled Bridge start times out without blocking Discord startup', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-bridge-start-timeout-')),
  )
  const controller = new AbortController()
  const entries: Record<string, unknown>[] = []
  let notifyBridgeStart = () => {}
  const bridgeStartStarted = new Promise<void>((resolve) => {
    notifyBridgeStart = resolve
  })
  let notifyGatewayReady = () => {}
  const gatewayReady = new Promise<void>((resolve) => {
    notifyGatewayReady = resolve
  })
  let gatewayCreations = 0
  let bridgeCloses = 0
  let mainTask: Promise<number> | undefined

  try {
    mainTask = main({
      dataDir,
      env: {
        HOME: dataDir,
        ARAYA_DISCORD_BOT_TOKEN: 'synthetic-token',
        ARAYA_DISCORD_APPLICATION_ID: '12345678901234567',
        ARAYA_DISCORD_GUILD_ID: '22345678901234567',
        ARAYA_DISCORD_CHANNEL_ID: '32345678901234567',
        ARAYA_DISCORD_ALLOWED_USER_IDS: '42345678901234567',
        ARAYA_FRONTEND_BRIDGE_ENABLED: '1',
      },
      stopSignal: controller.signal,
      discord: {
        verifyUnit: false,
        // 起動通知の REST は外部の Discord へ送らない
        fetch: async () => {
          return new Response(null, { status: 200 })
        },
        pollMs: 10,
        frontendBridgeStartTimeoutMs: 40,
        frontendBridgeFactory: () => {
          return {
            socketPath: frontendBridgeSocketPath(dataDir),
            start: async (signal) => {
              notifyBridgeStart()
              await new Promise<void>((_resolve, reject) => {
                if (signal?.aborted) {
                  reject(signal.reason)
                  return
                }
                signal?.addEventListener(
                  'abort',
                  () => {
                    return reject(signal.reason)
                  },
                  { once: true },
                )
              })
            },
            stopAccepting() {},
            close: async () => {
              bridgeCloses += 1
            },
          }
        },
        createGateway: async (_config, handlers) => {
          gatewayCreations += 1
          return {
            async connect() {
              await handlers.onReady('998877665544332211')
              notifyGatewayReady()
            },
            async sendText() {},
            async registerCommands() {
              return 0
            },
            async close() {},
          }
        },
      },
      log: (entry) => {
        return entries.push(entry)
      },
      createChatSession: async () => {
        return {
          async submit(_content, requestId, onAccepted) {
            onAccepted?.({ requestId, submissionId: 1, conversationId: 1 })
            return 'main response'
          },
          describe: () => {
            return { conversationId: 1 }
          },
          async reset() {},
          async close() {},
        }
      },
    })

    await bridgeStartStarted
    const started = await Promise.race([
      gatewayReady.then(() => {
        return true
      }),
      new Promise<boolean>((resolve) => {
        return setTimeout(() => {
          return resolve(false)
        }, 1_000)
      }),
    ])
    assert.equal(started, true, 'Discord gateway startup was blocked by Bridge.start()')
    assert.equal(gatewayCreations, 1)
    assert.ok(
      entries.some((entry) => {
        return (
          entry.type === 'frontend_bridge_start_failed' &&
          entry.code === 'FRONTEND_BRIDGE_START_TIMEOUT'
        )
      }),
    )

    controller.abort('test shutdown')
    assert.equal(await mainTask, 0)
    mainTask = undefined
    assert.equal(bridgeCloses, 1, 'the abandoned Bridge startup must be closed')
  } finally {
    controller.abort('test cleanup')
    await Promise.race([
      mainTask,
      new Promise((resolve) => {
        return setTimeout(resolve, 100)
      }),
    ])
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('stopping during a stalled Paseo-only Bridge start exits cleanly', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-paseo-bridge-start-stop-')),
  )
  const controller = new AbortController()
  let notifyBridgeStart = () => {}
  const bridgeStartStarted = new Promise<void>((resolve) => {
    notifyBridgeStart = resolve
  })
  let bridgeCloses = 0
  let mainTask: Promise<number> | undefined

  try {
    mainTask = main({
      dataDir,
      env: { HOME: dataDir },
      stopSignal: controller.signal,
      discord: {
        paseoOnly: true,
        verifyUnit: false,
        // 起動通知の REST は外部の Discord へ送らない
        fetch: async () => {
          return new Response(null, { status: 200 })
        },
        frontendBridgeStartTimeoutMs: 5_000,
        frontendBridgeFactory: () => {
          return {
            socketPath: frontendBridgeSocketPath(dataDir),
            start: async (signal) => {
              notifyBridgeStart()
              await new Promise<void>((_resolve, reject) => {
                if (signal?.aborted) {
                  reject(signal.reason)
                  return
                }
                signal?.addEventListener(
                  'abort',
                  () => {
                    return reject(signal.reason)
                  },
                  { once: true },
                )
              })
            },
            stopAccepting() {},
            close: async () => {
              bridgeCloses += 1
            },
          }
        },
      },
      createChatSession: async () => {
        return {
          async submit(_content, requestId, onAccepted) {
            onAccepted?.({ requestId, submissionId: 1, conversationId: 1 })
            return 'main response'
          },
          describe: () => {
            return { conversationId: 1 }
          },
          async reset() {},
          async close() {},
        }
      },
    })

    await bridgeStartStarted
    controller.abort('test shutdown')
    const settled = await Promise.race([
      mainTask.then((exitCode) => {
        return exitCode
      }),
      new Promise<number>((resolve) => {
        return setTimeout(() => {
          return resolve(-1)
        }, 500)
      }),
    ])
    assert.equal(settled, 0, 'shutdown was blocked by the in-flight Bridge startup')
    mainTask = undefined
    assert.equal(bridgeCloses, 1)
  } finally {
    controller.abort('test cleanup')
    await Promise.race([
      mainTask,
      new Promise((resolve) => {
        return setTimeout(resolve, 100)
      }),
    ])
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('Discord gateway failure before READY keeps Bridge submissions on the existing main conversation', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-discord-degraded-')),
  )
  const controller = new AbortController()
  const entries: Record<string, unknown>[] = []
  const submitted: string[] = []
  let mainTask: Promise<number> | undefined

  try {
    mainTask = main({
      dataDir,
      env: {
        ARAYA_DISCORD_BOT_TOKEN: 'synthetic-token',
        ARAYA_DISCORD_APPLICATION_ID: '12345678901234567',
        ARAYA_DISCORD_GUILD_ID: '22345678901234567',
        ARAYA_DISCORD_CHANNEL_ID: '32345678901234567',
        ARAYA_DISCORD_ALLOWED_USER_IDS: '42345678901234567',
        ARAYA_FRONTEND_BRIDGE_ENABLED: '1',
      },
      stopSignal: controller.signal,
      discord: {
        verifyUnit: false,
        // 起動通知の REST は外部の Discord へ送らない
        fetch: async () => {
          return new Response(null, { status: 200 })
        },
        pollMs: 10,
        createGateway: async () => {
          return {
            async connect() {
              throw new Error('synthetic Discord connect failure')
            },
            async sendText() {},
            async registerCommands() {
              return 0
            },
            async close() {},
          }
        },
      },
      log: (entry) => {
        return entries.push(entry)
      },
      createChatSession: async () => {
        return {
          async submit(content, requestId, onAccepted) {
            submitted.push(content)
            onAccepted?.({ requestId, submissionId: 1, conversationId: 1 })
            return 'main response'
          },
          describe: () => {
            return { conversationId: 1 }
          },
          async reset() {},
          async close() {},
        }
      },
    })

    const socketPath = frontendBridgeSocketPath(dataDir)
    let status: Record<string, unknown> | undefined
    const deadline = Date.now() + 5_000
    while (status === undefined && Date.now() < deadline) {
      try {
        const response = await requestBridge(socketPath, {
          version: 1,
          id: 'degraded-status',
          op: 'bridge.status',
        })
        if (response.ok === true) status = response
      } catch {
        await new Promise((resolve) => {
          return setTimeout(resolve, 20)
        })
      }
    }

    assert.equal(status?.ok, true, 'Bridge was not available after Discord failed before READY')
    const response = await requestBridge(socketPath, {
      version: 1,
      id: 'degraded-submit',
      op: 'conversation.submit',
      requestId: 'degraded-request-1',
      content: 'continue the same main conversation',
    })

    assert.equal(response.ok, true)
    assert.deepEqual(submitted, ['Paseo user said:\ncontinue the same main conversation'])
    assert.ok(
      entries.some((entry) => {
        return entry.type === 'discord_degraded' && entry.reason === 'gateway_connect'
      }),
    )
  } finally {
    controller.abort('test shutdown')
    await mainTask
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('Discord retries a transient gateway connect failure without restarting the process', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-discord-reconnect-')),
  )
  const controller = new AbortController()
  const entries: Record<string, unknown>[] = []
  let gatewayCreations = 0
  let mainTask: Promise<number> | undefined

  try {
    mainTask = main({
      dataDir,
      env: {
        ARAYA_DISCORD_BOT_TOKEN: 'synthetic-token',
        ARAYA_DISCORD_APPLICATION_ID: '12345678901234567',
        ARAYA_DISCORD_GUILD_ID: '22345678901234567',
        ARAYA_DISCORD_CHANNEL_ID: '32345678901234567',
        ARAYA_DISCORD_ALLOWED_USER_IDS: '42345678901234567',
        ARAYA_FRONTEND_BRIDGE_ENABLED: '1',
      },
      stopSignal: controller.signal,
      discord: {
        verifyUnit: false,
        pollMs: 20,
        fetch: async () => {
          return new Response(null, { status: 204 })
        },
        createGateway: async (_config, handlers) => {
          gatewayCreations += 1
          return {
            async connect() {
              if (gatewayCreations === 1) {
                throw new Error('synthetic temporary connect failure')
              }
              await handlers.onReady('998877665544332211')
            },
            async sendText() {},
            async registerCommands() {
              return 0
            },
            async close() {},
          }
        },
      },
      log: (entry) => {
        return entries.push(entry)
      },
      createChatSession: async () => {
        return {
          async submit(_content, requestId, onAccepted) {
            onAccepted?.({ requestId, submissionId: 1, conversationId: 1 })
            return 'main response'
          },
          describe: () => {
            return { conversationId: 1 }
          },
          async reset() {},
          async close() {},
        }
      },
    })

    const readyDeadline = Date.now() + 5_000
    while (
      !entries.some((entry) => {
        return entry.type === 'discord_ready'
      }) &&
      Date.now() < readyDeadline
    ) {
      await new Promise((resolve) => {
        return setTimeout(resolve, 10)
      })
    }
    assert.ok(
      entries.some((entry) => {
        return entry.type === 'discord_ready'
      }),
    )
    assert.equal(gatewayCreations, 2)
    assert.ok(
      entries.some((entry) => {
        return entry.type === 'discord_degraded'
      }),
    )
  } finally {
    controller.abort('test shutdown')
    await mainTask
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('non-settling Discord gateway startup keeps the Bridge available and shutdown responsive', async () => {
  for (const stuckStage of ['create', 'connect'] as const) {
    const dataDir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), `araya-discord-stuck-${stuckStage}-`)),
    )
    const controller = new AbortController()
    const entries: Record<string, unknown>[] = []
    let mainTask: Promise<number> | undefined

    try {
      mainTask = main({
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
        stopSignal: controller.signal,
        discord: {
          verifyUnit: false,
          // 起動通知の REST は外部の Discord へ送らない
          fetch: async () => {
            return new Response(null, { status: 200 })
          },
          pollMs: 10,
          shutdownWaits: {
            gatewayMs: 30,
            notificationRetryMs: 30,
            loopMs: 30,
            drainMs: 30,
            drainNoticeMs: 30,
            sessionMs: 30,
          },
          createGateway: async () => {
            if (stuckStage === 'create') return await new Promise(() => {})
            return {
              async connect() {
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
        log: (entry) => {
          return entries.push(entry)
        },
        createChatSession: async () => {
          return {
            async submit(_content, requestId, onAccepted) {
              onAccepted?.({ requestId, submissionId: 1, conversationId: 1 })
              return 'main response'
            },
            describe: () => {
              return { conversationId: 1 }
            },
            async reset() {},
            async close() {},
          }
        },
      })

      const socketPath = frontendBridgeSocketPath(dataDir)
      let status: Record<string, unknown> | undefined
      const deadline = Date.now() + 2_000
      while (status === undefined && Date.now() < deadline) {
        try {
          const response = await requestBridge(socketPath, {
            version: 1,
            id: `stuck-${stuckStage}-status`,
            op: 'bridge.status',
          })
          if (response.ok === true) status = response
        } catch {
          await new Promise((resolve) => {
            return setTimeout(resolve, 10)
          })
        }
      }

      assert.equal(status?.ok, true, `Bridge was blocked by a stuck Discord ${stuckStage}`)
      const degradedDeadline = Date.now() + 1_000
      while (
        !entries.some((entry) => {
          return entry.type === 'discord_degraded'
        }) &&
        Date.now() < degradedDeadline
      ) {
        await new Promise((resolve) => {
          return setTimeout(resolve, 5)
        })
      }
      assert.ok(
        entries.some((entry) => {
          return entry.type === 'discord_degraded'
        }),
      )

      controller.abort('test shutdown')
      const settled = await Promise.race([
        mainTask.then(() => {
          return true
        }),
        new Promise<boolean>((resolve) => {
          return setTimeout(() => {
            return resolve(false)
          }, 500)
        }),
      ])
      assert.equal(settled, true, `shutdown was blocked by a stuck Discord ${stuckStage}`)
      mainTask = undefined
    } finally {
      controller.abort('test cleanup')
      await Promise.race([
        mainTask,
        new Promise((resolve) => {
          return setTimeout(resolve, 100)
        }),
      ])
      await fs.rm(dataDir, { recursive: true, force: true })
    }
  }
})

test('stopping during a non-settling Discord gateway creation without a Bridge exits cleanly', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-discord-create-stop-')),
  )
  const controller = new AbortController()
  const entries: Record<string, unknown>[] = []
  let gatewayCreationStarted = () => {}
  const creationStarted = new Promise<void>((resolve) => {
    gatewayCreationStarted = resolve
  })
  let mainTask: Promise<number> | undefined

  try {
    mainTask = main({
      dataDir,
      env: {
        ARAYA_DISCORD_BOT_TOKEN: 'synthetic-token',
        ARAYA_DISCORD_APPLICATION_ID: '12345678901234567',
        ARAYA_DISCORD_GUILD_ID: '22345678901234567',
        ARAYA_DISCORD_CHANNEL_ID: '32345678901234567',
        ARAYA_DISCORD_ALLOWED_USER_IDS: '42345678901234567',
      },
      stopSignal: controller.signal,
      discord: {
        verifyUnit: false,
        // 起動通知の REST は外部の Discord へ送らない
        fetch: async () => {
          return new Response(null, { status: 200 })
        },
        createGateway: async () => {
          gatewayCreationStarted()
          return await new Promise(() => {})
        },
      },
      log: (entry) => {
        return entries.push(entry)
      },
      createChatSession: async () => {
        return {
          async submit(_content, requestId, onAccepted) {
            onAccepted?.({ requestId, submissionId: 1, conversationId: 1 })
            return 'main response'
          },
          describe: () => {
            return { conversationId: 1 }
          },
          async reset() {},
          async close() {},
        }
      },
    })

    await Promise.race([
      creationStarted,
      new Promise<never>((_resolve, reject) => {
        return setTimeout(() => {
          return reject(new Error('gateway creation did not start'))
        }, 5_000)
      }),
    ])
    controller.abort('test shutdown')
    assert.equal(await mainTask, 0)
    assert.equal(
      entries.some((entry) => {
        return entry.type === 'discord_gateway_failed'
      }),
      false,
    )
    assert.equal(
      entries.some((entry) => {
        return entry.type === 'discord_degraded'
      }),
      false,
    )
    mainTask = undefined
  } finally {
    controller.abort('test cleanup')
    await Promise.race([
      mainTask,
      new Promise((resolve) => {
        return setTimeout(resolve, 100)
      }),
    ])
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('Paseo-only shutdown bounds the wait for a stuck notification retry worker', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-paseo-retry-shutdown-')),
  )
  const controller = new AbortController()
  const entries: Record<string, unknown>[] = []
  let mainTask: Promise<number> | undefined
  let notifyRetrySleepStarted = () => {}
  const retrySleepStarted = new Promise<void>((resolve) => {
    notifyRetrySleepStarted = resolve
  })
  const stuckRetrySleep = new Promise<void>(() => {})

  try {
    mainTask = main({
      dataDir,
      env: {},
      stopSignal: controller.signal,
      sleep: async (ms, signal) => {
        if (ms === 1_000) {
          notifyRetrySleepStarted()
          await stuckRetrySleep
          return
        }
        if (signal.aborted) throw new Error('sleep_aborted')
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, ms)
          signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer)
              reject(new Error('sleep_aborted'))
            },
            { once: true },
          )
        })
      },
      discord: {
        paseoOnly: true,
        verifyUnit: false,
        // 起動通知の REST は外部の Discord へ送らない
        fetch: async () => {
          return new Response(null, { status: 200 })
        },
        pollMs: 10,
        shutdownWaits: {
          loopMs: 20,
          notificationRetryMs: 40,
          drainMs: 30,
          drainNoticeMs: 20,
          gatewayMs: 20,
          sessionMs: 20,
        },
      },
      log: (entry) => {
        return entries.push(entry)
      },
      createChatSession: async () => {
        return {
          async submit(_content, requestId, onAccepted) {
            onAccepted?.({ requestId, submissionId: 1, conversationId: 1 })
            return 'main response'
          },
          describe: () => {
            return { conversationId: 1 }
          },
          async reset() {},
          async close() {},
        }
      },
    })

    const readyDeadline = Date.now() + 5_000
    while (
      !entries.some((entry) => {
        return entry.type === 'paseo_only_ready'
      }) &&
      Date.now() < readyDeadline
    ) {
      await new Promise((resolve) => {
        return setTimeout(resolve, 10)
      })
    }
    assert.ok(
      entries.some((entry) => {
        return entry.type === 'paseo_only_ready'
      }),
    )
    await retrySleepStarted

    const shutdownStartedAt = Date.now()
    controller.abort('test shutdown')
    assert.equal(await mainTask, 0)
    assert.ok(Date.now() - shutdownStartedAt < 500)
    assert.ok(
      entries.some((entry) => {
        return entry.type === 'notification_retry_shutdown_timeout' && entry.budgetMs === 40
      }),
    )
  } finally {
    controller.abort('test complete')
    await mainTask
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('fallback retry reaches records beyond the first 25 unresolved entries', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-fallback-fairness-')),
  )
  const lateEventId = 'fair-fallback-26'
  const failedEventAttempts = new Map<string, number>()
  const records: NotificationFallbackRecord[] = Array.from({ length: 26 }, (_, index) => {
    return {
      event: {
        id: `fair-fallback-${index + 1}`,
        kind: 'task-report',
        createdAtMs: 1_700_000_000_000 + index,
        title: null,
        body: `fallback ${index + 1}`,
      },
      retainForRetry: true,
      requiredSinks: ['paseo'],
      delivered: [],
      queued: [],
      unitPlanHashes: {},
      completedUnitIndexes: {},
    }
  })
  const controller = new AbortController()
  const entries: Record<string, unknown>[] = []
  let mainTask: Promise<number> | undefined

  try {
    await createNotificationFallbackJournal(dataDir).replace(records)
    mainTask = main({
      dataDir,
      env: { HOME: dataDir, ARAYA_FRONTEND_BRIDGE_ENABLED: '1' },
      stopSignal: controller.signal,
      discord: {
        paseoOnly: true,
        verifyUnit: false,
        // 起動通知の REST は外部の Discord へ送らない
        fetch: async () => {
          return new Response(null, { status: 200 })
        },
        notificationStoreFactory: (storeDataDir, options) => {
          const store = createNotificationStore(storeDataDir, options)
          return {
            ...store,
            async append(event, sinkIds, appendOptions) {
              if (event.id !== lateEventId) {
                failedEventAttempts.set(event.id, (failedEventAttempts.get(event.id) ?? 0) + 1)
                throw new Error('synthetic fallback append failure')
              }
              return await store.append(event, sinkIds, appendOptions)
            },
          }
        },
      },
      log: (entry) => {
        return entries.push(entry)
      },
      createChatSession: async () => {
        return {
          async submit(_content, requestId, onAccepted) {
            onAccepted?.({ requestId, submissionId: 1, conversationId: 1 })
            return 'main response'
          },
          describe: () => {
            return { conversationId: 1 }
          },
          async reset() {},
          async close() {},
        }
      },
    })

    const store = createNotificationStore(dataDir)
    const readyDeadline = Date.now() + 1_000
    while (
      !entries.some((entry) => {
        return entry.type === 'paseo_only_ready'
      }) &&
      Date.now() < readyDeadline
    ) {
      await new Promise((resolve) => {
        return setTimeout(resolve, 20)
      })
    }
    assert.ok(
      entries.some((entry) => {
        return entry.type === 'paseo_only_ready'
      }),
      `Paseo-only transport did not become ready: ${JSON.stringify(entries)}`,
    )

    const firstEventId = 'fair-fallback-1'
    const firstDeadline = Date.now() + 1_000
    while (!failedEventAttempts.has(firstEventId) && Date.now() < firstDeadline) {
      await new Promise((resolve) => {
        return setTimeout(resolve, 20)
      })
    }
    assert.ok(
      failedEventAttempts.has(firstEventId),
      'the retry worker must process seeded fallback records',
    )

    const deadline = Date.now() + 4_000
    let lateDeliveryState = await store.deliveryState(lateEventId, 'paseo')
    while (lateDeliveryState?.status !== 'queued' && Date.now() < deadline) {
      await new Promise((resolve) => {
        return setTimeout(resolve, 20)
      })
      lateDeliveryState = await store.deliveryState(lateEventId, 'paseo')
    }

    assert.equal(
      lateDeliveryState?.status,
      'queued',
      'fallback retry must progress past earlier unresolved records',
    )
    controller.abort('test complete')
    assert.equal(await mainTask, 0)
    mainTask = undefined
  } finally {
    controller.abort('test cleanup')
    await mainTask
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
