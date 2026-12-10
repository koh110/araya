import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import { createConnection } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { main } from '../src/main.ts'

const BOT_TOKEN = 'synthetic-token'
const APPLICATION_ID = '12345678901234567'
const GUILD_ID = '22345678901234567'
const CHANNEL_ID = '32345678901234567'
const USER_ID = '42345678901234567'

async function requestFrontendBridge(socketPath: string, request: unknown) {
  return await new Promise((resolve, reject) => {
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
        resolve(response)
      } catch (error) {
        reject(error)
      }
    })
    socket.once('error', reject)
  })
}

test('P1a frontend bridge: status と attach は既存 main session を読み取り専用で参照する', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-frontend-bridge-test-')),
  )
  const stopController = new AbortController()
  const socketPath = path.join(dataDir, 'frontend', 'bridge.sock')
  const progressSecret = 'synthetic-sensitive-progress-detail'
  let closeCount = 0
  let resetCount = 0
  let stopCount = 0
  let disconnectState: { closeCount: number; resetCount: number; stopCount: number } | undefined
  let bridgeError: unknown
  let statusResponse: unknown
  let attachResponse: unknown
  let bridgeDirectoryMode: number | undefined
  let bridgeSocketMode: number | undefined

  try {
    const exitCode = await main({
      dataDir,
      env: {
        ARAYA_DISCORD_BOT_TOKEN: BOT_TOKEN,
        ARAYA_DISCORD_APPLICATION_ID: APPLICATION_ID,
        ARAYA_DISCORD_GUILD_ID: GUILD_ID,
        ARAYA_DISCORD_CHANNEL_ID: CHANNEL_ID,
        ARAYA_DISCORD_ALLOWED_USER_IDS: USER_ID,
        ARAYA_FRONTEND_BRIDGE_ENABLED: '1',
      },
      stopSignal: stopController.signal,
      createChatSession: async () => {
        return {
          describe: () => {
            return {
              conversationId: 741,
              progress: {
                main: {
                  operation: 'bash',
                  detail: progressSecret,
                  phaseStartedAtMs: 12345,
                  phaseStartedAtIsEstimated: false,
                },
                children: [
                  {
                    name: 'synthetic-sensitive-child-name',
                    operation: 'read',
                    detail: progressSecret,
                    phaseStartedAtMs: 23456,
                    phaseStartedAtIsEstimated: true,
                    requestStartedAtMs: 10000,
                  },
                ],
              },
            }
          },
          async submit() {
            return ''
          },
          async reset() {
            resetCount += 1
          },
          async stop() {
            stopCount += 1
          },
          async close() {
            closeCount += 1
          },
        }
      },
      log: () => {},
      discord: {
        fetch: async () => {
          return { ok: true }
        },
        verifyUnit: false,
        createGateway: async (_config, handlers) => {
          return {
            async connect() {
              try {
                await handlers.onReady('998877665544332211')
                statusResponse = await requestFrontendBridge(socketPath, {
                  version: 1,
                  id: 'status-1',
                  op: 'bridge.status',
                })
                attachResponse = await requestFrontendBridge(socketPath, {
                  version: 1,
                  id: 'attach-1',
                  op: 'conversation.attach',
                })
                bridgeDirectoryMode = (await fs.stat(path.dirname(socketPath))).mode & 0o777
                bridgeSocketMode = (await fs.stat(socketPath)).mode & 0o777
                disconnectState = { closeCount, resetCount, stopCount }
              } catch (error) {
                bridgeError = error
              } finally {
                stopController.abort()
              }
            },
            async sendText() {},
            async registerCommands() {
              return 2
            },
            async close() {},
          }
        },
      },
    })

    assert.equal(exitCode, 0)
    assert.equal(bridgeError, undefined, '明示有効時に bridge.status へ接続できる')
    assert.deepEqual(statusResponse, {
      version: 1,
      id: 'status-1',
      ok: true,
      result: {
        available: true,
        conversationId: 741,
        progress: {
          main: {
            operation: 'bash',
            phaseStartedAtMs: 12345,
            phaseStartedAtIsEstimated: false,
          },
          children: [
            {
              operation: 'read',
              phaseStartedAtMs: 23456,
              phaseStartedAtIsEstimated: true,
            },
          ],
        },
      },
    })
    assert.deepEqual(attachResponse, {
      version: 1,
      id: 'attach-1',
      ok: true,
      result: {
        sessionId: 'araya:main',
        conversationId: 741,
        instanceId: createHash('sha256').update(dataDir, 'utf8').digest('hex'),
      },
    })
    assert.deepEqual(disconnectState, { closeCount: 0, resetCount: 0, stopCount: 0 })
    assert.equal(closeCount, 1, 'bot shutdown が main session を閉じるのは従来どおり')
    assert.equal(resetCount, 0)
    assert.equal(stopCount, 0)
    assert.equal(JSON.stringify([statusResponse, attachResponse]).includes(progressSecret), false)
    assert.equal(
      JSON.stringify([statusResponse, attachResponse]).includes('synthetic-sensitive-child-name'),
      false,
    )
    assert.equal(bridgeDirectoryMode, 0o700)
    assert.equal(bridgeSocketMode, 0o600)
    await assert.rejects(fs.access(socketPath), { code: 'ENOENT' })
  } finally {
    stopController.abort()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('P1a frontend bridge: flag なしでは directory も socket も作らない', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-frontend-bridge-disabled-test-')),
  )
  const stopController = new AbortController()
  const bridgeDirectory = path.join(dataDir, 'frontend')
  const logs: Record<string, unknown>[] = []
  let bridgeDirectoryExists: boolean | undefined

  try {
    const exitCode = await main({
      dataDir,
      env: {
        ARAYA_DISCORD_BOT_TOKEN: BOT_TOKEN,
        ARAYA_DISCORD_APPLICATION_ID: APPLICATION_ID,
        ARAYA_DISCORD_GUILD_ID: GUILD_ID,
        ARAYA_DISCORD_CHANNEL_ID: CHANNEL_ID,
        ARAYA_DISCORD_ALLOWED_USER_IDS: USER_ID,
      },
      stopSignal: stopController.signal,
      createChatSession: async () => {
        return {
          describe: () => {
            return { conversationId: 741 }
          },
          async submit() {
            return ''
          },
          async reset() {},
          async close() {},
        }
      },
      log: (entry) => {
        logs.push(entry)
      },
      discord: {
        fetch: async () => {
          return { ok: true }
        },
        verifyUnit: false,
        createGateway: async () => {
          return {
            async connect() {
              try {
                await fs.lstat(bridgeDirectory)
                bridgeDirectoryExists = true
              } catch (error) {
                if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') {
                  throw error
                }
                bridgeDirectoryExists = false
              }
              stopController.abort()
            },
            async sendText() {},
            async registerCommands() {
              return 2
            },
            async close() {},
          }
        },
      },
    })

    assert.equal(exitCode, 0)
    assert.equal(bridgeDirectoryExists, false)
    assert.equal(
      logs.some((entry) => {
        return typeof entry.type === 'string' && entry.type.startsWith('frontend_bridge_')
      }),
      false,
    )
    await assert.rejects(fs.lstat(bridgeDirectory), { code: 'ENOENT' })
  } finally {
    stopController.abort()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('P1a frontend bridge: unsafe socket directory で起動を拒否しても Discord bot は継続する', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-frontend-bridge-denied-test-')),
  )
  const stopController = new AbortController()
  const bridgeDirectory = path.join(dataDir, 'frontend')
  const originalContent = 'keep this non-directory path unchanged'
  const logs: Record<string, unknown>[] = []

  await fs.writeFile(bridgeDirectory, originalContent, { mode: 0o600 })

  try {
    const exitCode = await main({
      dataDir,
      env: {
        ARAYA_DISCORD_BOT_TOKEN: BOT_TOKEN,
        ARAYA_DISCORD_APPLICATION_ID: APPLICATION_ID,
        ARAYA_DISCORD_GUILD_ID: GUILD_ID,
        ARAYA_DISCORD_CHANNEL_ID: CHANNEL_ID,
        ARAYA_DISCORD_ALLOWED_USER_IDS: USER_ID,
        ARAYA_FRONTEND_BRIDGE_ENABLED: '1',
      },
      stopSignal: stopController.signal,
      createChatSession: async () => {
        return {
          describe: () => {
            return { conversationId: 741 }
          },
          async submit() {
            return ''
          },
          async reset() {},
          async close() {},
        }
      },
      log: (entry) => {
        logs.push(entry)
      },
      discord: {
        fetch: async () => {
          return { ok: true }
        },
        verifyUnit: false,
        createGateway: async () => {
          return {
            async connect() {
              stopController.abort()
            },
            async sendText() {},
            async registerCommands() {
              return 2
            },
            async close() {},
          }
        },
      },
    })

    assert.equal(exitCode, 0)
    assert.equal(await fs.readFile(bridgeDirectory, 'utf8'), originalContent)
    assert.equal(
      logs.some((entry) => {
        return entry.type === 'frontend_bridge_start_failed'
      }),
      true,
      '安全上の起動拒否を記録する',
    )
    assert.equal(
      logs.some((entry) => {
        return entry.type === 'discord_started'
      }),
      true,
      '任意の bridge の失敗で既存 bot を止めない',
    )
  } finally {
    stopController.abort()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
