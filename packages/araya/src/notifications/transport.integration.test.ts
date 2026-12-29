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
import { createNotificationPersistenceError } from './delivery.ts'
import { createNotificationFallbackJournal } from './fallback-store.ts'
import { createNotificationStore } from './store.ts'
import { setGoal, updateSettings } from '../loop/store.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isRecordArray(value: unknown): value is Record<string, unknown>[] {
  return Array.isArray(value) && value.every(isRecord)
}

async function requestBridge(socketPath: string, request: Record<string, unknown>) {
  return await new Promise<Record<string, unknown>>((resolve, reject) => {
    const socket = createConnection(socketPath)
    let response = ''
    socket.setTimeout(5_000, () => {
      return socket.destroy(new Error('frontend Bridge request timed out'))
    })
    socket.once('connect', () => {
      return socket.write(`${JSON.stringify(request)}\n`)
    })
    socket.on('data', (chunk) => {
      response += chunk.toString('utf8')
      const newline = response.indexOf('\n')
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

async function waitUntil(predicate: () => boolean, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => {
      return setTimeout(resolve, 20)
    })
  }
  return predicate()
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

test('loop notice reaches the real Discord and Paseo adapters with the same event identity', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-notification-adapters-')),
  )
  const stopController = new AbortController()
  const discordMessages: { content: string; nonce: string }[] = []
  const submissions: { content: string; requestId: string }[] = []
  const reportEventId = 'fanout-report'
  const reportText = 'report chunk '.repeat(400)
  const reportSendAttempts = new Map<string, number>()
  let paseoEvents: { id: string; kind: string; body: string }[] = []
  let simulatedAppendFailures = 2
  let simulatedReportAppendFailures = 1
  let loopRequestId: string | undefined
  let deliverReport:
    | Parameters<typeof createDefaultArayaAgentSession>[0]['deliverReport']
    | undefined
  let mainTask: Promise<number> | undefined

  try {
    await setGoal(dataDir, {
      key: 'adapter-integration',
      objective: 'fan out one loop notice',
      scope: ['github:koh110/araya'],
    })
    await updateSettings(dataDir, { enabled: true, tickMinutes: 5, digestHourUtc: null })

    mainTask = main({
      dataDir,
      env: {
        ARAYA_DISCORD_BOT_TOKEN: 'synthetic-token',
        ARAYA_DISCORD_APPLICATION_ID: '12345678901234567',
        ARAYA_DISCORD_GUILD_ID: '22345678901234567',
        ARAYA_DISCORD_CHANNEL_ID: '32345678901234567',
        ARAYA_DISCORD_ALLOWED_USER_IDS: '42345678901234567',
        HOME: dataDir,
      },
      stopSignal: stopController.signal,
      createChatSession: async (sessionInput) => {
        deliverReport = sessionInput.deliverReport
        return {
          describe: () => {
            return { conversationId: 3 }
          },
          async submit(content, requestId) {
            submissions.push({ content, requestId })
            return 'loop answer'
          },
          async reset() {},
          async close() {},
          async loopDecide() {
            return {
              text: 'DECISION: request_human\nREASON: adapter integration check',
              conversationId: 42,
              conversationReads: { calls: 0, entries: 0, chars: 0 },
            }
          },
        }
      },
      log: () => {},
      discord: {
        verifyUnit: false,
        notificationRetryBackoffMs: 50,
        loopPollMs: 20,
        notificationStoreFactory: (storeDataDir, options) => {
          const store = createNotificationStore(storeDataDir, options)
          return {
            ...store,
            async append(event, sinkIds, appendOptions) {
              if (event.id === reportEventId && simulatedReportAppendFailures > 0) {
                simulatedReportAppendFailures -= 1
                throw createNotificationPersistenceError()
              }
              if (simulatedAppendFailures > 0) {
                simulatedAppendFailures -= 1
                throw createNotificationPersistenceError()
              }
              return await store.append(event, sinkIds, appendOptions)
            },
          }
        },
        fetch: async () => {
          return new Response(null, { status: 200 })
        },
        loopRunCommand: async () => {
          return {
            exitCode: 0,
            signal: null,
            stdout: '[]',
            stderr: '',
            stdoutBytes: 2,
            stderrBytes: 0,
            terminationReason: undefined,
            terminationConfirmed: true,
          }
        },
        createGateway: async (_config, handlers) => {
          return {
            async connect() {
              await handlers.onReady('998877665544332211')
              assert.ok(
                await waitUntil(() => {
                  return discordMessages.length >= 2
                }, 10_000),
                'loop notice and main-session answer did not reach Discord',
              )
              loopRequestId = submissions.find((submission) => {
                return submission.content.includes('loop 判断')
              })?.requestId
              assert.ok(
                deliverReport !== undefined,
                'task report transport was not wired to the shared session',
              )
              await assert.rejects(
                deliverReport('integration', reportText, reportEventId, 'task-report'),
                /notification_delivery_incomplete/u,
              )
            },
            async sendText(content, nonce) {
              if (nonce === reportEventId || nonce.startsWith(`${reportEventId}-`)) {
                const attempts = (reportSendAttempts.get(nonce) ?? 0) + 1
                reportSendAttempts.set(nonce, attempts)
                if (nonce === `${reportEventId}-1` && attempts === 1) {
                  throw new Error('synthetic report chunk failure')
                }
              }
              discordMessages.push({ content, nonce })
            },
            async registerCommands() {
              return 0
            },
            async close() {},
          }
        },
      },
    })

    const historyDeadline = Date.now() + 5_000
    while (
      (loopRequestId === undefined ||
        !paseoEvents.some((event) => {
          return event.id === loopRequestId
        }) ||
        !paseoEvents.some((event) => {
          return event.id === reportEventId
        }) ||
        reportSendAttempts.get(`${reportEventId}-1`) !== 2) &&
      Date.now() < historyDeadline
    ) {
      loopRequestId ??= submissions.find((submission) => {
        return submission.content.includes('loop 判断')
      })?.requestId
      if (loopRequestId !== undefined) {
        try {
          const response = await requestBridge(frontendBridgeSocketPath(dataDir), {
            version: 1,
            id: 'adapter-notification-history',
            op: 'notifications.history',
            cursor: null,
            limit: 100,
          })
          assert.equal(response.ok, true)
          const result = response.result
          if (isRecord(result) && isRecordArray(result.events)) {
            paseoEvents = []
            for (const event of result.events) {
              if (
                isRecord(event) &&
                typeof event.id === 'string' &&
                typeof event.kind === 'string' &&
                typeof event.body === 'string'
              ) {
                paseoEvents.push({ id: event.id, kind: event.kind, body: event.body })
              }
            }
          }
        } catch {
          // Bridge startup may race the main process; retry the read only.
        }
      }
      if (
        loopRequestId === undefined ||
        !paseoEvents.some((event) => {
          return event.id === loopRequestId
        })
      ) {
        await new Promise((resolve) => {
          return setTimeout(resolve, 20)
        })
      }
    }
    stopController.abort('integration complete')

    assert.equal(await mainTask, 0)
    const loopSubmission = submissions.find((submission) => {
      return submission.content.includes('loop 判断')
    })
    assert.ok(
      loopSubmission !== undefined,
      'loop notice was not injected into the shared main conversation',
    )
    const loopEvent = paseoEvents.find((event) => {
      return event.id === loopSubmission?.requestId
    })
    assert.ok(loopEvent !== undefined, 'Paseo history did not receive the loop notification')
    assert.equal(loopEvent?.kind, 'loop')
    assert.equal(loopEvent?.id, loopSubmission.requestId)
    const loopDiscordMessages = discordMessages.filter((message) => {
      return message.content === loopEvent?.body
    })
    assert.equal(
      loopDiscordMessages.length,
      1,
      'Discord must receive the same loop notice as Paseo',
    )
    assert.equal(simulatedAppendFailures, 0)
    assert.equal(simulatedReportAppendFailures, 0)
    const reportEvent = paseoEvents.find((event) => {
      return event.id === reportEventId
    })
    assert.ok(reportEvent !== undefined, 'Paseo history did not recover the task report')
    assert.equal(reportEvent?.kind, 'task-report')
    assert.equal(reportEvent?.body, reportText)
    assert.equal(
      reportSendAttempts.get(reportEventId),
      1,
      'Discord must not resend the completed first chunk',
    )
    assert.equal(
      reportSendAttempts.get(`${reportEventId}-1`),
      2,
      'the failed chunk should retry once',
    )
    assert.equal(
      reportSendAttempts.get(`${reportEventId}-2`),
      1,
      'the later chunk should be sent once',
    )
    // discordNonce は eventId が 25 字以下ならそのまま使い、超えた場合だけ
    // sha256(eventId).slice(0, 20) にフォールバックする。loop 通知 ID は
    // 18 桁（計 23 字）なので nonce は eventId そのものになる。
    const loopNonceCandidate = loopEvent?.id ?? ''
    assert.equal(
      loopDiscordMessages[0]?.nonce,
      loopNonceCandidate.length <= 25
        ? loopNonceCandidate
        : createHash('sha256').update(loopNonceCandidate).digest('hex').slice(0, 20),
    )
  } finally {
    stopController.abort('test cleanup')
    await mainTask
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('notification fallback progress survives repeated delivery and restart before the history store recovers', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-notification-fallback-restart-')),
  )
  const eventId = 'restart-fallback-report'
  const reportText = 'report survives a restart'
  const reportNonces: string[] = []
  let rejectReportPersistence = true
  let activeProcess: { stopController: AbortController; task: Promise<number> } | undefined

  function startProcess(repeatReport = false) {
    const stopController = new AbortController()
    let deliverReport:
      | Parameters<typeof createDefaultArayaAgentSession>[0]['deliverReport']
      | undefined
    const reportAttempt = Promise.withResolvers<unknown>()
    const task = main({
      dataDir,
      env: {
        ARAYA_DISCORD_BOT_TOKEN: 'synthetic-token',
        ARAYA_DISCORD_APPLICATION_ID: '12345678901234567',
        ARAYA_DISCORD_GUILD_ID: '22345678901234567',
        ARAYA_DISCORD_CHANNEL_ID: '32345678901234567',
        ARAYA_DISCORD_ALLOWED_USER_IDS: '42345678901234567',
        HOME: dataDir,
      },
      stopSignal: stopController.signal,
      createChatSession: async (sessionInput) => {
        deliverReport = sessionInput.deliverReport
        return {
          describe: () => {
            return { conversationId: 3 }
          },
          async submit() {
            return 'restart test'
          },
          async reset() {},
          async close() {},
          async loopDecide() {
            return {
              text: 'DECISION: wait\nREASON: restart test',
              conversationId: 42,
              conversationReads: { calls: 0, entries: 0, chars: 0 },
            }
          },
        }
      },
      log: () => {},
      discord: {
        verifyUnit: false,
        notificationRetryBackoffMs: 50,
        shutdownWaits: { notificationRetryMs: 100 },
        notificationStoreFactory: (storeDataDir, options) => {
          const store = createNotificationStore(storeDataDir, options)
          return {
            ...store,
            async append(event, sinkIds, appendOptions) {
              if (event.id === eventId && rejectReportPersistence) {
                throw createNotificationPersistenceError()
              }
              return await store.append(event, sinkIds, appendOptions)
            },
          }
        },
        fetch: async () => {
          return new Response(null, { status: 200 })
        },
        createGateway: async (_config, handlers) => {
          return {
            async connect() {
              await handlers.onReady('998877665544332211')
              if (deliverReport === undefined) {
                reportAttempt.resolve(new Error('report transport unavailable'))
                return
              }
              const errors: unknown[] = []
              const attempts = repeatReport ? 2 : 1
              for (let attempt = 0; attempt < attempts; attempt += 1) {
                try {
                  await deliverReport('restart', reportText, eventId, 'task-report')
                  errors.push(null)
                } catch (error) {
                  errors.push(error)
                }
              }
              reportAttempt.resolve(repeatReport ? errors : errors[0])
            },
            async sendText(_content, nonce) {
              if (nonce === eventId || nonce.startsWith(`${eventId}-`)) reportNonces.push(nonce)
            },
            async registerCommands() {
              return 0
            },
            async close() {},
          }
        },
      },
    })
    activeProcess = { stopController, task }
    return { reportAttempt: reportAttempt.promise, stopController, task }
  }

  try {
    await updateSettings(dataDir, { enabled: false, tickMinutes: 5, digestHourUtc: null })
    const first = startProcess(true)
    const firstErrors = await first.reportAttempt
    assert.ok(Array.isArray(firstErrors))
    assert.equal(firstErrors.length, 2)
    assert.ok(
      firstErrors.every((error) => {
        return error instanceof Error && /notification_delivery_incomplete/u.test(error.message)
      }),
    )
    assert.deepEqual(reportNonces, [eventId])

    const journalRecord = (await createNotificationFallbackJournal(dataDir).load()).find(
      (record) => {
        return record.event.id === eventId
      },
    )
    assert.ok(journalRecord !== undefined, 'fallback event was not persisted before restart')
    assert.deepEqual(journalRecord?.requiredSinks, ['discord', 'paseo'])
    assert.deepEqual(journalRecord?.delivered, ['discord'])
    assert.deepEqual(journalRecord?.completedUnitIndexes.discord, [0])

    first.stopController.abort('restart first process')
    assert.equal(await first.task, 0)
    activeProcess = undefined

    rejectReportPersistence = false
    const second = startProcess()
    assert.equal(await second.reportAttempt, null)
    second.stopController.abort('restart second process')
    assert.equal(await second.task, 0)
    activeProcess = undefined

    assert.deepEqual(reportNonces, [eventId], 'a completed Discord delivery must not be replayed')
    const recovered = (await createNotificationStore(dataDir).history(null, 100)).events.find(
      (event) => {
        return event.id === eventId
      },
    )
    assert.equal(recovered?.body, reportText)
    assert.equal(recovered?.createdAtMs, journalRecord.event.createdAtMs)
  } finally {
    activeProcess?.stopController.abort('test cleanup')
    await activeProcess?.task
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('retryable report reuses cached event identity and completed sinks after a history read failure', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-notification-cached-report-')),
  )
  const eventId = 'cached-report-identity'
  const reportText = 'stable report content'
  const stopController = new AbortController()
  const reportNonces: string[] = []
  let currentTimeMs = Date.now()
  let rejectReportHistory = false
  let deliverReport:
    | Parameters<typeof createDefaultArayaAgentSession>[0]['deliverReport']
    | undefined
  const reportAttempt = Promise.withResolvers<{ createdAtMs: number; secondError: unknown }>()
  try {
    await settleAfter(
      main({
        dataDir,
        env: {
          ARAYA_DISCORD_BOT_TOKEN: 'synthetic-token',
          ARAYA_DISCORD_APPLICATION_ID: '12345678901234567',
          ARAYA_DISCORD_GUILD_ID: '22345678901234567',
          ARAYA_DISCORD_CHANNEL_ID: '32345678901234567',
          ARAYA_DISCORD_ALLOWED_USER_IDS: '42345678901234567',
          HOME: dataDir,
        },
        stopSignal: stopController.signal,
        nowMs: () => {
          return currentTimeMs
        },
        createChatSession: async (sessionInput) => {
          deliverReport = sessionInput.deliverReport
          return {
            describe: () => {
              return { conversationId: 3 }
            },
            async submit() {
              return 'cached report identity test'
            },
            async reset() {},
            async close() {},
            async loopDecide() {
              return {
                text: 'DECISION: wait\nREASON: cached report identity test',
                conversationId: 42,
                conversationReads: { calls: 0, entries: 0, chars: 0 },
              }
            },
          }
        },
        log: () => {},
        discord: {
          verifyUnit: false,
          notificationRetryBackoffMs: 50,
          notificationStoreFactory: (storeDataDir, options) => {
            const store = createNotificationStore(storeDataDir, options)
            return {
              ...store,
              async append(event, sinkIds, appendOptions) {
                if (event.id === eventId && rejectReportHistory)
                  throw createNotificationPersistenceError()
                return await store.append(event, sinkIds, appendOptions)
              },
            }
          },
          fetch: async () => {
            return new Response(null, { status: 200 })
          },
          createGateway: async (_config, handlers) => {
            return {
              async connect() {
                await handlers.onReady('998877665544332211')
                try {
                  if (deliverReport === undefined) throw new Error('report transport unavailable')
                  await deliverReport('cached', reportText, eventId, 'task-report')
                  const existing = (
                    await createNotificationStore(dataDir, {
                      nowMs: () => {
                        return currentTimeMs
                      },
                    }).history(null, 100)
                  ).events.find((event) => {
                    return event.id === eventId
                  })
                  if (existing === undefined) throw new Error('initial report was not persisted')

                  currentTimeMs += 60_000
                  rejectReportHistory = true
                  let secondError: unknown = null
                  try {
                    await deliverReport('cached', reportText, eventId, 'task-report')
                  } catch (error) {
                    secondError = error
                  }
                  reportAttempt.resolve({ createdAtMs: existing.createdAtMs, secondError })
                } catch (error) {
                  reportAttempt.resolve({ createdAtMs: -1, secondError: error })
                }
              },
              async sendText(_content, nonce) {
                if (nonce === eventId || nonce.startsWith(`${eventId}-`)) reportNonces.push(nonce)
              },
              async registerCommands() {
                return 0
              },
              async close() {},
            }
          },
        },
      }),
      () => {
        stopController.abort('test cleanup')
      },
      async () => {
        await updateSettings(dataDir, { enabled: false, tickMinutes: 5, digestHourUtc: null })
        const result = await reportAttempt.promise
        assert.equal(result.secondError, null)
        assert.deepEqual(
          reportNonces,
          [eventId],
          'a known completed Discord delivery must not be repeated',
        )
        const fallbackRecord = (await createNotificationFallbackJournal(dataDir).load()).find(
          (record) => {
            return record.event.id === eventId
          },
        )
        assert.ok(fallbackRecord !== undefined)
        assert.equal(fallbackRecord.event.createdAtMs, result.createdAtMs)
        assert.deepEqual(fallbackRecord.delivered, ['discord'])
        assert.deepEqual(fallbackRecord.queued, ['paseo'])
      },
    )
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('a late fallback sink success is journaled before the next retry can start', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-notification-late-fallback-')),
  )
  const eventId = 'late-fallback-send'
  const reportText = 'late fallback report'
  const stopController = new AbortController()
  let rejectReportHistory = true
  let deliverReport:
    | Parameters<typeof createDefaultArayaAgentSession>[0]['deliverReport']
    | undefined
  const reportAttempt = Promise.withResolvers<unknown>()
  let resolveSend!: () => void
  const sendGate = new Promise<void>((resolve) => {
    resolveSend = resolve
  })
  const reportNonces: string[] = []

  await updateSettings(dataDir, { enabled: false, tickMinutes: 5, digestHourUtc: null })
  try {
    await settleAfter(
      main({
        dataDir,
        env: {
          ARAYA_DISCORD_BOT_TOKEN: 'synthetic-token',
          ARAYA_DISCORD_APPLICATION_ID: '12345678901234567',
          ARAYA_DISCORD_GUILD_ID: '22345678901234567',
          ARAYA_DISCORD_CHANNEL_ID: '32345678901234567',
          ARAYA_DISCORD_ALLOWED_USER_IDS: '42345678901234567',
          HOME: dataDir,
        },
        stopSignal: stopController.signal,
        createChatSession: async (sessionInput) => {
          deliverReport = sessionInput.deliverReport
          return {
            describe: () => {
              return { conversationId: 3 }
            },
            async submit() {
              return 'late fallback test'
            },
            async reset() {},
            async close() {},
            async loopDecide() {
              return {
                text: 'DECISION: wait\nREASON: late fallback test',
                conversationId: 42,
                conversationReads: { calls: 0, entries: 0, chars: 0 },
              }
            },
          }
        },
        log: () => {},
        discord: {
          verifyUnit: false,
          notificationRetryBackoffMs: 50,
          notificationSinkTimeoutMs: 5_000,
          shutdownWaits: { notificationRetryMs: 2_000 },
          notificationStoreFactory: (storeDataDir, options) => {
            const store = createNotificationStore(storeDataDir, options)
            return {
              ...store,
              async append(event, sinkIds, appendOptions) {
                if (event.id === eventId && rejectReportHistory)
                  throw createNotificationPersistenceError()
                return await store.append(event, sinkIds, appendOptions)
              },
            }
          },
          fetch: async () => {
            return new Response(null, { status: 200 })
          },
          createGateway: async (_config, handlers) => {
            return {
              async connect() {
                await handlers.onReady('998877665544332211')
                if (deliverReport === undefined) {
                  reportAttempt.resolve(new Error('report transport unavailable'))
                  return
                }
                try {
                  await deliverReport('late', reportText, eventId, 'task-report')
                  reportAttempt.resolve(null)
                } catch (error) {
                  reportAttempt.resolve(error)
                }
              },
              async sendText(_content, nonce) {
                if (nonce === eventId || nonce.startsWith(`${eventId}-`)) {
                  reportNonces.push(nonce)
                  await sendGate
                }
              },
              async registerCommands() {
                return 0
              },
              async close() {},
            }
          },
        },
      }),
      () => {
        resolveSend()
        stopController.abort('test cleanup')
      },
      async () => {
        assert.ok(
          await waitUntil(() => {
            return reportNonces.length > 0
          }, 10_000),
          'Discord send did not start',
        )
        const firstError = await reportAttempt.promise
        assert.ok(firstError instanceof Error)
        assert.equal(firstError.message, 'notification_delivery_incomplete')

        resolveSend()
        let record:
          | Awaited<
              ReturnType<ReturnType<typeof createNotificationFallbackJournal>['load']>
            >[number]
          | undefined
        const deadline = Date.now() + 2_000
        while (Date.now() < deadline) {
          record = (await createNotificationFallbackJournal(dataDir).load()).find((candidate) => {
            return candidate.event.id === eventId
          })
          if (record?.delivered.includes('discord') === true) break
          await new Promise((resolve) => {
            return setTimeout(resolve, 20)
          })
        }
        assert.deepEqual(record?.delivered, ['discord'])
        assert.deepEqual(record?.completedUnitIndexes.discord, [0])

        rejectReportHistory = false
        if (deliverReport === undefined) throw new Error('report transport unavailable')
        await deliverReport('late', reportText, eventId, 'task-report')
        assert.deepEqual(reportNonces, [eventId], 'the late successful send must not be sent again')
      },
    )
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('reissuing a report while its attempt is hung keeps the delayed success in the journal', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-notification-overlap-retry-')),
  )
  const eventId = 'overlap-retry-report'
  const reportText = 'overlap retry report'
  const stopController = new AbortController()
  let rejectReportHistory = true
  let deliverReport:
    | Parameters<typeof createDefaultArayaAgentSession>[0]['deliverReport']
    | undefined
  const reportAttempt = Promise.withResolvers<unknown>()
  let resolveSend!: () => void
  const sendGate = new Promise<void>((resolve) => {
    resolveSend = resolve
  })
  const reportNonces: string[] = []

  await updateSettings(dataDir, { enabled: false, tickMinutes: 5, digestHourUtc: null })
  try {
    await settleAfter(
      main({
        dataDir,
        env: {
          ARAYA_DISCORD_BOT_TOKEN: 'synthetic-token',
          ARAYA_DISCORD_APPLICATION_ID: '12345678901234567',
          ARAYA_DISCORD_GUILD_ID: '22345678901234567',
          ARAYA_DISCORD_CHANNEL_ID: '32345678901234567',
          ARAYA_DISCORD_ALLOWED_USER_IDS: '42345678901234567',
          HOME: dataDir,
        },
        stopSignal: stopController.signal,
        createChatSession: async (sessionInput) => {
          deliverReport = sessionInput.deliverReport
          return {
            describe: () => {
              return { conversationId: 3 }
            },
            async submit() {
              return 'overlap retry test'
            },
            async reset() {},
            async close() {},
            async loopDecide() {
              return {
                text: 'DECISION: wait\nREASON: overlap retry test',
                conversationId: 42,
                conversationReads: { calls: 0, entries: 0, chars: 0 },
              }
            },
          }
        },
        log: () => {},
        discord: {
          verifyUnit: false,
          notificationRetryBackoffMs: 50,
          notificationSinkTimeoutMs: 5_000,
          shutdownWaits: { notificationRetryMs: 2_000 },
          notificationStoreFactory: (storeDataDir, options) => {
            const store = createNotificationStore(storeDataDir, options)
            return {
              ...store,
              async append(event, sinkIds, appendOptions) {
                if (event.id === eventId && rejectReportHistory)
                  throw createNotificationPersistenceError()
                return await store.append(event, sinkIds, appendOptions)
              },
            }
          },
          fetch: async () => {
            return new Response(null, { status: 200 })
          },
          createGateway: async (_config, handlers) => {
            return {
              async connect() {
                await handlers.onReady('998877665544332211')
                if (deliverReport === undefined) {
                  reportAttempt.resolve(new Error('report transport unavailable'))
                  return
                }
                try {
                  await deliverReport('overlap', reportText, eventId, 'task-report')
                  reportAttempt.resolve(null)
                } catch (error) {
                  reportAttempt.resolve(error)
                }
              },
              async sendText(_content, nonce) {
                if (nonce === eventId || nonce.startsWith(`${eventId}-`)) {
                  reportNonces.push(nonce)
                  await sendGate
                }
              },
              async registerCommands() {
                return 0
              },
              async close() {},
            }
          },
        },
      }),
      () => {
        resolveSend()
        stopController.abort('test cleanup')
      },
      async () => {
        assert.ok(
          await waitUntil(() => {
            return reportNonces.length > 0
          }, 10_000),
          'Discord send did not start',
        )
        const firstError = await reportAttempt.promise
        assert.ok(firstError instanceof Error)
        assert.equal(firstError.message, 'notification_delivery_incomplete')

        // durable reporter と同じく、hang した initial attempt 完了前に同じ event ID を再発行する。
        // dispatcher の sink 単位排他により実送信は重複開始されず、未完了として reject するはず
        if (deliverReport === undefined) throw new Error('report transport unavailable')
        await assert.rejects(
          deliverReport('overlap', reportText, eventId, 'task-report'),
          /notification_delivery_incomplete/u,
        )

        // hang した initial attempt の遅延成功。retry cycle を挟んで settle しても
        // journal に配送済み progress が残ること（generation で discard されない）
        resolveSend()
        let record:
          | Awaited<
              ReturnType<ReturnType<typeof createNotificationFallbackJournal>['load']>
            >[number]
          | undefined
        const deadline = Date.now() + 2_000
        while (Date.now() < deadline) {
          record = (await createNotificationFallbackJournal(dataDir).load()).find((candidate) => {
            return candidate.event.id === eventId
          })
          if (record?.delivered.includes('discord') === true) break
          await new Promise((resolve) => {
            return setTimeout(resolve, 20)
          })
        }
        assert.ok(
          record?.delivered.includes('discord') === true,
          'the delayed success must be journaled even after an overlapping retry cycle',
        )

        // 遅延成功が journal に残れば、その後の再発行でも送信されない
        rejectReportHistory = false
        await deliverReport('overlap', reportText, eventId, 'task-report')
        assert.deepEqual(reportNonces, [eventId], 'the journaled delivery must not be sent again')
      },
    )
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('a transient fallback journal read failure is retried before outbox delivery resumes', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-notification-journal-reload-')),
  )
  const event = {
    id: 'journal-reload-report',
    kind: 'task-report' as const,
    createdAtMs: Date.now(),
    title: 'report',
    body: 'already sent to Discord',
  }
  const store = createNotificationStore(dataDir)
  await store.append(event, ['discord', 'paseo'], { retainForRetry: true })
  await createNotificationFallbackJournal(dataDir).replace([
    {
      event,
      retainForRetry: true,
      requiredSinks: ['discord', 'paseo'],
      delivered: ['discord'],
      queued: [],
      unitPlanHashes: { discord: 'a'.repeat(64) },
      completedUnitIndexes: { discord: [0] },
    },
  ])

  const stopController = new AbortController()
  const sentNonces: string[] = []
  let loadCalls = 0
  try {
    await settleAfter(
      main({
        dataDir,
        env: {
          ARAYA_DISCORD_BOT_TOKEN: 'synthetic-token',
          ARAYA_DISCORD_APPLICATION_ID: '12345678901234567',
          ARAYA_DISCORD_GUILD_ID: '22345678901234567',
          ARAYA_DISCORD_CHANNEL_ID: '32345678901234567',
          ARAYA_DISCORD_ALLOWED_USER_IDS: '42345678901234567',
          HOME: dataDir,
        },
        stopSignal: stopController.signal,
        createChatSession: async () => {
          return {
            describe: () => {
              return { conversationId: 3 }
            },
            async submit() {
              return 'journal reload test'
            },
            async reset() {},
            async close() {},
            async loopDecide() {
              return {
                text: 'DECISION: wait\nREASON: journal reload test',
                conversationId: 42,
                conversationReads: { calls: 0, entries: 0, chars: 0 },
              }
            },
          }
        },
        log: () => {},
        discord: {
          verifyUnit: false,
          notificationRetryBackoffMs: 50,
          notificationFallbackJournalFactory: (directory) => {
            const actual = createNotificationFallbackJournal(directory)
            return {
              ...actual,
              async load() {
                loadCalls += 1
                if (loadCalls === 1) throw new Error('synthetic transient journal read')
                return await actual.load()
              },
            }
          },
          fetch: async () => {
            return new Response(null, { status: 200 })
          },
          createGateway: async (_config, handlers) => {
            return {
              async connect() {
                await handlers.onReady('998877665544332211')
              },
              async sendText(_content, nonce) {
                if (nonce === event.id || nonce.startsWith(`${event.id}-`)) sentNonces.push(nonce)
              },
              async registerCommands() {
                return 0
              },
              async close() {},
            }
          },
        },
      }),
      () => {
        stopController.abort('test cleanup')
      },
      async () => {
        assert.ok(
          await waitUntil(() => {
            return loadCalls >= 2
          }, 3_000),
          'fallback journal was not reloaded',
        )
        const deadline = Date.now() + 5_000
        while (Date.now() < deadline) {
          if ((await store.deliveryState(event.id, 'paseo'))?.status === 'queued') break
          await new Promise((resolve) => {
            return setTimeout(resolve, 20)
          })
        }
        assert.equal((await store.deliveryState(event.id, 'paseo'))?.status, 'queued')
        assert.deepEqual(
          sentNonces,
          [],
          'a sink already recorded as delivered must not be sent again',
        )
      },
    )
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('completed fallback progress is restored into the history row before the journal record is forgotten', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-notification-fallback-restore-')),
  )
  const event = {
    id: 'restore-before-forget',
    kind: 'task-report' as const,
    createdAtMs: Date.now(),
    title: 'report',
    body: 'both sinks finished during fallback delivery',
  }
  const store = createNotificationStore(dataDir)
  await store.append(event, ['discord', 'paseo'], { retainForRetry: true })
  const journal = createNotificationFallbackJournal(dataDir)
  await journal.replace([
    {
      event,
      retainForRetry: true,
      requiredSinks: ['discord', 'paseo'],
      delivered: ['discord'],
      queued: ['paseo'],
      unitPlanHashes: { discord: 'a'.repeat(64) },
      completedUnitIndexes: { discord: [0] },
    },
  ])

  const stopController = new AbortController()
  const sentNonces: string[] = []
  try {
    await settleAfter(
      main({
        dataDir,
        env: {
          ARAYA_DISCORD_BOT_TOKEN: 'synthetic-token',
          ARAYA_DISCORD_APPLICATION_ID: '12345678901234567',
          ARAYA_DISCORD_GUILD_ID: '22345678901234567',
          ARAYA_DISCORD_CHANNEL_ID: '32345678901234567',
          ARAYA_DISCORD_ALLOWED_USER_IDS: '42345678901234567',
          HOME: dataDir,
        },
        stopSignal: stopController.signal,
        createChatSession: async () => {
          return {
            describe: () => {
              return { conversationId: 3 }
            },
            async submit() {
              return 'restore test'
            },
            async reset() {},
            async close() {},
            async loopDecide() {
              return {
                text: 'DECISION: wait\nREASON: restore test',
                conversationId: 42,
                conversationReads: { calls: 0, entries: 0, chars: 0 },
              }
            },
          }
        },
        log: () => {},
        discord: {
          verifyUnit: false,
          notificationRetryBackoffMs: 50,
          shutdownWaits: { notificationRetryMs: 100 },
          fetch: async () => {
            return new Response(null, { status: 200 })
          },
          createGateway: async (_config, handlers) => {
            return {
              async connect() {
                await handlers.onReady('998877665544332211')
              },
              async sendText(_content, nonce) {
                if (nonce === event.id || nonce.startsWith(`${event.id}-`)) sentNonces.push(nonce)
              },
              async registerCommands() {
                return 0
              },
              async close() {},
            }
          },
        },
      }),
      () => {
        stopController.abort('test cleanup')
      },
      async () => {
        const deadline = Date.now() + 8_000
        let journalEmptiedAt: number | undefined
        while (Date.now() < deadline) {
          if (sentNonces.length > 0) break
          if ((await journal.load()).length === 0) {
            // journal削除とoutbox再送は同じworker iterationで起きうるため、
            // 削除後に最低2サイクル分 observation window を置く
            journalEmptiedAt ??= Date.now()
            if (Date.now() - journalEmptiedAt >= 2_500) break
          }
          await new Promise((resolve) => {
            return setTimeout(resolve, 20)
          })
        }
        assert.deepEqual(
          sentNonces,
          [],
          'a sink already recorded as delivered in the journal must not be resent from the outbox',
        )
        assert.equal(
          (await journal.load()).length,
          0,
          'the completed fallback record should be forgotten',
        )
        assert.equal((await store.deliveryState(event.id, 'discord'))?.status, 'delivered')
        assert.equal((await store.deliveryState(event.id, 'paseo'))?.status, 'queued')
      },
    )
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('a hung Discord attempt does not block Paseo fallback retry', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-notification-hung-sink-')),
  )
  const eventId = 'hung-discord-attempt'
  const reportText = 'hung discord attempt'
  let rejectPersistence = true
  let deliverReport:
    | Parameters<typeof createDefaultArayaAgentSession>[0]['deliverReport']
    | undefined
  const reportAttempt = Promise.withResolvers<unknown>()

  const stopController = new AbortController()
  try {
    await settleAfter(
      main({
        dataDir,
        env: {
          ARAYA_DISCORD_BOT_TOKEN: 'synthetic-token',
          ARAYA_DISCORD_APPLICATION_ID: '12345678901234567',
          ARAYA_DISCORD_GUILD_ID: '22345678901234567',
          ARAYA_DISCORD_CHANNEL_ID: '32345678901234567',
          ARAYA_DISCORD_ALLOWED_USER_IDS: '42345678901234567',
          HOME: dataDir,
        },
        stopSignal: stopController.signal,
        createChatSession: async (sessionInput) => {
          deliverReport = sessionInput.deliverReport
          return {
            describe: () => {
              return { conversationId: 3 }
            },
            async submit() {
              return 'hung sink test'
            },
            async reset() {},
            async close() {},
            async loopDecide() {
              return {
                text: 'DECISION: wait\nREASON: hung sink test',
                conversationId: 42,
                conversationReads: { calls: 0, entries: 0, chars: 0 },
              }
            },
          }
        },
        log: () => {},
        discord: {
          verifyUnit: false,
          notificationRetryBackoffMs: 50,
          notificationSinkTimeoutMs: 5_000,
          shutdownWaits: { notificationRetryMs: 100 },
          notificationStoreFactory: (storeDataDir, options) => {
            const actual = createNotificationStore(storeDataDir, options)
            return {
              ...actual,
              async append(event, sinkIds, appendOptions) {
                if (event.id === eventId && rejectPersistence) {
                  throw createNotificationPersistenceError()
                }
                return await actual.append(event, sinkIds, appendOptions)
              },
            }
          },
          fetch: async () => {
            return new Response(null, { status: 200 })
          },
          createGateway: async (_config, handlers) => {
            return {
              async connect() {
                await handlers.onReady('998877665544332211')
                // gateway connect を hang 付き配送で塞がない: retry worker は connect 完了後に始まるため、
                // 配送は background で走らせて worker を起動させる
                void (async () => {
                  if (deliverReport === undefined) {
                    reportAttempt.resolve(new Error('report transport unavailable'))
                    return
                  }
                  try {
                    await deliverReport('hung', reportText, eventId, 'task-report')
                    reportAttempt.resolve(
                      new Error('expected the hung attempt to make delivery incomplete'),
                    )
                  } catch (error) {
                    reportAttempt.resolve(error)
                  }
                  // dispatcher の sink timeout が発火して retry worker が attempt 終了を観測できる余裕を置き、
                  // そのあとで history store を復旧させる
                  await new Promise((resolve) => {
                    return setTimeout(resolve, 1_000)
                  })
                  rejectPersistence = false
                })()
              },
              async sendText(_content, nonce) {
                if (nonce === eventId || nonce.startsWith(`${eventId}-`)) {
                  // ハングする Discord send: attempt は決して settle しない
                  await new Promise(() => {})
                }
              },
              async registerCommands() {
                return 0
              },
              async close() {},
            }
          },
        },
      }),
      () => {
        stopController.abort('test cleanup')
      },
      async () => {
        assert.ok(
          (await reportAttempt.promise) instanceof Error,
          'the hung attempt should make the first delivery fail',
        )
        const observerStore = createNotificationStore(dataDir)
        const deadline = Date.now() + 15_000
        while (Date.now() < deadline) {
          if ((await observerStore.deliveryState(eventId, 'paseo'))?.status === 'queued') break
          await new Promise((resolve) => {
            return setTimeout(resolve, 20)
          })
        }
        assert.equal(
          (await observerStore.deliveryState(eventId, 'paseo'))?.status,
          'queued',
          'Paseo fallback retry must proceed while the Discord attempt is hung',
        )
      },
    )
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('notification delivery stops when both history and fallback persistence fail', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-notification-fallback-write-failure-')),
  )
  const eventId = 'fallback-write-failure-report'
  const stopController = new AbortController()
  const sentMessages: string[] = []
  let deliverReport:
    | Parameters<typeof createDefaultArayaAgentSession>[0]['deliverReport']
    | undefined
  const reportAttempt = Promise.withResolvers<unknown>()

  try {
    await settleAfter(
      main({
        dataDir,
        env: {
          ARAYA_DISCORD_BOT_TOKEN: 'synthetic-token',
          ARAYA_DISCORD_APPLICATION_ID: '12345678901234567',
          ARAYA_DISCORD_GUILD_ID: '22345678901234567',
          ARAYA_DISCORD_CHANNEL_ID: '32345678901234567',
          ARAYA_DISCORD_ALLOWED_USER_IDS: '42345678901234567',
          HOME: dataDir,
        },
        stopSignal: stopController.signal,
        createChatSession: async (sessionInput) => {
          deliverReport = sessionInput.deliverReport
          return {
            describe: () => {
              return { conversationId: 3 }
            },
            async submit() {
              return 'fallback write failure test'
            },
            async reset() {},
            async close() {},
            async loopDecide() {
              return {
                text: 'DECISION: wait\nREASON: fallback write failure test',
                conversationId: 42,
                conversationReads: { calls: 0, entries: 0, chars: 0 },
              }
            },
          }
        },
        log: () => {},
        discord: {
          verifyUnit: false,
          notificationRetryBackoffMs: 50,
          notificationStoreFactory: (storeDataDir, options) => {
            const store = createNotificationStore(storeDataDir, options)
            return {
              ...store,
              async append(event, sinkIds, appendOptions) {
                if (event.id === eventId) throw createNotificationPersistenceError()
                return await store.append(event, sinkIds, appendOptions)
              },
            }
          },
          fetch: async () => {
            return new Response(null, { status: 200 })
          },
          createGateway: async (_config, handlers) => {
            return {
              async connect() {
                await handlers.onReady('998877665544332211')
                try {
                  await fs.mkdir(path.join(dataDir, 'notifications', 'fallback.json'), {
                    recursive: true,
                  })
                  if (deliverReport === undefined) throw new Error('report transport unavailable')
                  await deliverReport('failure', 'must not be sent', eventId, 'task-report')
                  reportAttempt.resolve(null)
                } catch (error) {
                  reportAttempt.resolve(error)
                }
              },
              async sendText(content) {
                sentMessages.push(content)
              },
              async registerCommands() {
                return 0
              },
              async close() {},
            }
          },
        },
      }),
      () => {
        stopController.abort('test cleanup')
      },
      async () => {
        await updateSettings(dataDir, { enabled: false, tickMinutes: 5, digestHourUtc: null })
        const error = await reportAttempt.promise
        assert.ok(error instanceof Error)
        assert.deepEqual(sentMessages, [])
        assert.equal(error.message, 'notification_persistence_failed')
      },
    )
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('corrupt notification history is preserved and new sink deliveries use the fallback journal', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-notification-corrupt-history-')),
  )
  const eventId = 'corrupt-history-report'
  const reportText = 'report delivered from durable fallback'
  const stopController = new AbortController()
  const sentMessages: string[] = []
  let deliverReport:
    | Parameters<typeof createDefaultArayaAgentSession>[0]['deliverReport']
    | undefined
  const reportAttempt = Promise.withResolvers<unknown>()
  const notificationDir = path.join(dataDir, 'notifications')
  await fs.mkdir(notificationDir, { recursive: true })
  await fs.writeFile(path.join(notificationDir, 'history.json'), '{invalid json', 'utf8')

  try {
    await settleAfter(
      main({
        dataDir,
        env: {
          ARAYA_DISCORD_BOT_TOKEN: 'synthetic-token',
          ARAYA_DISCORD_APPLICATION_ID: '12345678901234567',
          ARAYA_DISCORD_GUILD_ID: '22345678901234567',
          ARAYA_DISCORD_CHANNEL_ID: '32345678901234567',
          ARAYA_DISCORD_ALLOWED_USER_IDS: '42345678901234567',
          HOME: dataDir,
        },
        stopSignal: stopController.signal,
        createChatSession: async (sessionInput) => {
          deliverReport = sessionInput.deliverReport
          return {
            describe: () => {
              return { conversationId: 3 }
            },
            async submit() {
              return 'corrupt history fallback test'
            },
            async reset() {},
            async close() {},
            async loopDecide() {
              return {
                text: 'DECISION: wait\nREASON: corrupt history fallback test',
                conversationId: 42,
                conversationReads: { calls: 0, entries: 0, chars: 0 },
              }
            },
          }
        },
        log: () => {},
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
                try {
                  if (deliverReport === undefined) throw new Error('report transport unavailable')
                  await deliverReport('corrupt-history', reportText, eventId, 'task-report')
                  reportAttempt.resolve(null)
                } catch (error) {
                  reportAttempt.resolve(error)
                }
              },
              async sendText(content) {
                sentMessages.push(content)
              },
              async registerCommands() {
                return 0
              },
              async close() {},
            }
          },
        },
      }),
      () => {
        stopController.abort('test cleanup')
      },
      async () => {
        await updateSettings(dataDir, { enabled: false, tickMinutes: 5, digestHourUtc: null })
        const error = await reportAttempt.promise
        assert.ok(error instanceof Error)
        assert.equal(error.message, 'notification_delivery_incomplete')
        assert.deepEqual(sentMessages, [`task[corrupt-history] の報告\n${reportText}`])
        const fallback = (await createNotificationFallbackJournal(dataDir).load()).find(
          (record) => {
            return record.event.id === eventId
          },
        )
        assert.ok(fallback !== undefined, 'fallback must be durable before Discord delivery')
        assert.deepEqual(fallback?.delivered, ['discord'])
      },
    )
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
