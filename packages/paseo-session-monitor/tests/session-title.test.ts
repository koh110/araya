import { expect, test } from 'vite-plus/test'
import type { SessionSummary } from '../shared/core/types.ts'
import { sessionTitle, workConversationsByRequest } from '../shared/core/session-title.ts'

function makeSession(overrides: Partial<SessionSummary> = {}) {
  return {
    conversationId: 12,
    role: 'child',
    name: 'loop-0123456789abcdef',
    parentConversationId: 1,
    state: 'running',
    lastActivityAt: null,
    activeTaskCount: 1,
    waitingTaskCount: 0,
    terminalTaskCount: 0,
    loopWork: null,
    ...overrides,
  } satisfies SessionSummary
}

test('Loop の作業 session は、依頼の種類と対象の goal で示す', () => {
  expect(
    sessionTitle(
      makeSession({
        loopWork: { requestId: 'loop-patrol:goal-1:1', kind: 'patrol', goalKeys: ['goal-1'] },
      }),
    ),
  ).toBe('goal 巡査 (goal-1)')
  expect(
    sessionTitle(
      makeSession({
        loopWork: {
          requestId: 'loop-answer:answer-1',
          kind: 'answer',
          goalKeys: ['goal-1', 'goal-2'],
        },
      }),
    ),
  ).toBe('回答を受けた作業 (goal-1, goal-2)')
  expect(
    sessionTitle(
      makeSession({
        loopWork: { requestId: 'loop-inject:abc:1', kind: 'proposal', goalKeys: ['goal-2'] },
      }),
    ),
  ).toBe('提案の作業 (goal-2)')
})

test('対象の goal が記録に無い Loop の作業は、依頼の種類だけを示す', () => {
  expect(
    sessionTitle(
      makeSession({
        loopWork: { requestId: 'loop-answer:answer-1', kind: 'answer', goalKeys: [] },
      }),
    ),
  ).toBe('回答を受けた作業')
})

test('Loop の作業でない session は、これまでどおり名前か番号で示す', () => {
  expect(sessionTitle(makeSession({ role: 'main', name: null }))).toBe('Main')
  expect(sessionTitle(makeSession({ name: 'research' }))).toBe('research')
  expect(sessionTitle(makeSession({ name: null }))).toBe('child #12')
})

test('依頼 ID から、その作業 session の conversation を引ける', () => {
  expect([
    ...workConversationsByRequest([
      makeSession({ conversationId: 1, role: 'main', name: null }),
      makeSession({
        conversationId: 12,
        loopWork: { requestId: 'loop-patrol:goal-1:1', kind: 'patrol', goalKeys: ['goal-1'] },
      }),
      makeSession({ conversationId: 13, name: 'research' }),
    ]),
  ]).toEqual([['loop-patrol:goal-1:1', 12]])
})
