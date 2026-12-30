import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'

import { createArayaInputQueue } from './conversation-queue.ts'

// enqueue 済みの input を、body で状態を確かめて進めた後に待つ
async function awaitAfter(pending: Promise<unknown>, body: () => Promise<void>) {
  await body()
  await pending
}

test('araya-input-queue: Discord と Paseo の input を FIFO で直列化する', async () => {
  const queue = createArayaInputQueue()
  const order: string[] = []
  const firstGate = Promise.withResolvers<void>()
  const firstStarted = Promise.withResolvers<void>()

  await awaitAfter(
    Promise.all([
      queue.enqueue(async () => {
        order.push('discord:start')
        firstStarted.resolve()
        await firstGate.promise
        order.push('discord:end')
      }),
      queue.enqueue(async () => {
        order.push('paseo')
        return 'paseo-result'
      }),
      queue.enqueue(async () => {
        order.push('discord:next')
      }),
    ]),
    async () => {
      await firstStarted.promise
      assert.deepEqual(order, ['discord:start'])
      assert.equal(queue.pendingCount(), 3)

      firstGate.resolve()
    },
  )

  assert.deepEqual(order, ['discord:start', 'discord:end', 'paseo', 'discord:next'])
  assert.equal(queue.pendingCount(), 0)
})

test('araya-input-queue: 失敗した input の後も queue が継続し barrier を drain できる', async () => {
  const queue = createArayaInputQueue()
  const order: string[] = []
  await Promise.all([
    assert.rejects(
      queue.enqueue(async () => {
        order.push('failed')
        throw new Error('synthetic failure')
      }),
      /synthetic failure/u,
    ),
    queue
      .enqueue(async () => {
        order.push('later')
        return 'ok'
      })
      .then((result) => {
        return assert.equal(result, 'ok')
      }),
  ])

  const barrier = Promise.withResolvers<void>()
  queue.track(barrier.promise)

  await awaitAfter(
    queue.enqueue(async () => {
      order.push('after barrier')
    }),
    async () => {
      assert.equal(queue.pendingCount(), 2)
      barrier.resolve()
      await queue.drain()
    },
  )

  assert.deepEqual(order, ['failed', 'later', 'after barrier'])
  assert.equal(queue.pendingCount(), 0)
})
