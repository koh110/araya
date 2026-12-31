import type { LoopGoalSwitchStatus } from '../shared/monitor.ts'

const GOAL_SWITCH = {
  active: {
    action: 'pause',
    label: '一時停止',
    hint: '新しい巡査と提案の対象から外します。受付済みの依頼と実行中の作業は取り消しません。',
  },
  paused: {
    action: 'resume',
    label: '再開',
    hint: '巡査と提案の対象に戻します。レビュー期限を過ぎていたら延長します。',
  },
} as const

const GOAL_SWITCH_RESULT = {
  paused: '一時停止しました。受付済みの依頼と実行中の作業は取り消していません。',
  active: '再開しました。',
} as const satisfies Record<LoopGoalSwitchStatus, string>

// 退役した Goal と、知らない状態の Goal には切り替えを出さない
export function goalSwitchOf(status: string) {
  return status === 'active' || status === 'paused' ? GOAL_SWITCH[status] : null
}

export function goalSwitchResultMessage(key: string, status: LoopGoalSwitchStatus) {
  return `Goal ${key} を${GOAL_SWITCH_RESULT[status]}`
}
