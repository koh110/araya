import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { createConnection } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { main } from '../main.ts'
import { frontendBridgeSocketPath } from '../frontend/bridge.ts'
import {
  createNotificationFallbackJournal,
  type NotificationFallbackRecord,
} from './fallback-store.ts'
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

test('notification retry worker shutdown stays within budget while tracker storage is slow', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-notification-shutdown-')),
  )
  const controller = new AbortController()
  const entries: Record<string, unknown>[] = []
  let notifyPendingStarted = () => {}
  const pendingStarted = new Promise<void>((resolve) => {
    notifyPendingStarted = resolve
  })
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
          const store = createNotificationStore(storeDataDir, options)
          return {
            ...store,
            async pendingDeliveries() {
              notifyPendingStarted()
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
    await pendingStarted

    const shutdownStartedAt = Date.now()
    controller.abort('slow tracker shutdown test')
    assert.equal(await task, 0)
    assert.ok(Date.now() - shutdownStartedAt < 500)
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
  let notifyPendingStarted = () => {}
  let releasePending = () => {}
  let submissions = 0
  const pendingStarted = new Promise<void>((resolve) => {
    notifyPendingStarted = resolve
  })
  const pendingGate = new Promise<void>((resolve) => {
    releasePending = resolve
  })
  let task: Promise<number> | undefined

  try {
    task = main({
      dataDir,
      env: { ARAYA_FRONTEND_BRIDGE_ENABLED: '1' },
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
          const store = createNotificationStore(storeDataDir, options)
          return {
            ...store,
            async pendingDeliveries() {
              notifyPendingStarted()
              await pendingGate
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
    await pendingStarted

    controller.abort('Bridge shutdown admission test')
    await new Promise((resolve) => {
      return setTimeout(resolve, 25)
    })
    const response = await requestBridge(frontendBridgeSocketPath(dataDir), {
      version: 1,
      id: 'shutdown-submit',
      op: 'conversation.submit',
      requestId: 'shutdown-submit',
      content: 'must not be submitted after shutdown starts',
    })

    assert.deepEqual(response, {
      version: 1,
      id: 'shutdown-submit',
      ok: false,
      error: { code: 'bridge_stopping' },
    })
    assert.equal(submissions, 0)
  } finally {
    releasePending()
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
  const record: NotificationFallbackRecord = {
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
  }
  const controller = new AbortController()
  let notifyAppendStarted = () => {}
  const appendStarted = new Promise<void>((resolve) => {
    notifyAppendStarted = resolve
  })
  let notifyAdditionalAppend = () => {}
  const additionalAppend = new Promise<void>((resolve) => {
    notifyAdditionalAppend = resolve
  })
  let notifyAdditionalAppendFinished = () => {}
  const additionalAppendFinished = new Promise<void>((resolve) => {
    notifyAdditionalAppendFinished = resolve
  })
  let releaseSlowAppend = () => {}
  const slowAppend = new Promise<void>((resolve) => {
    releaseSlowAppend = resolve
  })
  let appendCalls = 0
  const entries: Record<string, unknown>[] = []
  let task: Promise<number> | undefined

  try {
    await createNotificationFallbackJournal(dataDir).replace([record])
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
                  notifyAppendStarted()
                  await slowAppend
                } else {
                  notifyAdditionalAppend()
                }
              }
              try {
                return await store.append(event, sinkIds, appendOptions)
              } finally {
                if (event.id === eventId && appendCalls > 1) notifyAdditionalAppendFinished()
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
    await appendStarted

    controller.abort('stop while fallback append is pending')
    assert.equal(await task, 0)
    releaseSlowAppend()

    const resumedDelivery = await Promise.race([
      additionalAppend.then(() => {
        return true
      }),
      new Promise<boolean>((resolve) => {
        return setTimeout(() => {
          return resolve(false)
        }, 100)
      }),
    ])
    if (resumedDelivery) {
      await additionalAppendFinished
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
    releaseSlowAppend()
    await task
    if (appendCalls > 1) {
      await additionalAppendFinished
      await new Promise((resolve) => {
        return setTimeout(resolve, 20)
      })
    }
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
