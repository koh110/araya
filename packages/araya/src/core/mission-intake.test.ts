import assert from 'node:assert/strict'
import { describe, it } from 'vite-plus/test'
import { openStore, sqliteBackend } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'

import { ChordMissionStore } from './chord-mission-store.ts'
import { FakeRuntime } from './fake-runtime.ts'
import { MissionIntake, fingerprintOf, principalForAuthor, type IntakeMessage } from './mission-intake.ts'
import { MissionRuntime } from './mission-runtime.ts'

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

async function openIntake(): Promise<{ intake: MissionIntake; store: ChordMissionStore; fake: FakeRuntime }> {
  const db = await openNodeSqliteDatabase(':memory:')
  const store = await openStore(sqliteBackend(db), BACKGROUND_CONTEXT)
  const missions = new ChordMissionStore(store)
  const fake = new FakeRuntime()
  return { intake: new MissionIntake(missions, new MissionRuntime(missions, fake)), store: missions, fake }
}

describe('MissionIntake', () => {
  it('fingerprint は内容の決定的な hash、principal は author から作る', () => {
    assert.equal(fingerprintOf('同じ内容'), fingerprintOf('同じ内容'))
    assert.notEqual(fingerprintOf('a'), fingerprintOf('b'))
    assert.deepEqual(principalForAuthor('user-1'), { id: 'human:user-1', kind: 'human', scopes: [] })
    assert.deepEqual(principalForAuthor('user-1', 'discord'), { id: 'discord:user-1', kind: 'human', scopes: [] })
  })

  it('message を Mission にして dispatch し、running と receipt を返す', async () => {
    const { intake } = await openIntake()

    const result = await intake.intake(makeMessage(), { now: NOW, leaseExpiresAt: LEASE })

    assert.equal(result.ok, true)
    if (result.ok) {
      assert.equal(result.mission.id, 'mission:msg-1')
      assert.equal(result.mission.state, 'running')
      assert.equal(result.receipt.requestId, 'req:msg-1')
    }
  })

  it('同じ message の再配信は既存 receipt を返し、新しい実行を作らない', async () => {
    const { intake, store } = await openIntake()
    const first = await intake.intake(makeMessage(), { now: NOW, leaseExpiresAt: LEASE })
    const second = await intake.intake(makeMessage(), { now: LATER, leaseExpiresAt: LEASE })

    assert.equal(first.ok, true)
    assert.equal(second.ok, true)
    if (first.ok && second.ok) {
      assert.deepEqual(second.receipt, first.receipt)
    }
    assert.equal((await store.get('mission:msg-1'))?.revision, 2)
  })

  it('異なる message は独立した Mission になる', async () => {
    const { intake } = await openIntake()
    const first = await intake.intake(makeMessage(), { now: NOW, leaseExpiresAt: LEASE })
    const second = await intake.intake(makeMessage({ messageId: 'msg-2', content: '別件の作業' }), {
      now: NOW,
      leaseExpiresAt: LEASE,
    })

    assert.equal(first.ok, true)
    assert.equal(second.ok, true)
    if (first.ok && second.ok) {
      assert.notEqual(first.mission.id, second.mission.id)
      assert.notEqual(first.receipt.requestId, second.receipt.requestId)
    }
  })
})
