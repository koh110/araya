import type { DecisionInboxSnapshot } from '../shared/monitor.ts'

type DecisionInboxItem = DecisionInboxSnapshot['items'][number]
type DecisionInboxQuestion = NonNullable<DecisionInboxItem['questions']>[number]
export type DecisionInboxAnswer = NonNullable<DecisionInboxQuestion['answer']>
type DecisionInboxAnswerDelivery = DecisionInboxAnswer['delivery']

// 配送の進み具合を表す色調。画面側で theme の色に対応づける
export type DecisionAnswerDeliveryTone = 'success' | 'danger' | 'warning' | 'neutral' | 'muted'

// 配送待ち以外の終端・置き換え。配送待ち（pending）は試行回数と直前の失敗で文言が変わるので別に扱う
const ANSWER_DELIVERY_LABELS = {
  delivered: 'main会話へ配送済み',
  failed: 'main会話への配送に失敗しました',
  superseded: '訂正により置き換え済み',
} as const satisfies Record<Exclude<DecisionInboxAnswerDelivery['status'], 'pending'>, string>

const ANSWER_DELIVERY_TONES = {
  delivered: 'success',
  failed: 'danger',
  superseded: 'muted',
} as const satisfies Record<
  Exclude<DecisionInboxAnswerDelivery['status'], 'pending'>,
  DecisionAnswerDeliveryTone
>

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
  pending: '実行待ち（結果が出るまで回答できません）',
  awaiting_verification: '参照先の確認待ち（実行結果が出るまで回答できません）',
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
  if (item.executionStatus === 'pending') return '実行待ち'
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

const ARCHIVE_GUIDANCE = '「保管」でアーカイブへ移動できます。'

// 回答欄を出さない判断待ちに、回答できない理由と代わりの操作を示す。回答できる質問があれば null。
// 回答できるかは Araya が questions の有無で決めるので、ここでは理由の説明だけを判定する
export function decisionInboxItemAnswerUnavailableGuidance(
  item: DecisionInboxItem,
  nowMs: number,
): string | null {
  if ((item.questions ?? []).length > 0) return null
  // アーカイブへ移せない項目には、保管の案内を出さない
  const archive = decisionInboxItemCanArchive(item, nowMs) ? ARCHIVE_GUIDANCE : ''
  switch (item.source) {
    case 'goal-review':
      return `goal の見直しにはここから回答できません。Loop goal の「編集」でレビュー期限や内容を更新するか、/loop goal pause・resume・retire key:${item.sourceKey} で状態を変えてください。`
    case 'agent-decision':
      return item.status === 'stale'
        ? `回答期限が過ぎた agent の判断依頼には回答できません。${archive}`
        : 'agent の判断依頼にはここから回答できません。確認センターで回答してください。'
    case 'loop-proposal':
      return loopProposalAnswerUnavailableGuidance(item, nowMs, archive)
  }
}

function loopProposalAnswerUnavailableGuidance(
  item: DecisionInboxItem,
  nowMs: number,
  archive: string,
): string {
  if (item.executionStatus === 'pending' || item.executionStatus === 'awaiting_verification') {
    return 'main会話へ渡した実行の結果が出るまで回答できません。結果は main会話で確認してください。'
  }
  if (isExpired(item, nowMs)) return `期限が切れた提案には回答できません。${archive}`
  if (item.status === 'stale' && item.verificationStatus === 'review_required') {
    return `参照先の状態を人が確認するまで回答できません。確認したら CLI の araya loop proposal review --key ${item.sourceKey} で確認済みにしてください。`
  }
  if (item.status === 'stale') {
    return `参照先を確認できないか、質問が無効になったため回答できません。${archive}`
  }
  return `回答できる質問がありません。提案どおり進めるなら /loop dispatch key:${item.sourceKey}、不要なら /loop proposal resolve key:${item.sourceKey} で閉じてください。`
}

// 回答を main 会話へ届ける配送の進み具合。内部の状態名（pending など）ではなく、利用者が
// 「届いたか」を判断できる語で示す
export function decisionAnswerDeliveryLabel(delivery: DecisionInboxAnswerDelivery): string {
  if (delivery.status !== 'pending') return ANSWER_DELIVERY_LABELS[delivery.status]
  if (delivery.lastError !== null) return 'main会話への配送を再試行します'
  return delivery.attempts > 0 ? 'main会話へ配送中' : 'main会話への配送待ち'
}

export function decisionAnswerDeliveryTone(
  delivery: DecisionInboxAnswerDelivery,
): DecisionAnswerDeliveryTone {
  if (delivery.status !== 'pending') return ANSWER_DELIVERY_TONES[delivery.status]
  return delivery.lastError === null ? 'neutral' : 'warning'
}

export function decisionAnswerDeliveryDetails(delivery: DecisionInboxAnswerDelivery): string[] {
  const details: string[] = []
  if (delivery.status === 'delivered' && delivery.deliveredAt !== null) {
    details.push(`配送 ${delivery.deliveredAt}`)
  }
  if (delivery.status === 'failed') details.push(`試行 ${delivery.attempts} 回`)
  if (delivery.lastError !== null) {
    details.push(`${delivery.status === 'failed' ? '原因' : '直前の失敗'}: ${delivery.lastError}`)
  }
  return details
}

// 回答が受け付けられなかった理由ごとの案内。Araya Bridge が返す理由コードを、次にすることが
// 分かる文に変える。コードが分からない失敗は、記録されたかを一覧で確かめる方法を添える
const ANSWER_ERROR_GUIDANCE: Record<string, string> = {
  decision_not_answerable:
    'この判断には回答できません。期限切れ・解決済み、または回答を訂正できる期間を過ぎています。',
  decision_changed:
    '表示後に判断の内容が更新されました。一覧を読み直して内容を確認してから、もう一度回答してください。',
  answer_changed:
    '訂正しようとした回答が、すでに別の回答に更新されています。一覧を読み直してから訂正してください。',
  answer_request_conflict:
    '同じ送信操作で、別の内容の回答がすでに記録されています。選択肢や自由記述を選び直して送信してください。',
  answer_capacity_exceeded:
    'main会話へ未配送の回答が上限に達しています。配送が進んでから、もう一度回答してください。',
  invalid_answer:
    '回答の内容を確認してください。選択肢を選ぶか、自由記述を入力する必要があります。',
  decision_inbox_answer_unavailable:
    'Araya が回答を受け付けられる状態ではありません。Araya の起動状態を確認してください。',
}

const ANSWER_RETRY_GUIDANCE =
  '一覧を読み直して、回答済みに載っていなければもう一度送信してください。'

export function decisionAnswerErrorMessage(error: unknown): string {
  const reason = error instanceof Error ? error.message : ''
  const guidance = Object.hasOwn(ANSWER_ERROR_GUIDANCE, reason)
    ? ANSWER_ERROR_GUIDANCE[reason]
    : undefined
  if (guidance !== undefined) return guidance
  if (reason === 'decision_inbox_answer_failed') {
    return `回答を記録できませんでした。${ANSWER_RETRY_GUIDANCE}`
  }
  return `回答を送信できませんでした${reason === '' ? '' : `（${reason}）`}。${ANSWER_RETRY_GUIDANCE}`
}

// 質問に対する回答の内容。選んだ選択肢の意味と自由記述を示し、空表示にしない
export function decisionAnswerContent(question: DecisionInboxQuestion): string {
  const answer = question.answer
  if (answer === null) return '未回答'
  const parts: string[] = []
  if (answer.choiceId !== null) {
    const choice = question.choices.find((candidate) => {
      return candidate.id === answer.choiceId
    })
    parts.push(choice === undefined ? '選択肢を確認できません' : choice.meaning)
  }
  const text = answer.text.trim()
  if (text !== '') parts.push(`自由記述: ${text}`)
  return parts.length === 0 ? '内容なし' : parts.join(' · ')
}

// 回答の配送待ちがあるか。あれば配送の結果が早く画面に出るよう、一覧を短い間隔で再取得する
export function decisionInboxAwaitsAnswerDelivery(snapshots: DecisionInboxSnapshot[]): boolean {
  return snapshots.some((snapshot) => {
    return [...snapshot.items, ...snapshot.answered].some((item) => {
      return (item.questions ?? []).some((question) => {
        return question.answer?.delivery.status === 'pending'
      })
    })
  })
}
