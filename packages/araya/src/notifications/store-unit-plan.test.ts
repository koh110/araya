import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { createNotificationStore } from './store.ts'

test('notification store confirms chunk indexes idempotently and resets progress when a plan changes', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-notification-unit-plan-'))
  const store = createNotificationStore(dataDir, {
    nowMs: () => {
      return 1_700_000_000_000
    },
  })
  const event = {
    id: 'chunk-progress-idempotency',
    kind: 'task-report' as const,
    createdAtMs: 1_700_000_000_000,
    title: null,
    body: 'chunked report',
  }

  try {
    await store.append(event, ['discord'])
    assert.equal(await store.prepareUnitPlan(event.id, 'discord', 'a'.repeat(64)), 0)
    assert.equal(await store.markUnitDelivered(event.id, 'discord', 0), 1)
    assert.equal(await store.markUnitDelivered(event.id, 'discord', 0), 1)
    assert.equal(await store.markUnitDelivered(event.id, 'discord', 2), 1)
    assert.deepEqual((await store.deliveryState(event.id, 'discord'))?.completedUnitIndexes, [2])
    assert.equal(await store.markUnitDelivered(event.id, 'discord', 1), 3)
    assert.equal((await store.deliveryState(event.id, 'discord'))?.completedUnits, 3)

    assert.equal(await store.prepareUnitPlan(event.id, 'discord', 'b'.repeat(64)), 0)
    assert.equal((await store.deliveryState(event.id, 'discord'))?.completedUnits, 0)
    assert.deepEqual((await store.deliveryState(event.id, 'discord'))?.completedUnitIndexes, [])
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
