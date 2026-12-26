// #229 の停滞検知（1 段階目）: 永続記録された inject request だけから、
// 作業が「実行中・停滞・判断待ち・blocked・失敗・配送待ち・不明」のどれかを分類する。
// heartbeat や tool 単位の最終活動時刻は記録していないため、推測で「応答なし」を
// 断定しない。ここでは回復・再送・強制停止は行わず、分類だけを返す。
// 閾値は discord/chat.ts の CHAT_STALL_WARN_MS と同じ 5 分。実行中の長時間 tool と
// 停滞を区別できない以上、閾値超過は「stalled（要確認）」とだけ示す。

export const LOOP_STALL_THRESHOLD_MS = 5 * 60_000

export type LoopStallClassification =
  | { kind: 'active'; elapsedMs: number }
  | { kind: 'stalled'; elapsedMs: number }
  | { kind: 'awaiting_decision' }
  | { kind: 'blocked'; reason: string }
  | { kind: 'failed'; reason: string }
  | { kind: 'waiting' }
  | { kind: 'unknown'; reason: string }

export type LoopStallInput = {
  status: string
  startedAt?: string | null
  lastError?: string | null
  thresholdMs?: number
}

export function classifyLoopStall(
  input: LoopStallInput,
  nowMs: number,
): LoopStallClassification {
  if (input.status === 'awaiting_verification') {
    return { kind: 'awaiting_decision' }
  }
  if (input.status === 'blocked') {
    return { kind: 'blocked', reason: input.lastError ?? 'blocked（理由記録なし）' }
  }
  if (input.status === 'failed') {
    return { kind: 'failed', reason: input.lastError ?? '失敗（理由記録なし）' }
  }
  if (input.status === 'pending') {
    return { kind: 'waiting' }
  }
  if (input.startedAt === undefined || input.startedAt === null) {
    // 配送済み・保留中なのに開始時刻が無いものは、実行中か応答待ちか区別できない
    return { kind: 'unknown', reason: '開始時刻の記録なし' }
  }
  const startedMs = Date.parse(input.startedAt)
  if (Number.isNaN(startedMs) || startedMs > nowMs) {
    return { kind: 'unknown', reason: '開始時刻の記録が不正' }
  }
  const elapsedMs = nowMs - startedMs
  if (elapsedMs >= (input.thresholdMs ?? LOOP_STALL_THRESHOLD_MS)) {
    return { kind: 'stalled', elapsedMs }
  }
  return { kind: 'active', elapsedMs }
}
