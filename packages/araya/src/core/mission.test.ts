import { describe, expect, it } from 'vitest'

import { FakeRuntime } from './fake-runtime.ts'
import {
  acceptIntent,
  applyReconcile,
  cancelMission,
  claimMission,
  type Intent,
  type Mission,
} from './mission.ts'

const NOW = '2026-12-22T12:00:00.000Z'
const LATER = '2026-12-22T13:00:00.000Z'

function makeMission(overrides: Partial<Mission> = {}): Mission {
  return {
    id: 'mission-1',
    goalId: 'goal-1',
    objective: 'P1 縦切りを実装する',
    state: 'queued',
    revision: 1,
    targetKey: 'repo:araya#282',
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
    expectedRevision: 1,
    requestId: 'req-1',
    fingerprint: 'fp-1',
    content: 'P1 縦切りを実装する',
    createdAt: NOW,
    ...overrides,
  }
}

describe('claimMission', () => {
  it('未 claim の Mission を claim できる', () => {
    const result = claimMission(makeMission(), { now: NOW, leaseExpiresAt: LATER }, 1)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.mission.state).toBe('running')
      expect(result.mission.revision).toBe(2)
      expect(result.mission.leaseExpiresAt).toBe(LATER)
    }
  })

  it('未期限 lease の競合を拒否する', () => {
    const claimed = makeMission({ state: 'running', revision: 2, leaseExpiresAt: LATER })
    expect(claimMission(claimed, { now: NOW, leaseExpiresAt: LATER }, 2)).toEqual({
      ok: false,
      reason: 'already_claimed',
    })
  })

  it('期限切れ lease は再取得できる', () => {
    const expired = makeMission({ state: 'running', revision: 2, leaseExpiresAt: '2026-12-22T11:00:00.000Z' })
    expect(claimMission(expired, { now: NOW, leaseExpiresAt: LATER }, 2).ok).toBe(true)
  })

  it('古い revision は拒否する', () => {
    expect(claimMission(makeMission(), { now: NOW, leaseExpiresAt: LATER }, 99)).toEqual({
      ok: false,
      reason: 'stale_revision',
    })
  })

  it('terminal な Mission は claim できない', () => {
    expect(claimMission(makeMission({ state: 'completed', revision: 3 }), { now: NOW, leaseExpiresAt: LATER }, 3)).toEqual({
      ok: false,
      reason: 'terminal',
    })
  })
})

describe('acceptIntent', () => {
  it('同一 request ID の再送は冪等に受理する', () => {
    const mission = makeMission({ receipt: { requestId: 'req-1', runtimeRef: 'ref-1', acceptedAt: NOW } })
    const result = acceptIntent(mission, makeIntent(), NOW)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.mission.revision).toBe(1)
    }
  })

  it('unknown 状態への再送は止める', () => {
    expect(acceptIntent(makeMission({ state: 'unknown', revision: 2 }), makeIntent({ expectedRevision: 2, requestId: 'req-2' }), NOW)).toEqual({
      ok: false,
      reason: 'unknown_receipt',
    })
  })

  it('古い revision の intent は拒否する', () => {
    expect(acceptIntent(makeMission({ revision: 5 }), makeIntent(), NOW)).toEqual({
      ok: false,
      reason: 'stale_revision',
    })
  })
})

describe('applyReconcile / cancelMission', () => {
  it('settled は completed にする', () => {
    expect(applyReconcile(makeMission(), { kind: 'settled', settledAt: LATER }, LATER).state).toBe('completed')
  })

  it('unknown は state を unknown にする', () => {
    expect(applyReconcile(makeMission(), { kind: 'unknown' }, LATER).state).toBe('unknown')
  })

  it('cancel は terminal にする', () => {
    expect(cancelMission(makeMission(), LATER).state).toBe('cancelled')
  })
})

describe('FakeRuntime 経由の Main 非依存 dispatch', () => {
  it('Main を介さず create → submit → reconcile → observe できる', async () => {
    const runtime = new FakeRuntime()
    const ref = await runtime.createSession('mission-1')
    expect(await runtime.resolveSession('mission-1')).toBe(ref)
    expect(await runtime.submit({ runtimeRef: ref, requestId: 'req-1', content: '作業' })).toEqual({
      kind: 'accepted',
      runtimeRef: ref,
    })
    expect(await runtime.reconcile({ runtimeRef: ref, requestId: 'req-1' })).toEqual({ kind: 'accepted' })
    runtime.settle('req-1', LATER)
    expect(await runtime.reconcile({ runtimeRef: ref, requestId: 'req-1' })).toEqual({
      kind: 'settled',
      settledAt: LATER,
    })
    expect((await runtime.observe({ runtimeRef: ref })).entryCount).toBe(1)
  })

  it('同一 request ID の再送は新しい受付を作らない', async () => {
    const runtime = new FakeRuntime()
    const ref = await runtime.createSession('mission-1')
    await runtime.submit({ runtimeRef: ref, requestId: 'req-1', content: '作業' })
    await runtime.submit({ runtimeRef: ref, requestId: 'req-1', content: '作業' })
    expect((await runtime.observe({ runtimeRef: ref })).entryCount).toBe(1)
  })

  it('unknown の submit は reconcile で unknown のまま残る', async () => {
    const runtime = new FakeRuntime()
    runtime.failNextSubmitUnknown = true
    const ref = await runtime.createSession('mission-1')
    expect(await runtime.submit({ runtimeRef: ref, requestId: 'req-1', content: '作業' })).toEqual({ kind: 'unknown' })
    expect(await runtime.reconcile({ runtimeRef: ref, requestId: 'req-1' })).toEqual({ kind: 'unknown' })
  })
})
