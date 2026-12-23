import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { createNotificationStore } from './store.ts'

test('notification outbox retries Discord with backoff and persists delivery completion', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-notification-outbox-'))
  let nowMs = 1_700_000_000_000
  const store = createNotificationStore(dataDir, {
    nowMs: () => {
      return nowMs
    },
  })
  const event = {
    id: 'discord-outbox-1',
    kind: 'task-abort' as const,
    createdAtMs: nowMs,
    title: null,
    body: 'stopped',
  }

  await store.append(event, ['discord'])
  assert.deepEqual(await store.pendingDeliveries('discord'), [{ ...event, sequence: 1 }])
  await store.markFailed(event.id, 'discord')
  assert.deepEqual(await store.pendingDeliveries('discord'), [])
  nowMs += 15_000
  assert.deepEqual(await store.pendingDeliveries('discord'), [{ ...event, sequence: 1 }])
  await store.markDelivered(event.id, 'discord', 'delivered')
  assert.deepEqual(await store.pendingDeliveries('discord'), [])
  assert.equal(
    (await createNotificationStore(dataDir).deliveryState(event.id, 'discord'))?.status,
    'delivered',
  )
})

test('notification outbox: pendingDeliveries preserves sourceItemIds across retry and restart', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-notification-outbox-'))
  let nowMs = 1_700_000_000_000
  const store = createNotificationStore(dataDir, {
    nowMs: () => {
      return nowMs
    },
  })
  const sourceItemIds = ['1:1', '2:5']
  const event = {
    id: 'discord-outbox-source-1',
    kind: 'task-abort' as const,
    createdAtMs: nowMs,
    title: null,
    body: 'stopped',
    sourceItemIds,
  }

  await store.append(event, ['discord'])
  // retry ページは dedup key（sourceItemIds）を保持し、内部状態は流さない
  assert.deepEqual(await store.pendingDeliveries('discord'), [{ ...event, sequence: 1 }])

  // 再起動後も同一イベントとして復元される（別通知として扱われない）
  const reopened = createNotificationStore(dataDir, {
    nowMs: () => {
      return nowMs
    },
  })
  assert.deepEqual(await reopened.pendingDeliveries('discord'), [{ ...event, sequence: 1 }])
})
