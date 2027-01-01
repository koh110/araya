import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'

import { decideAdmission, type AdmissionCandidate, type AdmissionContext } from './admission.ts'

function candidate(overrides: Partial<AdmissionCandidate> = {}): AdmissionCandidate {
  return {
    id: 'candidate-1',
    targetKey: 'koh110/araya#461',
    scope: 'allowed',
    stopped: false,
    approvalRequired: false,
    approved: false,
    budgetRemaining: 100,
    estimatedCost: 10,
    dependencies: [],
    upstreamBlocked: false,
    ...overrides,
  }
}

function context(overrides: Partial<AdmissionContext> = {}): AdmissionContext {
  return {
    observedAtMs: 1_000,
    nowMs: 1_000,
    maxAgeMs: 60_000,
    capacityTotal: 2,
    runningCount: 0,
    activeCandidateIds: [],
    activeTargetKeys: [],
    ...overrides,
  }
}

test('clean candidates admit up to free capacity, in priority order', () => {
  const decisions = decideAdmission(
    [
      candidate({ id: 'a', targetKey: 't-a' }),
      candidate({ id: 'b', targetKey: 't-b' }),
      candidate({ id: 'c', targetKey: 't-c' }),
    ],
    context({ capacityTotal: 2, runningCount: 0 }),
  )

  assert.deepEqual(decisions, [
    { id: 'a', status: 'admit', reasons: [] },
    { id: 'b', status: 'admit', reasons: [] },
    { id: 'c', status: 'wait', reasons: ['capacity-full'] },
  ])
})

test('a blocked candidate does not starve unrelated candidates', () => {
  const decisions = decideAdmission(
    [
      candidate({ id: 'blocked', targetKey: 't-blocked', scope: 'denied' }),
      candidate({ id: 'free', targetKey: 't-free' }),
    ],
    context(),
  )

  assert.deepEqual(decisions, [
    { id: 'blocked', status: 'wait', reasons: ['scope-denied'] },
    { id: 'free', status: 'admit', reasons: [] },
  ])
})

test('unknown scope, stop state, budget and capacity wait instead of guessing', () => {
  const decisions = decideAdmission(
    [
      candidate({ id: 'scope', targetKey: 't-1', scope: 'unknown' }),
      candidate({ id: 'stop', targetKey: 't-2', stopped: null }),
      candidate({ id: 'budget', targetKey: 't-3', budgetRemaining: null }),
      candidate({ id: 'cost', targetKey: 't-4', estimatedCost: null }),
    ],
    context({ capacityTotal: null, runningCount: null }),
  )

  assert.deepEqual(
    decisions.map(({ id, reasons }) => {
      return [id, reasons]
    }),
    [
      ['scope', ['scope-unknown']],
      ['stop', ['stop-state-unknown']],
      ['budget', ['budget-unknown']],
      ['cost', ['budget-unknown']],
    ],
  )
  assert.ok(
    decisions.every((decision) => {
      return decision.status === 'wait'
    }),
  )
  assert.deepEqual(
    decideAdmission([candidate()], context({ capacityTotal: null, runningCount: null })),
    [{ id: 'candidate-1', status: 'wait', reasons: ['capacity-unknown'] }],
  )
})

test('stopped, unapproved, over-budget and upstream-blocked candidates wait', () => {
  const decisions = decideAdmission(
    [
      candidate({ id: 'stopped', targetKey: 't-1', stopped: true }),
      candidate({ id: 'approval', targetKey: 't-2', approvalRequired: true, approved: false }),
      candidate({ id: 'over', targetKey: 't-3', budgetRemaining: 5, estimatedCost: 10 }),
      candidate({ id: 'upstream', targetKey: 't-4', upstreamBlocked: true }),
    ],
    context(),
  )

  assert.deepEqual(
    decisions.map(({ id, reasons }) => {
      return [id, reasons]
    }),
    [
      ['stopped', ['stopped']],
      ['approval', ['approval-required']],
      ['over', ['budget-insufficient']],
      ['upstream', ['upstream-blocked']],
    ],
  )
})

test('dependencies must be satisfied; failed, cancelled, pending and unknown wait', () => {
  const decisions = decideAdmission(
    [
      candidate({
        id: 'failed',
        targetKey: 't-1',
        dependencies: [{ id: 'dep', status: 'failed' }],
      }),
      candidate({
        id: 'pending',
        targetKey: 't-2',
        dependencies: [{ id: 'dep', status: 'pending' }],
      }),
      candidate({
        id: 'ok',
        targetKey: 't-3',
        dependencies: [{ id: 'dep', status: 'satisfied' }],
      }),
    ],
    context(),
  )

  assert.deepEqual(decisions, [
    { id: 'failed', status: 'wait', reasons: ['dependency-failed'] },
    { id: 'pending', status: 'wait', reasons: ['dependency-pending'] },
    { id: 'ok', status: 'admit', reasons: [] },
  ])
})

test('duplicate candidate id or active target waits (no double dispatch)', () => {
  const decisions = decideAdmission(
    [
      candidate({ id: 'active', targetKey: 't-new' }),
      candidate({ id: 'other', targetKey: 't-active' }),
    ],
    context({ activeCandidateIds: ['active'], activeTargetKeys: ['t-active'] }),
  )

  assert.deepEqual(decisions, [
    { id: 'active', status: 'wait', reasons: ['duplicate-candidate'] },
    { id: 'other', status: 'wait', reasons: ['duplicate-target'] },
  ])
})

test('stale or undated snapshot waits all candidates for re-check at intake', () => {
  const candidates = [
    candidate({ id: 'a', targetKey: 't-a' }),
    candidate({ id: 'b', targetKey: 't-b' }),
  ]

  assert.ok(
    decideAdmission(candidates, context({ observedAtMs: 0, nowMs: 61_000 })).every((decision) => {
      return decision.status === 'wait' && decision.reasons.includes('stale-snapshot')
    }),
  )
  assert.ok(
    decideAdmission(candidates, context({ observedAtMs: null })).every((decision) => {
      return decision.status === 'wait' && decision.reasons.includes('stale-snapshot')
    }),
  )
})

test('running workers consume capacity; empty candidate list returns no decisions', () => {
  assert.deepEqual(decideAdmission([candidate()], context({ capacityTotal: 1, runningCount: 1 })), [
    { id: 'candidate-1', status: 'wait', reasons: ['capacity-full'] },
  ])
  assert.deepEqual(decideAdmission([], context()), [])
})

test('approved, in-budget and exactly-at-capacity candidates admit', () => {
  const decisions = decideAdmission(
    [candidate({ approvalRequired: true, approved: true, budgetRemaining: 10, estimatedCost: 10 })],
    context({ capacityTotal: 1, runningCount: 0 }),
  )

  assert.deepEqual(decisions, [{ id: 'candidate-1', status: 'admit', reasons: [] }])
})
