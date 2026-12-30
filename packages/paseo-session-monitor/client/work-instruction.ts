import type { SessionSummary } from '../shared/core/types.ts'
import type { SessionSteerStatus } from '../shared/monitor.ts'

const WORK_INSTRUCTION_MESSAGE = {
  accepted: '指示を受け付けました。作業の区切りで読み込まれます。',
  duplicate: '同じ内容の指示は受付済みのため、もう一度は送っていません。',
  finished: 'この作業は動いていないため、指示を送れません。',
  stopping: 'この作業は停止を要求済みのため、指示を送れません。',
  not_found: 'この作業を確認できないため、指示を送れません。',
} as const satisfies Record<SessionSteerStatus, string>

export function acceptsWorkInstruction(state: SessionSummary['state']) {
  return state === 'running' || state === 'waiting'
}

export function workInstructionMessage(status: SessionSteerStatus) {
  return WORK_INSTRUCTION_MESSAGE[status]
}
