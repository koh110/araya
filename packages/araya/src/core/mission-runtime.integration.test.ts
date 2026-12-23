import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'vite-plus/test'
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { openStore, sqliteBackend } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'

import { ChordMissionStore } from './chord-mission-store.ts'
import { MissionRuntime } from './mission-runtime.ts'
import type { Intent, Mission } from './mission.ts'
import { openPiDurableRuntime } from './pi-durable-runtime.ts'
import type { Principal } from './principal.ts'
import { ChordSessionIndex } from './session-index.ts'

const NOW = '2026-12-22T12:00:00.000Z'
const LATER = '2026-12-22T13:00:00.000Z'
const LEASE = '2026-12-22T14:00:00.000Z'
const HOOT: Principal = { id: 'hoot-1', kind: 'hoot', scopes: ['repo:araya'] }

function makeMission(overrides: Partial<Mission> = {}): Mission {
  return {
    id: 'mission-1',
    goalId: 'goal-1',
    objective: '統合テスト対象を検証する',
    state: 'queued',
    revision: 0,
    targetKey: 'repo:araya',
    leaseExpiresAt: null,
    receipt: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  }
}

function makeIntent(overrides: Partial<Intent> = {}): Intent {
  return {
    id: 'intent-1',
    missionId: 'mission-1',
    expectedRevision: 0,
    requestId: 'req-1',
    fingerprint: 'fp-1',
    content: '統合テストの実行',
    createdAt: NOW,
    ...overrides,
  }
}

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

async function openChordStore(dir: string, file: string) {
  const db = await openNodeSqliteDatabase(join(dir, file))
  return openStore(sqliteBackend(db), BACKGROUND_CONTEXT)
}

describe('MissionRuntime + PiDurableRuntime 統合', () => {
  it('dispatch → reconcile で completed になり、再起動後も同じ session で照合できる', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'araya-mission-integration-'))
    const openMissionStore = async () => {
      return new ChordMissionStore(await openChordStore(dir, 'missions.sqlite'))
    }
    const openRuntime = async () => {
      const { models, provider } = makeModels()
      return openPiDurableRuntime({
        storage: await openNodeSqliteStorage(join(dir, 'runtime.sqlite')),
        models,
        model: { provider, modelId: 'faux-1' },
        sessionIndex: new ChordSessionIndex(await openChordStore(dir, 'index.sqlite')),
      })
    }

    const missions = await openMissionStore()
    await missions.create(makeMission())
    const first = await openRuntime()
    const runtime = new MissionRuntime(missions, first.port)
    const dispatched = await runtime.dispatch(makeIntent(), { now: NOW, leaseExpiresAt: LEASE, principal: HOOT })
    assert.equal(dispatched.ok, true)
    if (dispatched.ok) {
      assert.equal(dispatched.mission.state, 'running')
      assert.equal(dispatched.receipt.requestId, 'req-1')
    }

    // settled になるまで reconcile を繰り返す
    let reconciled = await runtime.reconcileMission('mission-1', 'req-1', LATER)
    for (let attempt = 0; attempt < 50 && reconciled.ok && reconciled.mission.state !== 'completed'; attempt += 1) {
      await new Promise((resolve) => {
        setTimeout(resolve, 100)
      })
      reconciled = await runtime.reconcileMission('mission-1', 'req-1', LATER)
    }
    assert.equal(reconciled.ok, true)
    if (reconciled.ok) {
      assert.equal(reconciled.mission.state, 'completed')
    }
    await first.close()

    // 再起動: 新しい runtime instance でも session index から同じ session を解決し、
    // 同一 request ID の再送は既存 receipt を返して二重 submit しない
    const second = await openRuntime()
    try {
      const reopened = new MissionRuntime(await openMissionStore(), second.port)
      assert.equal(await second.port.resolveSession('mission-1'), dispatched.ok ? dispatched.receipt.runtimeRef : undefined)
      const redispatch = await reopened.dispatch(makeIntent({ expectedRevision: 2 }), {
        now: LATER,
        leaseExpiresAt: LEASE,
        principal: HOOT,
      })
      assert.equal(redispatch.ok, true)
      if (redispatch.ok) {
        assert.equal(redispatch.receipt.requestId, 'req-1')
      }
      const again = await reopened.reconcileMission('mission-1', 'req-1', LATER)
      assert.equal(again.ok, true)
      if (again.ok) {
        assert.equal(again.mission.state, 'completed')
      }
    } finally {
      await second.close()
    }
  })
})
