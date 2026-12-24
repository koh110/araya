import { expect, test, vi } from 'vite-plus/test'
import { openStore, sqliteBackend } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'

import { createChordMissionStore } from './chord-mission-store.ts'
import { createFakeRuntime } from './fake-runtime.ts'
import { createMissionRuntime } from './mission-runtime.ts'
import type { Mission } from './mission.ts'
import type { Principal } from './principal.ts'
import { createMissionReconcileLoop } from './mission-reconcile.ts'

const NOW = '2026-12-22T12:00:00.000Z'
const LATER = '2026-12-22T13:00:00.000Z'
const LEASE = '2026-12-22T14:00:00.000Z'
const HOOT: Principal = { id: 'hoot-1', kind: 'hoot', scopes: ['repo:araya'] }

test('createMissionReconcileLoop: tick で settled な Mission の遷移を onTransition に渡す', async () => {
  const store = createChordMissionStore(
    await openStore(sqliteBackend(await openNodeSqliteDatabase(':memory:')), BACKGROUND_CONTEXT),
  )
  const runtime = createFakeRuntime()
  const missions = createMissionRuntime(store, runtime)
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

  expect(transitions).toHaveLength(1)
  expect(seen).toEqual(['running->completed'])
})

test('mission reconcile loop: stop は実行中の照合の完了を待ち、照合は重ならない', async () => {
  vi.useFakeTimers()
  try {
    let calls = 0
    let release = () => {}
    const store = createChordMissionStore(
      await openStore(sqliteBackend(await openNodeSqliteDatabase(':memory:')), BACKGROUND_CONTEXT),
    )
    const loop = createMissionReconcileLoop({
      store: {
        ...store,
        listUnnotified: () => {
          calls += 1
          return new Promise<Mission[]>((resolve) => {
            release = () => {
              resolve([])
            }
          })
        },
      },
      runtime: createFakeRuntime(),
      now: () => {
        return NOW
      },
      intervalMs: 10,
      onTransition: () => {},
      notify: async () => {},
    })
    loop.start()
    await vi.advanceTimersByTimeAsync(50)
    expect(calls).toBe(1)
    let stopped = false
    const stopping = loop.stop().then(() => {
      stopped = true
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(stopped).toBe(false)
    release()
    await stopping
    expect(stopped).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})
