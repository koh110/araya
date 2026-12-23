import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import {
  createNotificationFallbackJournal,
  type NotificationFallbackRecord,
} from './fallback-store.ts'

test('notification fallback journal survives restart with per-sink and chunk delivery progress', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-notification-fallback-'))
  const record: NotificationFallbackRecord = {
    event: {
      id: 'fallback-event-1',
      kind: 'task-report',
      createdAtMs: 1_700_000_000_000,
      title: 'task[build] の報告',
      body: 'credential=[REDACTED]',
      sourceItemIds: ['17:2'],
    },
    retainForRetry: true,
    requiredSinks: ['discord', 'paseo'],
    delivered: [],
    queued: ['paseo'],
    unitPlanHashes: { discord: 'a'.repeat(64) },
    completedUnitIndexes: { discord: [0, 2] },
  }

  try {
    await createNotificationFallbackJournal(dataDir).replace([record])
    const restartedJournal = createNotificationFallbackJournal(dataDir)
    assert.deepEqual(await restartedJournal.load(), [record])

    const directoryStat = await fs.stat(path.join(dataDir, 'notifications'))
    const fileStat = await fs.stat(path.join(dataDir, 'notifications', 'fallback.json'))
    assert.equal(directoryStat.mode & 0o777, 0o700)
    assert.equal(fileStat.mode & 0o777, 0o600)
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('notification fallback journal rejects invalid replacement without overwriting recoverable records', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-notification-fallback-'))
  const journal = createNotificationFallbackJournal(dataDir)
  const record: NotificationFallbackRecord = {
    event: {
      id: 'fallback-event-2',
      kind: 'loop',
      createdAtMs: 1_700_000_000_000,
      title: null,
      body: 'bounded notice',
    },
    retainForRetry: false,
    requiredSinks: ['discord'],
    delivered: ['discord'],
    queued: [],
    unitPlanHashes: {},
    completedUnitIndexes: {},
  }

  try {
    await journal.replace([record])
    await assert.rejects(
      journal.replace([{ ...record, event: { ...record.event, id: 'invalid/id' } }]),
      /notification_fallback_journal_invalid/u,
    )
    assert.deepEqual(await journal.load(), [record])
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
