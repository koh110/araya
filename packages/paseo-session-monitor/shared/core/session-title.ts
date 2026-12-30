import type { SessionLoopWork, SessionSummary } from './types.ts'

const LOOP_WORK_LABEL = {
  patrol: 'goal 巡査',
  answer: '回答を受けた作業',
  proposal: '提案の作業',
} satisfies Record<SessionLoopWork['kind'], string>

// Loop の作業 session の名前（loop-<16 桁>）は依頼 ID の hash で、何の作業か読み取れない。依頼の種類と対象の goal で示す
export function sessionTitle(session: SessionSummary) {
  if (session.role === 'main') {
    return 'Main'
  }
  if (session.loopWork !== null) {
    const label = LOOP_WORK_LABEL[session.loopWork.kind]
    return session.loopWork.goalKeys.length > 0
      ? `${label} (${session.loopWork.goalKeys.join(', ')})`
      : label
  }
  return session.name ?? `child #${session.conversationId}`
}

// 依頼 ID → その作業 session の conversation。同じ依頼は同じ session に繋ぎ直すので 1 対 1 になる
export function workConversationsByRequest(sessions: readonly SessionSummary[]) {
  return new Map(
    sessions.flatMap((session) => {
      return session.loopWork === null
        ? []
        : [[session.loopWork.requestId, session.conversationId] as const]
    }),
  )
}
