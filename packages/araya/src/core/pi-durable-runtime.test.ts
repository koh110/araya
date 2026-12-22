import assert from 'node:assert/strict'
import { describe, it } from 'vite-plus/test'
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai'
import { MemoryStorage } from '@earendil-works/pi-durable'

import { openPiDurableRuntime } from './pi-durable-runtime.ts'
import type { OpaqueCursor } from './runtime-port.ts'

describe('PiDurableRuntime adapter (contract)', () => {
  it('独立 session を作り、固定 request ID で submit → reconcile → observe できる', async () => {
    const faux = fauxProvider({ models: [{ id: 'faux-1' }] })
    faux.setResponses(
      Array.from({ length: 10 }, () => {
        return fauxAssistantMessage('P1 answer')
      }),
    )
    const models = createModels()
    models.setProvider(faux.provider)
    const { port, close } = await openPiDurableRuntime({
      storage: new MemoryStorage(),
      models,
      model: { provider: faux.models[0].provider, modelId: 'faux-1' },
    })
    try {
      const ref = await port.createSession('mission-1')
      assert.equal(await port.resolveSession('mission-1'), ref)
      assert.deepEqual(await port.submit({ runtimeRef: ref, requestId: 'req-1', content: 'P1 probe' }), {
        kind: 'accepted',
        runtimeRef: ref,
      })
      // 受付直後は accepted。settled になるまで待つ
      let outcome = await port.reconcile({ runtimeRef: ref, requestId: 'req-1' })
      for (let attempt = 0; attempt < 50 && outcome.kind !== 'settled'; attempt += 1) {
        await new Promise((resolve) => {
          setTimeout(resolve, 100)
        })
        outcome = await port.reconcile({ runtimeRef: ref, requestId: 'req-1' })
      }
      assert.equal(outcome.kind, 'settled')
      const observed = await port.observe({ runtimeRef: ref })
      assert.ok(observed.entryCount > 0)
      const cursor: OpaqueCursor | null = observed.cursor
      assert.equal(cursor, null)
    } finally {
      await close()
    }
  })

  it('未受付の request ID は reconcile で unknown になる', async () => {
    const faux = fauxProvider({ models: [{ id: 'faux-1' }] })
    const models = createModels()
    models.setProvider(faux.provider)
    const { port, close } = await openPiDurableRuntime({
      storage: new MemoryStorage(),
      models,
      model: { provider: faux.models[0].provider, modelId: 'faux-1' },
    })
    try {
      const ref = await port.createSession('mission-1')
      assert.deepEqual(await port.reconcile({ runtimeRef: ref, requestId: 'never-sent' }), { kind: 'unknown' })
    } finally {
      await close()
    }
  })
})
