import type { DecisionInboxSnapshot } from '../shared/monitor.ts'

type DecisionInboxItem = DecisionInboxSnapshot['items'][number]

function isExpired(item: DecisionInboxItem, nowMs: number): boolean {
  // agent-decision は、明示的な期限切れ結果がある場合にのみ stale になる。
  if (item.status === 'stale' && item.source === 'agent-decision') return true
  if (item.dueAt === null) return false
  const dueAt = Date.parse(item.dueAt)
  return Number.isFinite(dueAt) && dueAt <= nowMs
}

export function decisionInboxItemStatusLabel(item: DecisionInboxItem, nowMs: number): string {
  if (isExpired(item, nowMs)) return '期限超過・未解決'
  return item.status === 'stale' ? '回答できない・未解決' : '判断待ち'
}

export function decisionInboxItemArchiveActionLabel(
  item: DecisionInboxItem,
  nowMs: number,
): string {
  const subject = isExpired(item, nowMs) ? '期限超過の判断待ち' : '回答できない判断待ち'
  return `${subject}「${item.title}」をアーカイブへ移動`
}
