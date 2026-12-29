import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test, vi } from 'vite-plus/test'

import { createRedactor } from '../infrastructure/redaction.ts'
import { createNotificationService } from './service.ts'

// 名前解決の packet が失われると、resolver の再試行まで 5 秒待ってから送信が成功する
test('notification service: 名前解決の再試行（5 秒）を挟んだ送信を失敗にしない', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-sink-timeout-'))
  const logs: Record<string, unknown>[] = []
  const started = Promise.withResolvers<void>()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

  try {
    const delivery = (
      await createNotificationService({
        dataDir,
        redactor: createRedactor([]),
        log: (entry) => {
          logs.push(entry)
        },
        nowMs: Date.now,
        sleep: async () => {},
        stopSignal: new AbortController().signal,
        sinks: [
          {
            id: 'discord',
            delivery: 'immediate',
            deliver: async () => {
              await new Promise<void>((resolve) => {
                setTimeout(resolve, 5_400)
                started.resolve()
              })
            },
          },
        ],
      })
    ).deliverProgress('本文', 'progress-dns-retry')
    // 先に reject しても unhandled rejection にせず、下の await で判定する
    delivery.catch(() => {})
    await started.promise
    // Paseo 側の file 書き込みは実時間で進む。残る timer が送信本体とその期限だけになってから時計を進める
    while (vi.getTimerCount() > 2) {
      await new Promise((resolve) => {
        setImmediate(resolve)
      })
    }
    await vi.advanceTimersByTimeAsync(5_400)
    await delivery

    assert.deepEqual(
      logs
        .filter((entry) => {
          return entry['sink'] === 'discord'
        })
        .map((entry) => {
          return entry['type']
        }),
      ['notification_delivered'],
    )
  } finally {
    vi.useRealTimers()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
