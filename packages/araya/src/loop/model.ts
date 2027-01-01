// loop の goal・settings・判断 run・inject request の形、検証、decision の解析。
// 仕様は docs/spec/loop-minimal.md。Issue #10（Discovery / Policy）・#21（Wakeup の判断 loop）の dry-run 範囲と、
// Issue #31（dispatch をメイン会話への inject として行う 1A）の state 形を扱う。
// ここには model 呼び出し・schedule・通知の送信・main 会話への submit を入れない。

import { createHash, randomUUID } from 'node:crypto'
import { typed } from '../typed.ts'

export const LOOP_STATE_VERSION = 12

export const LOOP_GOAL_KEY_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u
export const LOOP_GOAL_IDENTITY_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const LOOP_GOAL_KEY_RULE = 'lowercase alphanumeric with `-` separators, 1-64 characters'
// 具体 repo のみ（`github:<owner>/*` wildcard は here には載せない）。wildcard は plugin が実 repo に
// 展開し、展開後の repo が snapshot・evidence の比較対象になる（github plugin 側）
export const GITHUB_SCOPE_PATTERN = /^github:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/u
// snapshot の repo 名と number 文字列の bound（observe.ts の REPO_PATTERN と同じ形）
const GITHUB_SCOPE_REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u
const SNAPSHOT_NUMBER_PATTERN = /^\d{1,12}$/u
// occurrence snapshot の key は生成側（tick の occurrenceKeyOf = `loop:${isoUtc(...)}`）の形式だけ受理する。
// 識別子ではない text（改行入りの external text など）を state file 経由で evidence の表示・prompt に入れないため
const OCCURRENCE_KEY_PATTERN = /^loop:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u

function isCanonicalIsoUtc(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length !== 24 ||
    !OCCURRENCE_KEY_PATTERN.test(`loop:${value}`)
  ) {
    return false
  }

  const parsedAt = Date.parse(value)

  return Number.isFinite(parsedAt) && new Date(parsedAt).toISOString() === value
}

function isOccurrenceKey(value: unknown) {
  return (
    typeof value === 'string' &&
    value.length === 'loop:'.length + 24 &&
    OCCURRENCE_KEY_PATTERN.test(value) &&
    isCanonicalIsoUtc(value.slice('loop:'.length))
  )
}

export const MAX_GOALS = 20
export const MAX_RUNS_KEPT = 200
const MAX_OBJECTIVE_CHARS = 1500
export const MAX_SCOPE_ENTRIES = 12
export const MAX_SCOPE_CHARS = 200
const MAX_GITHUB_SCOPE_REPO_CHARS = MAX_SCOPE_CHARS - 'github:'.length

// Goal scope grammar `<pluginId>:<target>`（docs/spec/discovery-plugin-boundary.md）。pluginId は
// class 識別子（github・market など）。target の受付 shape は class 中立にし、class 固有の厳密検査
// （github の owner/repo 形・`owner/*` wildcard など）はその class を観測する plugin 側で持つ。
// `*` は wildcard 用の 1 文字而已付（受け入れ判断は plugin.acceptsTarget が行う）
export const DISCOVERY_PLUGIN_ID_PATTERN = /^[a-z][a-z0-9_]{0,31}$/u
const MAX_DISCOVERY_SCOPE_TARGET_CHARS = MAX_SCOPE_CHARS - 2
export const DISCOVERY_SCOPE_TARGET_PATTERN = new RegExp(
  `^[A-Za-z0-9_.:/~+\\[\\]*-]{1,${MAX_DISCOVERY_SCOPE_TARGET_CHARS}}$`,
  'u',
)

export function parseDiscoveryScope(scope: string) {
  const separator = scope.indexOf(':')

  if (separator <= 0) {
    return null
  }

  const pluginId = scope.slice(0, separator)
  const target = scope.slice(separator + 1)

  if (!DISCOVERY_PLUGIN_ID_PATTERN.test(pluginId) || !DISCOVERY_SCOPE_TARGET_PATTERN.test(target)) {
    return null
  }

  return { pluginId, target }
}
const MAX_CONSTRAINT_ENTRIES = 12
const MAX_CONSTRAINT_CHARS = 300
export const MAX_ACTIVE_PREFERENCES = 20
export const MAX_PREFERENCES_KEPT = 100
const MAX_PREFERENCE_TEXT_CHARS = 300
export const MAX_REASON_CHARS = 300
export const MAX_SUMMARY_CHARS = 700
export const TICK_MINUTES_MIN = 5
export const TICK_MINUTES_MAX = 1440
export const MAX_RUNS_PER_DAY_MIN = 0
export const MAX_RUNS_PER_DAY_MAX = 48

export const DEFAULT_TICK_MINUTES = 60
export const DEFAULT_MAX_RUNS_PER_DAY = 0

export const WATCHDOG_HOURS_MIN = 1
export const WATCHDOG_HOURS_MAX = 168
const DEFAULT_WATCHDOG_HOURS = 24
const DEFAULT_RESET_CONVERSATION_AFTER_RUNS = 24
export const GOAL_REVIEW_DAYS_MIN = 0
export const GOAL_REVIEW_DAYS_MAX = 365
export const DEFAULT_GOAL_REVIEW_DAYS = 0
// active goal の定期巡査（patrol）間隔（時間）。0 で巡査なし。patrol は proposal ではなく、
// 期限ごとの main 会話への check-in inject を作る（外部 state を直接観測する plugin は持たせない）
export const GOAL_PATROL_MINUTES_MIN = 0
export const GOAL_PATROL_MINUTES_MAX = 43200
// 既定 60 分。tickMinutes と同じく整数分の設定（GOAL_PATROL_MIN_INTERVAL_MS = 30 分が下限）
export const DEFAULT_GOAL_PATROL_MINUTES = 60
// patrol の下限間隔。goalPatrolMinutes が小さくても goal ごとにこの間隔より高頻度で inject しない
//（刻み 0.5h = 30 分と一致。コード側の歯止めとして残す）
export const GOAL_PATROL_MIN_INTERVAL_MS = 30 * 60_000
export const PROPOSAL_TTL_HOURS_MIN = 1
export const PROPOSAL_TTL_HOURS_MAX = 720
const DEFAULT_PROPOSAL_TTL_HOURS = 72
export const MAX_PROPOSAL_REMINDERS_MIN = 0
export const MAX_PROPOSAL_REMINDERS_MAX = 10
const DEFAULT_MAX_PROPOSAL_REMINDERS = 3
export const MAX_OPEN_PROPOSALS = 10
export const MAX_PROPOSALS_KEPT = 50
export const MAX_PROPOSAL_EVIDENCE_KEYS = 10
export const MAX_PROPOSAL_CONTEXT_QUESTIONS = 6
export const MAX_PROPOSAL_CONTEXT_ITEMS = 10
export const MAX_PROPOSAL_CONTEXT_CHOICES = 3
const MAX_PROPOSAL_CONTEXT_TEXT_CHARS = 500
const MAX_PROPOSAL_CONTEXT_URL_CHARS = 500
const MAX_PROPOSAL_CONTEXT_CHARS = 16_000
const MAX_WORK_EVIDENCE_VALUE_CHARS = 256
const MAX_WORK_EVIDENCE_TEXT_CHARS = 1_000
const MAX_WORK_EVIDENCE_REPORT_ITEMS = 16
const WORK_EVIDENCE_ITEM_ID_PATTERN = /^\d+:\d+$/u
export const DIGEST_HOUR_UTC_MIN = 0
export const DIGEST_HOUR_UTC_MAX = 23
const DEFAULT_DIGEST_HOUR_UTC = 21
// inject request（main 会話へ流す承認済みの案件）。pending を溜め続けられないための保持上限
export const DEFAULT_MAX_CONCURRENT_WORKERS = 2
export const MAX_CONCURRENT_WORKERS_MIN = 1
export const MAX_CONCURRENT_WORKERS_MAX = 8
export const MAX_INJECTS_KEPT = 20
// delivery 後の effect を open list の変化で確かめる observation snapshot の bound。
// observe.ts の OBSERVATION_REPOS_MAX / OBSERVATION_ITEM_LIMIT と揃える（test で一致を固定する）
export const OBSERVATION_SNAPSHOT_REPOS_MAX = 6
export const OBSERVATION_SNAPSHOT_ITEMS_MAX = 30
export const OBSERVATION_SNAPSHOTS_KEPT = 8
// delivery 時点の evidence（inject request の deliveredEvidenceKey）が指す snapshot は window から落とさない。
// pinned になれるのは inject request の数までなので、合計はこの bound を超えない
export const OBSERVATION_SNAPSHOTS_MAX = OBSERVATION_SNAPSHOTS_KEPT + MAX_INJECTS_KEPT
// goal に出す evidence delivery の上限（直近 3 件）
export const MAX_GOAL_EVIDENCE_DELIVERIES = 3
// 1 件の inject request で submit を試行する回数。crash で pending に戻っても無限に再試行しない
export const MAX_INJECT_ATTEMPTS = 2
// 0 は無制限（daily limit を使わない）。1〜10 は 1 UTC 日の inject 上限
export const MAX_INJECTS_PER_DAY_MIN = 0
export const MAX_INJECTS_PER_DAY_MAX = 10
export const DEFAULT_MAX_INJECTS_PER_DAY = 0
export const INJECT_COOLDOWN_MINUTES_MIN = 0
export const INJECT_COOLDOWN_MINUTES_MAX = 1440
export const DEFAULT_INJECT_COOLDOWN_MINUTES = 0
export const MAX_INJECT_ERROR_CHARS = 300
// 判断待ち（Loop proposal の質問）への人間の回答の保持上限。open な proposal の有効な回答と配送待ちは
// 上限を理由に消さない（消すと質問が未回答に戻る、または回答が Main 会話へ届かなくなる）
export const MAX_PROPOSAL_ANSWERS_KEPT = 100
export const MAX_PROPOSAL_ANSWER_TEXT_CHARS = 2_000
// 1 件の回答を Main 会話へ届ける試行回数。requestId を固定するので、再試行で turn は重複しない
export const MAX_PROPOSAL_ANSWER_DELIVERY_ATTEMPTS = 5
export const PROPOSAL_ANSWER_REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u
const PROPOSAL_ANSWER_ID_PATTERN = /^answer-[0-9a-f-]{36}$/u
const PROPOSAL_QUESTION_ID_PATTERN = /^q-[0-9a-f]{16}$/u
const LOOP_PROPOSAL_ANSWER_DELIVERY_STATUSES = [
  'pending',
  'delivered',
  'failed',
  'superseded',
] as const

// 判断 run がメイン会話の transcript を読む tool（read_conversation）の settings gate
const DEFAULT_CONVERSATION_READ = false

type LoopMode = 'dry_run' | 'active'
export type LoopGoalStatus = 'active' | 'paused' | 'retired'

// `invalid` は model が決められない形式で答えたことを表す Araya 側の値。Issue #21 の decision には含まれない
export const LOOP_DECISIONS = [
  'noop',
  'wait',
  'investigate',
  'dispatch',
  'request_human',
  'invalid',
] as const
export type LoopDecision = (typeof LOOP_DECISIONS)[number]

// dispatch・investigate を実行してよいかは mode が決める。dry_run では判断の記録だけ
export const AUTO_DISPATCH_DECISIONS: readonly LoopDecision[] = ['investigate', 'dispatch']
// 人間の応答を待つ「未解決の提案」として state に残す decision
export const PROPOSAL_DECISIONS: readonly LoopDecision[] = [
  'investigate',
  'dispatch',
  'request_human',
]
// 期限超過は expiresAt から導出し、明示的にアーカイブした proposal は archived として再利用しない。
const LOOP_PROPOSAL_STATUSES = ['open', 'resolved', 'archived'] as const

// 即時に Discord へ送る decision の既定。noop / wait 等は digest で返す
export const DEFAULT_NOTIFY_DECISIONS: readonly LoopDecision[] = ['request_human', 'invalid']

// main 会話への inject を認める decision。loop の判断 run には tool が無いので、調査も dispatch も
// 実行するのは main 会話。investigate は調査結果に基づく作業も進められる（明示的な goal の制約は維持）
export const INJECTABLE_DECISIONS: readonly LoopDecision[] = ['investigate', 'dispatch']
const LOOP_INJECT_STATUSES = [
  'pending',
  'awaiting_verification',
  'blocked',
  'injected',
  'failed',
] as const
// 作業 session の結末。unknown は結果を確認できなかった作業で、成功とは扱わない
const LOOP_WORK_OUTCOMES = ['completed', 'stopped', 'failed', 'unknown'] as const
export type LoopWorkOutcome = (typeof LOOP_WORK_OUTCOMES)[number]

const LOOP_INJECT_AUTHORIZERS = ['human', 'mode_active'] as const

// goal が main 会話に許す操作の範囲（Issue #243）。merge・deploy・外部送信はどの区分でも許さない。
// read: 読むだけ（file の変更・commit・push をしない）。branch_pr: 作業 branch への commit・push と draft PR の作成まで
const LOOP_GOAL_PERMISSIONS = ['read', 'branch_pr'] as const
export type LoopGoalPermission = (typeof LOOP_GOAL_PERMISSIONS)[number]

export function isLoopGoalPermission(value: unknown): value is LoopGoalPermission {
  return LOOP_GOAL_PERMISSIONS.some((permission) => {
    return permission === value
  })
}

// 複数 goal の proposal は最も狭い指定に従う。どの goal も未指定なら null（従来どおりの文面）
export function effectiveGoalPermission(goals: readonly LoopGoal[]) {
  const permissions = goals.flatMap((goal) => {
    return goal.permission === undefined ? [] : [goal.permission]
  })

  if (permissions.includes('read')) {
    return 'read'
  }

  return permissions.length > 0 ? 'branch_pr' : null
}

export type LoopGoal = {
  // 削除確認を同じ key の再作成と区別する永続 identity。既存 state は操作前に遅延移行する。
  identity?: string
  key: string
  objective: string
  scope: string[]
  constraints: string[]
  status: LoopGoalStatus
  createdAt: string
  updatedAt: string
  // この時刻までに人間が review しないと自動 paused になる（loop が空腹を繰り返さないための歯止め）。null で無期限
  reviewAt: string | null
  // この goal の proposal を mode=active のとき自動承認してよいか（Issue #244）。未指定は settings.autoDispatch を継ぐ
  autoDispatch?: boolean
  // inject 文面で許す操作の範囲。未指定は従来どおり（作業してよいが merge・deploy・外部送信は不可）
  permission?: LoopGoalPermission
  // 最後に patrol inject が main 会話へ届いた時刻（delivery 成功時だけ更新する）。null で一度も巡査していない
  lastPatrolAt: string | null
}

type LoopProposalStatus = (typeof LOOP_PROPOSAL_STATUSES)[number]
type LoopInjectStatus = (typeof LOOP_INJECT_STATUSES)[number]
export type LoopInjectAuthorizer = (typeof LOOP_INJECT_AUTHORIZERS)[number]

type LoopProposalChoice = {
  id: 'a' | 'b' | 'c'
  meaning: string
}

type LoopProposalRecommendation = {
  choiceId: LoopProposalChoice['id']
  reason: string
}

type LoopProposalQuestionInput = {
  question: string
  items: Array<{ label: string; url: string; currentState: string }>
  choices: LoopProposalChoice[]
  ask: string
  recommendation: LoopProposalRecommendation | null
}

export type LoopProposalContextInput = {
  questions: LoopProposalQuestionInput[]
}

type LoopProposalReferenceStatus = 'active' | 'stale' | 'resolved'
export type LoopProposalVerificationStatus =
  | 'verified'
  | 'unavailable'
  | 'unsupported'
  | 'review_required'
export type LoopProposalVerificationFailureCode =
  | 'timeout'
  | 'transport_error'
  | 'authentication_or_permission'
  | 'target_missing_or_inaccessible'
  | 'command_failed'
  | 'invalid_response'
  | 'unsupported_reference'

type LoopProposalVerification = {
  status: LoopProposalVerificationStatus
  lastAttemptAt: string | null
  lastVerifiedAt: string | null
  failureCode: LoopProposalVerificationFailureCode | null
}

export type LoopProposalReference = {
  label: string
  url: string
  observedState: string
  currentState: string
  baselineKey: string | null
  checkedAt: string | null
  status: LoopProposalReferenceStatus
  verification: LoopProposalVerification
}

export type LoopProposalQuestion = Omit<LoopProposalQuestionInput, 'items'> & {
  items: LoopProposalReference[]
  status: LoopProposalReferenceStatus
  statusReason: string | null
  statusReasonCode: 'decision-relevant-change' | 'reference-resolved' | 'manual-review' | null
  manuallyReviewedAt: string | null
}

export type LoopProposalContext = {
  observedAt: string
  checkedAt: string
  questions: LoopProposalQuestion[]
}

// 人間（または mode=active + autoDispatch）が承認した「メイン会話へ流す案件」。
// ここに tool は無い。実行するのは main 会話だけで、loop 判断 run は tool を持たないままにする（Issue #31 の 1A）
export type LoopInjectRequest = {
  // `loop-inject:<proposalKey>:<n>`。同じ proposal を人間が再度承認すれば n が上がって新しい key になる。
  // patrol request は `loop-patrol:<goalKey>:<n>`（proposal を持たない）
  key: string
  proposalKey: string
  // goal patrol request の巡査対象 goal key。proposal 経由で無い inject は null
  patrolGoalKey: string | null
  goalKeys: string[]
  decision: LoopDecision
  // 'human' は `araya loop dispatch --key`、'mode_active' は mode=active + autoDispatch の自動承認
  authorizedBy: LoopInjectAuthorizer
  authorizedAt: string
  status: LoopInjectStatus
  // main 会話の submit の dedupe key（`key` と同じ。attempt を含まない。同じ dispatch を 2 度走らせない）
  requestId: string
  createdAt: string
  updatedAt: string
  attempts: number
  // 作業 session が実行中。再起動後は同じ requestId で繋ぎ直す
  startedAt?: string | null
  // 作業 session の結末。status は依頼の配送状態で、作業の成否はここに分けて残す
  workOutcome?: LoopWorkOutcome | null
  // 完了の根拠（Issue #229）。worker の結末に開始・終了時刻と所要時間を添えた記録。
  // workOutcome が無い（main 会話への fallback 配送など）場合は null で、記録なしを成功としない
  workEvidence?: LoopWorkEvidence | null
  injectedAt: string | null
  // 失敗時の error text（redaction 済み）
  lastError: string | null
  // delivery（main 会話への inject）が届いた時点で届いていた観測 occurrence key。失敗した request は null
  deliveredEvidenceKey: string | null
  // 続いている停滞（agent/stall.ts の検知結果）。作業が動き出すか試行が終わると消す
  stall?: LoopInjectStall | null
  // 未確認 baseline を人が最後に引き受けた時刻。読取失敗を無視する権限ではない
  verificationAcknowledgedAt: string | null
}

// 作業 session が止まって見える理由。回復の手段が違うので区別する
export const LOOP_STALL_LABELS = {
  long_tool: '同じ tool の実行が続いています',
  provider_retry: 'model provider の失敗で再試行を繰り返しています',
  model_silent: 'model の応答がありません',
  no_activity: '処理が進んでいません',
} as const

export type LoopStallKind = keyof typeof LOOP_STALL_LABELS

// 停滞を検知した時点の記録。tool の引数（command や path）は state に複製しない
export type LoopInjectStall = {
  kind: LoopStallKind
  operation: string
  detectedAt: string
  elapsedMs: number
}

export type LoopWorkTarget =
  | { kind: 'revision' | 'fingerprint'; value: string }
  | { kind: 'unknown'; reason: string }

export type LoopWorkVerification =
  | { status: 'passed' | 'failed'; method: string; result: string }
  | { status: 'unknown'; reason: string }

type LoopWorkReportRef = {
  conversationId: number
  itemIds: string[]
}

// worker が返す根拠の内容。request 自体は親の inject request が識別するため、本文を複製しない
export type LoopWorkEvidencePayload = {
  target: LoopWorkTarget
  verification: LoopWorkVerification
  reportRef: LoopWorkReportRef | null
}

// 作業 session の完了の根拠。durationMs は startedAt と finishedAt の差で、startedAt が無い場合は null
// の 2 つを同時に持つ。outcome は worker が返した結末そのもの（failed・unknown も完了とは言わない）
export type LoopWorkEvidence = LoopWorkEvidencePayload & {
  outcome: LoopWorkOutcome
  startedAt: string | null
  finishedAt: string
  durationMs: number | null
  attempts: number
  delivery: 'worker'
  // UsageDoc から当該 worker submission の増分を取れない場合は null（0 として推測しない）
  modelUsage?: LoopModelUsage | null
}

export type LoopModelUsage = {
  models: string[]
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  totalTokens: number
}

// 判断 run が出した「人間が応答すべき pending」。dry_run では作業は始めず、提案として保持する
export type LoopProposal = {
  // 同じ状況（goal keys + decision + 観測 fingerprint）から作った提案は同じ key に寄せる
  key: string
  decision: LoopDecision
  goalKeys: string[]
  reason: string
  createdAt: string
  // 最後にこの状況を確認した時刻
  updatedAt: string
  lastReminderAt: string | null
  reminders: number
  expiresAt: string
  status: LoopProposalStatus
  // 根拠になった occurrence key（#22 の evidence 参照の public ID）
  evidenceOccurrenceKeys: string[]
  // 人間が外部調査なしで判断するための、対象・選択肢・状態確認記録
  context: LoopProposalContext
  // open 以外へ変えたときの記録。open の間と、記録を持たない過去の proposal では undefined
  closure?: LoopProposalClosure
}

// proposal が open でなくなった理由の記録（Issue #220）。proposal key は同じ goal・decision で再利用されるため、
// 「誰が・いつ・なぜ閉じたか」を history で追えるようにする。この記録がない古い proposal は閉じた経緯が不明
const LOOP_PROPOSAL_CLOSERS = [
  'human',
  'inject_delivered',
  'context_resolved',
  'context_stale',
  'loop_reconciled',
] as const
type LoopProposalCloser = (typeof LOOP_PROPOSAL_CLOSERS)[number]

type LoopProposalClosure = {
  at: string
  by: LoopProposalCloser
  reason: string
}

type LoopProposalAnswerTarget = {
  label: string
  url: string
  currentState: string
  checkedAt: string | null
}

type LoopProposalAnswerDelivery = {
  status: (typeof LOOP_PROPOSAL_ANSWER_DELIVERY_STATUSES)[number]
  attempts: number
  lastAttemptAt: string | null
  // 失敗後の再試行時刻。null は即時に配送してよい
  nextAttemptAt: string | null
  deliveredAt: string | null
  lastError: string | null
  // Main 会話の応答（transcript item）。Paseo の表示と回答を紐づける
  responseItemId: string | null
  workOutcome?: LoopWorkOutcome | null
}

// 判断待ちの質問に人間が答えた記録（Issue #239）。質問の同定は表示番号ではなく内容の fingerprint で行い、
// Main 会話へは source のこの記録から組み立てた自己完結の文面を、回答 ID 由来の requestId で独立した turn として届ける
export type LoopProposalAnswer = {
  // `answer-<uuid>`。Main 会話への配送 requestId（`loop-answer:<id>`）の元になる
  id: string
  // 回答を送った client の冪等 key。同じ requestId の再送には同じ回答を返す
  requestId: string
  proposalKey: string
  // 回答を適用した proposal record の作成時刻。先頭は人間が回答した一覧の代表、残りは同じ確認として畳まれていた record
  proposalCreatedAts: string[]
  itemId: string
  questionId: string
  questionNumber: number
  // 回答時点の質問の写し。proposal が更新・整理されても、Main 会話への文面をこの記録だけで組み立てられる
  question: string
  ask: string
  targets: LoopProposalAnswerTarget[]
  choices: LoopProposalChoice[]
  // null は選択肢以外の自由記述で答えたことを表す（text が必須）
  choiceId: LoopProposalChoice['id'] | null
  text: string
  // 訂正した前の回答 ID。最初の回答は null
  supersedes: string | null
  // 回答時点で同じ項目に残っていた未回答の質問。Main 会話が推測で補わないよう文面に列挙する
  unansweredQuestions: Array<{ questionId: string; questionNumber: number; ask: string }>
  answeredAt: string
  delivery: LoopProposalAnswerDelivery
}

function normalizedQuestionText(value: string) {
  return value.normalize('NFC').replace(/\s+/gu, ' ').trim()
}

// 質問の同定に使う fingerprint。表示番号や配列位置は質問が差し替わると別の質問を指すため使わない。
// 再確認のたびに変わる現在状態・確認時刻・推奨は含めず、問い・判断依頼・選択肢・対象 URL だけを使う
export function proposalQuestionIdOf(
  question: Pick<LoopProposalQuestion, 'question' | 'ask' | 'choices' | 'items'>,
) {
  return `q-${createHash('sha256')
    .update(
      JSON.stringify([
        normalizedQuestionText(question.question),
        normalizedQuestionText(question.ask),
        question.choices.map((choice) => {
          return [choice.id, normalizedQuestionText(choice.meaning)]
        }),
        question.items
          .map((item) => {
            return normalizedQuestionText(item.url)
          })
          .sort(),
      ]),
    )
    .digest('hex')
    .slice(0, 16)}`
}

// proposal record に適用された回答のうち、質問ごとに最新（訂正後）の回答を返す
export function effectiveProposalAnswersOf(
  answers: readonly LoopProposalAnswer[] | undefined,
  proposal: Pick<LoopProposal, 'key' | 'createdAt'>,
) {
  const effective = new Map<string, LoopProposalAnswer>()

  for (const answer of answers ?? []) {
    if (
      answer.proposalKey === proposal.key &&
      answer.proposalCreatedAts.includes(proposal.createdAt)
    ) {
      effective.set(answer.questionId, answer)
    }
  }

  return effective
}

// 有効な質問がすべて回答済みかどうか。open のまま残すと、回答済みの判断が再提醒・再表示される
export function isLoopProposalFullyAnswered(
  answers: readonly LoopProposalAnswer[] | undefined,
  proposal: LoopProposal,
) {
  const effective = effectiveProposalAnswersOf(answers, proposal)
  const activeQuestions = proposal.context.questions.filter((question) => {
    return question.status === 'active'
  })

  return (
    effective.size > 0 &&
    activeQuestions.length > 0 &&
    activeQuestions.every((question) => {
      return effective.has(proposalQuestionIdOf(question))
    })
  )
}

// 訂正は、訂正した前の回答の配送が終わる（届いた・失敗・取り消し）まで配送しない。
// 前の回答が後から届くと、Main 会話は訂正の後に古い回答を受け取ってしまう。
// 間の回答が未配送のまま取り消されていても、さらに前の回答が配送中なら待つ（訂正の連鎖をたどる）
function isProposalAnswerWaitingForPredecessor(
  answers: readonly LoopProposalAnswer[],
  answer: LoopProposalAnswer,
) {
  const visited = new Set<string>([answer.id])
  let supersedes = answer.supersedes

  while (supersedes !== null && !visited.has(supersedes)) {
    visited.add(supersedes)
    const previousId = supersedes
    const previous = answers.find((candidate) => {
      return candidate.id === previousId
    })

    if (previous === undefined) {
      return false
    }

    if (previous.delivery.status === 'pending') {
      return true
    }

    supersedes = previous.supersedes
  }

  return false
}

// 回答の配送 requestId。Main 会話はこの値で turn を冪等にするので、再試行や再起動後の再配送で turn が重複しない
export function proposalAnswerRequestIdOf(answerId: string) {
  return `loop-answer:${answerId}`
}

// 試行回数を使い切ったまま lease が切れた配送中の回答（配送中の停止）。取り出し時に失敗として整理する
function isProposalAnswerDeliveryInterrupted(answer: LoopProposalAnswer, nowMs: number) {
  const leaseEndMs = parseIso(answer.delivery.nextAttemptAt)

  return (
    answer.delivery.status === 'pending' &&
    answer.delivery.attempts >= MAX_PROPOSAL_ANSWER_DELIVERY_ATTEMPTS &&
    (leaseEndMs === null || leaseEndMs <= nowMs)
  )
}

// 取り出し（lock つきの state 更新）が必要かどうかを読み取りだけで判定する。lock つき更新は変更が無くても
// state.json を書き直し、その watcher が runner を起こすので、空振りの取り出しで自分を起こし続けないようにする
export function isProposalAnswerDeliveryDue(
  answers: readonly LoopProposalAnswer[] | undefined,
  nowMs: number,
  running: ReadonlySet<string> = new Set(),
) {
  return (
    deliverableProposalAnswersOf(answers, nowMs, running).length > 0 ||
    (answers ?? []).some((answer) => {
      return !running.has(answer.id) && isProposalAnswerDeliveryInterrupted(answer, nowMs)
    })
  )
}

// 取り出し時の整理。配送中に止まった回答を失敗にする（pending のままだと、終端を待つ訂正が永久に届かない）
export function settleInterruptedProposalAnswers(
  answers: readonly LoopProposalAnswer[] | undefined,
  nowMs: number,
  running: ReadonlySet<string> = new Set(),
) {
  for (const answer of answers ?? []) {
    if (!running.has(answer.id) && isProposalAnswerDeliveryInterrupted(answer, nowMs)) {
      answer.delivery.status = 'failed'
      answer.delivery.nextAttemptAt = null
      answer.delivery.lastError ??=
        'loop_answer_delivery_interrupted: Main 会話への配送中に停止しました'
    }
  }
}

// 今すぐ Main 会話へ配送してよい回答（古い順）
export function deliverableProposalAnswersOf(
  answers: readonly LoopProposalAnswer[] | undefined,
  nowMs: number,
  running: ReadonlySet<string> = new Set(),
) {
  const all = answers ?? []

  return all
    .filter((answer) => {
      const nextAttemptAtMs = parseIso(answer.delivery.nextAttemptAt)

      return (
        !running.has(answer.id) &&
        answer.delivery.status === 'pending' &&
        answer.delivery.attempts < MAX_PROPOSAL_ANSWER_DELIVERY_ATTEMPTS &&
        (nextAttemptAtMs === null || nextAttemptAtMs <= nowMs) &&
        !isProposalAnswerWaitingForPredecessor(all, answer)
      )
    })
    .sort((left, right) => {
      return (parseIso(left.answeredAt) ?? 0) - (parseIso(right.answeredAt) ?? 0)
    })
}

// 配送待ちの回答があるときの次の配送時刻までの待ち時間。配送待ちが無ければ null。
// 試行回数を使い切った配送中の回答も、lease が切れたら失敗として整理するので期限に含める
export function nextProposalAnswerDeliveryDelayMs(
  answers: readonly LoopProposalAnswer[] | undefined,
  nowMs: number,
  running: ReadonlySet<string> = new Set(),
) {
  const all = answers ?? []
  const delays = all
    .filter((answer) => {
      return (
        !running.has(answer.id) &&
        answer.delivery.status === 'pending' &&
        !isProposalAnswerWaitingForPredecessor(all, answer)
      )
    })
    .map((answer) => {
      const nextAttemptAtMs = parseIso(answer.delivery.nextAttemptAt)

      return nextAttemptAtMs === null ? 0 : Math.max(0, nextAttemptAtMs - nowMs)
    })

  return delays.length === 0 ? null : Math.min(...delays)
}

// 配送中（lease 中）の回答はほかの runner に渡さない。配送中に process が止まったら、lease の後に
// 同じ requestId で再試行する（Main 会話は記録済みの応答を返すだけで、turn を重複させない）
export const PROPOSAL_ANSWER_DELIVERY_LEASE_MS = 15 * 60_000
const PROPOSAL_ANSWER_RETRY_DELAYS_MS = [30_000, 120_000, 600_000, 1_800_000] as const

// attempts 回目の配送に失敗した後、次の配送までの待ち時間
export function proposalAnswerRetryDelayMs(attempts: number) {
  return typed<number>(
    PROPOSAL_ANSWER_RETRY_DELAYS_MS[
      Math.min(Math.max(0, attempts - 1), PROPOSAL_ANSWER_RETRY_DELAYS_MS.length - 1)
    ] ?? PROPOSAL_ANSWER_DELIVERY_LEASE_MS,
  )
}

// 期限超過は保存せず、expiresAt と現在時刻から導出する。
export function isLoopProposalExpired(proposal: LoopProposal, nowMs: number) {
  const expiresAtMs = parseIso(proposal.expiresAt)
  return expiresAtMs !== null && expiresAtMs <= nowMs
}

// 判断文脈に有効な質問が残っている proposal だけを、人間が応答できる pending とする。
export function isLoopProposalPending(proposal: LoopProposal, nowMs: number) {
  return (
    proposal.status === 'open' &&
    !isLoopProposalExpired(proposal, nowMs) &&
    proposal.context.questions.some((question) => {
      return question.status === 'active'
    })
  )
}

// 同じ key の提案は、閉じた後も期限が切れた後も記録に残る。key だけで探すと古い記録に当たるため、
// 条件に合うもののうち最も新しい 1 件を選ぶ
export function latestProposalOf(
  proposals: readonly LoopProposal[],
  key: string,
  matches: (proposal: LoopProposal) => boolean = () => {
    return true
  },
) {
  return proposals.reduce<LoopProposal | undefined>((latest, proposal) => {
    if (proposal.key !== key || !matches(proposal)) {
      return latest
    }

    return latest === undefined || proposal.createdAt >= latest.createdAt ? proposal : latest
  }, undefined)
}

// inject request で承認した提案。承認した時点で期限内だった最も新しい提案を指す。
// 承認の後に作られた提案や、承認の前に期限が切れた提案は、承認していない内容なので選ばない
export function approvedProposalOf(proposals: readonly LoopProposal[], request: LoopInjectRequest) {
  const approvedAt = request.verificationAcknowledgedAt ?? request.authorizedAt

  return latestProposalOf(proposals, request.proposalKey, (proposal) => {
    return (
      proposal.createdAt <= approvedAt && !isLoopProposalExpired(proposal, Date.parse(approvedAt))
    )
  })
}

export type LoopSettings = {
  enabled: boolean
  mode: LoopMode
  tickMinutes: number
  maxRunsPerDay: number
  // 即時に Discord へ送る decision。noop / wait 等は digest に出す
  notifyDecisions: LoopDecision[]
  // 観測 fingerprint が前回と同じ occurrence では model を呼ばない（#21「変化がなければ呼ばない」）
  precheckObservation: boolean
  // precheck で skip していても、この時間以内に 1 回は model に全体を見させる
  watchdogHours: number
  // digest を送る UTC hour（0〜23）。null で digest 無効
  digestHourUtc: number | null
  // N 回の model run ごとに loop 判断会話を新しくする。0 で無効（無限 continuation）
  resetConversationAfterRuns: number
  // 新しい goal に自動で入れる review 期限（日）。0 で無期限
  goalReviewDays: number
  // active goal の定期巡査間隔（時間）。0 で巡査なし。mode=active のときだけ巡査 inject を作る
  goalPatrolMinutes: number
  proposalTtlHours: number
  maxProposalReminders: number
  // mode=active のとき、dispatch 判断を自動で inject request にするか。既定 false（人間の承認が要る）
  autoDispatch: boolean
  // 判断 run に main 会話 transcript を読む read-only tool（read_conversation）を渡すか。既定 false
  conversationRead: boolean
  // 1 UTC 日に main 会話へ inject してよい件数。0 で自動 inject を止める（人間の承認も数える）
  maxInjectsPerDay: number
  // 前の inject request からの cooldown（分）。0 で無効
  injectCooldownMinutes: number
}

export type LoopRun = {
  // schedule occurrence そのもの。同じ occurrence の判断 run は 1 件
  occurrenceKey: string
  // 'model' は判断 run を走らせた。'precheck' は観測変化なしで code 側 noop を記録し model を呼ばない
  source: 'model' | 'precheck'
  plannedAt: string
  decidedAt: string
  decision: LoopDecision
  reason: string
  // model の answer から DECISION / REASON を除いた要約（redaction 済み）
  summary: string
  goalKeys: string[]
  // 停止中に過ぎた occurrence の数（catch-up せず skip した分）
  missedOccurrences: number
  // dry_run では dispatch・investigate も提案だけ。実行したかどうか
  dispatched: boolean
  observedRepos: string[]
  observationGaps: string[]
  // read_conversation で main 会話 transcript を参照した量（tool を使わなかった run は 0）
  conversationReads: LoopConversationReads
}

// 判断 run 1 回の tool 参照の実績（監査用。loop runs と /loop runs に出す）
export type LoopConversationReads = {
  calls: number
  entries: number
  chars: number
}

export const EMPTY_CONVERSATION_READS: LoopConversationReads = { calls: 0, entries: 0, chars: 0 }

export function conversationReadsOf(calls: number, entries: number, chars: number) {
  return {
    calls: Math.max(0, Math.trunc(calls)),
    entries: Math.max(0, Math.trunc(entries)),
    chars: Math.max(0, Math.trunc(chars)),
  } satisfies LoopConversationReads
}

// ---- delivery 後の effect を確かめる observation snapshot（Issue #10 acceptance 5）----
// title など external text は入れない。open 件数・number list・fingerprint・時刻だけ保持する
type LoopRepoSnapshot = {
  repo: string
  openIssues: number | null
  openPrs: number | null
  draftPrs: number | null
  // open list の number だけ（title は入れない。PR draft も number だけで表す）
  issueNumbers: string[]
  prNumbers: string[]
  // closed PR list の number だけ。closed PR 観測に成功した snapshot にだけある（無い snapshot は
  // closed / merged を区別できない legacy / gap の観測）。merged は mergedAt が付いたもの、closed は
  // mergedAt が無いもの。open list とは別集合で、件数 consistency には含めない
  closedPrNumbers?: string[]
  mergedPrNumbers?: string[]
  // 観測に gap がある repo は null（比較の side として使わない）
  fingerprint: string | null
}

export type LoopObservationSnapshot = {
  // model を呼んだ occurrence にも precheck noop の occurrence にも付く（loop:<ISO>）
  occurrenceKey: string
  observedAt: string
  repos: LoopRepoSnapshot[]
}

// delivery 以前の snapshot と delivery 以降の snapshot の比較。closed / merged は after snapshot に
// closed PR list が取れている場合だけ判別する（無い場合は mergedPrs は空で、区別は推測しない）
export type LoopGoalEvidenceDelta = {
  repo: string
  // before の open list にあって after に無い number
  closedIssues: string[]
  closedPrs: string[]
  // closedPrs のうち after の closed PR list で mergedAt が観測できたもの（区別できた場合のみ）
  mergedPrs: string[]
  // closedPrs のうち、after の closed PR list が無い・一覧に載っていないため merged / closed を区別できないもの
  unclassifiedPrs: string[]
  // after の open list にあって before に無い number
  openedIssues: string[]
  openedPrs: string[]
  // 比較に使った snapshot の occurrence key（観測 gap などで比較できない場合は空 string）
  beforeKey: string
  afterKey: string
}

export type LoopGoalEvidenceDelivery = {
  injectKey: string
  proposalKey: string
  decision: LoopDecision
  injectedAt: string
  // delivery 時点までに届いていた snapshot の occurrence key。無ければ null（evidence 未取得）
  deliveredEvidenceKey: string | null
  delta: LoopGoalEvidenceDelta[]
}

export type LoopGoalEvidence = {
  goalKey: string
  deliveries: LoopGoalEvidenceDelivery[]
}

// 表示用の number list は long-lived な prompt を伸ばさない bound
export const MAX_EVIDENCE_NUMBERS_SHOWN = 8

function evidenceNumbersText(label: string, kind: string, numbers: readonly string[]) {
  const shown = numbers.slice(0, MAX_EVIDENCE_NUMBERS_SHOWN)
  const rest = numbers.length - shown.length
  return `${label} ${kind} ${shown
    .map((entry) => {
      return `#${entry}`
    })
    .join(' ')}${rest > 0 ? ` (+${rest})` : ''}`
}

// 「closed / opened」は open list の membership 変化。「merged」は after の closed PR list で
// mergedAt が観測できた場合だけ表示し、区別できていない PR は merged に含めない
export function goalEvidenceDeltaText(delta: LoopGoalEvidenceDelta) {
  const parts: string[] = []

  if (delta.closedIssues.length > 0) {
    parts.push(evidenceNumbersText('closed', 'issue', delta.closedIssues))
  }

  if (delta.openedIssues.length > 0) {
    parts.push(evidenceNumbersText('opened', 'issue', delta.openedIssues))
  }

  if (delta.mergedPrs.length > 0) {
    parts.push(evidenceNumbersText('merged', 'PR', delta.mergedPrs))
  }

  const unmergedPrs = delta.closedPrs.filter((number) => {
    return !delta.mergedPrs.includes(number)
  })

  if (unmergedPrs.length > 0) {
    parts.push(evidenceNumbersText('closed', 'PR', unmergedPrs))
  }

  if (delta.openedPrs.length > 0) {
    parts.push(evidenceNumbersText('opened', 'PR', delta.openedPrs))
  }

  if (parts.length === 0) {
    return 'open list の変化なし'
  }

  return parts.join(' / ')
}

// 作業の結果（workEvidence の verification）と、作業後に観測された変化を分けて診断する（Issue #10）。
// 前後の観測の比較なので、変化がその作業によるものとは限らない。診断表示だけに使い、goal や inject request の
// status は動かさない。変化は merged PR・closed issue だけを数え、merge を区別できない PR が残る間は「なし」としない。
type LoopWorkFollowUp =
  | { kind: 'verified_change_observed' }
  | { kind: 'verified_no_change_observed' }
  | { kind: 'unverified' }
  | { kind: 'unknown'; reason: string }

export function classifyWorkFollowUp(
  workEvidence: LoopWorkEvidence | null | undefined,
  deltas: readonly LoopGoalEvidenceDelta[],
) {
  if (workEvidence === undefined || workEvidence === null) {
    return {
      kind: 'unknown',
      reason: 'work evidence が記録されていません',
    } satisfies LoopWorkFollowUp
  }

  if (workEvidence.verification.status !== 'passed') {
    return { kind: 'unverified' } satisfies LoopWorkFollowUp
  }

  if (deltas.length === 0) {
    return {
      kind: 'unknown',
      reason: '比較可能な前後の観測 snapshot がありません',
    } satisfies LoopWorkFollowUp
  }

  if (
    deltas.some((delta) => {
      return delta.mergedPrs.length > 0 || delta.closedIssues.length > 0
    })
  ) {
    return { kind: 'verified_change_observed' } satisfies LoopWorkFollowUp
  }

  return deltas.some((delta) => {
    return delta.unclassifiedPrs.length > 0
  })
    ? ({
        kind: 'unknown',
        reason: 'open でなくなった PR が merge されたかを観測から区別できません',
      } satisfies LoopWorkFollowUp)
    : ({ kind: 'verified_no_change_observed' } satisfies LoopWorkFollowUp)
}

// 参照されている evidence key（delivery 済み request が指す occurrence key）。これらの snapshot は window から落とさない
export function pinnedEvidenceKeysOf(state: LoopState) {
  const keys = new Set<string>()

  for (const request of state.injectRequests) {
    if (request.deliveredEvidenceKey !== null && request.deliveredEvidenceKey !== '') {
      keys.add(request.deliveredEvidenceKey)
    }
  }

  return keys
}

// snapshot を古い順に保持する（同じ occurrenceKey の書き直しは 1 件に揃える）。
// 直近 OBSERVATION_SNAPSHOTS_KEPT 件 + delivery の evidence が参照している snapshot だけ残す。
// evidence を window から落とすと、goal への効果を確かめる前に before 側が消える（delivery 数時間後に評価できない）
export function appendObservationSnapshot(
  observations: readonly LoopObservationSnapshot[],
  snapshot: LoopObservationSnapshot,
  pinnedKeys: ReadonlySet<string> = new Set(),
) {
  const kept = observations.filter((entry) => {
    return entry.occurrenceKey !== snapshot.occurrenceKey
  })
  kept.push(snapshot)

  const windowStart = Math.max(0, kept.length - OBSERVATION_SNAPSHOTS_KEPT)
  // pinned になれる数は inject request の数以下なので、末尾の slice で pinned は落ちない
  return kept
    .filter((entry, index) => {
      return index >= windowStart || pinnedKeys.has(entry.occurrenceKey)
    })
    .slice(-OBSERVATION_SNAPSHOTS_MAX)
}

type LoopRunnerState = {
  lastOccurrenceAt: string | null
  lastRunAt: string | null
  // 実際に model を呼んだ最後の時刻（watchdog の基準）
  lastModelRunAt: string | null
  // digest を送った最後の時刻（1 UTC 日 1 回の抑止）
  lastDigestAt: string | null
  // 現在の loop 会話で走らせた model run の数（resetConversationAfterRuns の基準）
  conversationRuns: number
  // goal key -> 最後に観測した fingerprint。precheck はこれと比較する
  goalFingerprints: Record<string, string>
  // 直近 OBSERVATION_SNAPSHOTS_KEPT occurrence の観測 snapshot（古い順。number list だけで title は入れない）
  observations: LoopObservationSnapshot[]
  // loop 判断用の conversation（tool 無し）。pi-durable の conversation id（number）。
  // 再起動後に同じ会話を続ける
  conversationId: number | null
  // 判断 run の連続失敗数と cooldown の終了時刻。restart しても壊れた model を叩き続けられないための durable な歯止め
  consecutiveFailures: number
  failureCooldownUntil: string | null
  // 間隔より早く一度だけ走らせる手動 wake の要求時刻。tick が走ったら消す。旧 state には無いので optional
  wakeRequestedAt?: string | null
}

// 人が登録した好み（Issue #10）。訂正しても前の文面は消さず、supersedes でたどる
export type LoopPreference = {
  id: string
  text: string
  // いつ・どこで決めたか（URL か説明）
  source: string
  // 訂正で置き換えた好みの id
  supersedes: string | null
  createdAt: string
  // 訂正か取り下げで使わなくなった時刻。使っている間は null
  endedAt: string | null
  // 取り下げた理由。訂正で終わったときは null
  retireReason: string | null
}

export type LoopState = {
  version: number
  settings: LoopSettings
  goals: LoopGoal[]
  loop: LoopRunnerState
  runs: LoopRun[]
  proposals: LoopProposal[]
  injectRequests: LoopInjectRequest[]
  // 判断待ちへの人間の回答。回答機能より前の state には無い（無いときは回答 0 件として扱う）
  proposalAnswers?: LoopProposalAnswer[]
  // 人が登録した好み。この機能より前の state には無い（無いときは 0 件として扱う）
  preferences?: LoopPreference[]
}

export type LoopGoalInput = {
  key: string
  objective: string
  scope?: readonly string[]
  constraints?: readonly string[]
  // ISO date（2026-12-01）・ISO datetime・'none'（無期限）。未指定なら settings.goalReviewDays から決める
  reviewAt?: string | null
  // true / false で全体設定を上書きし、省略・undefined は継ぐ
  autoDispatch?: boolean
  permission?: LoopGoalPermission
}

function parseReviewAt(value: string | undefined | null, nowMs: number, defaultDays: number) {
  if (value !== undefined && value !== null && new TextEncoder().encode(value).byteLength > 64) {
    throw loopError(
      'loop_goal_invalid',
      'reviewAt は前後の空白を含めて UTF-8 の64 byte以内にしてください',
    )
  }

  if (value === undefined) {
    return defaultDays === 0 ? null : isoUtc(nowMs + defaultDays * 86_400_000)
  }

  if (value === null || value.trim().toLowerCase() === 'none' || value.trim() === '') {
    return null
  }

  const trimmed = value.trim()
  const parsed = Date.parse(
    /^\d{4}-\d{2}-\d{2}$/u.test(trimmed) ? `${trimmed}T00:00:00.000Z` : trimmed,
  )

  if (!isValidReviewAt(trimmed) || !Number.isFinite(parsed)) {
    throw loopError(
      'loop_goal_invalid',
      `reviewAt は YYYY-MM-DD または ISO datetime、または 'none' にしてください（${trimmed}）`,
    )
  }

  return isoUtc(parsed)
}

function isValidReviewAt(value: string) {
  const datePart = value.slice(0, 10)
  const parsedDate = new Date(`${datePart}T00:00:00.000Z`)
  if (
    !/^\d{4}-\d{2}-\d{2}$/u.test(datePart) ||
    !Number.isFinite(parsedDate.getTime()) ||
    parsedDate.toISOString().slice(0, 10) !== datePart
  ) {
    return false
  }

  if (/^\d{4}-\d{2}-\d{2}$/u.test(value)) {
    return true
  }

  return (
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value) &&
    Number.isFinite(Date.parse(value))
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isValueFrom<T>(values: readonly T[], value: unknown): value is T {
  return values.some((candidate) => {
    return candidate === value
  })
}

// snapshot には生成側が書く field だけ許可する（未知の field 経由で external text が state file から
// evidence 表示・判断 prompt へ入る経路を作らない）
function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]) {
  return Object.keys(value).every((key) => {
    return allowed.includes(key)
  })
}

function isStringArray(value: unknown, limit: number, maxChars: number) {
  return (
    Array.isArray(value) &&
    value.length <= limit &&
    value.every((entry) => {
      return typeof entry === 'string' && entry.trim() !== '' && entry.length <= maxChars
    })
  )
}

function isBoundedText(value: unknown, maxChars: number) {
  return typeof value === 'string' && value.trim() !== '' && value.length <= maxChars
}

function isProposalReferenceUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_PROPOSAL_CONTEXT_URL_CHARS) {
    return false
  }

  try {
    const url = new URL(value)
    return (
      url.protocol === 'https:' &&
      url.hostname !== '' &&
      url.username === '' &&
      url.password === '' &&
      url.hostname !== 'localhost' &&
      !url.hostname.endsWith('.localhost') &&
      !url.hostname.endsWith('.local')
    )
  } catch {
    return false
  }
}

function isProposalQuestionInput(value: unknown): value is LoopProposalQuestionInput {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ['question', 'items', 'choices', 'ask', 'recommendation']) ||
    !isBoundedText(value.question, MAX_PROPOSAL_CONTEXT_TEXT_CHARS) ||
    !Array.isArray(value.items) ||
    value.items.length === 0 ||
    value.items.length > MAX_PROPOSAL_CONTEXT_ITEMS ||
    !Array.isArray(value.choices) ||
    value.choices.length < 2 ||
    value.choices.length > MAX_PROPOSAL_CONTEXT_CHOICES ||
    !isBoundedText(value.ask, MAX_PROPOSAL_CONTEXT_TEXT_CHARS)
  ) {
    return false
  }

  const choiceIds = value.choices.map((choice) => {
    return isRecord(choice) ? choice.id : undefined
  })

  if (
    !value.items.every((item) => {
      return (
        isRecord(item) &&
        hasOnlyKeys(item, ['label', 'url', 'currentState']) &&
        isBoundedText(item.label, 120) &&
        isProposalReferenceUrl(item.url) &&
        isBoundedText(item.currentState, MAX_PROPOSAL_CONTEXT_TEXT_CHARS)
      )
    }) ||
    !value.choices.every((choice) => {
      return (
        isRecord(choice) &&
        hasOnlyKeys(choice, ['id', 'meaning']) &&
        (choice.id === 'a' || choice.id === 'b' || choice.id === 'c') &&
        isBoundedText(choice.meaning, MAX_PROPOSAL_CONTEXT_TEXT_CHARS)
      )
    }) ||
    new Set(choiceIds).size !== choiceIds.length
  ) {
    return false
  }

  if (value.recommendation === null) {
    return true
  }

  return (
    isRecord(value.recommendation) &&
    hasOnlyKeys(value.recommendation, ['choiceId', 'reason']) &&
    choiceIds.includes(value.recommendation.choiceId) &&
    isBoundedText(value.recommendation.reason, MAX_PROPOSAL_CONTEXT_TEXT_CHARS)
  )
}

function isProposalContextInput(value: unknown): value is LoopProposalContextInput {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ['questions']) &&
    Array.isArray(value.questions) &&
    value.questions.length > 0 &&
    value.questions.length <= MAX_PROPOSAL_CONTEXT_QUESTIONS &&
    value.questions.every(isProposalQuestionInput)
  )
}

export function loopError(code: string, message: string) {
  return Object.assign(new Error(`${code}: ${message}`), { code })
}

export function isoUtc(epochMs: number) {
  return new Date(epochMs).toISOString()
}

export function parseIso(value: string | null) {
  if (value === null) {
    return null
  }

  const parsed = Date.parse(value)

  return Number.isNaN(parsed) ? null : parsed
}

// UTC 日のキー（maxRunsPerDay の数えの単位）
export function utcDayKey(epochMs: number) {
  return isoUtc(epochMs).slice(0, 10)
}

export function defaultSettings() {
  return typed<LoopSettings>({
    enabled: false,
    mode: 'active',
    tickMinutes: DEFAULT_TICK_MINUTES,
    maxRunsPerDay: DEFAULT_MAX_RUNS_PER_DAY,
    notifyDecisions: [...DEFAULT_NOTIFY_DECISIONS],
    precheckObservation: true,
    watchdogHours: DEFAULT_WATCHDOG_HOURS,
    digestHourUtc: DEFAULT_DIGEST_HOUR_UTC,
    resetConversationAfterRuns: DEFAULT_RESET_CONVERSATION_AFTER_RUNS,
    goalReviewDays: DEFAULT_GOAL_REVIEW_DAYS,
    goalPatrolMinutes: DEFAULT_GOAL_PATROL_MINUTES,
    proposalTtlHours: DEFAULT_PROPOSAL_TTL_HOURS,
    maxProposalReminders: DEFAULT_MAX_PROPOSAL_REMINDERS,
    autoDispatch: true,
    conversationRead: DEFAULT_CONVERSATION_READ,
    maxInjectsPerDay: DEFAULT_MAX_INJECTS_PER_DAY,
    injectCooldownMinutes: DEFAULT_INJECT_COOLDOWN_MINUTES,
  })
}

export function defaultState() {
  return typed<LoopState>({
    version: LOOP_STATE_VERSION,
    settings: defaultSettings(),
    goals: [],
    loop: {
      lastOccurrenceAt: null,
      lastRunAt: null,
      lastModelRunAt: null,
      lastDigestAt: null,
      conversationRuns: 0,
      goalFingerprints: {},
      observations: [],
      conversationId: null,
      consecutiveFailures: 0,
      failureCooldownUntil: null,
      wakeRequestedAt: null,
    },
    runs: [],
    proposals: [],
    injectRequests: [],
  })
}

export function normalizeGoalInput(
  input: LoopGoalInput,
  nowMs = Date.now(),
  defaultReviewDays = DEFAULT_GOAL_REVIEW_DAYS,
) {
  const key = input.key.trim()
  const objective = input.objective.trim()

  if (!LOOP_GOAL_KEY_PATTERN.test(key)) {
    throw loopError(
      'loop_goal_invalid',
      `goal key は ${LOOP_GOAL_KEY_RULE} にしてください（${key}）`,
    )
  }

  if (objective === '') {
    throw loopError('loop_goal_invalid', 'objective は空にできません')
  }

  if (objective.length > MAX_OBJECTIVE_CHARS) {
    throw loopError(
      'loop_goal_invalid',
      `objective は ${MAX_OBJECTIVE_CHARS} 文字までにしてください`,
    )
  }

  const now = isoUtc(Date.now())

  return typed<LoopGoal>({
    identity: randomUUID(),
    key,
    objective,
    scope: normalizeEntries(input.scope ?? [], MAX_SCOPE_ENTRIES, MAX_SCOPE_CHARS),
    constraints: normalizeEntries(
      input.constraints ?? [],
      MAX_CONSTRAINT_ENTRIES,
      MAX_CONSTRAINT_CHARS,
    ),
    status: 'active',
    createdAt: now,
    updatedAt: now,
    // reviewAt: undefined なら defaultReviewDays（settings.goalReviewDays）から決める。
    // null と 'none' は「無期限」で、既定日数を足し直さない
    reviewAt: parseReviewAt(input.reviewAt, nowMs, defaultReviewDays),
    ...(input.autoDispatch === undefined ? {} : { autoDispatch: input.autoDispatch }),
    ...(input.permission === undefined ? {} : { permission: input.permission }),
    // 作ったばかりの goal は一度も巡査していない（次の patrol inject は updatedAt から数える）
    lastPatrolAt: null,
  })
}

function normalizeEntries(values: readonly string[], limit: number, maxChars: number) {
  if (values.length > limit) {
    throw loopError('loop_goal_invalid', `entry は最大 ${limit} 件にしてください`)
  }

  for (const entry of values) {
    if (entry.trim() === '') {
      throw loopError('loop_goal_invalid', 'entry は空白だけにできません')
    }
    if (entry.length > maxChars) {
      throw loopError('loop_goal_invalid', `entry は最大 ${maxChars} 文字にしてください`)
    }
  }

  return [...values]
}

// plugin の scope prefix から観測 target を決める（unique・sorted）
export function pluginTargetsOf(goals: readonly LoopGoal[], pluginId: string) {
  const targets = new Set<string>()

  for (const goal of goals) {
    for (const scope of goal.scope) {
      const parsed = parseDiscoveryScope(scope)

      if (parsed !== null && parsed.pluginId === pluginId) {
        targets.add(parsed.target)
      }
    }
  }

  return [...targets].sort()
}

function scopeEntriesOfGoal(goal: LoopGoal) {
  const scopes = new Map<string, { pluginId: string; target: string }>()

  for (const scope of goal.scope) {
    const parsed = parseDiscoveryScope(scope)

    if (parsed !== null) {
      scopes.set(`${parsed.pluginId}:${parsed.target}`, parsed)
    }
  }

  return [...scopes.values()].sort((left, right) => {
    const leftKey = `${left.pluginId}:${left.target}`
    const rightKey = `${right.pluginId}:${right.target}`

    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0
  })
}

// fingerprint 計算対象の target（表示・呼び出し向け。scope 間の同一 target は一度だけ返す）
export function scopeTargetsOfGoal(goal: LoopGoal) {
  return [
    ...new Set(
      scopeEntriesOfGoal(goal).map(({ target }) => {
        return target
      }),
    ),
  ].sort()
}

// plugin が target 単位で決める fingerprint（github class は observe.ts の値。title は noise になるので入れない）。
// RepoFingerprint.repo は plugin target 文字列（github class では owner/repo）。legacy caller の pluginId 省略は github。
// 観測に失敗した target は null → 常に「変化あり」として model を呼ぶ側に倒す
export type RepoFingerprint = {
  pluginId?: string
  repo: string
  fingerprint: string | null
  // false は plugin が受理したが maxTargets により観測しなかった対象。null の観測失敗と区別する
  observed?: boolean
}

export function goalFingerprintOf(goal: LoopGoal, repos: readonly RepoFingerprint[]) {
  // class 間で同じ target 文字列を使っても fingerprint を混ぜない。
  // github-only goal は旧 hash 形式を保ち、既存 state の precheck を無効化しない。
  const parts = scopeEntriesOfGoal(goal).flatMap(({ pluginId, target }) => {
    const found = repos.find((entry) => {
      return (entry.pluginId ?? 'github') === pluginId && entry.repo === target
    })

    return found === undefined
      ? []
      : [{ pluginId, target, fingerprint: found.fingerprint, observed: found.observed !== false }]
  })
  // 既存 GitHub adapter の 16 桁 hex と未観測/失敗 sentinel は旧 byte 列を保つ。
  // それ以外の string は GitHub ID の plugin でも tuple 化し、literal unknown 等との衝突を避ける。
  return createHash('sha256')
    .update(
      `${goal.updatedAt}|${createHash('sha256')
        .update(`${goal.objective}\n${goal.constraints.join('\n')}`)
        .digest('hex')
        .slice(0, 16)}|${
        parts.every(({ pluginId, fingerprint }) => {
          return (
            pluginId === 'github' && (fingerprint === null || /^[a-f0-9]{16}$/u.test(fingerprint))
          )
        })
          ? parts
              .map(({ target, fingerprint }) => {
                return `${target}:${fingerprint ?? 'unknown'}`
              })
              .join(';')
          : JSON.stringify(
              parts.map(({ pluginId, target, fingerprint, observed }) => {
                return [pluginId, target, fingerprint, observed]
              }),
            )
      }`,
    )
    .digest('hex')
    .slice(0, 16)
}

export function goalHasUnknownFingerprint(goal: LoopGoal, repos: readonly RepoFingerprint[]) {
  return scopeEntriesOfGoal(goal).some(({ pluginId, target }) => {
    const found = repos.find((entry) => {
      return (entry.pluginId ?? 'github') === pluginId && entry.repo === target
    })

    return found !== undefined && found.observed !== false && found.fingerprint === null
  })
}

export function goalFingerprintsOf(goals: readonly LoopGoal[], repos: readonly RepoFingerprint[]) {
  const fingerprints: Record<string, string> = {}

  for (const goal of goals) {
    fingerprints[goal.key] = goalFingerprintOf(goal, repos)
  }

  return fingerprints
}

// 前回 fingerprint と比較して、model を呼ぶ必要がある goal が 1 つでもあるか（複数 goal を同時に扱う前提）
export function anyGoalChanged(previous: Record<string, string>, current: Record<string, string>) {
  const keys = new Set([...Object.keys(previous), ...Object.keys(current)])

  for (const key of keys) {
    if ((previous[key] ?? '') !== (current[key] ?? '')) {
      return true
    }
  }

  return false
}

// 同じ goal に対する同じ種類の提案は 1 件に寄せる（人間が応答していない間、観測が変わるたびに積み上がらない）。
// 根拠の occurrence key と観測 fingerprint は evidence として proposal に残す
export function proposalKeyOf(input: { goalKeys: readonly string[]; decision: LoopDecision }) {
  return createHash('sha256')
    .update(`${input.decision}|${[...new Set(input.goalKeys)].sort().join(',')}`)
    .digest('hex')
    .slice(0, 16)
}

// 同じ proposal に対する inject request。人間が再度承認すれば index が上がって新しい key になる
export function injectKeyOf(proposalKey: string, index: number) {
  return `loop-inject:${proposalKey}:${index}`
}

// goal patrol request の key。proposal を持たないので proposalKey ではなく goal key から作る
export function goalPatrolKeyOf(goalKey: string, index: number) {
  return `loop-patrol:${goalKey}:${index}`
}

export function reviewPassed(goal: LoopGoal, nowMs: number) {
  const reviewAt = parseIso(goal.reviewAt)

  return reviewAt !== null && reviewAt <= nowMs
}

// patrol の間隔（settings.goalPatrolMinutes から。下限は GOAL_PATROL_MIN_INTERVAL_MS）
export function goalPatrolIntervalMs(settings: LoopSettings) {
  return Math.max(GOAL_PATROL_MIN_INTERVAL_MS, settings.goalPatrolMinutes * 60_000)
}

// cooldown は作業の流れ（goal・proposal）ごとに数える。別の goal の依頼は待たせない
export function lastInjectAtOf(
  requests: readonly LoopInjectRequest[],
  line: { goalKeys: readonly string[]; proposalKey?: string },
) {
  const createdAts = requests.flatMap((entry) => {
    const createdAt =
      (line.proposalKey !== undefined && entry.proposalKey === line.proposalKey) ||
      entry.goalKeys.some((goalKey) => {
        return line.goalKeys.includes(goalKey)
      })
        ? parseIso(entry.createdAt)
        : null

    return createdAt === null ? [] : [createdAt]
  })

  return createdAts.length === 0 ? null : Math.max(...createdAts)
}

// 巡査の配送が試行の上限まで失敗した、いちばん新しい時刻。記録が無ければ null
function lastPatrolFailureAtOf(goalKey: string, requests: readonly LoopInjectRequest[]) {
  const failedAts = requests.flatMap((entry) => {
    const failedAt =
      entry.patrolGoalKey === goalKey && entry.status === 'failed'
        ? parseIso(entry.updatedAt)
        : null

    return failedAt === null ? [] : [failedAt]
  })

  return failedAts.length === 0 ? null : Math.max(...failedAts)
}

// 次の巡査の期限。基準時刻と、配送が上限まで失敗した時刻の、遅いほうから間隔ぶん後。時刻が 1 つも無ければ null。
// 基準時刻は lastPatrolAt → updatedAt → createdAt の順で最初に解析できるもの（一度も巡査していない goal は
// updatedAt から数える）。失敗では lastPatrolAt が進まないので、失敗からも数えないと巡査をすぐ作り直し続ける
export function nextPatrolAtOf(
  goal: LoopGoal,
  requests: readonly LoopInjectRequest[],
  settings: LoopSettings,
) {
  const lastAts = [
    parseIso(goal.lastPatrolAt) ?? parseIso(goal.updatedAt) ?? parseIso(goal.createdAt),
    lastPatrolFailureAtOf(goal.key, requests),
  ].filter((at) => {
    return at !== null
  })

  return lastAts.length === 0 ? null : Math.max(...lastAts) + goalPatrolIntervalMs(settings)
}

// goal の巡査期限到着かどうか。goalPatrolMinutes=0 では never
export function goalPatrolDue(
  goal: LoopGoal,
  requests: readonly LoopInjectRequest[],
  settings: LoopSettings,
  nowMs: number,
) {
  if (settings.goalPatrolMinutes === 0) {
    return false
  }

  const nextAt = nextPatrolAtOf(goal, requests, settings)

  return nextAt === null || nextAt <= nowMs
}

export function utcHour(epochMs: number) {
  return new Date(epochMs).getUTCHours()
}

export function activeGoalsOf(state: LoopState) {
  return state.goals.filter((goal) => {
    return goal.status === 'active'
  })
}

export function tickMinutesOf(settings: LoopSettings) {
  return settings.tickMinutes * 60_000
}

function isGoalShapeFields(value: unknown) {
  if (!isRecord(value)) {
    return false
  }

  return (
    (value.identity === undefined ||
      (typeof value.identity === 'string' && LOOP_GOAL_IDENTITY_PATTERN.test(value.identity))) &&
    typeof value.key === 'string' &&
    LOOP_GOAL_KEY_PATTERN.test(value.key) &&
    typeof value.objective === 'string' &&
    value.objective !== '' &&
    isStringArray(value.scope, MAX_SCOPE_ENTRIES, MAX_SCOPE_CHARS) &&
    isStringArray(value.constraints, MAX_CONSTRAINT_ENTRIES, MAX_CONSTRAINT_CHARS) &&
    (value.status === 'active' || value.status === 'paused' || value.status === 'retired') &&
    typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string'
  )
}

function isGoalShape(value: unknown): value is LoopGoal {
  if (!isRecord(value) || !isGoalShapeFields(value)) {
    return false
  }

  return (
    (value.reviewAt === null || typeof value.reviewAt === 'string') &&
    (value.autoDispatch === undefined || typeof value.autoDispatch === 'boolean') &&
    (value.permission === undefined || isLoopGoalPermission(value.permission)) &&
    (value.lastPatrolAt === null || typeof value.lastPatrolAt === 'string')
  )
}

// proposal を自動承認してよいか。goal ごとの指定（無ければ全体設定）がすべて true のときだけ true。
// 1 件でも false の goal を含む proposal は自動承認しない（goal 別の上書きで全体の上限や cooldown は越えられない）
export function isProposalAutoDispatchAllowed(
  goalKeys: readonly string[],
  goals: readonly LoopGoal[],
  globalAutoDispatch: boolean,
) {
  if (goalKeys.length === 0) {
    return globalAutoDispatch
  }

  return goalKeys.every((key) => {
    return (
      goals.find((entry) => {
        return entry.key === key
      })?.autoDispatch ?? globalAutoDispatch
    )
  })
}

function isBoundedInt(value: unknown, min: number, max: number) {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

// 現行 settings の共通項目
function isSettingsShapeBase(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) {
    return false
  }

  const tickMinutes = value.tickMinutes
  const maxRunsPerDay = value.maxRunsPerDay
  const digestHourUtc = value.digestHourUtc

  return (
    typeof value.enabled === 'boolean' &&
    (value.mode === 'dry_run' || value.mode === 'active') &&
    typeof tickMinutes === 'number' &&
    Number.isInteger(tickMinutes) &&
    tickMinutes >= TICK_MINUTES_MIN &&
    tickMinutes <= TICK_MINUTES_MAX &&
    typeof maxRunsPerDay === 'number' &&
    Number.isInteger(maxRunsPerDay) &&
    maxRunsPerDay >= MAX_RUNS_PER_DAY_MIN &&
    maxRunsPerDay <= MAX_RUNS_PER_DAY_MAX &&
    Array.isArray(value.notifyDecisions) &&
    value.notifyDecisions.length <= LOOP_DECISIONS.length &&
    value.notifyDecisions.every((entry) => {
      return isValueFrom(LOOP_DECISIONS, entry)
    }) &&
    typeof value.precheckObservation === 'boolean' &&
    isBoundedInt(value.watchdogHours, WATCHDOG_HOURS_MIN, WATCHDOG_HOURS_MAX) &&
    (digestHourUtc === null ||
      isBoundedInt(digestHourUtc, DIGEST_HOUR_UTC_MIN, DIGEST_HOUR_UTC_MAX)) &&
    isBoundedInt(value.resetConversationAfterRuns, 0, 1000) &&
    isBoundedInt(value.goalReviewDays, GOAL_REVIEW_DAYS_MIN, GOAL_REVIEW_DAYS_MAX) &&
    isBoundedInt(value.proposalTtlHours, PROPOSAL_TTL_HOURS_MIN, PROPOSAL_TTL_HOURS_MAX) &&
    isBoundedInt(
      value.maxProposalReminders,
      MAX_PROPOSAL_REMINDERS_MIN,
      MAX_PROPOSAL_REMINDERS_MAX,
    ) &&
    (value.autoDispatch === undefined || typeof value.autoDispatch === 'boolean') &&
    (value.conversationRead === undefined || typeof value.conversationRead === 'boolean') &&
    (value.maxInjectsPerDay === undefined ||
      isBoundedInt(value.maxInjectsPerDay, MAX_INJECTS_PER_DAY_MIN, MAX_INJECTS_PER_DAY_MAX)) &&
    (value.injectCooldownMinutes === undefined ||
      isBoundedInt(
        value.injectCooldownMinutes,
        INJECT_COOLDOWN_MINUTES_MIN,
        INJECT_COOLDOWN_MINUTES_MAX,
      ))
  )
}

function isSettingsShape(value: unknown): value is LoopSettings {
  if (!isSettingsShapeBase(value)) {
    return false
  }

  const candidate = value

  return (
    typeof candidate.autoDispatch === 'boolean' &&
    typeof candidate.conversationRead === 'boolean' &&
    isBoundedInt(candidate.maxInjectsPerDay, MAX_INJECTS_PER_DAY_MIN, MAX_INJECTS_PER_DAY_MAX) &&
    isBoundedInt(
      candidate.injectCooldownMinutes,
      INJECT_COOLDOWN_MINUTES_MIN,
      INJECT_COOLDOWN_MINUTES_MAX,
    ) &&
    isBoundedInt(candidate.goalPatrolMinutes, GOAL_PATROL_MINUTES_MIN, GOAL_PATROL_MINUTES_MAX)
  )
}

function isWorkEvidenceShape(value: unknown): value is LoopWorkEvidence {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      'outcome',
      'startedAt',
      'finishedAt',
      'durationMs',
      'attempts',
      'delivery',
      'target',
      'verification',
      'reportRef',
      'modelUsage',
    ])
  ) {
    return false
  }

  if (
    !isValueFrom(LOOP_WORK_OUTCOMES, value.outcome) ||
    value.delivery !== 'worker' ||
    !isCanonicalIsoUtc(value.finishedAt) ||
    !isLoopWorkTargetShape(value.target) ||
    !isLoopWorkVerificationShape(value.verification) ||
    !(value.reportRef === null || isLoopWorkReportRefShape(value.reportRef))
  ) {
    return false
  }

  if (!(value.startedAt === null || isCanonicalIsoUtc(value.startedAt))) {
    return false
  }

  if (!(
    typeof value.attempts === 'number' &&
    Number.isInteger(value.attempts) &&
    value.attempts >= 0
  )) {
    return false
  }

  if (value.startedAt === null) {
    return (
      value.durationMs === null &&
      (value.modelUsage === undefined ||
        value.modelUsage === null ||
        isLoopModelUsageShape(value.modelUsage))
    )
  }

  const durationMs = Date.parse(value.finishedAt) - Date.parse(value.startedAt)

  return (
    value.durationMs === durationMs &&
    durationMs >= 0 &&
    (value.modelUsage === undefined ||
      value.modelUsage === null ||
      isLoopModelUsageShape(value.modelUsage))
  )
}

export function isLoopWorkTargetShape(value: unknown): value is LoopWorkTarget {
  if (!isRecord(value)) return false

  if (value.kind === 'revision' || value.kind === 'fingerprint') {
    return (
      hasOnlyKeys(value, ['kind', 'value']) &&
      isBoundedText(value.value, MAX_WORK_EVIDENCE_VALUE_CHARS)
    )
  }

  return (
    value.kind === 'unknown' &&
    hasOnlyKeys(value, ['kind', 'reason']) &&
    isBoundedText(value.reason, MAX_WORK_EVIDENCE_TEXT_CHARS)
  )
}

export function isLoopWorkVerificationShape(value: unknown): value is LoopWorkVerification {
  if (!isRecord(value)) return false

  if (value.status === 'passed' || value.status === 'failed') {
    return (
      hasOnlyKeys(value, ['status', 'method', 'result']) &&
      isBoundedText(value.method, MAX_WORK_EVIDENCE_TEXT_CHARS) &&
      isBoundedText(value.result, MAX_WORK_EVIDENCE_TEXT_CHARS)
    )
  }

  return (
    value.status === 'unknown' &&
    hasOnlyKeys(value, ['status', 'reason']) &&
    isBoundedText(value.reason, MAX_WORK_EVIDENCE_TEXT_CHARS)
  )
}

function isLoopWorkReportRefShape(value: unknown): value is LoopWorkReportRef {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ['conversationId', 'itemIds']) &&
    typeof value.conversationId === 'number' &&
    Number.isSafeInteger(value.conversationId) &&
    value.conversationId > 0 &&
    Array.isArray(value.itemIds) &&
    value.itemIds.length > 0 &&
    value.itemIds.length <= MAX_WORK_EVIDENCE_REPORT_ITEMS &&
    value.itemIds.every((itemId) => {
      return typeof itemId === 'string' && WORK_EVIDENCE_ITEM_ID_PATTERN.test(itemId)
    }) &&
    new Set(value.itemIds).size === value.itemIds.length
  )
}

function isLoopModelUsageShape(value: unknown): value is LoopModelUsage {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      'models',
      'inputTokens',
      'outputTokens',
      'cacheReadTokens',
      'cacheWriteTokens',
      'totalTokens',
    ])
  ) {
    return false
  }

  const models = value.models
  if (
    !Array.isArray(models) ||
    models.length === 0 ||
    models.length > MAX_SCOPE_ENTRIES ||
    !models.every((model) => {
      return typeof model === 'string' && model.trim() !== ''
    }) ||
    new Set(models).size !== models.length
  ) {
    return false
  }

  return (
    [
      value.inputTokens,
      value.outputTokens,
      value.cacheReadTokens,
      value.cacheWriteTokens,
      value.totalTokens,
    ].every((count) => {
      return isBoundedInt(count, 0, Number.MAX_SAFE_INTEGER)
    }) &&
    typeof value.totalTokens === 'number' &&
    value.totalTokens > 0
  )
}

function isInjectShape(value: unknown): value is LoopInjectRequest {
  if (!isRecord(value)) {
    return false
  }

  const evidenceKey = value.deliveredEvidenceKey
  const patrolGoalKey = value.patrolGoalKey
  if (
    !(evidenceKey === null || isOccurrenceKey(evidenceKey)) ||
    !(
      patrolGoalKey === null ||
      (typeof patrolGoalKey === 'string' && LOOP_GOAL_KEY_PATTERN.test(patrolGoalKey))
    )
  ) {
    return false
  }

  return (
    typeof value.key === 'string' &&
    value.key !== '' &&
    typeof value.proposalKey === 'string' &&
    // 提案を持たない依頼は定期巡査なので、対象の goal が要る
    (value.proposalKey !== '' || patrolGoalKey !== null) &&
    isStringArray(value.goalKeys, MAX_GOALS, 64) &&
    isValueFrom(LOOP_DECISIONS, value.decision) &&
    isValueFrom(LOOP_INJECT_AUTHORIZERS, value.authorizedBy) &&
    typeof value.authorizedAt === 'string' &&
    isValueFrom(LOOP_INJECT_STATUSES, value.status) &&
    typeof value.requestId === 'string' &&
    value.requestId !== '' &&
    typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string' &&
    typeof value.attempts === 'number' &&
    Number.isInteger(value.attempts) &&
    value.attempts >= 0 &&
    (value.injectedAt === null || typeof value.injectedAt === 'string') &&
    (value.verificationAcknowledgedAt === null ||
      isCanonicalIsoUtc(value.verificationAcknowledgedAt)) &&
    (value.lastError === null ||
      (typeof value.lastError === 'string' && value.lastError.length <= MAX_INJECT_ERROR_CHARS)) &&
    (value.startedAt === undefined ||
      value.startedAt === null ||
      isCanonicalIsoUtc(value.startedAt)) &&
    (value.workOutcome === undefined ||
      value.workOutcome === null ||
      isValueFrom(LOOP_WORK_OUTCOMES, value.workOutcome)) &&
    (value.workEvidence === undefined ||
      value.workEvidence === null ||
      isWorkEvidenceShape(value.workEvidence)) &&
    (value.stall === undefined || value.stall === null || isInjectStallShape(value.stall))
  )
}

function isInjectStallShape(value: unknown) {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ['kind', 'operation', 'detectedAt', 'elapsedMs']) &&
    typeof value.kind === 'string' &&
    Object.hasOwn(LOOP_STALL_LABELS, value.kind) &&
    isBoundedText(value.operation, 32) &&
    isCanonicalIsoUtc(value.detectedAt) &&
    isBoundedInt(value.elapsedMs, 0, Number.MAX_SAFE_INTEGER)
  )
}

function isRunShapeBase(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) {
    return false
  }

  return (
    typeof value.occurrenceKey === 'string' &&
    value.occurrenceKey !== '' &&
    typeof value.plannedAt === 'string' &&
    typeof value.decidedAt === 'string' &&
    isValueFrom(LOOP_DECISIONS, value.decision) &&
    typeof value.reason === 'string' &&
    typeof value.summary === 'string' &&
    isStringArray(value.goalKeys, MAX_GOALS, 64) &&
    typeof value.missedOccurrences === 'number' &&
    Number.isInteger(value.missedOccurrences) &&
    value.missedOccurrences >= 0 &&
    typeof value.dispatched === 'boolean' &&
    isStringArray(value.observedRepos, MAX_SCOPE_ENTRIES, MAX_SCOPE_CHARS) &&
    isStringArray(value.observationGaps, MAX_CONSTRAINT_ENTRIES, MAX_CONSTRAINT_CHARS)
  )
}

function isRunShape(value: unknown): value is LoopRun {
  if (!isRunShapeBase(value)) {
    return false
  }

  return (
    (value.source === 'model' || value.source === 'precheck') &&
    isConversationReads(value.conversationReads)
  )
}

function isConversationReads(value: unknown): value is LoopConversationReads {
  if (!isRecord(value)) {
    return false
  }

  return (
    typeof value.calls === 'number' &&
    Number.isInteger(value.calls) &&
    value.calls >= 0 &&
    typeof value.entries === 'number' &&
    Number.isInteger(value.entries) &&
    value.entries >= 0 &&
    typeof value.chars === 'number' &&
    Number.isInteger(value.chars) &&
    value.chars >= 0
  )
}

function isProposalContextShape(value: unknown): value is LoopProposalContext {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ['observedAt', 'checkedAt', 'questions']) ||
    !isCanonicalIsoUtc(value.observedAt) ||
    !isCanonicalIsoUtc(value.checkedAt) ||
    !Array.isArray(value.questions) ||
    value.questions.length === 0 ||
    value.questions.length > MAX_PROPOSAL_CONTEXT_QUESTIONS
  ) {
    return false
  }

  return value.questions.every((question) => {
    if (
      !isRecord(question) ||
      !hasOnlyKeys(question, [
        'question',
        'items',
        'choices',
        'ask',
        'recommendation',
        'status',
        'statusReason',
        'statusReasonCode',
        'manuallyReviewedAt',
      ]) ||
      !Array.isArray(question.items) ||
      !Object.prototype.hasOwnProperty.call(question, 'recommendation') ||
      !isValueFrom(['active', 'stale', 'resolved'], question.status) ||
      (question.statusReason !== null && !isBoundedText(question.statusReason, 300)) ||
      !isValueFrom(
        ['decision-relevant-change', 'reference-resolved', 'manual-review', null],
        question.statusReasonCode,
      ) ||
      (question.manuallyReviewedAt !== null && !isCanonicalIsoUtc(question.manuallyReviewedAt))
    ) {
      return false
    }

    if (
      !isProposalQuestionInput({
        question: question.question,
        items: question.items.map((item) => {
          if (!isRecord(item)) {
            return item
          }

          return { label: item.label, url: item.url, currentState: item.currentState }
        }),
        choices: question.choices,
        ask: question.ask,
        recommendation: question.recommendation,
      }) &&
      // 項目も選択肢も無い stale な旧質問は、そのまま受け付ける
      !(
        question.status === 'stale' &&
        question.items.length === 0 &&
        Array.isArray(question.choices) &&
        question.choices.length === 0 &&
        question.recommendation === null &&
        isBoundedText(question.question, MAX_PROPOSAL_CONTEXT_TEXT_CHARS) &&
        isBoundedText(question.ask, MAX_PROPOSAL_CONTEXT_TEXT_CHARS)
      )
    ) {
      return false
    }

    return question.items.every((item) => {
      return (
        isRecord(item) &&
        hasOnlyKeys(item, [
          'label',
          'url',
          'observedState',
          'currentState',
          'baselineKey',
          'checkedAt',
          'status',
          'verification',
        ]) &&
        isBoundedText(item.label, 120) &&
        isProposalReferenceUrl(item.url) &&
        isBoundedText(item.observedState, MAX_PROPOSAL_CONTEXT_TEXT_CHARS) &&
        isBoundedText(item.currentState, MAX_PROPOSAL_CONTEXT_TEXT_CHARS) &&
        (item.baselineKey === null || isBoundedText(item.baselineKey, 200)) &&
        (item.checkedAt === null || isCanonicalIsoUtc(item.checkedAt)) &&
        isValueFrom(['active', 'stale', 'resolved'], item.status) &&
        isProposalVerificationShape(item.verification)
      )
    })
  })
}

function isProposalVerificationShape(value: unknown): value is LoopProposalVerification {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ['status', 'lastAttemptAt', 'lastVerifiedAt', 'failureCode']) ||
    !isValueFrom(['verified', 'unavailable', 'unsupported', 'review_required'], value.status) ||
    (value.lastAttemptAt !== null && !isCanonicalIsoUtc(value.lastAttemptAt)) ||
    (value.lastVerifiedAt !== null && !isCanonicalIsoUtc(value.lastVerifiedAt))
  ) {
    return false
  }

  return isValueFrom(
    [
      'timeout',
      'transport_error',
      'authentication_or_permission',
      'target_missing_or_inaccessible',
      'command_failed',
      'invalid_response',
      'unsupported_reference',
      null,
    ],
    value.failureCode,
  )
}

function isProposalFields(value: Record<string, unknown>) {
  return (
    typeof value.key === 'string' &&
    value.key !== '' &&
    isValueFrom(LOOP_DECISIONS, value.decision) &&
    isStringArray(value.goalKeys, MAX_GOALS, 64) &&
    typeof value.reason === 'string' &&
    typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string' &&
    (value.lastReminderAt === null || typeof value.lastReminderAt === 'string') &&
    typeof value.reminders === 'number' &&
    Number.isInteger(value.reminders) &&
    value.reminders >= 0 &&
    typeof value.expiresAt === 'string' &&
    isValueFrom(LOOP_PROPOSAL_STATUSES, value.status) &&
    isStringArray(value.evidenceOccurrenceKeys, MAX_PROPOSAL_EVIDENCE_KEYS, 64)
  )
}

function isProposalClosureShape(value: unknown) {
  return (
    value === undefined ||
    (isRecord(value) &&
      hasOnlyKeys(value, ['at', 'by', 'reason']) &&
      typeof value.at === 'string' &&
      isValueFrom(LOOP_PROPOSAL_CLOSERS, value.by) &&
      typeof value.reason === 'string' &&
      value.reason.length <= MAX_REASON_CHARS)
  )
}

function isProposalShape(value: unknown): value is LoopProposal {
  return (
    isRecord(value) &&
    isProposalFields(value) &&
    isProposalContextShape(value.context) &&
    isProposalClosureShape(value.closure)
  )
}

function isNullableCanonicalIso(value: unknown) {
  return value === null || isCanonicalIsoUtc(value)
}

function isProposalAnswerDeliveryShape(value: unknown) {
  return (
    isRecord(value) &&
    (value.workOutcome === undefined ||
      value.workOutcome === null ||
      isValueFrom(LOOP_WORK_OUTCOMES, value.workOutcome)) &&
    hasOnlyKeys(value, [
      'status',
      'attempts',
      'lastAttemptAt',
      'nextAttemptAt',
      'deliveredAt',
      'lastError',
      'responseItemId',
      'workOutcome',
    ]) &&
    isValueFrom(LOOP_PROPOSAL_ANSWER_DELIVERY_STATUSES, value.status) &&
    isBoundedInt(value.attempts, 0, MAX_PROPOSAL_ANSWER_DELIVERY_ATTEMPTS) &&
    isNullableCanonicalIso(value.lastAttemptAt) &&
    isNullableCanonicalIso(value.nextAttemptAt) &&
    isNullableCanonicalIso(value.deliveredAt) &&
    (value.lastError === null || isBoundedText(value.lastError, MAX_INJECT_ERROR_CHARS)) &&
    (value.responseItemId === null || isBoundedText(value.responseItemId, 256))
  )
}

function isProposalAnswerShape(value: unknown): value is LoopProposalAnswer {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      'id',
      'requestId',
      'proposalKey',
      'proposalCreatedAts',
      'itemId',
      'questionId',
      'questionNumber',
      'question',
      'ask',
      'targets',
      'choices',
      'choiceId',
      'text',
      'supersedes',
      'unansweredQuestions',
      'answeredAt',
      'delivery',
    ])
  ) {
    return false
  }

  const choices = value.choices
  const choiceIds = Array.isArray(choices)
    ? choices.map((choice) => {
        return isRecord(choice) ? choice.id : undefined
      })
    : []
  const text = value.text

  return (
    typeof value.id === 'string' &&
    PROPOSAL_ANSWER_ID_PATTERN.test(value.id) &&
    typeof value.requestId === 'string' &&
    PROPOSAL_ANSWER_REQUEST_ID_PATTERN.test(value.requestId) &&
    typeof value.proposalKey === 'string' &&
    value.proposalKey !== '' &&
    Array.isArray(value.proposalCreatedAts) &&
    value.proposalCreatedAts.length > 0 &&
    value.proposalCreatedAts.length <= MAX_PROPOSALS_KEPT &&
    value.proposalCreatedAts.every((createdAt) => {
      return typeof createdAt === 'string' && createdAt !== ''
    }) &&
    isBoundedText(value.itemId, 512) &&
    value.itemId !== '' &&
    typeof value.questionId === 'string' &&
    PROPOSAL_QUESTION_ID_PATTERN.test(value.questionId) &&
    isBoundedInt(value.questionNumber, 1, MAX_PROPOSAL_CONTEXT_QUESTIONS) &&
    isBoundedText(value.question, MAX_PROPOSAL_CONTEXT_TEXT_CHARS) &&
    isBoundedText(value.ask, MAX_PROPOSAL_CONTEXT_TEXT_CHARS) &&
    Array.isArray(value.targets) &&
    value.targets.length <= MAX_PROPOSAL_CONTEXT_ITEMS &&
    value.targets.every((target) => {
      return (
        isRecord(target) &&
        hasOnlyKeys(target, ['label', 'url', 'currentState', 'checkedAt']) &&
        isBoundedText(target.label, 120) &&
        isBoundedText(target.url, MAX_PROPOSAL_CONTEXT_URL_CHARS) &&
        isBoundedText(target.currentState, MAX_PROPOSAL_CONTEXT_TEXT_CHARS) &&
        isNullableCanonicalIso(target.checkedAt)
      )
    }) &&
    Array.isArray(choices) &&
    choices.length >= 2 &&
    choices.length <= MAX_PROPOSAL_CONTEXT_CHOICES &&
    choices.every((choice) => {
      return (
        isRecord(choice) &&
        hasOnlyKeys(choice, ['id', 'meaning']) &&
        (choice.id === 'a' || choice.id === 'b' || choice.id === 'c') &&
        isBoundedText(choice.meaning, MAX_PROPOSAL_CONTEXT_TEXT_CHARS)
      )
    }) &&
    new Set(choiceIds).size === choiceIds.length &&
    (value.choiceId === null || choiceIds.includes(value.choiceId)) &&
    typeof text === 'string' &&
    text.length <= MAX_PROPOSAL_ANSWER_TEXT_CHARS &&
    // 選択肢を選ばない回答は自由記述が必須（空の回答を Main 会話へ送らない）
    (value.choiceId !== null || text.trim() !== '') &&
    (value.supersedes === null ||
      (typeof value.supersedes === 'string' &&
        PROPOSAL_ANSWER_ID_PATTERN.test(value.supersedes))) &&
    Array.isArray(value.unansweredQuestions) &&
    value.unansweredQuestions.length < MAX_PROPOSAL_CONTEXT_QUESTIONS &&
    value.unansweredQuestions.every((question) => {
      return (
        isRecord(question) &&
        hasOnlyKeys(question, ['questionId', 'questionNumber', 'ask']) &&
        typeof question.questionId === 'string' &&
        PROPOSAL_QUESTION_ID_PATTERN.test(question.questionId) &&
        isBoundedInt(question.questionNumber, 1, MAX_PROPOSAL_CONTEXT_QUESTIONS) &&
        isBoundedText(question.ask, MAX_PROPOSAL_CONTEXT_TEXT_CHARS)
      )
    }) &&
    isCanonicalIsoUtc(value.answeredAt) &&
    isProposalAnswerDeliveryShape(value.delivery)
  )
}

function isProposalAnswersShape(value: unknown) {
  if (value === undefined) {
    return true
  }

  if (
    !Array.isArray(value) ||
    value.length > MAX_PROPOSAL_ANSWERS_KEPT ||
    !value.every(isProposalAnswerShape)
  ) {
    return false
  }

  const ids = value.map((answer) => {
    return answer.id
  })
  const requestIds = value.map((answer) => {
    return answer.requestId
  })

  return new Set(ids).size === ids.length && new Set(requestIds).size === requestIds.length
}

function isGoalFingerprints(value: unknown) {
  if (!isRecord(value)) {
    return false
  }

  return Object.entries(value).every(([key, fingerprint]) => {
    return (
      LOOP_GOAL_KEY_PATTERN.test(key) && typeof fingerprint === 'string' && fingerprint.length <= 64
    )
  })
}

// loop の現在の形を検証する
function isLoopBase(loop: Record<string, unknown>) {
  return (
    (loop.lastOccurrenceAt === null || typeof loop.lastOccurrenceAt === 'string') &&
    (loop.lastRunAt === null || typeof loop.lastRunAt === 'string') &&
    (loop.conversationId === null ||
      (typeof loop.conversationId === 'number' &&
        Number.isInteger(loop.conversationId) &&
        loop.conversationId >= 1)) &&
    typeof loop.consecutiveFailures === 'number' &&
    Number.isInteger(loop.consecutiveFailures) &&
    loop.consecutiveFailures >= 0 &&
    (loop.failureCooldownUntil === null || typeof loop.failureCooldownUntil === 'string') &&
    (loop.wakeRequestedAt === undefined ||
      loop.wakeRequestedAt === null ||
      typeof loop.wakeRequestedAt === 'string')
  )
}

// state の body を検証する
function isStateBodyShape(
  value: Record<string, unknown>,
  settingsOk: (candidate: unknown) => boolean,
  runsOk: (candidate: unknown) => boolean,
  goalOk: (candidate: unknown) => boolean,
  proposalOk: (candidate: unknown) => boolean = isProposalShape,
) {
  const loop = value.loop

  return (
    settingsOk(value.settings) &&
    Array.isArray(value.goals) &&
    value.goals.length <= MAX_GOALS &&
    value.goals.every(goalOk) &&
    isRecord(loop) &&
    isLoopBase(loop) &&
    (loop.lastModelRunAt === null || typeof loop.lastModelRunAt === 'string') &&
    (loop.lastDigestAt === null || typeof loop.lastDigestAt === 'string') &&
    isBoundedInt(loop.conversationRuns, 0, 100000) &&
    isGoalFingerprints(loop.goalFingerprints) &&
    Array.isArray(value.runs) &&
    value.runs.every(runsOk) &&
    Array.isArray(value.proposals) &&
    value.proposals.every(proposalOk)
  )
}

function isNullableCount(value: unknown) {
  return (
    value === null ||
    (typeof value === 'number' &&
      Number.isInteger(value) &&
      value >= 0 &&
      value <= OBSERVATION_SNAPSHOT_ITEMS_MAX)
  )
}

// fingerprint がある repo は issue / pull の両方を観測でき、件数と number list が一致する。
function isRepoSnapshotCountsConsistent(value: Record<string, unknown>) {
  const issueNumbers = value.issueNumbers
  const prNumbers = value.prNumbers

  return (
    Array.isArray(issueNumbers) &&
    Array.isArray(prNumbers) &&
    (value.openIssues === null
      ? issueNumbers.length === 0
      : value.openIssues === issueNumbers.length) &&
    (value.openPrs === null ? prNumbers.length === 0 : value.openPrs === prNumbers.length) &&
    (value.openPrs === null
      ? value.draftPrs === null
      : typeof value.openPrs === 'number' &&
        typeof value.draftPrs === 'number' &&
        value.draftPrs <= value.openPrs) &&
    (value.fingerprint === null ||
      (value.openIssues !== null && value.openPrs !== null && value.draftPrs !== null))
  )
}

// snapshot の number list は number 文字列だけ（title・`(draft)` などの飾りは入れない）
function isNumberStrings(value: unknown) {
  return (
    Array.isArray(value) &&
    value.length <= OBSERVATION_SNAPSHOT_ITEMS_MAX &&
    value.every((entry) => {
      return typeof entry === 'string' && SNAPSHOT_NUMBER_PATTERN.test(entry)
    })
  )
}

const REPO_SNAPSHOT_KEYS = [
  'repo',
  'openIssues',
  'openPrs',
  'draftPrs',
  'issueNumbers',
  'prNumbers',
  'mergedPrNumbers',
  'closedPrNumbers',
  'fingerprint',
] as const
const SNAPSHOT_FINGERPRINT_PATTERN = /^[a-f0-9]{16}$/u

function isRepoSnapshotShape(value: unknown): value is LoopRepoSnapshot {
  if (!isRecord(value)) {
    return false
  }

  if (!hasOnlyKeys(value, REPO_SNAPSHOT_KEYS)) {
    return false
  }

  return (
    typeof value.repo === 'string' &&
    value.repo.length <= MAX_GITHUB_SCOPE_REPO_CHARS &&
    GITHUB_SCOPE_REPO_PATTERN.test(value.repo) &&
    isNullableCount(value.openIssues) &&
    isNullableCount(value.openPrs) &&
    isNullableCount(value.draftPrs) &&
    isNumberStrings(value.issueNumbers) &&
    isNumberStrings(value.prNumbers) &&
    // closed PR list は両方そろって初めて区別でき、片方だけは生成側の不整合
    ((value.mergedPrNumbers === undefined && value.closedPrNumbers === undefined) ||
      (value.mergedPrNumbers !== undefined &&
        value.closedPrNumbers !== undefined &&
        isNumberStrings(value.mergedPrNumbers) &&
        isNumberStrings(value.closedPrNumbers))) &&
    isRepoSnapshotCountsConsistent(value) &&
    (value.fingerprint === null ||
      (typeof value.fingerprint === 'string' &&
        SNAPSHOT_FINGERPRINT_PATTERN.test(value.fingerprint)))
  )
}

// 壊れた snapshot は loop_state_invalid にする（migration で黙って捨てない）
export function isObservationsShape(value: unknown): value is LoopObservationSnapshot[] {
  if (!Array.isArray(value) || value.length > OBSERVATION_SNAPSHOTS_MAX) {
    return false
  }

  return value.every((entry) => {
    if (!isRecord(entry)) {
      return false
    }

    if (!hasOnlyKeys(entry, ['occurrenceKey', 'observedAt', 'repos'])) {
      return false
    }

    return (
      isOccurrenceKey(entry.occurrenceKey) &&
      isCanonicalIsoUtc(entry.observedAt) &&
      Array.isArray(entry.repos) &&
      entry.repos.length <= OBSERVATION_SNAPSHOT_REPOS_MAX &&
      entry.repos.every(isRepoSnapshotShape)
    )
  })
}

const PREFERENCE_ID_PATTERN = /^pref-[0-9a-f]{8}$/u

function isPreferenceId(value: unknown) {
  return typeof value === 'string' && PREFERENCE_ID_PATTERN.test(value)
}

// 改行や制御文字があると、判断 prompt の別の節に見える行を作れてしまう
function isPreferenceText(value: unknown) {
  return (
    typeof value === 'string' &&
    value.trim() !== '' &&
    value.length <= MAX_PREFERENCE_TEXT_CHARS &&
    !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)
  )
}

export function preferenceTextOf(name: string, value: string) {
  const text = value.trim()

  if (!isPreferenceText(text)) {
    throw loopError(
      'loop_preference_invalid',
      `${name} は、改行を含まない 1〜${MAX_PREFERENCE_TEXT_CHARS} 文字にしてください`,
    )
  }

  return text
}

function isPreferenceShape(value: unknown): value is LoopPreference {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, [
      'id',
      'text',
      'source',
      'supersedes',
      'createdAt',
      'endedAt',
      'retireReason',
    ]) &&
    isPreferenceId(value.id) &&
    isPreferenceText(value.text) &&
    isPreferenceText(value.source) &&
    (value.supersedes === null || isPreferenceId(value.supersedes)) &&
    isCanonicalIsoUtc(value.createdAt) &&
    (value.endedAt === null || isCanonicalIsoUtc(value.endedAt)) &&
    (value.retireReason === null ||
      (value.endedAt !== null && isPreferenceText(value.retireReason)))
  )
}

export function activePreferencesOf(preferences: readonly LoopPreference[] | undefined) {
  return (preferences ?? []).filter((preference) => {
    return preference.endedAt === null
  })
}

function isPreferencesShape(value: unknown) {
  if (value === undefined) {
    return true
  }

  if (
    !Array.isArray(value) ||
    value.length > MAX_PREFERENCES_KEPT ||
    !value.every(isPreferenceShape)
  ) {
    return false
  }

  const ids = value.map((preference) => {
    return preference.id
  })

  return (
    new Set(ids).size === ids.length && activePreferencesOf(value).length <= MAX_ACTIVE_PREFERENCES
  )
}

// inject request の list 検査
function isInjectRequestsShape(value: unknown, entryOk: (candidate: unknown) => boolean) {
  return Array.isArray(value) && value.length <= MAX_INJECTS_KEPT && value.every(entryOk)
}

export function isLoopStateShape(value: unknown): value is LoopState {
  if (!isRecord(value) || value.version !== LOOP_STATE_VERSION) {
    return false
  }

  if (!isStateBodyShape(value, isSettingsShape, isRunShape, isGoalShape, isProposalShape)) {
    return false
  }

  if (!isRecord(value.loop) || !isObservationsShape(value.loop.observations)) {
    return false
  }

  if (!isProposalAnswersShape(value.proposalAnswers) || !isPreferencesShape(value.preferences)) {
    return false
  }

  return isInjectRequestsShape(value.injectRequests, isInjectShape)
}

export type DecisionParse = {
  decision: LoopDecision
  reason: string
  summary: string
  parsed: boolean
  proposalContext: LoopProposalContextInput | null
  proposalClosures: LoopProposalClosureInput[]
}

type LoopProposalClosureInput = {
  key: string
  createdAt: string
  updatedAt: string
  reason: string
}

const DECISION_LINE_PATTERN = /^DECISION:\s*([A-Za-z_]+)\s*$/imu
const REASON_LINE_PATTERN = /^REASON:\s*(.*)$/u
const REQUEST_CONTEXT_LINE_PATTERN = /^REQUEST_CONTEXT:\s*(.*)$/u
const PROPOSAL_CLOSES_LINE_PATTERN = /^PROPOSAL_CLOSES:\s*(.*)$/u

function isProposalClosureInput(value: unknown): value is LoopProposalClosureInput {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ['key', 'createdAt', 'updatedAt', 'reason']) &&
    isBoundedText(value.key, 128) &&
    isCanonicalIsoUtc(value.createdAt) &&
    isCanonicalIsoUtc(value.updatedAt) &&
    isBoundedText(value.reason, MAX_REASON_CHARS)
  )
}

// model の answer から DECISION / REASON を読む。形式が無ければ decision = 'invalid'

export function parseDecision(text: string) {
  const lines = text.split(/\r?\n/u)
  let decisionIndex = -1
  let token = ''
  const requestContextIndexes = lines.flatMap((line, index) => {
    return line.startsWith('REQUEST_CONTEXT:') ? [index] : []
  })
  let proposalContext: LoopProposalContextInput | null = null
  let proposalContextError: string | null = null
  const proposalClosuresIndexes = lines.flatMap((line, index) => {
    return line.startsWith('PROPOSAL_CLOSES:') ? [index] : []
  })
  let proposalClosures: LoopProposalClosureInput[] = []

  if (proposalClosuresIndexes.length > 1) {
    return typed<DecisionParse>({
      decision: 'invalid',
      reason: 'PROPOSAL_CLOSES 行が複数あります',
      summary: '',
      parsed: false,
      proposalContext: null,
      proposalClosures: [],
    })
  }

  if (proposalClosuresIndexes.length === 1) {
    try {
      const parsedClosures: unknown = JSON.parse(
        PROPOSAL_CLOSES_LINE_PATTERN.exec(lines[proposalClosuresIndexes[0] ?? -1] ?? '')?.[1] ?? '',
      )
      if (
        !Array.isArray(parsedClosures) ||
        parsedClosures.length > MAX_OPEN_PROPOSALS ||
        !parsedClosures.every(isProposalClosureInput) ||
        new Set(
          parsedClosures.map((closure) => {
            return closure.key
          }),
        ).size !== parsedClosures.length
      ) {
        throw new Error('invalid proposal closures')
      }
      proposalClosures = parsedClosures
    } catch {
      return typed<DecisionParse>({
        decision: 'invalid',
        reason: 'PROPOSAL_CLOSES の形式が不正です',
        summary: '',
        parsed: false,
        proposalContext: null,
        proposalClosures: [],
      })
    }
  }

  if (requestContextIndexes.length === 1) {
    const rawContext =
      REQUEST_CONTEXT_LINE_PATTERN.exec(lines[requestContextIndexes[0] ?? -1] ?? '')?.[1] ?? ''

    if (rawContext.length <= MAX_PROPOSAL_CONTEXT_CHARS) {
      try {
        const parsedContext: unknown = JSON.parse(rawContext)
        if (isProposalContextInput(parsedContext)) {
          proposalContext = parsedContext
        } else if (isRecord(parsedContext) && Array.isArray(parsedContext.questions)) {
          for (const [index, question] of parsedContext.questions.entries()) {
            if (
              isRecord(question) &&
              Array.isArray(question.items) &&
              question.items.length > MAX_PROPOSAL_CONTEXT_ITEMS
            ) {
              proposalContextError = `REQUEST_CONTEXT の質問 ${index + 1} は対象が ${question.items.length} 件です（上限 ${MAX_PROPOSAL_CONTEXT_ITEMS} 件）`
              break
            }
          }
        }
      } catch {
        // invalid output is rejected below for proposal decisions
      }
    }
  }

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const matched = DECISION_LINE_PATTERN.exec(lines[index] ?? '')

    if (matched?.[1] !== undefined) {
      decisionIndex = index
      token = matched[1].toLowerCase()

      break
    }
  }

  const summary = lines
    .filter((line, index) => {
      return (
        index !== decisionIndex &&
        !REASON_LINE_PATTERN.test(line) &&
        !line.startsWith('REQUEST_CONTEXT:') &&
        !line.startsWith('PROPOSAL_CLOSES:')
      )
    })
    .map((line) => {
      return line.trim()
    })
    .filter((line) => {
      return line !== ''
    })
    .join('\n')
    .slice(0, MAX_SUMMARY_CHARS)

  if (decisionIndex < 0) {
    return typed<DecisionParse>({
      decision: 'invalid',
      reason: 'DECISION 行がありません',
      summary,
      parsed: false,
      proposalContext: null,
      proposalClosures,
    })
  }

  const decision = isValueFrom(LOOP_DECISIONS, token) ? token : undefined

  if (decision === undefined) {
    return typed<DecisionParse>({
      decision: 'invalid',
      reason: `unknown decision: ${token.slice(0, 40)}`,
      summary,
      parsed: false,
      proposalContext: null,
      proposalClosures,
    })
  }

  if (
    PROPOSAL_DECISIONS.includes(decision) &&
    (requestContextIndexes.length !== 1 || proposalContext === null)
  ) {
    return typed<DecisionParse>({
      decision: 'invalid',
      reason: proposalContextError ?? 'proposal に必要な REQUEST_CONTEXT の形式が不正です',
      summary,
      parsed: false,
      proposalContext: null,
      proposalClosures,
    })
  }

  const reasonLine = lines.slice(decisionIndex + 1).find((line) => {
    return REASON_LINE_PATTERN.test(line)
  })
  const reason = (
    reasonLine === undefined ? '' : (REASON_LINE_PATTERN.exec(reasonLine)?.[1] ?? '')
  ).trim()

  return typed<DecisionParse>({
    decision,
    reason: reason === '' ? 'REASON 行がありません' : reason.slice(0, MAX_REASON_CHARS),
    summary,
    parsed: true,
    proposalContext,
    proposalClosures,
  })
}
