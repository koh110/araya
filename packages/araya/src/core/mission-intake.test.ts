import { expect, test } from 'vite-plus/test'
import { openStore, sqliteBackend } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'

import { createChordMissionStore, type ChordMissionStore } from './chord-mission-store.ts'
import { createFakeRuntime, type FakeRuntime } from './fake-runtime.ts'
import {
  createMissionIntake,
  type MissionIntake,
  fingerprintOf,
  principalForAuthor,
  type IntakeMessage,
} from './mission-intake.ts'
import { createMissionRuntime } from './mission-runtime.ts'

const NOW = '2026-12-22T12:00:00.000Z'
const LATER = '2026-12-22T13:00:00.000Z'
const LEASE = '2026-12-22T14:00:00.000Z'

function makeMessage(overrides: Partial<IntakeMessage> = {}): IntakeMessage {
  return {
    messageId: 'msg-1',
    authorId: 'user-1',
    channelId: 'channel-1',
    content: 'repo:araya のテストを直して',
    targetKey: 'repo:araya',
    goalId: 'goal-1',
    ...overrides,
  }
}

async function openIntake(): Promise<{
  intake: MissionIntake
  store: ChordMissionStore
  fake: FakeRuntime
}> {
  const db = await openNodeSqliteDatabase(':memory:')
  const store = await openStore(sqliteBackend(db), BACKGROUND_CONTEXT)
  const missions = createChordMissionStore(store)
  const fake = createFakeRuntime()
  return {
    intake: createMissionIntake(missions, createMissionRuntime(missions, fake)),
    store: missions,
    fake,
  }
}

test('MissionIntake: fingerprint は内容の決定的な hash、principal は author から作る', () => {
  expect(fingerprintOf('同じ内容')).toBe(fingerprintOf('同じ内容'))
  expect(fingerprintOf('a')).not.toBe(fingerprintOf('b'))
  expect(principalForAuthor('user-1')).toEqual({ id: 'human:user-1', kind: 'human', scopes: [] })
  expect(principalForAuthor('user-1', 'discord')).toEqual({
    id: 'discord:user-1',
    kind: 'human',
    scopes: [],
  })
})

test('MissionIntake: message を Mission にして dispatch し、running と receipt を返す', async () => {
  const { intake } = await openIntake()

  const result = await intake.intake(makeMessage(), { now: NOW, leaseExpiresAt: LEASE })

  expect(result.ok).toBe(true)
  if (result.ok) {
    expect(result.mission.id).toBe('mission:msg-1')
    expect(result.mission.state).toBe('running')
    expect(result.receipt.requestId).toBe('req:msg-1')
  }
})

test('MissionIntake: 同じ message の再配信は既存 receipt を返し、新しい実行を作らない', async () => {
  const { intake, store } = await openIntake()
  const first = await intake.intake(makeMessage(), { now: NOW, leaseExpiresAt: LEASE })
  const second = await intake.intake(makeMessage(), { now: LATER, leaseExpiresAt: LEASE })

  expect(first.ok).toBe(true)
  expect(second.ok).toBe(true)
  if (first.ok && second.ok) {
    expect(second.receipt).toEqual(first.receipt)
  }
  expect((await store.get('mission:msg-1'))?.revision).toBe(2)
})

test('MissionIntake: 異なる message は独立した Mission になる', async () => {
  const { intake } = await openIntake()
  const first = await intake.intake(makeMessage(), { now: NOW, leaseExpiresAt: LEASE })
  const second = await intake.intake(
    makeMessage({ messageId: 'msg-2', content: '別件の作業', targetKey: 'repo:araya#2' }),
    {
      now: NOW,
      leaseExpiresAt: LEASE,
    },
  )

  expect(first.ok).toBe(true)
  expect(second.ok).toBe(true)
  if (first.ok && second.ok) {
    expect(first.mission.id).not.toBe(second.mission.id)
    expect(first.receipt.requestId).not.toBe(second.receipt.requestId)
  }
})
