import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'

import {
  createNotificationDispatcher,
  createNotificationPersistenceError,
  deliverWithPersistenceFallback,
  isNotificationPersistenceError,
  notificationDeliveryFailureResult,
  type NotificationEvent,
} from './delivery.ts'

test('notification dispatcher: fan-out isolates sink failure and reports per-sink status', async () => {
  const received: string[] = []
  const logs: Record<string, unknown>[] = []

  await assert.rejects(
    createNotificationDispatcher({
      sinks: [
        {
          id: 'discord',
          delivery: 'immediate',
          deliver: async (event) => {
            received.push(`discord:${event.id}`)
          },
        },
        {
          id: 'paseo',
          delivery: 'durable-queue',
          deliver: async () => {
            throw new Error('private transport error')
          },
        },
      ],
      log: (entry) => {
        return logs.push(entry)
      },
    }).deliver({
      id: 'event-1',
      kind: 'task-report',
      createdAtMs: 1,
      title: '報告',
      body: '本文',
    }),
    (error: unknown) => {
      assert.equal(error instanceof Error ? error.message : '', 'notification_delivery_incomplete')
      assert.deepEqual(notificationDeliveryFailureResult(error), {
        delivered: ['discord'],
        queued: [],
        failed: ['paseo'],
      })
      return true
    },
  )

  assert.deepEqual(received, ['discord:event-1'])
  assert.equal(JSON.stringify(logs).includes('private transport error'), false)
  assert.deepEqual(
    logs.map((entry) => {
      return [entry['type'], entry['sink']]
    }),
    [
      ['notification_delivered', 'discord'],
      ['notification_delivery_failed', 'paseo'],
    ],
  )
})

test('notification delivery failure details accept only string arrays', () => {
  assert.deepEqual(
    notificationDeliveryFailureResult({
      delivered: ['discord', 1],
      queued: 'invalid',
      failed: ['paseo'],
    }),
    { delivered: ['discord'], queued: [], failed: ['paseo'] },
  )
  assert.deepEqual(notificationDeliveryFailureResult(null), {
    delivered: [],
    queued: [],
    failed: [],
  })
})

test('notification dispatcher forwards excluded event ids before limiting pending deliveries', async () => {
  let observedExcludedIds: ReadonlySet<string> | undefined
  assert.deepEqual(
    (
      await createNotificationDispatcher({
        sinks: [{ id: 'discord', delivery: 'immediate', deliver: async () => {} }],
        tracker: {
          deliveryState: async () => {
            return undefined
          },
          markDelivered: async () => {},
          markUnitDelivered: async () => {
            return 0
          },
          markFailed: async () => {},
          pendingDeliveries: async (
            _sinkId: string,
            limit: number,
            excludedIds?: ReadonlySet<string>,
          ) => {
            observedExcludedIds = excludedIds
            return [
              {
                id: 'fallback-first',
                kind: 'task-report' as const,
                createdAtMs: 1,
                title: null,
                body: 'fallback event',
                sequence: 1,
              },
              {
                id: 'regular-next',
                kind: 'task-report' as const,
                createdAtMs: 2,
                title: null,
                body: 'regular event',
                sequence: 2,
              },
            ]
              .filter((event) => {
                return !excludedIds?.has(event.id)
              })
              .slice(0, limit)
          },
        },
      }).pending(1, new Set(['fallback-first']))
    ).map(({ id }) => {
      return id
    }),
    ['regular-next'],
  )
  assert.equal(observedExcludedIds?.has('fallback-first'), true)
})

test('notification dispatcher skips sinks already completed by the fallback journal', async () => {
  const calls: string[] = []
  assert.deepEqual(
    await createNotificationDispatcher({
      sinks: [
        {
          id: 'discord',
          delivery: 'immediate',
          deliver: async () => {
            calls.push('discord')
          },
        },
        {
          id: 'paseo',
          delivery: 'durable-queue',
          deliver: async () => {
            calls.push('paseo')
          },
        },
      ],
    }).deliver(
      {
        id: 'fallback-progress-event',
        kind: 'task-report',
        createdAtMs: 1,
        title: null,
        body: 'already delivered',
      },
      {
        track: false,
        completedSinks: new Map([
          ['discord', 'delivered'],
          ['paseo', 'queued'],
        ]),
      },
    ),
    { delivered: ['discord'], queued: ['paseo'], failed: [] },
  )
  assert.deepEqual(calls, [])
})

test('notification dispatcher resumes untracked sink units from fallback progress', async () => {
  let resumedFrom = -1
  await createNotificationDispatcher({
    sinks: [
      {
        id: 'discord',
        delivery: 'immediate',
        deliver: async (_event, progress) => {
          resumedFrom = (await progress.prepareUnitPlan?.('stable-plan')) ?? progress.completedUnits
        },
      },
    ],
  }).deliver(
    {
      id: 'fallback-progress-units',
      kind: 'task-report',
      createdAtMs: 1,
      title: null,
      body: 'resume after a partial sink delivery',
    },
    {
      track: false,
      progressObserver: {
        onUnitPlan: async () => {
          return 2
        },
        onUnitDelivered: async () => {},
      },
    },
  )

  assert.equal(resumedFrom, 2)
})

test('notification dispatcher: rejects duplicate or empty adapter names', () => {
  assert.throws(() => {
    return createNotificationDispatcher({
      sinks: [
        { id: 'discord', delivery: 'immediate', deliver: async () => {} },
        { id: 'discord', delivery: 'immediate', deliver: async () => {} },
      ],
    })
  }, /notification_sink_id_invalid/u)
})

test('notification append timeout is ambiguous and does not fall back to delivery', async () => {
  let fallbackInvoked = false
  let deliveryInvoked = false

  await assert.rejects(
    deliverWithPersistenceFallback(
      {
        id: 'append-timeout-event',
        kind: 'task-report',
        createdAtMs: 1,
        title: null,
        body: 'bounded fallback',
      },
      {
        append: () => {
          return new Promise(() => {})
        },
        appendTimeoutMs: 5,
        isPersistenceFailure: (error) => {
          return isNotificationPersistenceError(error)
        },
        deliver: async () => {
          deliveryInvoked = true
          return { delivered: [], queued: [], failed: [] }
        },
        onPersistenceFailure: () => {
          fallbackInvoked = true
        },
        markFallbackDeliveries: async () => {},
      },
    ),
    /notification_append_timeout_ambiguous/u,
  )

  assert.equal(fallbackInvoked, false)
  assert.equal(deliveryInvoked, false)
})

test('a late append failure is reconciled into durable fallback delivery', async () => {
  let rejectAppend!: (error: unknown) => void
  const append = new Promise<never>((_resolve, reject) => {
    rejectAppend = reject
  })
  let fallbackInvoked = false
  let deliveredTrack: boolean | undefined
  const recovery = Promise.withResolvers<void>()

  await assert.rejects(
    deliverWithPersistenceFallback(
      {
        id: 'late-append-failure',
        kind: 'task-abort',
        createdAtMs: 1,
        title: null,
        body: 'recover after the append settles',
      },
      {
        append: () => {
          return append
        },
        appendTimeoutMs: 5,
        isPersistenceFailure: (error) => {
          return isNotificationPersistenceError(error)
        },
        deliver: async (_event, track) => {
          deliveredTrack = track
          return { delivered: ['paseo'], queued: [], failed: [] }
        },
        onPersistenceFailure: () => {
          fallbackInvoked = true
        },
        markFallbackDeliveries: async () => {
          return recovery.resolve()
        },
      },
    ),
    /notification_append_timeout_ambiguous/u,
  )

  rejectAppend(createNotificationPersistenceError())
  let recoveryTimer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    recovery.promise,
    new Promise<never>((_resolve, reject) => {
      recoveryTimer = setTimeout(() => {
        return reject(new Error('late append recovery did not finish'))
      }, 250)
    }),
  ]).finally(() => {
    if (recoveryTimer !== undefined) clearTimeout(recoveryTimer)
  })
  assert.equal(fallbackInvoked, true)
  assert.equal(deliveredTrack, false)
})

test('a late append success resumes tracked delivery without activating fallback', async () => {
  const event = {
    id: 'late-append-success',
    kind: 'task-report' as const,
    createdAtMs: 1,
    title: 'report',
    body: 'already persisted',
  }
  let resolveAppend!: (event: NotificationEvent) => void
  const append = new Promise<NotificationEvent>((resolve) => {
    resolveAppend = resolve
  })
  let fallbackInvoked = false
  let deliveredTrack: boolean | undefined
  const recovery = Promise.withResolvers<void>()

  await assert.rejects(
    deliverWithPersistenceFallback(event, {
      append: () => {
        return append
      },
      appendTimeoutMs: 5,
      isPersistenceFailure: (error) => {
        return isNotificationPersistenceError(error)
      },
      deliver: async (_event, track) => {
        deliveredTrack = track
        recovery.resolve()
        return { delivered: ['discord'], queued: [], failed: [] }
      },
      onPersistenceFailure: () => {
        fallbackInvoked = true
      },
      markFallbackDeliveries: async () => {},
    }),
    /notification_append_timeout_ambiguous/u,
  )

  resolveAppend(event)
  let recoveryTimer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    recovery.promise,
    new Promise<never>((_resolve, reject) => {
      recoveryTimer = setTimeout(() => {
        return reject(new Error('late append success was not delivered'))
      }, 250)
    }),
  ]).finally(() => {
    if (recoveryTimer !== undefined) clearTimeout(recoveryTimer)
  })
  assert.equal(fallbackInvoked, false)
  assert.equal(deliveredTrack, true)
})

test('notification ID conflicts do not bypass persistence through the fallback path', async () => {
  let fallbackInvoked = false
  let deliveryInvoked = false
  await assert.rejects(
    deliverWithPersistenceFallback(
      {
        id: 'conflicting-event',
        kind: 'task-report',
        createdAtMs: 1,
        title: null,
        body: 'different payload',
      },
      {
        append: async () => {
          throw new Error('notification_id_conflict')
        },
        isPersistenceFailure: (error) => {
          return isNotificationPersistenceError(error)
        },
        deliver: async () => {
          deliveryInvoked = true
          return { delivered: [], queued: [], failed: [] }
        },
        onPersistenceFailure: () => {
          fallbackInvoked = true
        },
        markFallbackDeliveries: async () => {},
      },
    ),
    /notification_id_conflict/u,
  )

  assert.equal(fallbackInvoked, false)
  assert.equal(deliveryInvoked, false)
})

test('notification dispatcher bounds tracker waits before dispatch and during shutdown-related state updates', async () => {
  function pendingForever() {
    return new Promise<never>(() => {})
  }
  const tracker = {
    deliveryState: async () => {
      return {
        status: 'pending' as const,
        attempts: 0,
        retryAtMs: 0,
        completedUnits: 0,
      }
    },
    markDelivered: pendingForever,
    markUnitDelivered: async () => {
      return 0
    },
    markFailed: pendingForever,
    pendingDeliveries: pendingForever,
  }
  const dispatcher = createNotificationDispatcher({
    sinks: [
      {
        id: 'discord',
        delivery: 'immediate',
        deliver: async () => {},
      },
    ],
    tracker,
    sinkTimeoutMs: 5,
  })
  const event = {
    id: 'tracker-timeout-event',
    kind: 'task-report' as const,
    createdAtMs: 1,
    title: null,
    body: 'bounded tracker',
  }

  await assert.rejects(dispatcher.deliver(event), /notification_delivery_incomplete/u)
  await assert.rejects(dispatcher.pending(1), /notification_tracker_timeout/u)

  let sinkDispatched = false
  await assert.rejects(
    createNotificationDispatcher({
      sinks: [
        {
          id: 'discord',
          delivery: 'immediate',
          deliver: async () => {
            sinkDispatched = true
          },
        },
      ],
      tracker: { ...tracker, deliveryState: pendingForever },
      sinkTimeoutMs: 5,
    }).deliver(event),
    /notification_delivery_incomplete/u,
  )
  assert.equal(sinkDispatched, false)
})

test('notification dispatcher: 失敗の log は期限切れと送信エラーを区別し、例外本文は残さない', async () => {
  const logs: Record<string, unknown>[] = []

  await assert.rejects(
    createNotificationDispatcher({
      sinks: [
        {
          id: 'slow',
          delivery: 'immediate',
          deliver: () => {
            return new Promise<void>(() => {})
          },
        },
        {
          id: 'broken',
          delivery: 'immediate',
          deliver: async () => {
            throw new Error('private transport error')
          },
        },
      ],
      sinkTimeoutMs: 5,
      log: (entry) => {
        logs.push(entry)
      },
    }).deliver({
      id: 'event-reason',
      kind: 'progress',
      createdAtMs: 1,
      title: null,
      body: '本文',
    }),
    /notification_delivery_incomplete/u,
  )

  assert.deepEqual(
    logs.map((entry) => {
      return [entry['sink'], entry['reason']]
    }),
    [
      ['slow', 'timeout'],
      ['broken', 'error'],
    ],
  )
  assert.equal(JSON.stringify(logs).includes('private transport error'), false)
})
