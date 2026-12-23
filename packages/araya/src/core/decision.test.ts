import assert from 'node:assert/strict'
import { describe, it } from 'vite-plus/test'
import { openStore, sqliteBackend } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'

import { answerDecision, cancelDecision, ChordDecisionStore, type Decision, type DecisionStatus } from './decision.ts'

const NOW = '2026-12-22T12:00:00.000Z'
const LATER = '2026-12-22T13:00:00.000Z'

function makeDecision(overrides: Partial<Decision> = {}): Decision {
  return {
    id: 'decision-1',
    missionId: 'mission-1',
    targetRevision: 3,
    question: '自己改善の候補を適用してよいか',
    evidenceRefs: ['evidence:1'],
    status: 'pending',
    answeredBy: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  }
}

async function openDecisionStore(): Promise<ChordDecisionStore> {
  const db = await openNodeSqliteDatabase(':memory:')
  const store = await openStore(sqliteBackend(db), BACKGROUND_CONTEXT)
  return new ChordDecisionStore(store)
}

describe('answerDecision', () => {
  it('pending かつ revision 一致なら承認できる', () => {
    const result = answerDecision(makeDecision(), { answer: 'approved', answeredBy: 'human-1', targetRevision: 3, now: LATER })
    assert.equal(result.ok, true)
    if (result.ok) {
      assert.equal(result.decision.status, 'approved')
      assert.equal(result.decision.answeredBy, 'human-1')
    }
  })

  it('重複回答・古い revision・取消済みを拒否する', () => {
    assert.deepEqual(
      answerDecision(makeDecision({ status: 'approved' }), { answer: 'rejected', answeredBy: 'human-1', targetRevision: 3, now: LATER }),
      { ok: false, reason: 'already_answered' },
    )
    assert.deepEqual(
      answerDecision(makeDecision(), { answer: 'approved', answeredBy: 'human-1', targetRevision: 2, now: LATER }),
      { ok: false, reason: 'stale_revision' },
    )
    assert.deepEqual(
      answerDecision(makeDecision({ status: 'cancelled' }), { answer: 'approved', answeredBy: 'human-1', targetRevision: 3, now: LATER }),
      { ok: false, reason: 'cancelled' },
    )
  })

  it('cancelDecision は pending のみ取消し、回答済みは変えない', () => {
    const pending: DecisionStatus = 'pending'
    assert.equal(cancelDecision(makeDecision({ status: pending }), LATER).status, 'cancelled')
    assert.equal(cancelDecision(makeDecision({ status: 'approved' }), LATER).status, 'approved')
  })
})

describe('ChordDecisionStore', () => {
  it('回答は pending かつ revision 一致のときだけ原子的に反映される', async () => {
    const decisions = await openDecisionStore()
    await decisions.create(makeDecision())
    const stale = await decisions.answer('decision-1', { answer: 'approved', answeredBy: 'human-1', targetRevision: 2, now: LATER })
    assert.deepEqual(stale, { ok: false, reason: 'stale_revision' })
    const answered = await decisions.answer('decision-1', { answer: 'approved', answeredBy: 'human-1', targetRevision: 3, now: LATER })
    assert.equal(answered.ok, true)
    const duplicate = await decisions.answer('decision-1', { answer: 'rejected', answeredBy: 'human-1', targetRevision: 3, now: LATER })
    assert.deepEqual(duplicate, { ok: false, reason: 'already_answered' })
  })

  it('cancel は pending のみで、取消後は回答できない', async () => {
    const decisions = await openDecisionStore()
    await decisions.create(makeDecision())
    assert.equal((await decisions.cancel('decision-1', LATER))?.status, 'cancelled')
    const answered = await decisions.answer('decision-1', { answer: 'approved', answeredBy: 'human-1', targetRevision: 3, now: LATER })
    assert.deepEqual(answered, { ok: false, reason: 'cancelled' })
  })
})
