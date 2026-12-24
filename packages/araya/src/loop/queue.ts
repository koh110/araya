// loop の作業 queue。state の injectRequests のうち pending が待ち行列で、取り出し順と並行数はここで決める
import { MAX_INJECT_ATTEMPTS, type LoopInjectRequest } from './model.ts'

// 大きいほど先。人が承認した提案 > 自動承認の提案 > 定期巡査
function queuePriorityOf(request: LoopInjectRequest) {
  if (request.proposalKey === '') {
    return 0
  }

  return request.authorizedBy === 'human' ? 2 : 1
}

// 次に始める 1 件。running は実行中の request key。同じ goal の作業は重ねない
export function nextQueued(
  requests: readonly LoopInjectRequest[],
  running: ReadonlySet<string>,
  limit: number,
) {
  if (running.size >= limit) {
    return null
  }

  const busyGoals = new Set(
    requests.flatMap((entry) => {
      return running.has(entry.key) ? entry.goalKeys : []
    }),
  )

  return (
    requests
      .filter((entry) => {
        return (
          entry.status === 'pending' &&
          !running.has(entry.key) &&
          // startedAt がある request は再起動で中断した実行中のもの。試行上限でも繋ぎ直す
          (entry.attempts < MAX_INJECT_ATTEMPTS || Boolean(entry.startedAt)) &&
          !entry.goalKeys.some((goalKey) => {
            return busyGoals.has(goalKey)
          })
        )
      })
      .toSorted((left, right) => {
        return (
          Number(Boolean(right.startedAt)) - Number(Boolean(left.startedAt)) ||
          queuePriorityOf(right) - queuePriorityOf(left) ||
          left.createdAt.localeCompare(right.createdAt)
        )
      })[0] ?? null
  )
}
