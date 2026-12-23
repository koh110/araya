import { expect, test } from 'vite-plus/test'
import { openStore, sqliteBackend } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'

import { createChordMissionStore, type ChordMissionStore } from './chord-mission-store.ts'
import { createFakeRuntime, type FakeRuntime } from './fake-runtime.ts'
import type { Intent, Mission } from './mission.ts'
import { createMissionRuntime, type MissionRuntime } from './mission-runtime.ts'
import type { Principal } from './principal.ts'

const NOW = '2026-12-22T12:00:00.000Z'
const LATER = '2026-12-22T13:00:00.000Z'
const LEASE = '2026-12-22T14:00:00.000Z'
const HOOT: Principal = { id: 'hoot-1', kind: 'hoot', scopes: ['repo:araya'] }

function makeMission(overrides: Partial<Mission> = {}): Mission {
  return {
    id: 'mission-1',
    goalId: 'goal-1',
    objective: 'テスト対象を検証する',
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
    content: '検証して報告せよ',
    createdAt: NOW,
    ...overrides,
  }
}

async function openRuntime(): Promise<{
  runtime: MissionRuntime
  store: ChordMissionStore
  fake: FakeRuntime
}> {
  const db = await openNodeSqliteDatabase(':memory:')
  const store = await openStore(sqliteBackend(db), BACKGROUND_CONTEXT)
  const missionStore = createChordMissionStore(store)
  const fake = createFakeRuntime()
  return { runtime: createMissionRuntime(missionStore, fake), store: missionStore, fake }
}

test('MissionRuntime: dispatch は claim → submit → receipt 永続化まで行い、running になる', async () => {
  const { runtime, store } = await openRuntime()
  await store.create(makeMission())

  const result = await runtime.dispatch(makeIntent(), {
    now: NOW,
    leaseExpiresAt: LEASE,
    principal: HOOT,
  })

  expect(result.ok).toBe(true)
  if (result.ok) {
    expect(result.mission.state).toBe('running')
    expect(result.mission.receipt?.requestId).toBe('req-1')
    expect(result.receipt.runtimeRef).toBe('fake-session-1')
  }
  expect((await store.get('mission-1'))?.state).toBe('running')
})

test('MissionRuntime: 同一 request ID の再送は既存 receipt を返し、二重 submit しない', async () => {
  const { runtime, store } = await openRuntime()
  await store.create(makeMission())
  const first = await runtime.dispatch(makeIntent(), {
    now: NOW,
    leaseExpiresAt: LEASE,
    principal: HOOT,
  })
  expect(first.ok).toBe(true)

  const second = await runtime.dispatch(makeIntent(), {
    now: LATER,
    leaseExpiresAt: LEASE,
    principal: HOOT,
  })

  expect(second.ok).toBe(true)
  if (second.ok && first.ok) {
    expect(second.receipt.runtimeRef).toBe(first.receipt.runtimeRef)
  }
})

test('MissionRuntime: submit が unknown のときは state を unknown にし、再送を止める', async () => {
  const { runtime, store, fake } = await openRuntime()
  await store.create(makeMission())
  fake.failNextSubmitUnknown = true

  const result = await runtime.dispatch(makeIntent(), {
    now: NOW,
    leaseExpiresAt: LEASE,
    principal: HOOT,
  })

  expect(result).toEqual({ ok: false, reason: 'unknown' })
  expect((await store.get('mission-1'))?.state).toBe('unknown')
  const retry = await runtime.dispatch(
    makeIntent({ id: 'intent-2', requestId: 'req-2', expectedRevision: 2 }),
    {
      now: LATER,
      leaseExpiresAt: LEASE,
      principal: HOOT,
    },
  )
  expect(retry).toEqual({ ok: false, reason: 'unknown_receipt' })
})

test('MissionRuntime: reconcileMission は settled を completed に反映する', async () => {
  const { runtime, store, fake } = await openRuntime()
  await store.create(makeMission())
  await runtime.dispatch(makeIntent(), { now: NOW, leaseExpiresAt: LEASE, principal: HOOT })
  fake.settle('req-1', LATER)

  const result = await runtime.reconcileMission('mission-1', 'req-1', LATER)

  expect(result.ok).toBe(true)
  if (result.ok) {
    expect(result.mission.state).toBe('completed')
    expect(result.mission.leaseExpiresAt).toBe(null)
  }
})

test('MissionRuntime: cancel は terminal 以外を cancelled にする', async () => {
  const { runtime, store } = await openRuntime()
  await store.create(makeMission())

  const result = await runtime.cancel('mission-1', NOW)

  expect(result.ok).toBe(true)
  if (result.ok) {
    expect(result.mission.state).toBe('cancelled')
  }
})

test('MissionRuntime: 委任 scope 外の targetKey は claim の前に out_of_scope で拒否する', async () => {
  const { runtime, store } = await openRuntime()
  await store.create(makeMission({ targetKey: 'repo:other' }))

  const result = await runtime.dispatch(makeIntent(), {
    now: NOW,
    leaseExpiresAt: LEASE,
    principal: HOOT,
  })

  expect(result).toEqual({ ok: false, reason: 'out_of_scope' })
  expect((await store.get('mission-1'))?.state).toBe('queued')
})
