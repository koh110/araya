import { expect, test } from 'vite-plus/test'
import { openStore, sqliteBackend } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'

import { createChordMissionStore } from './chord-mission-store.ts'
import { createFakeRuntime } from './fake-runtime.ts'
import { createMissionRuntime } from './mission-runtime.ts'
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
  const store = createChordMissionStore(
    await openStore(sqliteBackend(await openNodeSqliteDatabase(':memory:')), BACKGROUND_CONTEXT),
  )
  const runtime = createFakeRuntime()
  return { store, runtime, missions: createMissionRuntime(store, runtime) }
}

test('reconcileRunningMissions: settled になった running Mission を completed に遷移させる', async () => {
  const { store, runtime, missions } = await openStoreAndRuntime()
  await store.create(makeMission())
  const dispatched = await missions.dispatch(makeIntent(), {
    now: NOW,
    leaseExpiresAt: LEASE,
    principal: HOOT,
  })
  expect(dispatched.ok).toBe(true)
  runtime.settle('req-1', LATER)

  const transitions = await reconcileRunningMissions(store, runtime, LATER)

  expect(transitions).toHaveLength(1)
  expect(transitions[0]?.previousState).toBe('running')
  expect(transitions[0]?.mission.state).toBe('completed')
  expect((await store.get('mission-1'))?.state).toBe('completed')
})

test('reconcileRunningMissions: まだ accepted の Mission は遷移しない', async () => {
  const { store, runtime, missions } = await openStoreAndRuntime()
  await store.create(makeMission())
  await missions.dispatch(makeIntent(), { now: NOW, leaseExpiresAt: LEASE, principal: HOOT })

  const transitions = await reconcileRunningMissions(store, runtime, LATER)

  expect(transitions).toEqual([])
  expect((await store.get('mission-1'))?.state).toBe('running')
})

test('reconcileRunningMissions: unknown になった Mission は再接続後に自動で completed へ確定する', async () => {
  const { store, runtime, missions } = await openStoreAndRuntime()
  await store.create(makeMission())
  await missions.dispatch(makeIntent(), { now: NOW, leaseExpiresAt: LEASE, principal: HOOT })
  runtime.disconnect()
  await reconcileRunningMissions(store, runtime, LATER)
  expect((await store.get('mission-1'))?.state).toBe('unknown')

  runtime.reconnect()
  runtime.settle('req-1', LATER)
  const transitions = await reconcileRunningMissions(store, runtime, LATER)

  expect(transitions).toHaveLength(1)
  expect(transitions[0]?.previousState).toBe('unknown')
  expect((await store.get('mission-1'))?.state).toBe('completed')
})

test('reconcileRunningMissions: 状態が変わらない照合では revision を進めない', async () => {
  const { store, runtime, missions } = await openStoreAndRuntime()
  await store.create(makeMission())
  await missions.dispatch(makeIntent(), { now: NOW, leaseExpiresAt: LEASE, principal: HOOT })
  const before = await store.get('mission-1')

  await reconcileRunningMissions(store, runtime, LATER)
  await reconcileRunningMissions(store, runtime, LATER)

  expect((await store.get('mission-1'))?.revision).toBe(before?.revision)
})
