import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'
import { loadLoopWorkRecords } from './work-records.ts'

type TaskPage = Awaited<ReturnType<Parameters<typeof loadLoopWorkRecords>[0]>>

// 記録は DB の JSON から読むので、fixture も JSON を通して作る
function toTaskPage(page: TaskPage) {
  return page
}

function taskPage(tasks: readonly Record<string, unknown>[], next?: { id: number }) {
  return toTaskPage(JSON.parse(JSON.stringify({ items: tasks, next })))
}

function finishedTask(input: Record<string, unknown>, startedAt: number, result = {}) {
  return {
    input,
    startedAt,
    endedAt: startedAt + 10,
    state: { status: 'terminal', outcome: { status: 'completed', result } },
  }
}

test('work records: Loop の作業だけを読み、goal を記録していない定期巡査は requestId から補う', async () => {
  assert.deepEqual(
    await loadLoopWorkRecords(async () => {
      return taskPage([
        finishedTask({ requestId: 'loop-patrol:goal-a:7' }, 500, {
          workEvidence: { verification: { status: 'passed', method: 'test', result: 'ok' } },
          modelUsage: { totalTokens: 42 },
          changedUrls: ['https://github.com/koh110/araya/pull/1'],
        }),
        finishedTask({ requestId: 'loop-inject:key:1', goalKeys: ['goal-a', 'goal-b'] }, 400, {
          modelUsage: null,
        }),
        // goal を記録する前の、提案から始めた作業
        finishedTask({ requestId: 'loop-inject:key:2' }, 300),
        finishedTask({ requestId: 'loop-inject:key:3' }, 250, {
          strategy: {
            strategyId: 'parallel',
            reason: '並列で速い',
            planRevision: 'p1',
            parallelCount: 2,
            planChanges: 0,
            discarded: false,
          },
        }),
        // main agent が作った child session の報告は Loop の作業ではない
        finishedTask({ message: 'child' }, 200),
        { input: { requestId: 'loop-patrol:goal-b:1' }, state: { status: 'pending' } },
      ])
    }, 100),
    [
      {
        requestId: 'loop-patrol:goal-a:7',
        goalKeys: ['goal-a'],
        startedAtMs: 500,
        endedAtMs: 510,
        verification: 'passed',
        totalTokens: 42,
        changedUrls: ['https://github.com/koh110/araya/pull/1'],
        strategy: null,
      },
      {
        requestId: 'loop-inject:key:1',
        goalKeys: ['goal-a', 'goal-b'],
        startedAtMs: 400,
        endedAtMs: 410,
        verification: 'unknown',
        totalTokens: null,
        changedUrls: null,
        strategy: null,
      },
      {
        requestId: 'loop-inject:key:2',
        goalKeys: [],
        startedAtMs: 300,
        endedAtMs: 310,
        verification: 'unknown',
        totalTokens: null,
        changedUrls: null,
        strategy: null,
      },
      {
        requestId: 'loop-inject:key:3',
        goalKeys: [],
        startedAtMs: 250,
        endedAtMs: 260,
        verification: 'unknown',
        totalTokens: null,
        changedUrls: null,
        strategy: {
          strategyId: 'parallel',
          strategyRevision: null,
          reason: '並列で速い',
          model: null,
          provider: null,
          planRevision: 'p1',
          evidenceUrls: null,
          dependencyCount: null,
          parallelCount: 2,
          planChanges: 0,
          discarded: false,
        },
      },
    ],
  )
})

test('work records: 実行中の作業は終了時刻を持たず、中止した作業の結果は不明にする', async () => {
  assert.deepEqual(
    (
      await loadLoopWorkRecords(async () => {
        return taskPage([
          {
            input: { requestId: 'loop-patrol:goal-a:2' },
            startedAt: 500,
            state: { status: 'running' },
          },
          {
            input: { requestId: 'loop-patrol:goal-a:1' },
            startedAt: 400,
            endedAt: 450,
            state: { status: 'terminal', outcome: { status: 'aborted', reason: 'user_abort' } },
          },
        ])
      }, 100)
    ).map(({ endedAtMs, verification, totalTokens, changedUrls }) => {
      return { endedAtMs, verification, totalTokens, changedUrls }
    }),
    [
      { endedAtMs: null, verification: 'unknown', totalTokens: null, changedUrls: null },
      { endedAtMs: 450, verification: 'unknown', totalTokens: null, changedUrls: null },
    ],
  )
})

test('work records: 期間内の作業がある間だけ、続きの page を読む', async () => {
  const pages = [
    taskPage([finishedTask({ requestId: 'loop-patrol:goal-a:3' }, 300)], { id: 3 }),
    // 待っていた作業は、先に作られても後から始まることがある
    taskPage(
      [
        finishedTask({ requestId: 'loop-patrol:goal-a:2' }, 90),
        finishedTask({ requestId: 'loop-patrol:goal-b:1' }, 200),
      ],
      { id: 1 },
    ),
    taskPage([finishedTask({ requestId: 'loop-patrol:goal-a:0' }, 50)], { id: 0 }),
  ]
  const cursors: unknown[] = []
  assert.deepEqual(
    (
      await loadLoopWorkRecords(async (cursor) => {
        cursors.push(cursor)

        return pages[cursors.length - 1] ?? assert.fail('期間外の page まで読んだ')
      }, 100)
    ).map((record) => {
      return record.requestId
    }),
    ['loop-patrol:goal-a:3', 'loop-patrol:goal-b:1'],
  )
  assert.deepEqual(cursors, [undefined, { id: 3 }, { id: 1 }])
})
