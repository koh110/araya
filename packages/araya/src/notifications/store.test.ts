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
  const store = createNotificationStore(dataDir, { nowMs: () => nowMs })
  const event = {
    id: 'stable-event-1',
    kind: 'task-report' as const,
    createdAtMs: nowMs,
    title: 'task[build] の報告',
    body: '完了',
  }

  const first = await store.append(event)
  nowMs += 1_000
  const duplicate = await store.append({ ...event, createdAtMs: nowMs })

  assert.equal(first.sequence, 1)
  assert.deepEqual(duplicate, first)
  await assert.rejects(store.append({ ...event, body: '別内容' }), /notification_id_conflict/u)

  const restartedStore = createNotificationStore(dataDir, { nowMs: () => nowMs })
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
    page.events.map((candidate) => candidate.id),
    [next.id],
  )
  assert.equal(page.nextCursor, 2)
})

test('notification store: expires and bounds only progress history, then signals cursor reset', async () => {
  const dataDir = await makeDataDir()
  let nowMs = 1_700_000_000_000
  const store = createNotificationStore(dataDir, { nowMs: () => nowMs })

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
  await store.markDiscordDelivered('progress-expire')
  nowMs += 24 * 60 * 60 * 1000 + 1
  const history = await store.history(0, 10)

  assert.deepEqual(
    history.events.map((event) => event.id),
    ['task-keep'],
  )
  assert.equal(history.reset, true)
  assert.equal(history.oldestCursor, 1)
  assert.equal(history.droppedThrough, 2)
  assert.equal(history.nextCursor, 2)
})

test('notification store: limits page size and rejects invalid values', async () => {
  const store = createNotificationStore(await makeDataDir())

  await assert.rejects(store.history(-1, 1), /notification_history_invalid/u)
  await assert.rejects(store.history(null, 101), /notification_history_invalid/u)
})
