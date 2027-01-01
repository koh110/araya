import type { SessionSummary } from '../../shared/core/types.ts'

export const SESSION_LIST_LIMIT = 100

// 一覧は全件ではなく先頭の上限件数までにする。ただし実行中・待機中の
// セッションは作業の行き先になるので、件数にかかわらず必ず残す
export function pageSessions(sessions: readonly SessionSummary[], limit = SESSION_LIST_LIMIT) {
  return {
    sessions: [
      ...sessions.filter((session) => {
        return session.state === 'running' || session.state === 'waiting'
      }),
      ...sessions.filter((session) => {
        return session.state !== 'running' && session.state !== 'waiting'
      }),
    ].slice(0, limit),
    total: sessions.length,
  }
}
