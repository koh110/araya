import type { DecisionInboxSnapshot } from '../shared/monitor.ts'

type DecisionInboxItem = DecisionInboxSnapshot['items'][number]

const VERIFICATION_STATUS_LABELS = {
  verified: '確認済み',
  unavailable: '確認できません',
  unsupported: '未対応',
  review_required: '要確認',
} as const satisfies Record<NonNullable<DecisionInboxItem['verificationStatus']>, string>

const FAILURE_CODE_LABELS = {
  timeout: 'タイムアウト',
  transport_error: '通信エラー',
  authentication_or_permission: '認証または権限エラー',
  target_missing_or_inaccessible: '参照先が見つからないかアクセス不可',
  command_failed: '確認コマンド失敗',
  invalid_response: '応答が不正',
  unsupported_reference: '未対応の参照先',
} as const satisfies Record<NonNullable<DecisionInboxItem['failureCode']>, string>

const EXECUTION_STATUS_LABELS = {
  pending: '実行待ち',
  awaiting_verification: '参照先の確認待ち',
  blocked: '実行停止・判断の再確認が必要',
  injected: '実行済み',
  failed: '実行失敗',
} as const satisfies Record<NonNullable<DecisionInboxItem['executionStatus']>, string>

function isExpired(item: DecisionInboxItem, nowMs: number): boolean {
  if (item.dueAt === null) return false
  const dueAt = Date.parse(item.dueAt)
  return Number.isFinite(dueAt) && dueAt <= nowMs
}

export function decisionInboxItemStatusLabel(item: DecisionInboxItem, nowMs: number): string {
  if (isExpired(item, nowMs)) return '期限超過・未解決'
  if (item.status === 'stale' && item.verificationStatus === 'review_required')
    return '期限内・要確認'
  if (item.executionStatus === 'awaiting_verification') return '回答記録済み・参照先確認待ち'
  if (
    item.status === 'pending' &&
    (item.verificationStatus === 'unavailable' || item.verificationStatus === 'unsupported')
  ) {
    return '判断待ち・参照先未確認'
  }
  return item.status === 'stale' ? '回答できない・未解決' : '判断待ち'
}

export function decisionInboxItemVerificationDetails(item: DecisionInboxItem): string[] {
  const details: string[] = []
  if (item.verificationStatus != null) {
    details.push(`参照確認: ${VERIFICATION_STATUS_LABELS[item.verificationStatus]}`)
  }
  if (item.lastAttemptAt != null) details.push(`最終試行: ${item.lastAttemptAt}`)
  if (item.lastVerifiedAt != null) details.push(`最終確認成功: ${item.lastVerifiedAt}`)
  if (item.failureCode != null) details.push(`確認理由: ${FAILURE_CODE_LABELS[item.failureCode]}`)
  if (item.executionStatus != null)
    details.push(`実行状態: ${EXECUTION_STATUS_LABELS[item.executionStatus]}`)
  return details
}

export function decisionInboxItemCanArchive(item: DecisionInboxItem, nowMs: number): boolean {
  if (item.status !== 'stale' || item.source === 'goal-review') return false
  return isExpired(item, nowMs) || item.verificationStatus !== 'review_required'
}

export function decisionInboxItemArchiveActionLabel(
  item: DecisionInboxItem,
  nowMs: number,
): string {
  const subject = isExpired(item, nowMs)
    ? '期限超過の判断待ち'
    : item.verificationStatus === 'review_required'
      ? '要確認の判断待ち'
      : '回答できない判断待ち'
  return `${subject}「${item.title}」をアーカイブへ移動`
}
