// 作業 session の記録（agent.sqlite の report task）を、Loop の作業の集計用に読む（Issue #10）
import type { Tx } from '@earendil-works/pi-durable'
import { isLoopWorkVerificationShape, LOOP_GOAL_KEY_PATTERN } from '../loop/model.ts'
import { strategyRecordOf, type LoopWorkRecord } from '../loop/work-outcomes.ts'

export const REPORTER_TASK_KIND = 'araya-task-report'

type TaskPage = Awaited<ReturnType<Tx['scanTasks']>>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringsOf(value: unknown) {
  return Array.isArray(value)
    ? value.filter((entry) => {
        return typeof entry === 'string'
      })
    : null
}

// goalKeys を記録していない古い作業のうち、定期巡査は requestId（loop-patrol:<goal key>:<n>）が goal を示す
function patrolGoalKeysOf(requestId: string) {
  const [prefix, goalKey] = requestId.split(':')

  return prefix === 'loop-patrol' && goalKey !== undefined && LOOP_GOAL_KEY_PATTERN.test(goalKey)
    ? [goalKey]
    : []
}

function loopWorkRecordOf(task: TaskPage['items'][number]) {
  const input = task.input

  // 同じ種類の task は main agent が作る child session の報告にも使う。Loop の作業だけを選ぶ
  if (
    task.startedAt === undefined ||
    !isRecord(input) ||
    typeof input.requestId !== 'string' ||
    !input.requestId.startsWith('loop-')
  ) {
    return null
  }

  // 中止・失敗した作業には result が無いので、検証結果と使用量は不明のままにする
  const outcome = task.state.status === 'terminal' ? task.state.outcome : undefined
  const result = isRecord(outcome?.result) ? outcome.result : {}
  const verification = isRecord(result.workEvidence) ? result.workEvidence.verification : undefined
  const totalTokens = isRecord(result.modelUsage) ? result.modelUsage.totalTokens : undefined

  return {
    requestId: input.requestId,
    goalKeys: stringsOf(input.goalKeys) ?? patrolGoalKeysOf(input.requestId),
    startedAtMs: task.startedAt,
    endedAtMs: task.endedAt ?? null,
    verification: isLoopWorkVerificationShape(verification) ? verification.status : 'unknown',
    totalTokens: typeof totalTokens === 'number' ? totalTokens : null,
    changedUrls: stringsOf(result.changedUrls),
    strategy: strategyRecordOf(result.strategy),
  }
}

// sinceMs 以降に始まった Loop の作業を新しい順に読む。scan は report task を新しい順に 1 page ずつ返す
export async function loadLoopWorkRecords(
  scan: (cursor: TaskPage['next']) => Promise<TaskPage>,
  sinceMs: number,
) {
  const records: LoopWorkRecord[] = []
  let cursor: TaskPage['next']

  do {
    const page = await scan(cursor)
    const recent = page.items.filter((task) => {
      return task.startedAt === undefined || task.startedAt >= sinceMs
    })

    records.push(
      ...recent.flatMap((task) => {
        const record = loopWorkRecordOf(task)

        return record === null ? [] : [record]
      }),
    )
    // 作成順の一覧なので、期間内の task が 1 件も無い page より古い記録は読まない
    cursor = recent.length === 0 ? undefined : page.next
  } while (cursor !== undefined)

  return records
}
