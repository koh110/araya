import { expect, test } from 'vite-plus/test'
import { openStore, sqliteBackend } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'

import {
  answerDecision,
  cancelDecision,
  createChordDecisionStore,
  type ChordDecisionStore,
  type Decision,
  type DecisionStatus,
} from './decision.ts'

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
  return createChordDecisionStore(store)
}

test('answerDecision: pending かつ revision 一致なら承認できる', () => {
  const result = answerDecision(makeDecision(), {
    answer: 'approved',
    answeredBy: 'human-1',
    targetRevision: 3,
    now: LATER,
  })
  expect(result.ok).toBe(true)
  if (result.ok) {
    expect(result.decision.status).toBe('approved')
    expect(result.decision.answeredBy).toBe('human-1')
  }
})

test('answerDecision: 重複回答・古い revision・取消済みを拒否する', () => {
  expect(
    answerDecision(makeDecision({ status: 'approved' }), {
      answer: 'rejected',
      answeredBy: 'human-1',
      targetRevision: 3,
      now: LATER,
    }),
  ).toEqual({ ok: false, reason: 'already_answered' })
  expect(
    answerDecision(makeDecision(), {
      answer: 'approved',
      answeredBy: 'human-1',
      targetRevision: 2,
      now: LATER,
    }),
  ).toEqual({ ok: false, reason: 'stale_revision' })
  expect(
    answerDecision(makeDecision({ status: 'cancelled' }), {
      answer: 'approved',
      answeredBy: 'human-1',
      targetRevision: 3,
      now: LATER,
    }),
  ).toEqual({ ok: false, reason: 'cancelled' })
})

test('answerDecision: cancelDecision は pending のみ取消し、回答済みは変えない', () => {
  const pending: DecisionStatus = 'pending'
  expect(cancelDecision(makeDecision({ status: pending }), LATER).status).toBe('cancelled')
  expect(cancelDecision(makeDecision({ status: 'approved' }), LATER).status).toBe('approved')
})

test('ChordDecisionStore: 回答は pending かつ revision 一致のときだけ原子的に反映される', async () => {
  const decisions = await openDecisionStore()
  await decisions.create(makeDecision())
  const stale = await decisions.answer('decision-1', {
    answer: 'approved',
    answeredBy: 'human-1',
    targetRevision: 2,
    now: LATER,
  })
  expect(stale).toEqual({ ok: false, reason: 'stale_revision' })
  const answered = await decisions.answer('decision-1', {
    answer: 'approved',
    answeredBy: 'human-1',
    targetRevision: 3,
    now: LATER,
  })
  expect(answered.ok).toBe(true)
  const duplicate = await decisions.answer('decision-1', {
    answer: 'rejected',
    answeredBy: 'human-1',
    targetRevision: 3,
    now: LATER,
  })
  expect(duplicate).toEqual({ ok: false, reason: 'already_answered' })
})

test('ChordDecisionStore: cancel は pending のみで、取消後は回答できない', async () => {
  const decisions = await openDecisionStore()
  await decisions.create(makeDecision())
  expect((await decisions.cancel('decision-1', LATER))?.status).toBe('cancelled')
  const answered = await decisions.answer('decision-1', {
    answer: 'approved',
    answeredBy: 'human-1',
    targetRevision: 3,
    now: LATER,
  })
  expect(answered).toEqual({ ok: false, reason: 'cancelled' })
})
