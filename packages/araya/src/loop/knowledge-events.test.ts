import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'
import { collectKnowledgeEvents, KNOWLEDGE_EVENTS_MAX } from './knowledge-events.ts'
import {
  defaultState,
  type LoopInjectRequest,
  type LoopState,
  type LoopWorkEvidence,
} from './model.ts'

function requestFixture(
  key: string,
  overrides: Partial<LoopInjectRequest> = {},
): LoopInjectRequest {
  return {
    key,
    proposalKey: `proposal:${key}`,
    patrolGoalKey: null,
    goalKeys: ['goal-a'],
    decision: 'dispatch',
    authorizedBy: 'human',
    authorizedAt: '2026-12-27T09:00:00.000Z',
    status: 'injected',
    requestId: key,
    createdAt: '2026-12-27T09:00:00.000Z',
    updatedAt: '2026-12-27T10:00:00.000Z',
    attempts: 1,
    injectedAt: '2026-12-27T09:05:00.000Z',
    lastError: null,
    deliveredEvidenceKey: null,
    verificationAcknowledgedAt: null,
    ...overrides,
  }
}

function evidenceFixture(
  status: LoopWorkEvidence['verification']['status'],
  overrides: Partial<LoopWorkEvidence> = {},
): LoopWorkEvidence {
  return {
    outcome: 'completed',
    startedAt: '2026-12-27T10:00:00.000Z',
    finishedAt: '2026-12-27T10:30:00.000Z',
    durationMs: 1_800_000,
    attempts: 1,
    delivery: 'worker',
    target: { kind: 'revision', value: 'a'.repeat(40) },
    verification:
      status === 'unknown'
        ? { status, reason: '秘密情報らしき理由 ghp_0123456789abcdefSECRET' }
        : { status, method: 'npm test', result: 'token ghp_0123456789abcdefSECRET' },
    reportRef: null,
    modelUsage: null,
    ...overrides,
  }
}

function stateWith(requests: LoopInjectRequest[]): LoopState {
  const state = defaultState()
  state.injectRequests = requests
  return state
}

test('検証の status から work イベントを作り、新しい順に並べる', () => {
  const events = collectKnowledgeEvents(
    stateWith([
      requestFixture('req-old', {
        workEvidence: evidenceFixture('passed', {
          finishedAt: '2026-12-27T10:30:00.000Z',
          modelUsage: {
            models: ['faux/model'],
            inputTokens: 100,
            outputTokens: 50,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: 150,
          },
        }),
      }),
      requestFixture('req-new', {
        workEvidence: evidenceFixture('failed', {
          finishedAt: '2026-12-28T10:30:00.000Z',
        }),
      }),
    ]),
  )

  assert.deepEqual(
    events.map((event) => {
      return [event.key, event.kind, event.verificationStatus, event.totalTokens]
    }),
    [
      ['req-new:work', 'work_failed', 'failed', null],
      ['req-old:work', 'work_verified', 'passed', 150],
    ],
  )
})

test('自由文は一切写さない（lastError・verification の method/result・target の値）', () => {
  const events = collectKnowledgeEvents(
    stateWith([
      requestFixture('req-secret', {
        status: 'failed',
        lastError: 'API key ghp_0123456789abcdefSECRET',
        workEvidence: evidenceFixture('unknown'),
      }),
    ]),
  )
  const serialized = JSON.stringify(events)

  assert.equal(events.length, 1)
  assert.equal(serialized.includes('ghp_0123456789abcdefSECRET'), false)
  assert.equal(serialized.includes('a'.repeat(40)), false)
  assert.equal(events[0]?.verificationStatus, 'unknown')
  assert.equal(events[0]?.targetKind, 'revision')
})

test('evidence が無い failed は request_failed、stall は stalled として区別する', () => {
  const events = collectKnowledgeEvents(
    stateWith([
      requestFixture('req-failed', { status: 'failed', updatedAt: '2026-12-28T09:00:00.000Z' }),
      requestFixture('req-stalled', {
        stall: {
          kind: 'provider_retry',
          operation: 'model 呼び出し',
          detectedAt: '2026-12-28T08:00:00.000Z',
          elapsedMs: 60_000,
        },
      }),
      // evidence のある failed は work イベント 1 件に集約し、request_failed にしない
      requestFixture('req-evidence-failed', {
        status: 'failed',
        workEvidence: evidenceFixture('failed', {
          finishedAt: '2026-12-28T07:00:00.000Z',
        }),
      }),
    ]),
  )

  assert.deepEqual(
    events.map((event) => {
      return [event.key, event.kind]
    }),
    [
      ['req-failed:request', 'request_failed'],
      ['req-stalled:stall', 'stalled'],
      ['req-evidence-failed:work', 'work_failed'],
    ],
  )
})

test('根拠の無い依頼はイベントにしない（成功とも失敗とも数えない）', () => {
  assert.deepEqual(collectKnowledgeEvents(stateWith([requestFixture('req-plain')])), [])
})

test('上限を超えたら新しい順に最大件数だけ残す', () => {
  const requests = Array.from({ length: KNOWLEDGE_EVENTS_MAX + 5 }, (_, index) => {
    const finishedAt = new Date(Date.UTC(2026, 11, 1, 10, 30) + index * 60_000).toISOString()
    return requestFixture(`req-${index}`, {
      workEvidence: evidenceFixture('passed', { finishedAt }),
    })
  })

  const events = collectKnowledgeEvents(stateWith(requests))

  assert.equal(events.length, KNOWLEDGE_EVENTS_MAX)
  assert.equal(events[0]?.requestKey, `req-${KNOWLEDGE_EVENTS_MAX + 4}`)
  assert.equal(events.at(-1)?.requestKey, 'req-5')
})

test('state は変更しない', () => {
  const state = stateWith([requestFixture('req-a', { workEvidence: evidenceFixture('passed') })])
  const before = JSON.stringify(state)
  collectKnowledgeEvents(state)
  assert.equal(JSON.stringify(state), before)
})
