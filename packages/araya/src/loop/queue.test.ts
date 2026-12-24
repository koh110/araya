import { test } from 'vite-plus/test'
import assert from 'node:assert/strict'

import type { LoopInjectRequest } from './model.ts'
import { nextQueued } from './queue.ts'

function request(key: string, overrides: Partial<LoopInjectRequest> = {}): LoopInjectRequest {
  return {
    key,
    proposalKey: '',
    goalKeys: [key],
    patrolGoalKey: key,
    decision: 'noop',
    authorizedBy: 'mode_active',
    authorizedAt: '2026-11-19T00:00:00.000Z',
    status: 'pending',
    requestId: key,
    createdAt: '2026-11-19T00:00:00.000Z',
    updatedAt: '2026-11-19T00:00:00.000Z',
    attempts: 0,
    injectedAt: null,
    lastError: null,
    deliveredEvidenceKey: null,
    verificationAcknowledgedAt: null,
    ...overrides,
  }
}

test('loop queue: 人の承認、自動の提案、巡査の順に取り出し、上限と goal の重複で待たせる', () => {
  const patrol = request('patrol', { createdAt: '2026-11-18T00:00:00.000Z' })
  const auto = request('auto', { proposalKey: 'a' })
  const human = request('human', { proposalKey: 'h', authorizedBy: 'human' })
  const sameGoal = request('same', { proposalKey: 's', authorizedBy: 'human', goalKeys: ['human'] })
  const all = [patrol, auto, human, sameGoal]

  assert.equal(nextQueued(all, new Set(), 2)?.key, 'human')
  assert.equal(nextQueued(all, new Set(['human']), 2)?.key, 'auto')
  assert.equal(nextQueued(all, new Set(['human', 'auto']), 2), null)
})

test('loop queue: 中断した実行中の request は試行上限でも最初に繋ぎ直す', () => {
  const resumed = request('resumed', { attempts: 2, startedAt: '2026-11-19T00:00:00.000Z' })
  const exhausted = request('exhausted', { attempts: 2 })
  const human = request('human', { proposalKey: 'h', authorizedBy: 'human' })

  assert.equal(nextQueued([human, exhausted, resumed], new Set(), 2)?.key, 'resumed')
  assert.equal(nextQueued([exhausted], new Set(), 2), null)
})
