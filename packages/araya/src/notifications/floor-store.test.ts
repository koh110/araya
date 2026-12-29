import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { createReportFloorStore } from './floor-store.ts'

const NOW_MS = 1_800_000_000_000
const CAPACITY = 2_000

// 上限ちょうどの件数を持つ file を直接作る（1 件ずつ raise すると、件数の分だけ file 全体を書き直す）
async function seedFullFloorFile(dataDir: string) {
  const floors: Record<string, unknown> = {}
  for (let index = 0; index < CAPACITY; index += 1) {
    floors[`seed-${index}`] = {
      kind: 'task-report',
      createdAtMs: NOW_MS,
      updatedAtMs: NOW_MS,
      title: null,
      body: `seed ${index}`,
    }
  }
  const directory = path.join(dataDir, 'notifications')
  await fs.mkdir(directory, { recursive: true, mode: 0o700 })
  await fs.writeFile(
    path.join(directory, 'report-floors.json'),
    `${JSON.stringify({ version: 1, floors })}\n`,
    {
      mode: 0o600,
    },
  )
}

test('report floor store refuses a new ID at capacity and keeps the file readable', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-report-floor-capacity-'))
  const store = createReportFloorStore(dataDir, {
    nowMs: () => {
      return NOW_MS
    },
  })

  try {
    await seedFullFloorFile(dataDir)

    await assert.rejects(
      store.raise('overflow-report', {
        kind: 'task-report',
        createdAtMs: NOW_MS,
        title: null,
        body: 'new report',
      }),
      { message: 'notification_report_floor_full' },
    )

    // 拒否しても file は読めるままで、既存の下限の確認も、既存 ID の更新もできる
    assert.equal((await store.get('seed-0'))?.body, 'seed 0')
    assert.equal(await store.get('overflow-report'), undefined)
    assert.equal(
      (
        await store.raise('seed-1', {
          kind: 'task-report',
          createdAtMs: NOW_MS,
          title: null,
          body: 'seed [REDACTED]',
        })
      ).body,
      'seed [REDACTED]',
    )
    assert.equal((await store.get('seed-1'))?.body, 'seed [REDACTED]')
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('report floor store accepts a new ID again once a floor is released', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-report-floor-release-'))
  const store = createReportFloorStore(dataDir, {
    nowMs: () => {
      return NOW_MS
    },
  })

  try {
    await seedFullFloorFile(dataDir)
    await assert.rejects(
      store.raise('overflow-report', {
        kind: 'task-report',
        createdAtMs: NOW_MS,
        title: null,
        body: 'new report',
      }),
      { message: 'notification_report_floor_full' },
    )

    await store.release('seed-0')

    assert.equal(
      (
        await store.raise('overflow-report', {
          kind: 'task-report',
          createdAtMs: NOW_MS,
          title: null,
          body: 'new report',
        })
      ).body,
      'new report',
    )
    assert.equal(await store.get('seed-0'), undefined)
    assert.equal((await store.get('overflow-report'))?.body, 'new report')
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
