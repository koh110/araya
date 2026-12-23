import { expect, test } from 'vite-plus/test'
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxProvider } from '@earendil-works/pi-ai'
import { Harness, MemoryStorage, createRegistry } from '@earendil-works/pi-durable'
import { openStore, sqliteBackend } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'

import { createChordMainBindingStore, bindMain, rebindMain } from './main-binding.ts'

const NOW = '2026-12-22T12:00:00.000Z'
const LATER = '2026-12-22T13:00:00.000Z'

async function openHarness() {
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] })
  const models = createModels()
  models.setProvider(faux.provider)
  const harness = await Harness.open(
    new MemoryStorage(),
    { models, registry: createRegistry() },
    BACKGROUND_CONTEXT,
  )
  return { harness, model: { provider: faux.models[0].provider, modelId: 'faux-1' } }
}

async function openBindings() {
  const db = await openNodeSqliteDatabase(':memory:')
  const store = await openStore(sqliteBackend(db), BACKGROUND_CONTEXT)
  return createChordMainBindingStore(store)
}

test('Main binding: bindMain は初回に作り、2回目は既存 binding を返す', async () => {
  const { harness, model } = await openHarness()
  const bindings = await openBindings()
  try {
    const first = await bindMain(harness, bindings, { owner: 'frontend-1', model, now: NOW })
    const second = await bindMain(harness, bindings, { owner: 'frontend-1', model, now: LATER })
    expect(second).toEqual(first)
    expect(await bindings.get()).toEqual(first)
  } finally {
    await harness.close(BACKGROUND_CONTEXT)
  }
})

test('Main binding: rebindMain は明示的に新しい conversation へ切り替える', async () => {
  const { harness, model } = await openHarness()
  const bindings = await openBindings()
  try {
    const first = await bindMain(harness, bindings, { owner: 'frontend-1', model, now: NOW })
    const rebound = await rebindMain(harness, bindings, { owner: 'frontend-2', model, now: LATER })
    expect(rebound.conversationId).not.toBe(first.conversationId)
    expect(rebound.owner).toBe('frontend-2')
    expect(await bindings.get()).toEqual(rebound)
  } finally {
    await harness.close(BACKGROUND_CONTEXT)
  }
})

test('Main binding: unbind した後は binding が残らない', async () => {
  const { harness, model } = await openHarness()
  const bindings = await openBindings()
  try {
    await bindMain(harness, bindings, { owner: 'frontend-1', model, now: NOW })
    await bindings.unbind()
    expect(await bindings.get()).toBe(undefined)
  } finally {
    await harness.close(BACKGROUND_CONTEXT)
  }
})
