import assert from 'node:assert/strict'
import { describe, it } from 'vite-plus/test'
import { openStore, sqliteBackend } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'

import { ChordMissionStore } from './chord-mission-store.ts'
import { FakeRuntime } from './fake-runtime.ts'
import { MissionRuntime } from './mission-runtime.ts'
import { reconcileRunningMissions } from './mission-reconciler.ts'
import type { Intent, Mission } from './mission.ts'
import type { Principal } from './principal.ts'

const NOW = '2026-12-22T12:00:00.000Z'
const LATER = '2026-12-22T13:00:00.000Z'
const LEASE = '2026-12-22T14:00:00.000Z'
const HOOT: Principal = { id: 'hoot-1', kind: 'hoot', scopes: ['repo:araya'] }

function makeMission(overrides: Partial<Mission> = {}): Mission {
  return {
    id: 'mission-1',
    goalId: 'goal-1',
    objective: 'reconcile 対象を検証する',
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
    content: 'reconcile の実行',
    createdAt: NOW,
    ...overrides,
  }
}

async function openStoreAndRuntime() {
  const store = new ChordMissionStore(await openStore(sqliteBackend(await openNodeSqliteDatabase(':memory:')), BACKGROUND_CONTEXT))
  const runtime = new FakeRuntime()
  return { store, runtime, missions: new MissionRuntime(store, runtime) }
}

describe('reconcileRunningMissions', () => {
  it('settled になった running Mission を completed に遷移させる', async () => {
    const { store, runtime, missions } = await openStoreAndRuntime()
    await store.create(makeMission())
    const dispatched = await missions.dispatch(makeIntent(), { now: NOW, leaseExpiresAt: LEASE, principal: HOOT })
    assert.equal(dispatched.ok, true)
    runtime.settle('req-1', LATER)

    const transitions = await reconcileRunningMissions(store, runtime, LATER)

    assert.equal(transitions.length, 1)
    assert.equal(transitions[0]?.previousState, 'running')
    assert.equal(transitions[0]?.mission.state, 'completed')
    assert.equal((await store.get('mission-1'))?.state, 'completed')
  })

  it('まだ accepted の Mission は遷移しない', async () => {
    const { store, runtime, missions } = await openStoreAndRuntime()
    await store.create(makeMission())
    await missions.dispatch(makeIntent(), { now: NOW, leaseExpiresAt: LEASE, principal: HOOT })

    const transitions = await reconcileRunningMissions(store, runtime, LATER)

    assert.deepEqual(transitions, [])
    assert.equal((await store.get('mission-1'))?.state, 'running')
  })
})
