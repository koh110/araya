import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'

import { createArayaInputQueue } from './conversation-queue.ts'

test('araya-input-queue: Discord と Paseo の input を FIFO で直列化する', async () => {
  const queue = createArayaInputQueue()
  const order: string[] = []
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  let markFirstStarted!: () => void
  const firstStarted = new Promise<void>((resolve) => {
    markFirstStarted = resolve
  })

  const first = queue.enqueue(async () => {
    order.push('discord:start')
    markFirstStarted()
    await firstGate
    order.push('discord:end')
  })
  const second = queue.enqueue(async () => {
    order.push('paseo')
    return 'paseo-result'
  })
  const third = queue.enqueue(async () => {
    order.push('discord:next')
  })

  await firstStarted
  assert.deepEqual(order, ['discord:start'])
  assert.equal(queue.pendingCount(), 3)

  releaseFirst()
  await Promise.all([first, second, third])

  assert.deepEqual(order, ['discord:start', 'discord:end', 'paseo', 'discord:next'])
  assert.equal(queue.pendingCount(), 0)
})

test('araya-input-queue: 失敗した input の後も queue が継続し barrier を drain できる', async () => {
  const queue = createArayaInputQueue()
  const order: string[] = []
  const failure = queue.enqueue(async () => {
    order.push('failed')
    throw new Error('synthetic failure')
  })
  const later = queue.enqueue(async () => {
    order.push('later')
    return 'ok'
  })

  await assert.rejects(failure, /synthetic failure/u)
  assert.equal(await later, 'ok')

  let releaseBarrier!: () => void
  const barrierGate = new Promise<void>((resolve) => {
    releaseBarrier = resolve
  })
  queue.track(barrierGate)
  const afterBarrier = queue.enqueue(async () => {
    order.push('after barrier')
  })

  assert.equal(queue.pendingCount(), 2)
  releaseBarrier()
  await queue.drain()
  await afterBarrier

  assert.deepEqual(order, ['failed', 'later', 'after barrier'])
  assert.equal(queue.pendingCount(), 0)
})
