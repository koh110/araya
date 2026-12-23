/**
 * セッション状態の分類ロジック。UI にも DB にも依存しない pure module。
 *
 * 判定根拠:
 * - Araya agent DB (`agent.sqlite`) の `tasks.status` (pending/running/waiting/
 *   sleeping/completing/terminal) を進行中判定の根拠にする。
 * - entry (pi.*) への書き込み時刻 (`record.model[0].timestamp`, epoch ms) を
 *   最終活動時刻として使い、task が無い状況で running/idle/finished を区別する。
 */

export type SessionState = 'running' | 'waiting' | 'idle' | 'finished'

export type StateThresholds = {
  /** この時間内に活動があれば task が無くても running とみなす。 */
  readonly activeWindowMs: number
  /** 全 task が terminal で、この時間を超えて無活動なら finished とみなす。 */
  readonly idleWindowMs: number
}

export const DEFAULT_THRESHOLDS: StateThresholds = {
  activeWindowMs: 120_000,
  idleWindowMs: 600_000,
}

const RUNNING_STATUSES: readonly string[] = ['pending', 'running', 'completing']
const WAITING_STATUSES: readonly string[] = ['waiting', 'sleeping']

export type ClassifyInput = {
  readonly taskStatuses: readonly string[]
  readonly lastActivityAt: number | null
  readonly now: number
  readonly thresholds?: StateThresholds
}

export function classifySessionState(input: ClassifyInput): SessionState {
  const thresholds = input.thresholds ?? DEFAULT_THRESHOLDS
  const { taskStatuses } = input
  if (
    taskStatuses.some((status) => {
      return RUNNING_STATUSES.includes(status)
    })
  ) {
    return 'running'
  }
  if (
    taskStatuses.some((status) => {
      return WAITING_STATUSES.includes(status)
    })
  ) {
    return 'waiting'
  }
  const recent =
    input.lastActivityAt !== null && input.now - input.lastActivityAt < thresholds.activeWindowMs
  if (taskStatuses.length === 0) {
    // task が無い場合: 直前の活動があれば一区切り直後として running を維持。
    return recent ? 'running' : 'idle'
  }
  // task はあるがすべて terminal。活動が recent ならちょうど終わった。
  if (recent) {
    return 'idle'
  }
  const staleEnough =
    input.lastActivityAt === null || input.now - input.lastActivityAt >= thresholds.idleWindowMs
  return staleEnough ? 'finished' : 'idle'
}
