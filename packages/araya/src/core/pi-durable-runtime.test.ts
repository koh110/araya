import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vite-plus/test'
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai'
import { MemoryStorage } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { openStore, sqliteBackend } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'

import { openPiDurableRuntime } from './pi-durable-runtime.ts'
import { createChordSessionIndex, createMemorySessionIndex } from './session-index.ts'
import type { OpaqueCursor } from './runtime-port.ts'

test('PiDurableRuntime adapter (contract): 独立 session を作り、固定 request ID で submit → reconcile → observe できる', async () => {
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
    expect(await port.resolveSession('mission-1')).toBe(ref)
    expect(await port.submit({ runtimeRef: ref, requestId: 'req-1', content: 'P1 probe' })).toEqual(
      {
        kind: 'accepted',
        runtimeRef: ref,
      },
    )
    // 受付直後は accepted。settled になるまで待つ
    let outcome = await port.reconcile({ runtimeRef: ref, requestId: 'req-1' })
    for (let attempt = 0; attempt < 50 && outcome.kind !== 'settled'; attempt += 1) {
      await new Promise((resolve) => {
        setTimeout(resolve, 100)
      })
      outcome = await port.reconcile({ runtimeRef: ref, requestId: 'req-1' })
    }
    expect(outcome.kind).toBe('settled')
    const observed = await port.observe({ runtimeRef: ref })
    expect(observed.entryCount > 0).toBeTruthy()
    const cursor: OpaqueCursor | null = observed.cursor
    expect(cursor).toBe(null)
  } finally {
    await close()
  }
})

test('PiDurableRuntime adapter (contract): 再起動後も session index から同じ session を解決し、request を二重 submit しない', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'araya-restart-'))
  function makeModels() {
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
  async function openIndex() {
    const db = await openNodeSqliteDatabase(join(dir, 'index.sqlite'))
    const store = await openStore(sqliteBackend(db), BACKGROUND_CONTEXT)
    return createChordSessionIndex(store)
  }

  const first = makeModels()
  const firstRuntime = await openPiDurableRuntime({
    storage: await openNodeSqliteStorage(join(dir, 'runtime.sqlite')),
    models: first.models,
    model: { provider: first.provider, modelId: 'faux-1' },
    sessionIndex: await openIndex(),
  })
  const ref = await firstRuntime.port.createSession('mission-1')
  expect(
    await firstRuntime.port.submit({ runtimeRef: ref, requestId: 'req-1', content: 'P1 probe' }),
  ).toEqual({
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
    expect(await secondRuntime.port.resolveSession('mission-1')).toBe(ref)
    expect(await secondRuntime.port.createSession('mission-1')).toBe(ref)
    let outcome = await secondRuntime.port.reconcile({ runtimeRef: ref, requestId: 'req-1' })
    for (let attempt = 0; attempt < 50 && outcome.kind !== 'settled'; attempt += 1) {
      await new Promise((resolve) => {
        setTimeout(resolve, 100)
      })
      outcome = await secondRuntime.port.reconcile({ runtimeRef: ref, requestId: 'req-1' })
    }
    expect(outcome.kind).toBe('settled')
  } finally {
    await secondRuntime.close()
  }
})

test('PiDurableRuntime adapter (contract): 未受付の request ID は reconcile で unknown になる', async () => {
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
    expect(await port.reconcile({ runtimeRef: ref, requestId: 'never-sent' })).toEqual({
      kind: 'unknown',
    })
  } finally {
    await close()
  }
})

async function openFauxRuntime(
  responses: Parameters<ReturnType<typeof fauxProvider>['setResponses']>[0],
) {
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] })
  faux.setResponses(responses)
  const models = createModels()
  models.setProvider(faux.provider)
  return openPiDurableRuntime({
    storage: new MemoryStorage(),
    models,
    model: { provider: faux.models[0].provider, modelId: 'faux-1' },
  })
}

test('PiDurableRuntime adapter (contract): 回答なしで終わった submission は settled ではなく rejected', async () => {
  const { port, close } = await openFauxRuntime(
    Array.from({ length: 10 }, () => {
      return fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'invalid request' })
    }),
  )
  try {
    const ref = await port.createSession('mission-1')
    await port.submit({ runtimeRef: ref, requestId: 'req-1', content: 'probe' })
    let outcome = await port.reconcile({ runtimeRef: ref, requestId: 'req-1' })
    for (let attempt = 0; attempt < 50 && outcome.kind === 'accepted'; attempt += 1) {
      await new Promise((resolve) => {
        setTimeout(resolve, 100)
      })
      outcome = await port.reconcile({ runtimeRef: ref, requestId: 'req-1' })
    }
    expect(outcome.kind).toBe('rejected')
  } finally {
    await close()
  }
})

test('PiDurableRuntime adapter (contract): 実行中の reconcile は block せず accepted を返す', async () => {
  const gate = Promise.withResolvers<void>()
  const { port, close } = await openFauxRuntime([
    async () => {
      await gate.promise
      return fauxAssistantMessage('done')
    },
  ])
  try {
    const ref = await port.createSession('mission-1')
    await port.submit({ runtimeRef: ref, requestId: 'req-1', content: 'probe' })
    const outcome = await port.reconcile({ runtimeRef: ref, requestId: 'req-1' })
    expect(outcome).toEqual({ kind: 'accepted' })
  } finally {
    gate.resolve()
    await close()
  }
})

test('PiDurableRuntime adapter (contract): 受付後の例外は rejected にしない', async () => {
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] })
  faux.setResponses([fauxAssistantMessage('done')])
  const models = createModels()
  models.setProvider(faux.provider)
  const storage = new MemoryStorage()
  const commit = storage.commit.bind(storage)
  let failAfterCommit = false
  storage.commit = async (...args) => {
    const result = await commit(...args)
    if (failAfterCommit) {
      failAfterCommit = false
      throw new Error('lost commit acknowledgement')
    }
    return result
  }
  const { port, close } = await openPiDurableRuntime({
    storage,
    models,
    model: { provider: faux.models[0].provider, modelId: 'faux-1' },
  })
  try {
    const ref = await port.createSession('mission-1')
    failAfterCommit = true
    const submitted = await port.submit({ runtimeRef: ref, requestId: 'req-1', content: 'probe' })
    // 受付を確認できなければ unknown。いずれの場合も rejected にはしない
    expect(submitted.kind).not.toBe('rejected')
    expect(failAfterCommit).toBe(false)
  } finally {
    await close()
  }
})
test('PiDurableRuntime adapter (contract): stop は実行中の run を中断し、照合は rejected になる', async () => {
  const { port, close } = await openFauxRuntime([
    async (_context, options) => {
      const gate = Promise.withResolvers<void>()
      options?.signal?.addEventListener('abort', () => {
        gate.resolve()
      })
      await gate.promise
      return fauxAssistantMessage('', { stopReason: 'aborted' })
    },
  ])
  try {
    const ref = await port.createSession('mission-1')
    await port.submit({ runtimeRef: ref, requestId: 'req-1', content: 'probe' })

    expect(await port.stop({ runtimeRef: ref })).toBe('stopped')
    expect((await port.reconcile({ runtimeRef: ref, requestId: 'req-1' })).kind).toBe('rejected')
  } finally {
    await close()
  }
})

test('PiDurableRuntime adapter (contract): 実行中に再起動しても reconcile で再開して settled になる', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'araya-midrun-'))
  async function open(respond: Parameters<typeof openFauxRuntime>[0]) {
    const faux = fauxProvider({ models: [{ id: 'faux-1' }] })
    faux.setResponses(respond)
    const models = createModels()
    models.setProvider(faux.provider)
    const db = await openNodeSqliteDatabase(join(dir, 'index.sqlite'))
    return openPiDurableRuntime({
      storage: await openNodeSqliteStorage(join(dir, 'runtime.sqlite')),
      models,
      model: { provider: faux.models[0].provider, modelId: 'faux-1' },
      sessionIndex: createChordSessionIndex(await openStore(sqliteBackend(db), BACKGROUND_CONTEXT)),
    })
  }
  const started = Promise.withResolvers<void>()
  const first = await open([
    async (_context, options) => {
      const gate = Promise.withResolvers<void>()
      options?.signal?.addEventListener('abort', () => {
        gate.resolve()
      })
      started.resolve()
      await gate.promise
      return fauxAssistantMessage('', { stopReason: 'aborted' })
    },
  ])
  const ref = await first.port.createSession('mission-1')
  await first.port.submit({ runtimeRef: ref, requestId: 'req-1', content: 'probe' })
  await started.promise
  await first.close()

  const second = await open([fauxAssistantMessage('resumed')])
  try {
    let outcome = await second.port.reconcile({ runtimeRef: ref, requestId: 'req-1' })
    for (let attempt = 0; attempt < 50 && outcome.kind === 'accepted'; attempt += 1) {
      await new Promise((resolve) => {
        setTimeout(resolve, 100)
      })
      outcome = await second.port.reconcile({ runtimeRef: ref, requestId: 'req-1' })
    }
    expect(outcome.kind).toBe('settled')
  } finally {
    await second.close()
  }
})
