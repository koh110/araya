import assert from 'node:assert/strict'
import { describe, it } from 'vite-plus/test'
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxProvider } from '@earendil-works/pi-ai'
import { Harness, MemoryStorage, createRegistry } from '@earendil-works/pi-durable'
import { openStore, sqliteBackend } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'

import { ChordMainBindingStore, bindMain, rebindMain } from './main-binding.ts'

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
  return new ChordMainBindingStore(store)
}

describe('Main binding', () => {
  it('bindMain は初回に作り、2回目は既存 binding を返す', async () => {
    const { harness, model } = await openHarness()
    const bindings = await openBindings()
    try {
      const first = await bindMain(harness, bindings, { owner: 'frontend-1', model, now: NOW })
      const second = await bindMain(harness, bindings, { owner: 'frontend-1', model, now: LATER })
      assert.deepEqual(second, first)
      assert.deepEqual(await bindings.get(), first)
    } finally {
      await harness.close(BACKGROUND_CONTEXT)
    }
  })

  it('rebindMain は明示的に新しい conversation へ切り替える', async () => {
    const { harness, model } = await openHarness()
    const bindings = await openBindings()
    try {
      const first = await bindMain(harness, bindings, { owner: 'frontend-1', model, now: NOW })
      const rebound = await rebindMain(harness, bindings, { owner: 'frontend-2', model, now: LATER })
      assert.notEqual(rebound.conversationId, first.conversationId)
      assert.equal(rebound.owner, 'frontend-2')
      assert.deepEqual(await bindings.get(), rebound)
    } finally {
      await harness.close(BACKGROUND_CONTEXT)
    }
  })

  it('unbind した後は binding が残らない', async () => {
    const { harness, model } = await openHarness()
    const bindings = await openBindings()
    try {
      await bindMain(harness, bindings, { owner: 'frontend-1', model, now: NOW })
      await bindings.unbind()
      assert.equal(await bindings.get(), undefined)
    } finally {
      await harness.close(BACKGROUND_CONTEXT)
    }
  })
})
