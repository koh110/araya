import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'vite-plus/test'
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai'
import { MemoryStorage } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { openStore, sqliteBackend } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'

import { openPiDurableRuntime } from './pi-durable-runtime.ts'
import { ChordSessionIndex } from './session-index.ts'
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

  it('再起動後も session index から同じ session を解決し、request を二重 submit しない', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'araya-restart-'))
    const makeModels = () => {
      const faux = fauxProvider({ models: [{ id: 'faux-1' }] })
      faux.setResponses(
        Array.from({ length: 10 }, () => {
          return fauxAssistantMessage('P1 answer')
        }),
      )
      const models = createModels()
      models.setProvider(faux.provider)
      return { models, provider: faux.models[0].provider }
    }
    const openIndex = async () => {
      const db = await openNodeSqliteDatabase(join(dir, 'index.sqlite'))
      const store = await openStore(sqliteBackend(db), BACKGROUND_CONTEXT)
      return new ChordSessionIndex(store)
    }

    const first = makeModels()
    const firstRuntime = await openPiDurableRuntime({
      storage: await openNodeSqliteStorage(join(dir, 'runtime.sqlite')),
      models: first.models,
      model: { provider: first.provider, modelId: 'faux-1' },
      sessionIndex: await openIndex(),
    })
    const ref = await firstRuntime.port.createSession('mission-1')
    assert.deepEqual(await firstRuntime.port.submit({ runtimeRef: ref, requestId: 'req-1', content: 'P1 probe' }), {
      kind: 'accepted',
      runtimeRef: ref,
    })
    await firstRuntime.close()

    const second = makeModels()
    const secondRuntime = await openPiDurableRuntime({
      storage: await openNodeSqliteStorage(join(dir, 'runtime.sqlite')),
      models: second.models,
      model: { provider: second.provider, modelId: 'faux-1' },
      sessionIndex: await openIndex(),
    })
    try {
      assert.equal(await secondRuntime.port.resolveSession('mission-1'), ref)
      assert.equal(await secondRuntime.port.createSession('mission-1'), ref)
      let outcome = await secondRuntime.port.reconcile({ runtimeRef: ref, requestId: 'req-1' })
      for (let attempt = 0; attempt < 50 && outcome.kind !== 'settled'; attempt += 1) {
        await new Promise((resolve) => {
          setTimeout(resolve, 100)
        })
        outcome = await secondRuntime.port.reconcile({ runtimeRef: ref, requestId: 'req-1' })
      }
      assert.equal(outcome.kind, 'settled')
    } finally {
      await secondRuntime.close()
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
