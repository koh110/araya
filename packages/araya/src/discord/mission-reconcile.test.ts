import assert from 'node:assert/strict'
import { describe, it } from 'vite-plus/test'
import { openStore, sqliteBackend } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'

import { ChordMissionStore } from '../core/chord-mission-store.ts'
import { FakeRuntime } from '../core/fake-runtime.ts'
import { MissionRuntime } from '../core/mission-runtime.ts'
import type { Mission } from '../core/mission.ts'
import type { Principal } from '../core/principal.ts'
import { createMissionReconcileLoop } from './mission-reconcile.ts'

const NOW = '2026-12-22T12:00:00.000Z'
const LATER = '2026-12-22T13:00:00.000Z'
const LEASE = '2026-12-22T14:00:00.000Z'
const HOOT: Principal = { id: 'hoot-1', kind: 'hoot', scopes: ['repo:araya'] }

describe('createMissionReconcileLoop', () => {
  it('tick で settled な Mission の遷移を onTransition に渡す', async () => {
    const store = new ChordMissionStore(await openStore(sqliteBackend(await openNodeSqliteDatabase(':memory:')), BACKGROUND_CONTEXT))
    const runtime = new FakeRuntime()
    const missions = new MissionRuntime(store, runtime)
    await store.create({
      id: 'mission-1',
      goalId: 'goal-1',
      objective: 'loop 対象を検証する',
      state: 'queued',
      revision: 0,
      targetKey: 'repo:araya',
      leaseExpiresAt: null,
      receipt: null,
      createdAt: NOW,
      updatedAt: NOW,
    } satisfies Mission)
    await missions.dispatch(
      {
        id: 'intent-1',
        missionId: 'mission-1',
        expectedRevision: 0,
        requestId: 'req-1',
        fingerprint: 'fp-1',
        content: 'loop の実行',
        createdAt: NOW,
      },
      { now: NOW, leaseExpiresAt: LEASE, principal: HOOT },
    )
    runtime.settle('req-1', LATER)
    const seen: string[] = []
    const loop = createMissionReconcileLoop({
      store,
      runtime,
      now: () => {
        return LATER
      },
      onTransition: (transition) => {
        seen.push(`${transition.previousState}->${transition.mission.state}`)
      },
    })

    const transitions = await loop.tick()

    assert.equal(transitions.length, 1)
    assert.deepEqual(seen, ['running->completed'])
  })
})
