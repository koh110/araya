import type { SessionSummary } from '../../shared/core/types.ts'

export const SESSION_LIST_LIMIT = 100

// 一覧は全件ではなく先頭の上限件数までにする。ただし実行中・待機中の
// セッションは作業の行き先になるので、件数にかかわらず必ず残す
export function pageSessions(
  sessions: readonly SessionSummary[],
  limit = SESSION_LIST_LIMIT,
): { sessions: SessionSummary[]; total: number } {
  const urgent = sessions.filter((session) => {
    return session.state === 'running' || session.state === 'waiting'
  })
  const rest = sessions.filter((session) => {
    return session.state !== 'running' && session.state !== 'waiting'
  })
  return { sessions: [...urgent, ...rest].slice(0, limit), total: sessions.length }
}
