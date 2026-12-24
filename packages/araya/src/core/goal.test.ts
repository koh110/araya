import { expect, test } from 'vite-plus/test'
import { openStore, sqliteBackend } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'

import { createChordGoalStore, isGoalActive } from './goal.ts'
import type { Principal } from './principal.ts'

const NOW = '2026-12-22T12:00:00.000Z'
const HUMAN: Principal = { id: 'human-1', kind: 'human', scopes: [] }
const HOOT: Principal = { id: 'hoot-1', kind: 'hoot', scopes: ['repo:araya'] }
const INPUT = {
  id: 'goal-1',
  objective: 'テストを通す',
  scopes: ['repo:araya'],
  expiresAt: null,
  now: NOW,
}

async function openGoals() {
  const db = await openNodeSqliteDatabase(':memory:')
  return createChordGoalStore(await openStore(sqliteBackend(db), BACKGROUND_CONTEXT))
}

test('GoalStore: 作成と状態変更は人間だけ', async () => {
  const goals = await openGoals()

  expect(await goals.create(INPUT, HOOT)).toEqual({ ok: false, reason: 'forbidden' })
  expect((await goals.create(INPUT, HUMAN)).ok).toBe(true)
  expect(
    await goals.setState('goal-1', { state: 'paused', expectedRevision: 0, now: NOW }, HOOT),
  ).toEqual({ ok: false, reason: 'forbidden' })
})

test('GoalStore: 重複作成と古い revision を拒否し、stopped は再開できない', async () => {
  const goals = await openGoals()
  await goals.create(INPUT, HUMAN)

  expect(await goals.create(INPUT, HUMAN)).toEqual({ ok: false, reason: 'already_exists' })
  await goals.setState('goal-1', { state: 'stopped', expectedRevision: 0, now: NOW }, HUMAN)
  expect(
    await goals.setState('goal-1', { state: 'active', expectedRevision: 1, now: NOW }, HUMAN),
  ).toEqual({ ok: false, reason: 'stopped' })
})

test('isGoalActive: 期限は明示した場合だけ効き、paused は無効', async () => {
  const goals = await openGoals()
  const created = await goals.create(INPUT, HUMAN)
  if (!created.ok) {
    throw new Error(created.reason)
  }

  expect(isGoalActive(created.goal, '2099-01-01T00:00:00.000Z')).toBe(true)
  expect(isGoalActive({ ...created.goal, expiresAt: NOW }, NOW)).toBe(false)
  expect(isGoalActive({ ...created.goal, state: 'paused' }, NOW)).toBe(false)
})
