import type { ProgressActivity } from './progress.ts'

// 作業 session が止まって見える理由。回復の手段が違うので区別する
type WorkerStallKind = 'long_tool' | 'provider_retry' | 'model_silent' | 'no_activity'

export type WorkerStall = {
  kind: WorkerStallKind
  operation: ProgressActivity['operation']
  detail: string | null
  elapsedMs: number
}

// 同じ状態がこの時間続いたら停滞とみなす。build やテストは長いので tool は長めにする
export const STALL_THRESHOLDS_MS = {
  tool: 30 * 60_000,
  model: 15 * 60_000,
  idle: 10 * 60_000,
}

// 一時的な失敗は自動の再試行で回復するので、繰り返した場合だけ知らせる
const PROVIDER_RETRY_ATTEMPT = 3

export function detectWorkerStall(
  activity: ProgressActivity,
  nowMs: number,
  thresholds: typeof STALL_THRESHOLDS_MS = STALL_THRESHOLDS_MS,
): WorkerStall | null {
  if (activity.phaseStartedAtMs === null) {
    return null
  }

  const elapsedMs = nowMs - activity.phaseStartedAtMs
  const stall = (kind: WorkerStallKind) => {
    return { kind, operation: activity.operation, detail: activity.detail ?? null, elapsedMs }
  }

  if (activity.operation === 'generation') {
    if ((activity.attempt ?? 1) >= PROVIDER_RETRY_ATTEMPT) {
      return stall('provider_retry')
    }

    return elapsedMs >= thresholds.model ? stall('model_silent') : null
  }

  if (['waiting', 'preparing', 'compaction'].includes(activity.operation)) {
    return elapsedMs >= thresholds.idle ? stall('no_activity') : null
  }

  return elapsedMs >= thresholds.tool ? stall('long_tool') : null
}
