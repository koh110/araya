import { expect, test } from 'vite-plus/test'
import { openStore, sqliteBackend } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'

import { createChordMissionStore } from './chord-mission-store.ts'
import { createFakeRuntime } from './fake-runtime.ts'
import { createMissionRuntime } from './mission-runtime.ts'
import { reconcileRunningMissions } from './mission-reconciler.ts'
import { createMissionReconcileLoop } from './mission-reconcile.ts'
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

// 受付後、receipt を保存する前に process が落ちた状況を作る
function crashAfterSubmit(runtime: ReturnType<typeof createFakeRuntime>) {
  return {
    ...runtime,
    async submit(input: Parameters<typeof runtime.submit>[0]): Promise<never> {
      await runtime.submit(input)
      throw new Error('crash after submit')
    },
  }
}

test('reconcileRunningMissions: receipt 保存前に crash した Mission は固定 request ID で照合して回復する', async () => {
  const { store, runtime } = await openStoreAndRuntime()
  await store.create(makeMission())
  const crashing = createMissionRuntime(store, crashAfterSubmit(runtime))
  await expect(
    crashing.dispatch(makeIntent(), { now: NOW, leaseExpiresAt: LEASE, principal: HOOT }),
  ).rejects.toThrow('crash after submit')
  expect((await store.get('mission-1'))?.receipt).toBe(null)

  runtime.settle('req-1', LATER)
  await reconcileRunningMissions(store, runtime, LATER)

  const stored = await store.get('mission-1')
  expect(stored?.state).toBe('completed')
  expect(stored?.receipt?.requestId).toBe('req-1')
})

test('reconcileRunningMissions: 受付を確認できない receipt なしの Mission は書き換えない', async () => {
  const { store, runtime, missions } = await openStoreAndRuntime()
  await store.create(makeMission())
  runtime.disconnect()
  await missions.dispatch(makeIntent(), { now: NOW, leaseExpiresAt: LEASE, principal: HOOT })
  const before = await store.get('mission-1')

  await reconcileRunningMissions(store, runtime, LATER)

  expect(await store.get('mission-1')).toEqual(before)
})

test('reconcileMission: cancel 済みの Mission は照合で completed に上書きしない', async () => {
  const { store, runtime, missions } = await openStoreAndRuntime()
  await store.create(makeMission())
  await missions.dispatch(makeIntent(), { now: NOW, leaseExpiresAt: LEASE, principal: HOOT })
  await missions.cancel('mission-1', { now: NOW, principal: HOOT })
  runtime.settle('req-1', LATER)

  await missions.reconcileMission('mission-1', 'req-1', LATER)

  expect((await store.get('mission-1'))?.state).toBe('cancelled')
})

test('reconcileRunningMissions: 1 件の照合エラーは他の Mission の照合を止めない', async () => {
  const { store, runtime, missions } = await openStoreAndRuntime()
  await store.create(makeMission())
  await store.create(makeMission({ id: 'mission-2', targetKey: 'repo:araya#2' }))
  const input = { now: NOW, leaseExpiresAt: LEASE, principal: HOOT }
  await missions.dispatch(makeIntent(), input)
  await missions.dispatch(makeIntent({ missionId: 'mission-2', requestId: 'req-2' }), input)
  runtime.settle('req-2', LATER)
  const failing = {
    ...runtime,
    async reconcile(input: Parameters<typeof runtime.reconcile>[0]) {
      if (input.requestId === 'req-1') {
        throw new Error('broken session')
      }
      return runtime.reconcile(input)
    },
  }
  const errors: string[] = []

  await reconcileRunningMissions(store, failing, LATER, (missionId) => {
    errors.push(missionId)
  })

  expect(errors).toEqual(['mission-1'])
  expect((await store.get('mission-2'))?.state).toBe('completed')
})

test('MissionRuntime: submit 中に cancel された場合は受付された実行を止めて terminal を返す', async () => {
  const { store, runtime, missions } = await openStoreAndRuntime()
  await store.create(makeMission())
  const racing = createMissionRuntime(store, {
    ...runtime,
    async submit(input: Parameters<typeof runtime.submit>[0]) {
      const outcome = await runtime.submit(input)
      await missions.cancel('mission-1', { now: NOW, principal: HOOT })
      runtime.stopped.length = 0
      return outcome
    },
  })

  const result = await racing.dispatch(makeIntent(), {
    now: NOW,
    leaseExpiresAt: LEASE,
    principal: HOOT,
  })

  expect(result).toEqual({ ok: false, reason: 'terminal' })
  expect(runtime.stopped).toEqual(['fake-session-1'])
  expect((await store.get('mission-1'))?.state).toBe('cancelled')
})

test('reconcile loop: 終端の Mission を一度だけ通知し、失敗した通知は次の tick で再送する', async () => {
  const { store, runtime, missions } = await openStoreAndRuntime()
  await store.create(makeMission())
  await missions.dispatch(makeIntent(), { now: NOW, leaseExpiresAt: LEASE, principal: HOOT })
  const sent: string[] = []
  let failing = true
  const loop = createMissionReconcileLoop({
    store,
    runtime,
    now: () => {
      return LATER
    },
    onTransition: () => {},
    notify: async (text, eventId) => {
      if (failing) {
        throw new Error('sink down')
      }
      sent.push(`${eventId} ${text}`)
    },
  })
  await loop.tick()
  runtime.settle('req-1', LATER)
  await loop.tick()
  failing = false

  await loop.tick()
  await loop.tick()

  expect(sent).toEqual(['mission-1:completed Mission が完了しました（mission-1）。'])
})
