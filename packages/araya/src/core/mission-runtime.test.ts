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

  const result = await runtime.cancel('mission-1', { now: NOW, principal: HOOT })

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

test('MissionRuntime: 並列 dispatch は claim が atomic で 1 件だけ受理し、他は already_claimed になる', async () => {
  const { runtime, store } = await openRuntime()
  await store.create(makeMission())

  const [first, second] = await Promise.all([
    runtime.dispatch(makeIntent(), { now: NOW, leaseExpiresAt: LEASE, principal: HOOT }),
    runtime.dispatch(makeIntent({ id: 'intent-2', requestId: 'req-2' }), {
      now: NOW,
      leaseExpiresAt: LEASE,
      principal: HOOT,
    }),
  ])

  const results = [first, second]
  expect(
    results.filter((result) => {
      return result.ok
    }),
  ).toHaveLength(1)
  // 負けた側は claim の条件付き UPDATE で弾かれる（revision 移動後は stale_revision、同一 revision なら already_claimed）
  const loser = results.find((result) => {
    return !result.ok
  })
  expect(loser).toBeDefined()
  if (loser !== undefined && !loser.ok) {
    expect(['already_claimed', 'stale_revision']).toContain(loser.reason)
  }
  const stored = await store.get('mission-1')
  expect(stored?.state).toBe('running')
  expect(stored?.receipt?.requestId).toBe(
    first.ok ? first.receipt.requestId : second.ok ? second.receipt.requestId : undefined,
  )
})

test('MissionRuntime: 切断中の reconcile は unknown にし、再接続後の settled で completed に照合できる', async () => {
  const { runtime, store, fake } = await openRuntime()
  await store.create(makeMission())
  await runtime.dispatch(makeIntent(), { now: NOW, leaseExpiresAt: LEASE, principal: HOOT })

  fake.disconnect()
  const duringOutage = await runtime.reconcileMission('mission-1', 'req-1', LATER)
  expect(duringOutage.ok).toBe(true)
  if (duringOutage.ok) {
    expect(duringOutage.mission.state).toBe('unknown')
  }
  // unknown のままの Mission へは新しい request ID で盲目的に再送しない
  const resend = await runtime.dispatch(
    makeIntent({ id: 'intent-2', requestId: 'req-2', expectedRevision: 3 }),
    { now: LATER, leaseExpiresAt: LEASE, principal: HOOT },
  )
  expect(resend).toEqual({ ok: false, reason: 'unknown_receipt' })

  fake.reconnect()
  fake.settle('req-1', LATER)
  const afterReconnect = await runtime.reconcileMission('mission-1', 'req-1', LATER)
  expect(afterReconnect.ok).toBe(true)
  if (afterReconnect.ok) {
    expect(afterReconnect.mission.state).toBe('completed')
  }
  expect((await store.get('mission-1'))?.state).toBe('completed')
})

test('MissionRuntime: mission:dispatch を担えない kind の principal は claim の前に forbidden で拒否する', async () => {
  const { runtime, store } = await openRuntime()
  await store.create(makeMission())

  const result = await runtime.dispatch(makeIntent(), {
    now: NOW,
    leaseExpiresAt: LEASE,
    principal: { id: 'system-1', kind: 'system', scopes: [] },
  })

  expect(result).toEqual({ ok: false, reason: 'forbidden' })
  expect((await store.get('mission-1'))?.state).toBe('queued')
})

test('MissionRuntime: cancel は状態を cancelled にして実行も停止する', async () => {
  const { runtime, store, fake } = await openRuntime()
  await store.create(makeMission())
  await runtime.dispatch(makeIntent(), { now: NOW, leaseExpiresAt: LEASE, principal: HOOT })

  const result = await runtime.cancel('mission-1', { now: LATER, principal: HOOT })

  expect(result.ok && result.execution).toBe('stopped')
  expect((await store.get('mission-1'))?.state).toBe('cancelled')
  expect(fake.stopped).toEqual(['fake-session-1'])
})

test('MissionRuntime: 停止を確認できない cancel は execution unknown を返し、再実行で停止を再試行する', async () => {
  const { runtime, store, fake } = await openRuntime()
  await store.create(makeMission())
  await runtime.dispatch(makeIntent(), { now: NOW, leaseExpiresAt: LEASE, principal: HOOT })
  fake.disconnect()
  const first = await runtime.cancel('mission-1', { now: LATER, principal: HOOT })
  expect(first.ok && first.execution).toBe('unknown')

  fake.reconnect()
  const second = await runtime.cancel('mission-1', { now: LATER, principal: HOOT })

  expect(second.ok && second.execution).toBe('stopped')
})

test('MissionRuntime: 委任 scope 外の hoot と system は cancel できない', async () => {
  const { runtime, store } = await openRuntime()
  await store.create(makeMission({ targetKey: 'repo:other' }))

  expect(await runtime.cancel('mission-1', { now: NOW, principal: HOOT })).toEqual({
    ok: false,
    reason: 'out_of_scope',
  })
  expect(
    await runtime.cancel('mission-1', {
      now: NOW,
      principal: { id: 'system-1', kind: 'system', scopes: [] },
    }),
  ).toEqual({ ok: false, reason: 'forbidden' })
  expect((await store.get('mission-1'))?.state).toBe('queued')
})

test('MissionRuntime: 同じ targetKey の別 Mission は実行中の間 already_claimed、終端後は受理する', async () => {
  const { runtime, store, fake } = await openRuntime()
  await store.create(makeMission())
  await store.create(makeMission({ id: 'mission-2' }))
  const second = makeIntent({ missionId: 'mission-2', requestId: 'req-2' })
  const input = { now: NOW, leaseExpiresAt: LEASE, principal: HOOT }
  await runtime.dispatch(makeIntent(), input)

  // lease が切れても、受付済みの実行が終わるまでは対象を渡さない
  const busy = await runtime.dispatch(second, { ...input, now: '2026-12-22T15:00:00.000Z' })
  expect(busy).toEqual({ ok: false, reason: 'already_claimed' })

  fake.settle('req-1', LATER)
  await runtime.reconcileMission('mission-1', 'req-1', LATER)
  expect((await runtime.dispatch(second, input)).ok).toBe(true)
})

test('MissionRuntime: 同じ targetKey の別 Mission への並列 dispatch は 1 件だけ受理する', async () => {
  const { runtime, store } = await openRuntime()
  await store.create(makeMission())
  await store.create(makeMission({ id: 'mission-2' }))
  const input = { now: NOW, leaseExpiresAt: LEASE, principal: HOOT }

  const results = await Promise.all([
    runtime.dispatch(makeIntent(), input),
    runtime.dispatch(makeIntent({ missionId: 'mission-2', requestId: 'req-2' }), input),
  ])

  expect(
    results.filter((result) => {
      return result.ok
    }),
  ).toHaveLength(1)
})
