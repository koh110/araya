import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { createConnection } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { main } from '../main.ts'
import { frontendBridgeSocketPath } from '../frontend/bridge.ts'
import { createNotificationFallbackJournal } from './fallback-store.ts'
import { createNotificationStore } from './store.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function requestBridge(socketPath: string, request: Record<string, unknown>) {
  return await new Promise<Record<string, unknown>>((resolve, reject) => {
    const socket = createConnection(socketPath)
    let response = ''
    socket.setTimeout(5_000, () => {
      return socket.destroy(new Error('frontend Bridge request timed out'))
    })
    socket.once('connect', () => {
      return socket.write(JSON.stringify(request) + String.fromCharCode(10))
    })
    socket.on('data', (chunk) => {
      response += chunk.toString('utf8')
      const newline = response.indexOf(String.fromCharCode(10))
      if (newline < 0) return
      socket.end()
      try {
        const parsed: unknown = JSON.parse(response.slice(0, newline))
        if (!isRecord(parsed)) {
          reject(new Error('bridge response must be a record'))
          return
        }
        resolve(parsed)
      } catch (error) {
        reject(error)
      }
    })
    socket.once('error', reject)
  })
}

async function measureElapsedMs(startedAtMs: number, run: () => Promise<void>) {
  await run()
  return Date.now() - startedAtMs
}

test('notification retry worker shutdown stays within budget while tracker storage is slow', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-notification-shutdown-')),
  )
  const controller = new AbortController()
  const entries: Record<string, unknown>[] = []
  const pendingStarted = Promise.withResolvers<void>()
  let task: Promise<number> | undefined

  try {
    task = main({
      dataDir,
      env: {},
      stopSignal: controller.signal,
      discord: {
        paseoOnly: true,
        verifyUnit: false,
        notificationRetryBackoffMs: 50,
        pollMs: 10,
        shutdownWaits: {
          loopMs: 20,
          notificationRetryMs: 40,
          drainMs: 30,
          drainNoticeMs: 20,
          gatewayMs: 20,
          sessionMs: 20,
        },
        notificationStoreFactory: (storeDataDir, options) => {
          return {
            ...createNotificationStore(storeDataDir, options),
            async pendingDeliveries() {
              pendingStarted.resolve()
              await new Promise((resolve) => {
                return setTimeout(resolve, 250)
              })
              return []
            },
          }
        },
      },
      log: (entry) => {
        return entries.push(entry)
      },
      createChatSession: async () => {
        return {
          async submit() {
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
        return entry.type === 'resident_ready'
      }) &&
      Date.now() < readyDeadline
    ) {
      await new Promise((resolve) => {
        return setTimeout(resolve, 10)
      })
    }
    assert.ok(
      entries.some((entry) => {
        return entry.type === 'resident_ready'
      }),
    )
    await pendingStarted.promise

    assert.ok(
      (await measureElapsedMs(Date.now(), async () => {
        controller.abort('slow tracker shutdown test')
        assert.equal(await task, 0)
      })) < 500,
    )
    assert.ok(
      entries.some((entry) => {
        return entry.type === 'notification_retry_shutdown_timeout' && entry.budgetMs === 40
      }),
    )
  } finally {
    controller.abort('test cleanup')
    await task
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('Paseo-only Bridge rejects new submissions before retry-worker shutdown settles', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-notification-shutdown-bridge-')),
  )
  const controller = new AbortController()
  const entries: Record<string, unknown>[] = []
  let submissions = 0
  const pendingStarted = Promise.withResolvers<void>()
  const pendingGate = Promise.withResolvers<void>()
  let task: Promise<number> | undefined

  try {
    task = main({
      dataDir,
      env: {},
      stopSignal: controller.signal,
      discord: {
        paseoOnly: true,
        verifyUnit: false,
        pollMs: 10,
        shutdownWaits: {
          loopMs: 20,
          notificationRetryMs: 2_000,
          drainMs: 30,
          drainNoticeMs: 20,
          gatewayMs: 20,
          sessionMs: 20,
        },
        notificationStoreFactory: (storeDataDir, options) => {
          return {
            ...createNotificationStore(storeDataDir, options),
            async pendingDeliveries() {
              pendingStarted.resolve()
              await pendingGate.promise
              return []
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
            submissions += 1
            onAccepted?.({ requestId, submissionId: submissions, conversationId: 1 })
            return 'unexpected shutdown-time response'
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
        return entry.type === 'resident_ready'
      }) &&
      Date.now() < readyDeadline
    ) {
      await new Promise((resolve) => {
        return setTimeout(resolve, 10)
      })
    }
    assert.ok(
      entries.some((entry) => {
        return entry.type === 'resident_ready'
      }),
    )
    await pendingStarted.promise

    controller.abort('Bridge shutdown admission test')
    await new Promise((resolve) => {
      return setTimeout(resolve, 25)
    })

    assert.deepEqual(
      await requestBridge(frontendBridgeSocketPath(dataDir), {
        version: 1,
        id: 'shutdown-submit',
        op: 'conversation.submit',
        requestId: 'shutdown-submit',
        content: 'must not be submitted after shutdown starts',
      }),
      {
        version: 1,
        id: 'shutdown-submit',
        ok: false,
        error: { code: 'bridge_stopping' },
      },
    )
    assert.equal(submissions, 0)
  } finally {
    pendingGate.resolve()
    controller.abort('test cleanup')
    await task
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('notification retry worker does not resume fallback delivery after shutdown', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-notification-shutdown-fallback-')),
  )
  const eventId = 'shutdown-late-fallback'
  const controller = new AbortController()
  const appendStarted = Promise.withResolvers<void>()
  const additionalAppend = Promise.withResolvers<void>()
  const additionalAppendFinished = Promise.withResolvers<void>()
  const slowAppend = Promise.withResolvers<void>()
  let appendCalls = 0
  const entries: Record<string, unknown>[] = []
  let task: Promise<number> | undefined

  try {
    await createNotificationFallbackJournal(dataDir).replace([
      {
        event: {
          id: eventId,
          kind: 'progress',
          createdAtMs: 1_700_000_000_000,
          title: null,
          body: 'fallback remains recoverable',
        },
        retainForRetry: false,
        requiredSinks: ['paseo'],
        delivered: [],
        queued: [],
        unitPlanHashes: {},
        completedUnitIndexes: {},
      },
    ])
    task = main({
      dataDir,
      env: {},
      stopSignal: controller.signal,
      discord: {
        paseoOnly: true,
        verifyUnit: false,
        notificationRetryBackoffMs: 50,
        pollMs: 10,
        shutdownWaits: {
          loopMs: 20,
          notificationRetryMs: 40,
          drainMs: 30,
          drainNoticeMs: 20,
          gatewayMs: 20,
          sessionMs: 20,
        },
        notificationStoreFactory: (storeDataDir, options) => {
          const store = createNotificationStore(storeDataDir, options)
          return {
            ...store,
            async append(event, sinkIds, appendOptions) {
              if (event.id === eventId) {
                appendCalls += 1
                if (appendCalls === 1) {
                  appendStarted.resolve()
                  await slowAppend.promise
                } else {
                  additionalAppend.resolve()
                }
              }
              try {
                return await store.append(event, sinkIds, appendOptions)
              } finally {
                if (event.id === eventId && appendCalls > 1) additionalAppendFinished.resolve()
              }
            },
          }
        },
      },
      log: (entry) => {
        return entries.push(entry)
      },
      createChatSession: async () => {
        return {
          async submit() {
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
        return entry.type === 'resident_ready'
      }) &&
      Date.now() < readyDeadline
    ) {
      await new Promise((resolve) => {
        return setTimeout(resolve, 10)
      })
    }
    assert.ok(
      entries.some((entry) => {
        return entry.type === 'resident_ready'
      }),
    )
    await appendStarted.promise

    controller.abort('stop while fallback append is pending')
    assert.equal(await task, 0)
    slowAppend.resolve()

    const resumedDelivery = await Promise.race([
      additionalAppend.promise.then(() => {
        return true
      }),
      new Promise<boolean>((resolve) => {
        return setTimeout(() => {
          return resolve(false)
        }, 100)
      }),
    ])
    if (resumedDelivery) {
      await additionalAppendFinished.promise
      await new Promise((resolve) => {
        return setTimeout(resolve, 20)
      })
    }
    assert.equal(resumedDelivery, false, 'shutdown must not start another sink attempt')
    assert.equal(appendCalls, 1)
    assert.ok(
      (await createNotificationFallbackJournal(dataDir).load()).some((fallback) => {
        return fallback.event.id === eventId
      }),
      'the fallback record must remain available for the next process',
    )
  } finally {
    controller.abort('test cleanup')
    slowAppend.resolve()
    await task
    if (appendCalls > 1) {
      await additionalAppendFinished.promise
      await new Promise((resolve) => {
        return setTimeout(resolve, 20)
      })
    }
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
