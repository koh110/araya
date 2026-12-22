import assert from 'node:assert/strict'
import { describe, it } from 'vite-plus/test'
import { openStore, sqliteBackend } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'

import { ChordMissionStore } from './chord-mission-store.ts'
import type { Mission } from './mission.ts'

const NOW = '2026-12-22T12:00:00.000Z'
const LATER = '2026-12-22T13:00:00.000Z'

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

async function openStoreForTest(): Promise<ChordMissionStore> {
  const db = await openNodeSqliteDatabase(':memory:')
  const store = await openStore(sqliteBackend(db), BACKGROUND_CONTEXT)
  return new ChordMissionStore(store)
}

describe('ChordMissionStore', () => {
  it('create した Mission を get / list で読み戻せる', async () => {
    const missions = await openStoreForTest()
    await missions.create(makeMission())
    await missions.create(makeMission({ id: 'mission-2', createdAt: LATER, updatedAt: LATER }))

    assert.deepEqual(await missions.get('mission-1'), makeMission())
    assert.deepEqual(
      (await missions.list()).map((m) => {
        return m.id
      }),
      ['mission-1', 'mission-2'],
    )
    assert.equal(await missions.get('missing'), undefined)
  })

  it('claim は queued の Mission を running にし revision を進める', async () => {
    const missions = await openStoreForTest()
    await missions.create(makeMission())

    const result = await missions.claim('mission-1', { now: NOW, leaseExpiresAt: LATER, expectedRevision: 0 })

    assert.equal(result.ok, true)
    if (result.ok) {
      assert.equal(result.mission.state, 'running')
      assert.equal(result.mission.revision, 1)
      assert.equal(result.mission.leaseExpiresAt, LATER)
    }
  })

  it('2 回目の claim は already_claimed になる', async () => {
    const missions = await openStoreForTest()
    await missions.create(makeMission())
    await missions.claim('mission-1', { now: NOW, leaseExpiresAt: LATER, expectedRevision: 0 })

    const second = await missions.claim('mission-1', { now: NOW, leaseExpiresAt: LATER, expectedRevision: 1 })

    assert.deepEqual(second, { ok: false, reason: 'already_claimed' })
  })

  it('期限切れ lease の claim は再取得できる', async () => {
    const missions = await openStoreForTest()
    await missions.create(makeMission({ state: 'running', revision: 1, leaseExpiresAt: NOW }))

    const result = await missions.claim('mission-1', { now: LATER, leaseExpiresAt: '2026-12-22T14:00:00.000Z', expectedRevision: 1 })

    assert.equal(result.ok, true)
  })

  it('terminal な Mission は claim できない', async () => {
    const missions = await openStoreForTest()
    await missions.create(makeMission({ state: 'completed', revision: 2 }))

    const result = await missions.claim('mission-1', { now: NOW, leaseExpiresAt: LATER, expectedRevision: 2 })

    assert.deepEqual(result, { ok: false, reason: 'terminal' })
  })

  it('transition は期待 revision と一致する場合のみ書き込む', async () => {
    const missions = await openStoreForTest()
    await missions.create(makeMission())

    const stale = await missions.transition(makeMission({ state: 'waiting', revision: 1 }), 99)
    const written = await missions.transition(makeMission({ state: 'waiting', revision: 1 }), 0)

    assert.equal(stale, false)
    assert.equal(written, true)
    assert.equal((await missions.get('mission-1'))?.state, 'waiting')
  })
})
