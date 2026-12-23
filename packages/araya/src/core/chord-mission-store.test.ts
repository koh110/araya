import { expect, test } from 'vite-plus/test'
import { openStore, sqliteBackend } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'

import { createChordMissionStore, type ChordMissionStore } from './chord-mission-store.ts'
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
  return createChordMissionStore(store)
}

test('ChordMissionStore: create した Mission を get / list で読み戻せる', async () => {
  const missions = await openStoreForTest()
  await missions.create(makeMission())
  await missions.create(makeMission({ id: 'mission-2', createdAt: LATER, updatedAt: LATER }))

  expect(await missions.get('mission-1')).toEqual(makeMission())
  expect(
    (await missions.list()).map((m) => {
      return m.id
    }),
  ).toEqual(['mission-1', 'mission-2'])
  expect(await missions.get('missing')).toBe(undefined)
})

test('ChordMissionStore: claim は queued の Mission を running にし revision を進める', async () => {
  const missions = await openStoreForTest()
  await missions.create(makeMission())

  const result = await missions.claim('mission-1', {
    now: NOW,
    leaseExpiresAt: LATER,
    expectedRevision: 0,
  })

  expect(result.ok).toBe(true)
  if (result.ok) {
    expect(result.mission.state).toBe('running')
    expect(result.mission.revision).toBe(1)
    expect(result.mission.leaseExpiresAt).toBe(LATER)
  }
})

test('ChordMissionStore: 2 回目の claim は already_claimed になる', async () => {
  const missions = await openStoreForTest()
  await missions.create(makeMission())
  await missions.claim('mission-1', { now: NOW, leaseExpiresAt: LATER, expectedRevision: 0 })

  const second = await missions.claim('mission-1', {
    now: NOW,
    leaseExpiresAt: LATER,
    expectedRevision: 1,
  })

  expect(second).toEqual({ ok: false, reason: 'already_claimed' })
})

test('ChordMissionStore: 期限切れ lease の claim は再取得できる', async () => {
  const missions = await openStoreForTest()
  await missions.create(makeMission({ state: 'running', revision: 1, leaseExpiresAt: NOW }))

  const result = await missions.claim('mission-1', {
    now: LATER,
    leaseExpiresAt: '2026-12-22T14:00:00.000Z',
    expectedRevision: 1,
  })

  expect(result.ok).toBe(true)
})

test('ChordMissionStore: terminal な Mission は claim できない', async () => {
  const missions = await openStoreForTest()
  await missions.create(makeMission({ state: 'completed', revision: 2 }))

  const result = await missions.claim('mission-1', {
    now: NOW,
    leaseExpiresAt: LATER,
    expectedRevision: 2,
  })

  expect(result).toEqual({ ok: false, reason: 'terminal' })
})

test('ChordMissionStore: transition は期待 revision と一致する場合のみ書き込む', async () => {
  const missions = await openStoreForTest()
  await missions.create(makeMission())

  const stale = await missions.transition(makeMission({ state: 'waiting', revision: 1 }), 99)
  const written = await missions.transition(makeMission({ state: 'waiting', revision: 1 }), 0)

  expect(stale).toBe(false)
  expect(written).toBe(true)
  expect((await missions.get('mission-1'))?.state).toBe('waiting')
})
