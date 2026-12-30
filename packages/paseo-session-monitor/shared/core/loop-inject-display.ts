import type { LoopInjectSummary, LoopWorkSessionSummary } from './types.ts'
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

// 終了した作業 session の根拠を 1 行で表す。verification が passed であっても outcome を置き換えない。
export function workSessionEvidenceLabel(session: LoopWorkSessionSummary) {
  return [
    `作業 session: ${session.outcome || '結果不明'}`,
    `検証 ${session.verificationStatus}${session.verificationMethod ? `（${session.verificationMethod}）` : ''}`,
    session.targetKind === 'unknown' ? '対象不明' : `対象 ${session.targetKind}`,
    session.durationMs === null
      ? '所要時間不明'
      : `所要 ${Math.round(session.durationMs / 1000)}秒`,
    session.finishedAt === null ? '終了時刻不明' : `終了 ${toJst(session.finishedAt)}`,
  ].join(' · ')
}

// 終了した作業 session の見出し。巡査の判断名は noop で、作業しなかったと読めるため対象の goal を出す
export function workSessionTitle(session: LoopWorkSessionSummary) {
  if (session.patrolGoalKey !== null) {
    return `goal 巡査 (${session.patrolGoalKey})`
  }
  const work = session.decision || session.key
  return session.goalKeys.length > 0 ? `goal: ${session.goalKeys.join(', ')} · ${work}` : work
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
