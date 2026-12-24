import { cp, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vite-plus/test'
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { openStore, sqliteBackend } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'

import { createChordMissionStore } from './chord-mission-store.ts'
import { createMissionRuntime } from './mission-runtime.ts'
import { reconcileRunningMissions } from './mission-reconciler.ts'
import { openPiDurableRuntime } from './pi-durable-runtime.ts'
import type { Principal } from './principal.ts'
import { createChordSessionIndex } from './session-index.ts'

const NOW = '2026-12-22T12:00:00.000Z'
const LEASE = '2026-12-22T14:00:00.000Z'
const HOOT: Principal = { id: 'hoot-1', kind: 'hoot', scopes: ['repo:araya'] }

// 全 DB を閉じてから directory ごと複製する cold backup を対象にする
async function openHost(dir: string) {
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] })
  faux.setResponses([fauxAssistantMessage('done')])
  const models = createModels()
  models.setProvider(faux.provider)
  const databases = [
    await openNodeSqliteDatabase(join(dir, 'missions.sqlite')),
    await openNodeSqliteDatabase(join(dir, 'mission-index.sqlite')),
  ] as const
  const missionStore = await openStore(sqliteBackend(databases[0]), BACKGROUND_CONTEXT)
  const indexStore = await openStore(sqliteBackend(databases[1]), BACKGROUND_CONTEXT)
  const missions = createChordMissionStore(missionStore)
  const runtime = await openPiDurableRuntime({
    storage: await openNodeSqliteStorage(join(dir, 'mission-runtime.sqlite')),
    models,
    model: { provider: faux.models[0].provider, modelId: 'faux-1' },
    sessionIndex: createChordSessionIndex(indexStore),
  })
  return {
    missions,
    runtime,
    faux,
    async close() {
      await runtime.close()
      await missionStore.close(BACKGROUND_CONTEXT)
      await indexStore.close(BACKGROUND_CONTEXT)
    },
  }
}

async function createQueued(host: Awaited<ReturnType<typeof openHost>>) {
  await host.missions.create({
    id: 'mission-1',
    goalId: 'goal-1',
    objective: 'backup 対象',
    state: 'queued',
    revision: 0,
    targetKey: 'repo:araya',
    leaseExpiresAt: null,
    receipt: null,
    createdAt: NOW,
    updatedAt: NOW,
  })
}

function dispatch(host: Awaited<ReturnType<typeof openHost>>) {
  return createMissionRuntime(host.missions, host.runtime.port).dispatch(
    {
      id: 'intent-1',
      missionId: 'mission-1',
      expectedRevision: 0,
      requestId: 'req-1',
      fingerprint: 'fp-1',
      content: 'probe',
      createdAt: NOW,
    },
    { now: NOW, leaseExpiresAt: LEASE, principal: HOOT },
  )
}

async function reconcileUntilSettled(host: Awaited<ReturnType<typeof openHost>>) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    await reconcileRunningMissions(host.missions, host.runtime.port, NOW)
    if ((await host.missions.get('mission-1'))?.state !== 'running') {
      break
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 100)
    })
  }
  return host.missions.get('mission-1')
}

function makeDir() {
  return mkdtemp(join(tmpdir(), 'araya-backup-'))
}

test('backup/restore: 全 DB の cold backup を復元すると同じ receipt で完了し、再 submit しない', async () => {
  const source = await makeDir()
  const restored = await makeDir()
  const host = await openHost(source)
  await createQueued(host)
  const dispatched = await dispatch(host)
  await host.close()
  await cp(source, restored, { recursive: true })

  const reopened = await openHost(restored)
  try {
    const mission = await reconcileUntilSettled(reopened)
    expect(mission?.state).toBe('completed')
    expect(mission?.receipt).toEqual(dispatched.ok ? dispatched.receipt : null)
  } finally {
    await reopened.close()
  }
})

test('backup/restore: runtime DB だけ古い時点へ戻ると unknown になり、再 submit しない', async () => {
  const source = await makeDir()
  const snapshot = await makeDir()
  const setup = await openHost(source)
  await createQueued(setup)
  await setup.runtime.port.createSession('mission-1')
  await setup.close()
  await cp(source, snapshot, { recursive: true })

  const host = await openHost(source)
  await dispatch(host)
  await host.close()
  await cp(join(snapshot, 'mission-runtime.sqlite'), join(source, 'mission-runtime.sqlite'))

  const reopened = await openHost(source)
  try {
    const mission = await reconcileUntilSettled(reopened)
    expect(mission?.state).toBe('unknown')
    expect(reopened.faux.state.callCount).toBe(0)
  } finally {
    await reopened.close()
  }
})

test('backup/restore: 巻き戻しで submission ID が再利用されても、別 request の結果を採用しない', async () => {
  const source = await makeDir()
  const snapshot = await makeDir()
  const setup = await openHost(source)
  await createQueued(setup)
  const ref = await setup.runtime.port.createSession('mission-1')
  await setup.close()
  await cp(source, snapshot, { recursive: true })

  const host = await openHost(source)
  await dispatch(host)
  await host.close()
  await cp(join(snapshot, 'mission-runtime.sqlite'), join(source, 'mission-runtime.sqlite'))

  const reopened = await openHost(source)
  try {
    await reopened.runtime.port.submit({ runtimeRef: ref, requestId: 'req-2', content: 'other' })
    expect(await reopened.runtime.port.reconcile({ runtimeRef: ref, requestId: 'req-1' })).toEqual({
      kind: 'unknown',
    })
  } finally {
    await reopened.close()
  }
})
