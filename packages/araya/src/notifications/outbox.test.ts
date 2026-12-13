import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { createNotificationStore } from './store.ts'

test('notification outbox retries Discord with backoff and persists delivery completion', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-notification-outbox-'))
  let nowMs = 1_700_000_000_000
  const store = createNotificationStore(dataDir, { nowMs: () => nowMs })
  const event = {
    id: 'discord-outbox-1',
    kind: 'task-abort' as const,
    createdAtMs: nowMs,
    title: null,
    body: 'stopped',
  }

  await store.append(event)
  assert.deepEqual(await store.pendingDiscord(), [event])
  await store.markDiscordFailed(event.id)
  assert.deepEqual(await store.pendingDiscord(), [])
  nowMs += 15_000
  assert.deepEqual(await store.pendingDiscord(), [event])
  await store.markDiscordDelivered(event.id)
  assert.deepEqual(await store.pendingDiscord(), [])
  assert.equal(await createNotificationStore(dataDir).discordDelivered(event.id), true)
})
