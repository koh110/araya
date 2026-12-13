import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'

import { createNotificationDispatcher } from './delivery.ts'

test('notification dispatcher: fan-out isolates sink failure and reports per-sink status', async () => {
  const received: string[] = []
  const logs: Record<string, unknown>[] = []
  const dispatcher = createNotificationDispatcher({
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
    log: (entry) => logs.push(entry),
  })

  await assert.rejects(
    dispatcher.deliver({
      id: 'event-1',
      kind: 'task-report',
      createdAtMs: 1,
      title: '報告',
      body: '本文',
    }),
    (error: unknown) => {
      assert.equal(error instanceof Error ? error.message : '', 'notification_delivery_incomplete')
      assert.deepEqual((error as { delivered: string[] }).delivered, ['discord'])
      assert.deepEqual((error as { queued: string[] }).queued, [])
      assert.deepEqual((error as { failed: string[] }).failed, ['paseo'])
      return true
    },
  )

  assert.deepEqual(received, ['discord:event-1'])
  assert.equal(JSON.stringify(logs).includes('private transport error'), false)
  assert.deepEqual(
    logs.map((entry) => [entry['type'], entry['sink']]),
    [
      ['notification_delivered', 'discord'],
      ['notification_delivery_failed', 'paseo'],
    ],
  )
})

test('notification dispatcher: rejects duplicate or empty adapter names', () => {
  assert.throws(
    () =>
      createNotificationDispatcher({
        sinks: [
          { id: 'discord', delivery: 'immediate', deliver: async () => {} },
          { id: 'discord', delivery: 'immediate', deliver: async () => {} },
        ],
      }),
    /notification_sink_id_invalid/u,
  )
})
