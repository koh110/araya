import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { removeTempFixture } from '../../test/support/temp-fixture-removal.ts'
import {
  createNotificationDispatcher,
  deliverWithPersistenceFallback,
  truncateNotificationBody,
  type NotificationDeliveryResult,
} from './delivery.ts'
import { createNotificationStore } from './store.ts'

// 実 store を使う timeout テストの待ち時間。10ms のような短い値は CPU 負荷下で tracker 操作そのものが
// timeout し、検証したい挙動ではなく I/O の揺らぎで失敗するため、負荷でも超えない余裕を持たせる
const STORE_BACKED_SINK_TIMEOUT_MS = 250
// 配送状態を読み書きする期限。省略すると sink と同じ 250ms になり、遅い disk では 25 件分の記録を
// 順に書くだけで超える。確かめたいのは sink の timeout なので、こちらでは打ち切らない長さにする
const STORE_BACKED_TRACKER_TIMEOUT_MS = 10_000

// timeout で待たれなかった markFailed などが store の直列キューに残り得る。
// 直列化された読み取りを 1 回挟んでキューが空になってから fixture を消し、削除中の書込みによる ENOTEMPTY を避ける
async function removeStoreFixture(
  store: ReturnType<typeof createNotificationStore>,
  dataDir: string,
) {
  await store.deliveryState('fixture-drain-barrier', 'discord').catch(() => {
    return undefined
  })
  await removeTempFixture({ root: dataDir })
}

test('notification body truncation preserves UTF-8 and includes an explicit marker', () => {
  const body = truncateNotificationBody('あ'.repeat(30_000))

  assert.ok(Buffer.byteLength(body, 'utf8') <= 64 * 1024)
  assert.ok(body.endsWith('[…通知本文をサイズ上限に合わせて省略しました]'))
  assert.equal(body.includes('�'), false)
})

test('notification dispatcher: three sinks persist independent retries without redelivering successes', async () => {
  let nowMs = 1_700_000_000_000
  const store = createNotificationStore(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-notification-fanout-')),
    {
      nowMs: () => {
        return nowMs
      },
    },
  )
  const calls = { discord: 0, paseo: 0, third: 0 }
  const received: Record<string, Array<{ id: string; body: string }>> = {
    discord: [],
    paseo: [],
    third: [],
  }
  let failDiscord = false
  let failThird = true
  const dispatcher = createNotificationDispatcher({
    sinks: [
      {
        id: 'discord',
        delivery: 'immediate',
        deliver: async (event) => {
          calls.discord += 1
          received.discord?.push({ id: event.id, body: event.body })
          if (failDiscord) {
            failDiscord = false
            throw new Error('discord unavailable')
          }
        },
      },
      {
        id: 'paseo',
        delivery: 'durable-queue',
        deliver: async (event) => {
          calls.paseo += 1
          received.paseo?.push({ id: event.id, body: event.body })
        },
      },
      {
        id: 'third',
        delivery: 'immediate',
        deliver: async (event) => {
          calls.third += 1
          received.third?.push({ id: event.id, body: event.body })
          if (failThird) {
            failThird = false
            throw new Error('third sink unavailable')
          }
        },
      },
    ],
    tracker: store,
    nowMs: () => {
      return nowMs
    },
  })
  const first = {
    id: 'three-sink-first',
    kind: 'task-report' as const,
    createdAtMs: nowMs,
    title: null,
    body: 'first',
  }
  await store.append(first, dispatcher.sinkIds)
  await assert.rejects(dispatcher.deliver(first), /notification_delivery_incomplete/u)
  assert.deepEqual(calls, { discord: 1, paseo: 1, third: 1 })
  assert.deepEqual(received.discord, [{ id: first.id, body: first.body }])
  assert.deepEqual(received.paseo, [{ id: first.id, body: first.body }])
  assert.deepEqual(received.third, [{ id: first.id, body: first.body }])
  nowMs += 15_000
  assert.deepEqual(
    (await dispatcher.pending()).map((event) => {
      return event.id
    }),
    [first.id],
  )
  await dispatcher.deliver(first)
  assert.deepEqual(calls, { discord: 1, paseo: 1, third: 2 })
  assert.equal((await store.deliveryState(first.id, 'third'))?.status, 'delivered')

  const second = { ...first, id: 'three-sink-second', body: 'second', createdAtMs: nowMs }
  failDiscord = true
  await store.append(second, dispatcher.sinkIds)
  await assert.rejects(dispatcher.deliver(second), /notification_delivery_incomplete/u)
  assert.deepEqual(calls, { discord: 2, paseo: 2, third: 3 })
  nowMs += 15_000
  await dispatcher.deliver(second)
  assert.deepEqual(calls, { discord: 3, paseo: 2, third: 3 })
  assert.equal((await store.deliveryState(second.id, 'paseo'))?.status, 'queued')
  assert.equal((await store.deliveryState(second.id, 'discord'))?.status, 'delivered')
})

test('notification dispatcher: Discord chunk retry resumes after the last durably completed unit', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-notification-chunk-retry-'))
  let nowMs = 1_700_000_000_000
  const store = createNotificationStore(dataDir, {
    nowMs: () => {
      return nowMs
    },
  })
  const sent: string[] = []
  let failAtSecondChunk = true
  function createDispatcher(tracker: ReturnType<typeof createNotificationStore>) {
    return createNotificationDispatcher({
      sinks: [
        {
          id: 'discord',
          delivery: 'immediate',
          deliver: async (_event, progress) => {
            const chunks = ['chunk-0', 'chunk-1', 'chunk-2']
            for (let index = progress.completedUnits; index < chunks.length; index += 1) {
              if (failAtSecondChunk && index === 1) {
                failAtSecondChunk = false
                throw new Error('synthetic second chunk failure')
              }
              sent.push(chunks[index] ?? '')
              await progress.markUnitDelivered(index)
            }
          },
        },
      ],
      tracker,
      nowMs: () => {
        return nowMs
      },
    })
  }

  let dispatcher = createDispatcher(store)
  const event = {
    id: 'chunk-resume-event',
    kind: 'task-report' as const,
    createdAtMs: nowMs,
    title: null,
    body: 'multi-chunk report',
  }

  try {
    await store.append(event, dispatcher.sinkIds)
    await assert.rejects(dispatcher.deliver(event), /notification_delivery_incomplete/u)
    assert.deepEqual(sent, ['chunk-0'])
    assert.equal((await store.deliveryState(event.id, 'discord'))?.completedUnits, 1)

    const restartedStore = createNotificationStore(dataDir, {
      nowMs: () => {
        return nowMs
      },
    })
    dispatcher = createDispatcher(restartedStore)
    nowMs += 15_000
    await dispatcher.deliver(event)
    assert.deepEqual(sent, ['chunk-0', 'chunk-1', 'chunk-2'])
    assert.equal((await restartedStore.deliveryState(event.id, 'discord'))?.completedUnits, 3)
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('notification store: a changed Discord chunk plan resets completed units before retry', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-notification-chunk-plan-'))
  const store = createNotificationStore(dataDir)
  const event = {
    id: 'chunk-plan-event',
    kind: 'task-report' as const,
    createdAtMs: 1_700_000_000_000,
    title: null,
    body: 'safe text before runtime redaction changes',
  }

  try {
    await store.append(event, ['discord'])
    assert.equal(await store.prepareUnitPlan(event.id, 'discord', 'a'.repeat(64)), 0)
    await store.markUnitDelivered(event.id, 'discord', 0)
    assert.equal((await store.deliveryState(event.id, 'discord'))?.completedUnits, 1)
    assert.equal(await store.prepareUnitPlan(event.id, 'discord', 'a'.repeat(64)), 1)

    assert.equal(await store.prepareUnitPlan(event.id, 'discord', 'b'.repeat(64)), 0)
    const delivery = await store.deliveryState(event.id, 'discord')
    assert.equal(delivery?.unitPlanHash, 'b'.repeat(64))
    assert.equal(delivery?.completedUnits, 0)
    assert.deepEqual(delivery?.completedUnitIndexes, [])
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('notification dispatcher: untracked fallback reaches independent sinks when the tracker is unavailable', async () => {
  const calls: string[] = []
  const result = await createNotificationDispatcher({
    sinks: [
      {
        id: 'discord',
        delivery: 'immediate',
        deliver: async (event) => {
          calls.push(`discord:${event.id}`)
        },
      },
      {
        id: 'paseo',
        delivery: 'durable-queue',
        deliver: async (event) => {
          calls.push(`paseo:${event.id}`)
        },
      },
    ],
    tracker: {
      deliveryState: async () => {
        throw new Error('tracker unavailable')
      },
      markDelivered: async () => {
        throw new Error('tracker unavailable')
      },
      markUnitDelivered: async () => {
        throw new Error('tracker unavailable')
      },
      markFailed: async () => {
        throw new Error('tracker unavailable')
      },
      pendingDeliveries: async () => {
        throw new Error('tracker unavailable')
      },
    },
  }).deliver(
    {
      id: 'untracked-event',
      kind: 'task-report',
      createdAtMs: 1_700_000_000_000,
      title: null,
      body: 'fallback',
    },
    { track: false },
  )

  assert.deepEqual(calls, ['discord:untracked-event', 'paseo:untracked-event'])
  assert.deepEqual(result.delivered, ['discord'])
  assert.deepEqual(result.queued, ['paseo'])
  assert.deepEqual(result.failed, [])
})

test('notification dispatcher: untracked fallback reports completed chunks before a later failure', async () => {
  const progress: { sinkId: string; planHash?: string; unitIndex?: number }[] = []
  const planHash = 'c'.repeat(64)

  await assert.rejects(
    createNotificationDispatcher({
      sinks: [
        {
          id: 'discord',
          delivery: 'immediate',
          deliver: async (_event, sinkProgress) => {
            await sinkProgress.prepareUnitPlan?.(planHash)
            await sinkProgress.markUnitDelivered(0)
            throw new Error('later chunk failed')
          },
        },
      ],
    }).deliver(
      {
        id: 'untracked-partial-event',
        kind: 'task-report',
        createdAtMs: 1_700_000_000_000,
        title: null,
        body: 'partial report',
      },
      {
        track: false,
        progressObserver: {
          onUnitPlan: (sinkId, observedPlanHash) => {
            progress.push({ sinkId, planHash: observedPlanHash })
          },
          onUnitDelivered: (sinkId, _observedPlanHash, unitIndex) => {
            progress.push({ sinkId, unitIndex })
          },
        },
      },
    ),
    /notification_delivery_incomplete/u,
  )

  assert.deepEqual(progress, [
    { sinkId: 'discord', planHash },
    { sinkId: 'discord', unitIndex: 0 },
  ])
})

test('notification delivery: outbox failure still attempts every independent sink', async () => {
  const calls: string[] = []
  const dispatcher = createNotificationDispatcher({
    sinks: [
      {
        id: 'discord',
        delivery: 'immediate',
        deliver: async (event) => {
          calls.push(`discord:${event.id}`)
        },
      },
      {
        id: 'paseo',
        delivery: 'durable-queue',
        deliver: async (event) => {
          calls.push(`paseo:${event.id}`)
          throw new Error('paseo unavailable')
        },
      },
    ],
  })
  let persistenceFailureLogged = false
  let fallbackResult: NotificationDeliveryResult | undefined

  await assert.rejects(
    deliverWithPersistenceFallback(
      {
        id: 'outbox-fallback-event',
        kind: 'task-report',
        createdAtMs: 1_700_000_000_000,
        title: null,
        body: 'report',
      },
      {
        append: async () => {
          throw new Error('outbox unavailable')
        },
        isPersistenceFailure: (error: unknown) => {
          return error instanceof Error && error.message === 'outbox unavailable'
        },
        deliver: (notice, track) => {
          return dispatcher.deliver(notice, { track })
        },
        onPersistenceFailure: () => {
          persistenceFailureLogged = true
        },
        markFallbackDeliveries: async (result) => {
          fallbackResult = result
        },
      },
    ),
    /notification_delivery_incomplete/u,
  )

  assert.equal(persistenceFailureLogged, true)
  assert.deepEqual(calls, ['discord:outbox-fallback-event', 'paseo:outbox-fallback-event'])
  assert.deepEqual(fallbackResult, {
    delivered: ['discord'],
    queued: [],
    failed: ['paseo'],
  })
})

test('notification delivery: tracked fan-out uses the canonical event returned by persistence', async () => {
  const event = {
    id: 'canonical-event',
    kind: 'task-report' as const,
    createdAtMs: 1_700_000_000_000,
    title: null,
    body: 'report',
  }
  const canonical = { ...event, createdAtMs: event.createdAtMs - 1_000 }
  let delivered: { createdAtMs: number; body: string } | undefined

  await deliverWithPersistenceFallback(event, {
    append: async () => {
      return canonical
    },
    isPersistenceFailure: () => {
      return false
    },
    deliver: async (persisted) => {
      delivered = { createdAtMs: persisted.createdAtMs, body: persisted.body }
      return { delivered: ['discord'], queued: [], failed: [] }
    },
    onPersistenceFailure: () => {
      return assert.fail('persistence unexpectedly failed')
    },
    markFallbackDeliveries: async () => {},
  })

  assert.deepEqual(delivered, {
    createdAtMs: canonical.createdAtMs,
    body: canonical.body,
  })
})

test('notification delivery: ID conflict does not use persistence fallback', async () => {
  let delivered = false

  await assert.rejects(
    deliverWithPersistenceFallback(
      {
        id: 'conflicting-event',
        kind: 'task-report',
        createdAtMs: 1_700_000_000_000,
        title: null,
        body: 'new body',
      },
      {
        append: async () => {
          throw new Error('notification_id_conflict')
        },
        isPersistenceFailure: () => {
          return false
        },
        deliver: async () => {
          delivered = true
          return { delivered: ['discord'], queued: [], failed: [] }
        },
        onPersistenceFailure: () => {
          return assert.fail('ID conflict was treated as persistence failure')
        },
        markFallbackDeliveries: async () => {},
      },
    ),
    /notification_id_conflict/u,
  )
  assert.equal(delivered, false)
})

test('notification dispatcher: a hung sink times out without blocking other or later events', async () => {
  let completed = 0
  const dispatcher = createNotificationDispatcher({
    sinkTimeoutMs: 10,
    sinks: [
      {
        id: 'hung',
        delivery: 'immediate',
        deliver: async () => {
          return await new Promise<void>(() => {})
        },
      },
      {
        id: 'healthy',
        delivery: 'immediate',
        deliver: async () => {
          completed += 1
        },
      },
    ],
  })
  const first = {
    id: 'timeout-first',
    kind: 'progress' as const,
    createdAtMs: 1_700_000_000_000,
    title: null,
    body: 'first',
  }

  await assert.rejects(dispatcher.deliver(first), (error: unknown) => {
    return (
      error instanceof Error &&
      'failed' in error &&
      Array.isArray(error.failed) &&
      error.failed.includes('hung')
    )
  })
  await assert.rejects(
    dispatcher.deliver({ ...first, id: 'timeout-second', body: 'second' }),
    /notification_delivery_incomplete/u,
  )
  assert.equal(completed, 2)
})

test('notification dispatcher: late timeout does not overlap retry or skip chunks', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-notification-late-unit-'))
  let nowMs = 1_700_000_000_000
  const store = createNotificationStore(dataDir, {
    nowMs: () => {
      return nowMs
    },
  })
  let releaseFirstChunk: (() => void) | undefined
  const firstChunk = new Promise<void>((resolve) => {
    releaseFirstChunk = resolve
  })
  const firstAttempt = Promise.withResolvers<void>()
  const sent: string[] = []
  let attempts = 0
  const event = {
    id: 'late-unit-event',
    kind: 'task-report' as const,
    createdAtMs: nowMs,
    title: null,
    body: 'two chunks',
  }
  const dispatcher = createNotificationDispatcher({
    sinkTimeoutMs: STORE_BACKED_SINK_TIMEOUT_MS,
    trackerTimeoutMs: STORE_BACKED_TRACKER_TIMEOUT_MS,
    tracker: store,
    nowMs: () => {
      return nowMs
    },
    sinks: [
      {
        id: 'discord',
        delivery: 'immediate',
        deliver: async (_notification, progress) => {
          const attempt = ++attempts
          try {
            for (let index = progress.completedUnits; index < 2; index += 1) {
              if (index === 0) {
                if (attempt === 1) await firstChunk
                sent.push(`chunk-${index}`)
                await progress.markUnitDelivered(index)
              } else if (attempt < 2) {
                throw new Error('synthetic chunk failure')
              } else {
                sent.push(`chunk-${index}`)
                await progress.markUnitDelivered(index)
              }
            }
          } finally {
            if (attempt === 1) firstAttempt.resolve()
          }
        },
      },
    ],
  })

  try {
    await store.append(event, dispatcher.sinkIds)
    await assert.rejects(dispatcher.deliver(event), /notification_delivery_incomplete/u)
    const firstRetryAt = (await store.deliveryState(event.id, 'discord'))?.retryAtMs
    assert.ok(firstRetryAt !== undefined)
    nowMs = firstRetryAt
    await assert.rejects(dispatcher.deliver(event), /notification_delivery_incomplete/u)
    // 排他拒否（in-flight）は実配送失敗ではなくmarkFailedしない: attemptsを進めない
    assert.equal((await store.deliveryState(event.id, 'discord'))?.attempts, 1)
    releaseFirstChunk?.()
    await firstAttempt.promise

    const nextRetryAt = (await store.deliveryState(event.id, 'discord'))?.retryAtMs
    assert.ok(nextRetryAt !== undefined)
    nowMs = nextRetryAt
    await dispatcher.deliver(event)

    assert.deepEqual(sent, ['chunk-0', 'chunk-1'])
    assert.equal(
      attempts,
      2,
      'the retry must not start while the timed-out sink call is still running',
    )
    assert.equal((await store.deliveryState(event.id, 'discord'))?.completedUnits, 2)
  } finally {
    releaseFirstChunk?.()
    await removeStoreFixture(store, dataDir)
  }
})

test('notification dispatcher: hung attempts do not starve later pending events', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-notification-starve-'))
  let nowMs = 1_700_000_000_000
  const store = createNotificationStore(dataDir, {
    nowMs: () => {
      return nowMs
    },
  })
  const dispatcher = createNotificationDispatcher({
    sinkTimeoutMs: STORE_BACKED_SINK_TIMEOUT_MS,
    trackerTimeoutMs: STORE_BACKED_TRACKER_TIMEOUT_MS,
    tracker: store,
    nowMs: () => {
      return nowMs
    },
    sinks: [
      {
        id: 'discord',
        delivery: 'immediate',
        deliver: async () => {
          return await new Promise<void>(() => {})
        },
      },
    ],
  })
  try {
    for (let index = 0; index < 30; index += 1) {
      await store.append(
        {
          id: `starve-event-${index}`,
          kind: 'progress' as const,
          createdAtMs: nowMs,
          title: null,
          body: `body-${index}`,
        },
        dispatcher.sinkIds,
      )
    }
    const firstBatch = await dispatcher.pending(25)
    assert.equal(firstBatch.length, 25)
    // 全 event の discord attempt が hang する。timeout 後は markFailed で backoff するが
    // attempt 自体は非 settle のまま sinkAttempts に残り続ける
    await Promise.allSettled(
      firstBatch.map((event) => {
        return dispatcher.deliver(event)
      }),
    )
    nowMs += 15_000
    // 修正前: in-flight な先頭25件が再び返り、26件目以降が恒久的に starve する
    // 修正後: in-flight な event×sink は limit 適用前に除外され、後続 event が選ばれる
    assert.deepEqual(
      (await dispatcher.pending(25)).map((event) => {
        return event.id
      }),
      Array.from({ length: 5 }, (_, offset) => {
        return `starve-event-${25 + offset}`
      }),
    )
  } finally {
    await removeStoreFixture(store, dataDir)
  }
})
