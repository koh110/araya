import assert from 'node:assert/strict'
import { describe, it } from 'vite-plus/test'

import { FakeRuntime } from './fake-runtime.ts'
import {
  acceptIntent,
  applyReconcile,
  cancelMission,
  claimMission,
  isTerminalMission,
  type Intent,
  type Mission,
  type MissionState,
  type Receipt,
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
    assert.equal(result.ok, true)
    if (result.ok) {
      assert.equal(result.mission.state, 'running')
      assert.equal(result.mission.revision, 2)
      assert.equal(result.mission.leaseExpiresAt, LATER)
    }
  })

  it('未期限 lease の競合を拒否する', () => {
    const claimed = makeMission({ state: 'running', revision: 2, leaseExpiresAt: LATER })
    assert.deepEqual(claimMission(claimed, { now: NOW, leaseExpiresAt: LATER }, 2), {
      ok: false,
      reason: 'already_claimed',
    })
  })

  it('期限切れ lease は再取得できる', () => {
    const expired = makeMission({ state: 'running', revision: 2, leaseExpiresAt: '2026-12-22T11:00:00.000Z' })
    assert.equal(claimMission(expired, { now: NOW, leaseExpiresAt: LATER }, 2).ok, true)
  })

  it('古い revision は拒否する', () => {
    assert.deepEqual(claimMission(makeMission(), { now: NOW, leaseExpiresAt: LATER }, 99), {
      ok: false,
      reason: 'stale_revision',
    })
  })

  it('terminal な Mission は claim できない', () => {
    assert.deepEqual(claimMission(makeMission({ state: 'completed', revision: 3 }), { now: NOW, leaseExpiresAt: LATER }, 3), {
      ok: false,
      reason: 'terminal',
    })
  })

  it('isTerminalMission は terminal state だけを true にする', () => {
    const states: MissionState[] = ['queued', 'running', 'completed', 'cancelled', 'failed', 'unknown']
    assert.deepEqual(
      states.map((state) => {
        return isTerminalMission(makeMission({ state }))
      }),
      [false, false, true, true, true, false],
    )
  })
})

describe('acceptIntent', () => {
  it('同一 request ID の再送は冪等に受理する', () => {
    const receipt: Receipt = { requestId: 'req-1', runtimeRef: 'ref-1', acceptedAt: NOW }
    const result = acceptIntent(makeMission({ receipt }), makeIntent(), NOW)
    assert.equal(result.ok, true)
    if (result.ok) {
      assert.equal(result.mission.revision, 1)
    }
  })

  it('unknown 状態への再送は止める', () => {
    assert.deepEqual(acceptIntent(makeMission({ state: 'unknown', revision: 2 }), makeIntent({ expectedRevision: 2, requestId: 'req-2' }), NOW), {
      ok: false,
      reason: 'unknown_receipt',
    })
  })

  it('古い revision の intent は拒否する', () => {
    assert.deepEqual(acceptIntent(makeMission({ revision: 5 }), makeIntent(), NOW), {
      ok: false,
      reason: 'stale_revision',
    })
  })
})

describe('applyReconcile / cancelMission', () => {
  it('settled は completed にする', () => {
    assert.equal(applyReconcile(makeMission(), { kind: 'settled', settledAt: LATER }, LATER).state, 'completed')
  })

  it('unknown は state を unknown にする', () => {
    assert.equal(applyReconcile(makeMission(), { kind: 'unknown' }, LATER).state, 'unknown')
  })

  it('cancel は terminal にする', () => {
    assert.equal(cancelMission(makeMission(), LATER).state, 'cancelled')
  })
})

describe('FakeRuntime 経由の Main 非依存 dispatch', () => {
  it('Main を介さず create → submit → reconcile → observe できる', async () => {
    const runtime = new FakeRuntime()
    const ref = await runtime.createSession('mission-1')
    assert.equal(await runtime.resolveSession('mission-1'), ref)
    assert.deepEqual(await runtime.submit({ runtimeRef: ref, requestId: 'req-1', content: '作業' }), {
      kind: 'accepted',
      runtimeRef: ref,
    })
    assert.deepEqual(await runtime.reconcile({ runtimeRef: ref, requestId: 'req-1' }), { kind: 'accepted' })
    runtime.settle('req-1', LATER)
    assert.deepEqual(await runtime.reconcile({ runtimeRef: ref, requestId: 'req-1' }), {
      kind: 'settled',
      settledAt: LATER,
    })
    assert.equal((await runtime.observe({ runtimeRef: ref })).entryCount, 1)
  })

  it('同一 request ID の再送は新しい受付を作らない', async () => {
    const runtime = new FakeRuntime()
    const ref = await runtime.createSession('mission-1')
    await runtime.submit({ runtimeRef: ref, requestId: 'req-1', content: '作業' })
    await runtime.submit({ runtimeRef: ref, requestId: 'req-1', content: '作業' })
    assert.equal((await runtime.observe({ runtimeRef: ref })).entryCount, 1)
  })

  it('unknown の submit は reconcile で unknown のまま残る', async () => {
    const runtime = new FakeRuntime()
    runtime.failNextSubmitUnknown = true
    const ref = await runtime.createSession('mission-1')
    assert.deepEqual(await runtime.submit({ runtimeRef: ref, requestId: 'req-1', content: '作業' }), { kind: 'unknown' })
    assert.deepEqual(await runtime.reconcile({ runtimeRef: ref, requestId: 'req-1' }), { kind: 'unknown' })
  })
})
