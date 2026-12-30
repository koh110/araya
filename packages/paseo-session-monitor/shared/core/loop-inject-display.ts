import type { LoopInjectSummary } from './types.ts'
import { typed } from './typed.ts'

export function injectAuthorizerLabel(authorizedBy: string | null) {
  if (authorizedBy === 'human') {
    return '人間'
  }
  if (authorizedBy === 'mode_active') {
    return 'mode=active'
  }
  return typed<string>('承認元不明')
}

// ISO 8601 の UTC を、CLI（loop-commands.ts の toJst）と同じ「yyyy/MM/dd HH:mm:ss」の日本時間にする。
// 端末の timezone や Intl の対応に左右されないよう、固定の時差で計算する。読めない値は原文を返す。
function toJst(isoString: string) {
  const ms = Date.parse(isoString)
  if (Number.isNaN(ms)) {
    return isoString
  }
  return new Date(ms + 9 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 19)
    .replace(/-/g, '/')
    .replace('T', ' ')
}

export function injectWorkerSessionLabel(request: LoopInjectSummary) {
  // CLI（loop-commands.ts）の判定と同一: startedAt があり workOutcome が未記録のものだけ running。
  if (request.workOutcome !== null) {
    return `作業 session: 終了（${request.workOutcome}）`
  }
  if (request.startedAt !== null) {
    return `作業 session: 実行中（開始 ${toJst(request.startedAt)}）`
  }
  return '作業 session: 記録なし'
}

export function injectDeliveryLabel(request: LoopInjectSummary) {
  const authorizer = injectAuthorizerLabel(request.authorizedBy)
  const attempts = request.attempts === null ? '不明' : `${request.attempts}回`
  switch (request.status) {
    case 'pending':
      return `main 会話へ未配送 · ${authorizer}が承認済み · 試行 ${attempts}`
    case 'failed':
      return `main 会話への配送失敗 · ${authorizer}が承認済み · 試行 ${attempts}`
    case 'injected':
      return `main 会話へ配送済み ${request.injectedAt ?? '時刻不明'}`
    default:
      return `Inject 状態不明（${request.status || '不明'}） · ${authorizer}が承認済み · 試行 ${attempts}`
  }
}
