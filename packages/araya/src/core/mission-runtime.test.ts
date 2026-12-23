import assert from 'node:assert/strict'
import { describe, it } from 'vite-plus/test'
import { openStore, sqliteBackend } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'

import { ChordMissionStore } from './chord-mission-store.ts'
import { FakeRuntime } from './fake-runtime.ts'
import type { Intent, Mission } from './mission.ts'
import { MissionRuntime } from './mission-runtime.ts'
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

async function openRuntime(): Promise<{ runtime: MissionRuntime; store: ChordMissionStore; fake: FakeRuntime }> {
  const db = await openNodeSqliteDatabase(':memory:')
  const store = await openStore(sqliteBackend(db), BACKGROUND_CONTEXT)
  const missionStore = new ChordMissionStore(store)
  const fake = new FakeRuntime()
  return { runtime: new MissionRuntime(missionStore, fake), store: missionStore, fake }
}

describe('MissionRuntime', () => {
  it('dispatch は claim → submit → receipt 永続化まで行い、running になる', async () => {
    const { runtime, store } = await openRuntime()
    await store.create(makeMission())

    const result = await runtime.dispatch(makeIntent(), { now: NOW, leaseExpiresAt: LEASE, principal: HOOT })

    assert.equal(result.ok, true)
    if (result.ok) {
      assert.equal(result.mission.state, 'running')
      assert.equal(result.mission.receipt?.requestId, 'req-1')
      assert.equal(result.receipt.runtimeRef, 'fake-session-1')
    }
    assert.equal((await store.get('mission-1'))?.state, 'running')
  })

  it('同一 request ID の再送は既存 receipt を返し、二重 submit しない', async () => {
    const { runtime, store } = await openRuntime()
    await store.create(makeMission())
    const first = await runtime.dispatch(makeIntent(), { now: NOW, leaseExpiresAt: LEASE, principal: HOOT })
    assert.equal(first.ok, true)

    const second = await runtime.dispatch(makeIntent(), { now: LATER, leaseExpiresAt: LEASE, principal: HOOT })

    assert.equal(second.ok, true)
    if (second.ok && first.ok) {
      assert.equal(second.receipt.runtimeRef, first.receipt.runtimeRef)
    }
  })

  it('submit が unknown のときは state を unknown にし、再送を止める', async () => {
    const { runtime, store, fake } = await openRuntime()
    await store.create(makeMission())
    fake.failNextSubmitUnknown = true

    const result = await runtime.dispatch(makeIntent(), { now: NOW, leaseExpiresAt: LEASE, principal: HOOT })

    assert.deepEqual(result, { ok: false, reason: 'unknown' })
    assert.equal((await store.get('mission-1'))?.state, 'unknown')
    const retry = await runtime.dispatch(makeIntent({ id: 'intent-2', requestId: 'req-2', expectedRevision: 2 }), {
      now: LATER,
      leaseExpiresAt: LEASE,
      principal: HOOT,
    })
    assert.deepEqual(retry, { ok: false, reason: 'unknown_receipt' })
  })

  it('reconcileMission は settled を completed に反映する', async () => {
    const { runtime, store, fake } = await openRuntime()
    await store.create(makeMission())
    await runtime.dispatch(makeIntent(), { now: NOW, leaseExpiresAt: LEASE, principal: HOOT })
    fake.settle('req-1', LATER)

    const result = await runtime.reconcileMission('mission-1', 'req-1', LATER)

    assert.equal(result.ok, true)
    if (result.ok) {
      assert.equal(result.mission.state, 'completed')
      assert.equal(result.mission.leaseExpiresAt, null)
    }
  })

  it('cancel は terminal 以外を cancelled にする', async () => {
    const { runtime, store } = await openRuntime()
    await store.create(makeMission())

    const result = await runtime.cancel('mission-1', NOW)

    assert.equal(result.ok, true)
    if (result.ok) {
      assert.equal(result.mission.state, 'cancelled')
    }
  })

  it('委任 scope 外の targetKey は claim の前に out_of_scope で拒否する', async () => {
    const { runtime, store } = await openRuntime()
    await store.create(makeMission({ targetKey: 'repo:other' }))

    const result = await runtime.dispatch(makeIntent(), { now: NOW, leaseExpiresAt: LEASE, principal: HOOT })

    assert.deepEqual(result, { ok: false, reason: 'out_of_scope' })
    assert.equal((await store.get('mission-1'))?.state, 'queued')
  })
})
