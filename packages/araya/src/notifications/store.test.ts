import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { createNotificationStore } from './store.ts'

async function makeDataDir() {
  return await fs.mkdtemp(path.join(os.tmpdir(), 'araya-notification-store-'))
}

test('notification store: append is durable, ordered, cursor-paginated, and idempotent', async () => {
  const dataDir = await makeDataDir()
  let nowMs = 1_700_000_000_000
  const store = createNotificationStore(dataDir, {
    nowMs: () => {
      return nowMs
    },
  })
  const event = {
    id: 'stable-event-1',
    kind: 'task-report' as const,
    createdAtMs: nowMs,
    title: 'task[build] の報告',
    body: '完了',
    sourceItemIds: ['17:2'],
  }

  const first = await store.append(event)
  nowMs += 1_000
  const duplicate = await store.append({ ...event, createdAtMs: nowMs })

  assert.equal(first.sequence, 1)
  assert.deepEqual(duplicate, first)
  await assert.rejects(store.append({ ...event, body: '別内容' }), /notification_id_conflict/u)

  const restartedStore = createNotificationStore(dataDir, {
    nowMs: () => {
      return nowMs
    },
  })
  const history = await restartedStore.history(null, 10)

  assert.deepEqual(history.events, [{ ...event, sequence: 1 }])
  assert.equal(history.nextCursor, 1)
  assert.equal(history.reset, false)

  const next = await restartedStore.append({
    ...event,
    id: 'stable-event-2',
    createdAtMs: nowMs,
    body: '続き',
  })
  const page = await restartedStore.history(1, 10)

  assert.equal(next.sequence, 2)
  assert.deepEqual(
    page.events.map((candidate) => {
      return candidate.id
    }),
    [next.id],
  )
  assert.equal(page.nextCursor, 2)
})

test('notification store: expires and bounds only progress history, then signals cursor reset', async () => {
  const dataDir = await makeDataDir()
  let nowMs = 1_700_000_000_000
  const store = createNotificationStore(dataDir, {
    nowMs: () => {
      return nowMs
    },
  })

  await store.append({
    id: 'task-keep',
    kind: 'task-report',
    createdAtMs: nowMs,
    title: null,
    body: 'keep',
  })
  await store.append({
    id: 'progress-expire',
    kind: 'progress',
    createdAtMs: nowMs,
    title: null,
    body: 'ephemeral',
  })
  nowMs += 24 * 60 * 60 * 1000 + 1
  const history = await store.history(0, 10)

  assert.deepEqual(
    history.events.map((event) => {
      return event.id
    }),
    ['task-keep'],
  )
  assert.equal(history.reset, true)
  assert.equal(history.oldestCursor, 1)
  assert.equal(history.droppedThrough, 2)
  assert.equal(history.nextCursor, 2)
})

test('notification store: progress replay retention does not prune pending sink deliveries', async () => {
  const dataDir = await makeDataDir()
  const historyPath = path.join(dataDir, 'notifications', 'history.json')
  const nowMs = 1_700_000_000_000
  await fs.mkdir(path.dirname(historyPath), { recursive: true })
  await fs.writeFile(
    historyPath,
    JSON.stringify({
      version: 2,
      nextSequence: 503,
      droppedThrough: 0,
      events: Array.from({ length: 502 }, (_, index) => {
        return {
          id: `progress-${index + 1}`,
          kind: 'progress',
          createdAtMs: nowMs,
          title: null,
          body: `progress ${index + 1}`,
          sequence: index + 1,
          storedAtMs: nowMs,
          deliveries: {
            discord: { status: 'pending', attempts: 0, retryAtMs: nowMs },
            paseo: { status: 'queued', attempts: 0, retryAtMs: 0 },
          },
        }
      }),
    }),
  )
  const store = createNotificationStore(dataDir, {
    nowMs: () => {
      return nowMs
    },
  })
  const historyEvents = []
  let cursor = 0

  while (true) {
    const page = await store.history(cursor, 100)
    historyEvents.push(...page.events)
    cursor = page.nextCursor
    if (page.events.length < 100) break
  }

  assert.equal(historyEvents.length, 500)
  assert.equal(historyEvents[0]?.sequence, 3)
  assert.equal(historyEvents.at(-1)?.sequence, 502)
  assert.equal((await store.deliveryState('progress-1', 'discord'))?.status, 'pending')
  assert.equal((await store.pendingDeliveries('discord', 100))?.length, 100)
  assert.equal((await store.history(0, 100)).droppedThrough, 2)
})

test('notification store: history cap preserves pending report identity for retry', async () => {
  const dataDir = await makeDataDir()
  const historyPath = path.join(dataDir, 'notifications', 'history.json')
  const nowMs = 1_700_000_000_000
  await fs.mkdir(path.dirname(historyPath), { recursive: true })
  await fs.writeFile(
    historyPath,
    JSON.stringify({
      version: 2,
      nextSequence: 1_003,
      droppedThrough: 0,
      events: Array.from({ length: 1_002 }, (_, index) => {
        return {
          id: `report-${index + 1}`,
          kind: 'task-report',
          createdAtMs: nowMs,
          title: null,
          body: `report ${index + 1}`,
          sequence: index + 1,
          storedAtMs: nowMs,
          deliveries: {
            discord: { status: 'pending', attempts: 1, retryAtMs: nowMs },
            paseo: { status: 'queued', attempts: 0, retryAtMs: 0 },
          },
        }
      }),
    }),
  )
  const store = createNotificationStore(dataDir, {
    nowMs: () => {
      return nowMs
    },
  })
  const firstPage = await store.history(0, 100)
  const retried = await store.append(
    {
      id: 'report-1',
      kind: 'task-report',
      createdAtMs: nowMs + 1,
      title: null,
      body: 'report 1',
    },
    ['discord', 'paseo'],
  )

  assert.equal(firstPage.events[0]?.sequence, 3)
  assert.equal(firstPage.droppedThrough, 2)
  assert.equal(retried.sequence, 1)
  assert.equal(retried.deliveries.discord?.status, 'pending')
  assert.equal((await store.pendingDeliveries('discord', 100))[0]?.id, 'report-1')
})

test('notification store excludes fallback events before applying the pending page limit', async () => {
  const dataDir = await makeDataDir()
  const nowMs = 1_700_000_000_000
  const store = createNotificationStore(dataDir, {
    nowMs: () => {
      return nowMs
    },
  })
  const excludedIds = new Set(
    Array.from({ length: 25 }, (_, index) => {
      return `fallback-${index + 1}`
    }),
  )

  for (const id of [...excludedIds, 'regular-1', 'regular-2']) {
    await store.append({ id, kind: 'task-report', createdAtMs: nowMs, title: null, body: id }, [
      'discord',
    ])
  }

  assert.deepEqual(
    (await store.pendingDeliveries('discord', 2, excludedIds)).map(({ id }) => {
      return id
    }),
    ['regular-1', 'regular-2'],
  )
})

test('notification store: tracks each configured sink independently and migrates existing v1 history', async () => {
  const dataDir = await makeDataDir()
  const historyPath = path.join(dataDir, 'notifications', 'history.json')
  await fs.mkdir(path.dirname(historyPath), { recursive: true })
  await fs.writeFile(
    historyPath,
    JSON.stringify({
      version: 1,
      nextSequence: 2,
      droppedThrough: 0,
      events: [
        {
          id: 'legacy-1',
          kind: 'task-report',
          createdAtMs: 1_700_000_000_000,
          title: null,
          body: 'legacy',
          sequence: 1,
          discordDelivered: false,
          discordAttempts: 1,
          discordRetryAtMs: 1_700_000_015_000,
        },
      ],
    }),
  )
  let nowMs = 1_700_000_010_000
  const store = createNotificationStore(dataDir, {
    nowMs: () => {
      return nowMs
    },
  })

  assert.deepEqual(await store.pendingDeliveries('discord', 10), [])
  assert.deepEqual(await store.deliveryState('legacy-1', 'discord'), {
    status: 'pending',
    attempts: 1,
    retryAtMs: 1_700_000_015_000,
    completedUnits: 0,
  })
  assert.deepEqual(await store.deliveryState('legacy-1', 'paseo'), {
    status: 'queued',
    attempts: 0,
    retryAtMs: 0,
    completedUnits: 0,
  })

  await store.append(
    {
      id: 'new-1',
      kind: 'loop',
      createdAtMs: nowMs,
      title: null,
      body: 'new',
    },
    ['discord', 'paseo', 'test-sink'],
  )
  nowMs += 5_000
  await store.markDelivered('new-1', 'discord', 'delivered')
  await store.markFailed('new-1', 'test-sink')

  assert.equal((await store.deliveryState('new-1', 'discord'))?.status, 'delivered')
  assert.deepEqual(await store.pendingDeliveries('test-sink', 10), [])
  nowMs += 15_000
  assert.deepEqual(
    (await store.pendingDeliveries('test-sink', 10)).map((event) => {
      return event.id
    }),
    ['new-1'],
  )
})

test('notification store: bounds important history and replays from a retention gap', async () => {
  const dataDir = await makeDataDir()
  let nowMs = 1_700_000_000_000
  const historyPath = path.join(dataDir, 'notifications', 'history.json')
  await fs.mkdir(path.dirname(historyPath), { recursive: true })
  const events = Array.from({ length: 1_002 }, (_, index) => {
    return {
      id: `retained-${index + 1}`,
      kind: 'task-report',
      createdAtMs: nowMs,
      title: null,
      body: 'retained',
      sequence: index + 1,
      storedAtMs: index === 0 ? nowMs - 90 * 24 * 60 * 60 * 1000 - 1 : nowMs,
      deliveries: {},
    }
  })
  await fs.writeFile(
    historyPath,
    JSON.stringify({ version: 2, nextSequence: 1_003, droppedThrough: 0, events }),
  )
  const store = createNotificationStore(dataDir, {
    nowMs: () => {
      return nowMs
    },
  })

  try {
    const pages = []
    let page = await store.history(0, 100)
    pages.push(...page.events)
    assert.equal(page.reset, true)
    assert.equal(page.droppedThrough, 2)
    assert.equal(page.oldestCursor, 3)
    while (page.nextCursor < 1_002) {
      page = await store.history(page.nextCursor, 100)
      pages.push(...page.events)
    }

    const persisted = JSON.parse(await fs.readFile(historyPath, 'utf8'))
    assert.equal(persisted.events.length, 1_000)
    assert.equal(pages.length, 1_000)
    assert.equal(pages[0]?.sequence, 3)
    assert.equal(pages.at(-1)?.sequence, 1_002)
    assert.equal(
      new Set(
        pages.map((event) => {
          return event.sequence
        }),
      ).size,
      1_000,
    )
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('notification store: advances pages after sparse retention pruning', async () => {
  const dataDir = await makeDataDir()
  const nowMs = 1_700_000_000_000
  const historyPath = path.join(dataDir, 'notifications', 'history.json')
  await fs.mkdir(path.dirname(historyPath), { recursive: true })
  const events = Array.from({ length: 102 }, (_, index) => {
    return {
      id: `sparse-${index + 1}`,
      kind: index === 100 ? 'progress' : 'task-report',
      createdAtMs: nowMs,
      title: null,
      body: 'event',
      sequence: index + 1,
      storedAtMs: index === 100 ? nowMs - 24 * 60 * 60 * 1000 - 1 : nowMs,
      deliveries: {},
    }
  })
  await fs.writeFile(
    historyPath,
    JSON.stringify({ version: 2, nextSequence: 103, droppedThrough: 0, events }),
  )
  const store = createNotificationStore(dataDir, {
    nowMs: () => {
      return nowMs
    },
  })

  try {
    const firstPage = await store.history(0, 100)
    assert.equal(firstPage.reset, true)
    assert.equal(firstPage.nextCursor, 100)
    const secondPage = await store.history(firstPage.nextCursor, 100)

    assert.deepEqual(
      secondPage.events.map((event) => {
        return event.sequence
      }),
      [102],
    )
    assert.equal(secondPage.nextCursor, 102)
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('notification store: rejects notification bodies above the UTF-8 byte limit', async () => {
  const dataDir = await makeDataDir()
  const store = createNotificationStore(dataDir)

  try {
    await assert.rejects(
      store.append({
        id: 'oversized-body',
        kind: 'task-report',
        createdAtMs: 1_700_000_000_000,
        title: null,
        body: 'あ'.repeat(21_846),
      }),
      /notification_invalid/u,
    )
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('notification store: limits page size and rejects invalid values', async () => {
  const store = createNotificationStore(await makeDataDir())

  await assert.rejects(store.history(-1, 1), /notification_history_invalid/u)
  await assert.rejects(store.history(null, 101), /notification_history_invalid/u)
})

test('notification store: pins report identity across replay retention until task completion', async () => {
  const dataDir = await makeDataDir()
  let nowMs = 1_700_000_000_000
  const store = createNotificationStore(dataDir, {
    nowMs: () => {
      return nowMs
    },
  })
  const event = {
    id: 'durable-task-report',
    kind: 'task-report' as const,
    createdAtMs: nowMs,
    title: null,
    body: 'stable report',
  }

  const first = await store.append(event, ['discord'], { retainForRetry: true })
  await store.markDelivered(event.id, 'discord', 'delivered')
  nowMs += 90 * 24 * 60 * 60 * 1000 + 1
  await store.history(0, 10)

  const retry = await store.append({ ...event, createdAtMs: nowMs }, ['discord'], {
    retainForRetry: true,
  })
  assert.equal(retry.sequence, first.sequence)
  assert.equal(retry.deliveries.discord?.status, 'delivered')

  await store.releaseForRetry(event.id)
  const released = await store.append({ ...event, createdAtMs: nowMs }, ['discord'])
  assert.ok(released.sequence > first.sequence)
})

test('notification store: reconcilePinnedReport keeps a stored redaction when the incoming content is weaker', async () => {
  const dataDir = await makeDataDir()
  const nowMs = 1_700_000_000_000
  const store = createNotificationStore(dataDir, {
    nowMs: () => {
      return nowMs
    },
  })
  const event = {
    id: 'redaction-monotonic',
    kind: 'task-report' as const,
    createdAtMs: nowMs,
    title: 'task[redaction] の報告',
    body: 'task result contains [REDACTED]',
  }
  await store.append(event, ['discord'], { retainForRetry: true })

  // 秘密設定削除後の再 redaction（plaintext 化）は保存済み redaction で上書きされない
  const weaker = await store.reconcilePinnedReport({
    ...event,
    body: 'task result contains rotated-secret-value',
  })
  assert.ok(weaker)
  assert.equal(weaker.body, 'task result contains [REDACTED]')
  assert.equal(weaker.title, event.title)

  // マーカー数が増える方向（秘密設定追加）は従来どおり上書きされる
  const stronger = await store.reconcilePinnedReport({
    ...event,
    body: 'task result contains [REDACTED] and [REDACTED]',
  })
  assert.ok(stronger)
  assert.equal(stronger.body, 'task result contains [REDACTED] and [REDACTED]')

  // 同一内容の reconcile は no-change のまま
  const same = await store.reconcilePinnedReport({
    ...event,
    body: 'task result contains [REDACTED] and [REDACTED]',
  })
  assert.ok(same)
  assert.equal(same.sequence, stronger.sequence)

  // reconcileStoredEvent も同じ照合を行う
  const weakerStored = await store.reconcileStoredEvent({
    ...event,
    body: 'task result contains rotated-secret-value',
  })
  assert.ok(weakerStored)
  assert.equal(weakerStored.body, 'task result contains [REDACTED] and [REDACTED]')
})

test('notification store: an event excluded from bounded history never reappears after progress expires', async () => {
  const dataDir = await makeDataDir()
  const nowMs = 1_700_000_000_000
  const events = Array.from({ length: 1_000 }, (_, index) => {
    return {
      id: `pinned-report-${index + 1}`,
      kind: 'task-report',
      createdAtMs: nowMs,
      title: null,
      body: `report ${index + 1}`,
      sequence: index + 1,
      storedAtMs: nowMs,
      retainForRetry: true,
      deliveries: {},
    }
  })

  events.push({
    id: 'recent-progress',
    kind: 'progress',
    createdAtMs: nowMs,
    title: null,
    body: 'recent progress',
    sequence: 1_001,
    storedAtMs: nowMs,
    retainForRetry: false,
    deliveries: {},
  })
  const historyDir = path.join(dataDir, 'notifications')
  await fs.mkdir(historyDir)
  await fs.writeFile(
    path.join(historyDir, 'history.json'),
    JSON.stringify({ version: 2, nextSequence: 1_002, droppedThrough: 0, events }),
  )

  let clock = nowMs
  const store = createNotificationStore(dataDir, {
    nowMs: () => {
      return clock
    },
  })

  try {
    const initial = await store.history(0, 100)
    assert.equal(
      initial.events.some((event) => {
        return event.id === 'pinned-report-1'
      }),
      false,
    )

    clock += 24 * 60 * 60 * 1_000 + 1
    const afterProgressExpiry = await store.history(0, 100)
    assert.equal(
      afterProgressExpiry.events.some((event) => {
        return event.id === 'pinned-report-1'
      }),
      false,
    )
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('notification store: idempotent append keeps the sink obligations decided at acceptance', async () => {
  const dataDir = await makeDataDir()
  const store = createNotificationStore(dataDir, {
    nowMs: () => {
      return 1_700_000_000_000
    },
  })
  const event = {
    id: 'fallback-sink-expansion',
    kind: 'task-report' as const,
    createdAtMs: 1_700_000_000_000,
    title: null,
    body: 'restore additional sink',
  }

  try {
    const original = await store.append(event, ['discord'])
    await store.markDelivered(event.id, 'discord', 'delivered')
    // 後から有効化された sink を、受付済みの通知の配送義務へ加えない
    const retried = await store.append(event, ['discord', 'paseo'])

    assert.equal(retried.sequence, original.sequence)
    assert.equal(retried.deliveries.discord?.status, 'delivered')
    assert.equal(retried.deliveries.paseo, undefined)
    assert.deepEqual(await store.pendingDeliveries('paseo', 10), [])
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('notification store: a report pin that was never released expires after its maximum age', async () => {
  const dataDir = await makeDataDir()
  let nowMs = 1_700_000_000_000
  const store = createNotificationStore(dataDir, {
    nowMs: () => {
      return nowMs
    },
  })
  const event = {
    id: 'stale-report-pin',
    kind: 'task-report' as const,
    createdAtMs: nowMs,
    title: null,
    body: 'report whose release failed',
  }

  try {
    const first = await store.append(event, ['discord'], { retainForRetry: true })
    await store.markDelivered(event.id, 'discord', 'delivered')

    // 履歴の保持期間を越えても、上限までは pin が同じ identity を守る
    nowMs += 90 * 24 * 60 * 60 * 1000 + 1
    await store.history(0, 10)
    assert.equal(
      (await store.append(event, ['discord'], { retainForRetry: true })).sequence,
      first.sequence,
    )

    // 解除が失敗したまま上限を過ぎた pin は回収され、行も通常の保持規則に従って消える
    nowMs += 90 * 24 * 60 * 60 * 1000
    await store.history(0, 10)
    const renewed = await store.append({ ...event, createdAtMs: nowMs }, ['discord'])
    assert.ok(renewed.sequence > first.sequence)
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('notification store: a progress failure after acceptance stays retryable and survives progress pruning', async () => {
  const dataDir = await makeDataDir()
  let nowMs = 1_700_000_000_000
  const store = createNotificationStore(dataDir, {
    nowMs: () => {
      return nowMs
    },
  })
  // 実物の progress monitor が作る event ID と同じ形（araya-progress-<32桁>）
  const event = {
    id: `araya-progress-${'b'.repeat(32)}`,
    kind: 'progress' as const,
    createdAtMs: nowMs,
    title: 'progress title',
    body: 'progress body',
  }

  // progress 通知は fan-out 前に受理され、両 sink の配送状態が採択時点の obligation として残る
  const accepted = await store.append(event, ['discord', 'paseo'])
  assert.equal(accepted.kind, 'progress')

  // Discord 配送が失敗しても pending のまま残り、Paseo は queue 済みで独立して進む
  const pendingDiscord = await store.pendingDeliveries('discord', 100)
  assert.equal(pendingDiscord[0]?.id, event.id)
  await store.markDelivered(event.id, 'paseo', 'queued')
  const stillDiscord = await store.pendingDeliveries('discord', 100)
  assert.equal(stillDiscord[0]?.id, event.id)
  assert.equal(stillDiscord[0]?.kind, 'progress')
  // Paseo 側は queue 済みとして扱い、Discord retry が進んでも queue 済みを戻さない
  assert.equal((await store.pendingDeliveries('paseo', 100)).length, 0)

  // history を read-back しても、ID・種別・本文が同じ event として返る
  const history = await store.history(0, 100)
  const replayed = history.events.find((candidate) => {
    return candidate.id === event.id
  })
  assert.equal(replayed?.kind, 'progress')
  assert.equal(replayed?.body, event.body)

  // progress の可視 history が expire しても、未配送の sink state は history とは独立して残る
  nowMs += 25 * 60 * 60 * 1000
  const pruned = await store.history(0, 100)
  assert.equal(
    pruned.events.some((candidate) => {
      return candidate.id === event.id
    }),
    false,
  )
  const stillPending = (await store.pendingDeliveries('discord', 100))[0]
  assert.equal(stillPending?.id, event.id)
  assert.equal(stillPending?.kind, 'progress')
})
