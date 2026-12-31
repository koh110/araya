// `araya loop` CLI。loop の goal・settings・判断 run を人間が確認・変更する入口。
// 常駐 process と同時に動かす（state の read-modify-write は store.ts の lock で直列化する）。

import {
  DEFAULT_MAX_RUNS_PER_DAY,
  DEFAULT_TICK_MINUTES,
  LOOP_DECISIONS,
  INJECT_COOLDOWN_MINUTES_MAX,
  MAX_GOAL_EVIDENCE_DELIVERIES,
  OBSERVATION_SNAPSHOTS_KEPT,
  INJECT_COOLDOWN_MINUTES_MIN,
  MAX_GOALS,
  MAX_INJECTS_KEPT,
  MAX_INJECTS_PER_DAY_MAX,
  MAX_INJECTS_PER_DAY_MIN,
  MAX_INJECT_ATTEMPTS,
  MAX_RUNS_KEPT,
  LOOP_STALL_LABELS,
  TICK_MINUTES_MAX,
  TICK_MINUTES_MIN,
  classifyWorkFollowUp,
  goalEvidenceDeltaText,
  isoUtc,
  parseIso,
  type LoopGoalEvidence,
  type LoopGoalEvidenceDelta,
  type LoopDecision,
  type LoopGoal,
  type LoopGoalStatus,
  type LoopInjectRequest,
  type LoopModelUsage,
  type LoopProposal,
  isLoopGoalPermission,
  isLoopProposalExpired,
  isLoopProposalPending,
  type LoopSettings,
  type LoopState,
  MAX_ACTIVE_PREFERENCES,
  activePreferencesOf,
  type LoopPreference,
} from '../loop/model.ts'
import {
  enqueueLoopInject,
  goalEvidenceOf,
  purgeGoal,
  readLoopState,
  reviewLoopProposal,
  resolveProposal,
  resetSchedule,
  setGoal,
  setGoalStatus,
  updateGoal,
  updateSettings,
  loopStateFilePath,
  type LoopGoalUpdatePatch,
  type LoopGoalPurge,
  recordPreference,
  retirePreference,
} from '../loop/store.ts'
import { loopImprovementsText } from '../loop/improvements.ts'
import { renderProposalContext } from '../loop/proposal-context.ts'
import { typed } from '../typed.ts'

// proposal history が 1 画面に出す closed 件数（表示の bound。state の保持 bound は loop/model.ts の MAX_PROPOSALS_KEPT = 50）
const PROPOSAL_HISTORY_SHOWN = 5

export type LoopCommandDependencies = {
  dataDir: string
  stdout: (text: string) => void
  nowMs: () => number
}

export type ParsedLoopArguments = {
  positionals: string[]
  options: Record<string, string>
}

export function parseLoopArguments(args: readonly string[]) {
  const positionals: string[] = []
  const options: Record<string, string> = {}

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]

    if (arg === undefined) {
      continue
    }

    if (!arg.startsWith('--')) {
      positionals.push(arg)

      continue
    }

    const name = arg.slice(2)
    const value = args[index + 1]

    if (value === undefined || value.startsWith('--')) {
      throw new Error(`loop_invalid_argument: --${name} は値が必要です`)
    }

    options[name] = value
    index += 1
  }

  return typed<ParsedLoopArguments>({ positionals, options })
}

const GOAL_WRITE_OPTIONS = [
  'key',
  'objective',
  'scope',
  'constraint',
  'constraint-append',
  'review-at',
  'auto-dispatch',
  'permission',
  'data-dir',
]
const SETTINGS_SET_OPTIONS = [
  'enabled',
  'mode',
  'tick-minutes',
  'max-runs-per-day',
  'notify-decisions',
  'precheck',
  'watchdog-hours',
  'digest-hour-utc',
  'reset-conversation-after-runs',
  'goal-review-days',
  'goal-patrol-minutes',
  'proposal-ttl-hours',
  'max-proposal-reminders',
  'auto-dispatch',
  'conversation-read',
  'max-injects-per-day',
  'inject-cooldown-minutes',
  'data-dir',
]

const GOAL_UPDATE_HELP = [
  'araya loop goal update --key <key> [変更する項目...]',
  '  変更する項目は 1 つ以上必要です。指定しなかった項目は変わりません。',
  '  --objective "<目的>"          目的を置き換える',
  '  --scope <a,b,...>            scope を置き換える（JSON 配列 ["a","b"] も可）',
  '  --constraint <a,b,...>       constraints を**全置換**する（既存の制約は消える。JSON 配列も可）',
  '  --constraint-append <a,b,...> 既存の constraints に追記する（重複は足さない）',
  '  --review-at <YYYY-MM-DD|ISO datetime|none>  review 期限（none で無期限）',
  '  --auto-dispatch <true|false|inherit>  この goal の proposal を自動承認するか（inherit で全体設定を継ぐ）',
  '  --permission <read|branch_pr|inherit>  inject で許す操作。read は読むだけ、branch_pr は branch への commit・push と draft PR まで（merge・deploy はどちらも不可。inherit で未指定へ戻す）',
  '  --data-dir <path>            state の場所を明示する（通常は不要）',
  '  --constraint と --constraint-append は同時に指定できません。',
  '  更新後に、変更した項目の更新前と更新後を表示します。',
  '例:',
  '  araya loop goal update --key quality --constraint-append "main へ直接 push しない"',
  '  araya loop goal update --key quality --constraint "制約A,制約B"   # 全置換',
].join('\n')

const GOAL_ADD_HELP = [
  'araya loop goal add --key <key> --objective "<目的>" [--scope <a,b,...>] [--constraint <a,b,...>] [--review-at <YYYY-MM-DD|ISO datetime|none>]',
  '  scope・constraint は comma 区切りか JSON 配列。既にある key は loop_goal_exists になります（変更は goal update）。',
].join('\n')

const SETTINGS_SET_HELP = [
  'araya loop settings set --<項目名> <値> ...',
  '  項目名は kebab-case のみ受け付けます（camelCase・位置引数・JSON 引数は受け付けません）。',
  `  使える項目: ${SETTINGS_SET_OPTIONS.filter((name) => {
    return name !== 'data-dir'
  })
    .map((name) => {
      return `--${name}`
    })
    .join(' ')}`,
  '  各項目の意味と現在値は araya loop settings show で確認できます。',
  '例:',
  '  araya loop settings set --proposal-ttl-hours 720',
].join('\n')

const PREFERENCE_HELP = [
  'araya loop preference list | add | correct | retire',
  '  add --text "<好み>" --source "<出所>"',
  '  correct --id <id> --text "<新しい文面>" --source "<出所>"   # 前の文面は履歴に残る',
  '  retire --id <id> --reason "<理由>"   # 使うのをやめる。履歴に残る',
  '  全 goal 共通です。1 つの goal だけの決まりは goal の constraints に書いてください。',
].join('\n')

/** --help が指す subcommand 単位のヘルプ。該当がなければ null（呼び出し側が全体ヘルプを出す） */
export function loopSubcommandHelp(args: readonly string[]) {
  const positionals = args.filter((arg) => {
    return !arg.startsWith('-')
  })

  if (positionals[0] === 'goal' && positionals[1] === 'update') {
    return GOAL_UPDATE_HELP
  }

  if (positionals[0] === 'goal' && positionals[1] === 'add') {
    return GOAL_ADD_HELP
  }

  if (positionals[0] === 'settings' && positionals[1] === 'set') {
    return SETTINGS_SET_HELP
  }

  if (positionals[0] === 'preference') {
    return PREFERENCE_HELP
  }

  return null
}

function camelToKebab(name: string) {
  return name.replace(/[A-Z]/gu, (char) => {
    return `-${char.toLowerCase()}`
  })
}

function assertKnownOptions(
  options: Record<string, string>,
  known: readonly string[],
  help: string,
) {
  for (const name of Object.keys(options)) {
    if (known.includes(name)) {
      continue
    }

    const suggestion = [camelToKebab(name), name.replace(/s$/u, '')].find((candidate) => {
      return candidate !== name && known.includes(candidate)
    })
    throw new Error(
      `loop_invalid_argument: 不明な option --${name} です${suggestion === undefined ? '' : `（--${suggestion} のことですか）`}\n${help}`,
    )
  }
}

// goal の --auto-dispatch: true / false / inherit。add では inherit は「指定なし」と同じ
function goalAutoDispatchPatchOf(value: string | undefined) {
  if (value === 'inherit') {
    return null
  }

  return booleanOf('auto-dispatch', value)
}

function goalAutoDispatchOf(value: string | undefined) {
  const parsed = goalAutoDispatchPatchOf(value)

  return parsed === null || parsed === undefined ? {} : { autoDispatch: parsed }
}

// goal の --permission: read / branch_pr / inherit（inherit は未指定へ戻す）
function goalPermissionPatchOf(value: string | undefined) {
  if (value === undefined || value === 'inherit') {
    return value === undefined ? undefined : null
  }

  if (!isLoopGoalPermission(value)) {
    throw new Error(
      'loop_invalid_argument: --permission は read・branch_pr・inherit のどれかで指定してください',
    )
  }

  return value
}

function goalPermissionOf(value: string | undefined) {
  const parsed = goalPermissionPatchOf(value)

  return parsed === null || parsed === undefined ? {} : { permission: parsed }
}

function booleanOf(name: string, value: string | undefined) {
  if (value === undefined) {
    return undefined
  }

  if (value === 'true') {
    return true
  }

  if (value === 'false') {
    return false
  }

  throw new Error(`loop_invalid_argument: --${name} は true か false で指定してください`)
}

function listOf(value: string | undefined) {
  if (value === undefined) {
    return undefined
  }

  return value
    .split(',')
    .map((entry) => {
      return entry.trim()
    })
    .filter((entry) => {
      return entry !== ''
    })
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((entry): entry is string => {
      return typeof entry === 'string'
    })
  )
}

function isLoopDecision(value: string): value is LoopDecision {
  return LOOP_DECISIONS.some((decision) => {
    return decision === value
  })
}

function goalListOf(value: string | undefined) {
  if (value === undefined) {
    return undefined
  }

  const trimmed = value.trim()
  if (!trimmed.startsWith('[')) {
    return listOf(value)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    throw new Error(
      'loop_invalid_argument: goal の scope / constraint JSON は文字列配列にしてください',
    )
  }

  if (!isStringArray(parsed)) {
    throw new Error(
      'loop_invalid_argument: goal の scope / constraint JSON は文字列配列にしてください',
    )
  }

  return parsed
}

function decisionsOf(value: string | undefined) {
  const entries = listOf(value)

  if (entries === undefined) {
    return undefined
  }

  const invalid = entries.filter((entry) => {
    return !isLoopDecision(entry)
  })

  if (invalid.length > 0) {
    throw new Error(
      `loop_invalid_argument: --notify-decisions は ${LOOP_DECISIONS.join(' / ')} の組合せにしてください（${invalid.join(', ')}）`,
    )
  }

  return entries.filter(isLoopDecision)
}

function integerOf(name: string, value: string | undefined) {
  if (value === undefined) {
    return undefined
  }

  const parsed = Number(value)

  if (!Number.isInteger(parsed)) {
    throw new Error(`loop_invalid_argument: --${name} は integer にしてください`)
  }

  return parsed
}

const MAX_LOOP_GOAL_OPTION_BYTES = 16 * 1024
const MAX_LOOP_REVIEW_AT_INPUT_BYTES = 64
const MAX_LOOP_GOAL_FRAME_BYTES = 32 * 1024
const SAMPLE_LOOP_REQUEST_ID = '00000000-0000-0000-0000-000000000000'

function assertGoalUpdateTransportLimits(key: string, patch: LoopGoalUpdatePatch) {
  const options: Record<string, string> = { key }
  if (patch.objective !== undefined) {
    options.objective = patch.objective
  }
  if (patch.scope !== undefined) {
    options.scope = JSON.stringify(patch.scope)
  }
  if (patch.constraints !== undefined) {
    options.constraint = JSON.stringify(patch.constraints)
  }
  if (patch.reviewAt !== undefined) {
    options['review-at'] = patch.reviewAt ?? 'none'
  }

  for (const [name, value] of Object.entries(options)) {
    const optionBytes = Buffer.byteLength(value, 'utf8')
    if (name === 'review-at' && optionBytes > MAX_LOOP_REVIEW_AT_INPUT_BYTES) {
      throw new Error(
        'loop_invalid_argument: --review-at は前後の空白を含めて UTF-8 の64 byte以内にしてください',
      )
    }
    if (optionBytes > MAX_LOOP_GOAL_OPTION_BYTES) {
      throw new Error(`loop_invalid_argument: --${name} は UTF-8 の16 KiB以内にしてください`)
    }
  }

  if (
    Buffer.byteLength(
      `${JSON.stringify({
        version: 1,
        id: SAMPLE_LOOP_REQUEST_ID,
        op: 'control.execute',
        requestId: SAMPLE_LOOP_REQUEST_ID,
        commandName: 'loop',
        subcommandGroup: 'goal',
        subcommand: 'update',
        options,
      })}\n`,
      'utf8',
    ) > MAX_LOOP_GOAL_FRAME_BYTES
  ) {
    throw new Error('loop_invalid_argument: goal update の要求全体は32 KiB以内にしてください')
  }
}

function goalLine(goal: LoopGoal) {
  const lines = [
    `- ${goal.key} [${goal.status}] (updated ${toJst(goal.updatedAt)})`,
    `  objective: ${goal.objective}`,
  ]

  if (goal.scope.length > 0) {
    lines.push(`  scope: ${goal.scope.join(', ')}`)
  }

  if (goal.constraints.length > 0) {
    lines.push(`  constraints: ${goal.constraints.join(' / ')}`)
  }

  lines.push(
    `  reviewAt: ${goal.reviewAt != null ? toJst(goal.reviewAt) : 'none'}（過ぎていれば自動 paused）`,
  )
  lines.push(
    `  autoDispatch: ${goal.autoDispatch === undefined ? '全体設定を継ぐ' : String(goal.autoDispatch)}（mode=active のときの自動承認）`,
  )
  lines.push(
    `  permission: ${goal.permission ?? '未指定（作業可・merge/deploy 不可）'}（inject で許す操作）`,
  )
  lines.push(
    `  lastPatrolAt: ${goal.lastPatrolAt != null ? toJst(goal.lastPatrolAt) : '（未巡査）'}（goalPatrolMinutes 間隔の定期巡査の基準時刻）`,
  )

  return lines.join('\n')
}

// purge した goal の key は runs / proposals / injectRequests の history snapshot に残る（dangling key）。
// 表示は key だけ出し、goal 一覧に無い key には marker を付ける（objective などの text は出さない）
const MISSING_GOAL_KEY_MARK = '（goal 一覧に無し）'

function goalKeysText(state: LoopState, goalKeys: readonly string[]) {
  if (goalKeys.length === 0) {
    return '（なし）'
  }

  return goalKeys
    .map((entry) => {
      return state.goals.some((goal) => {
        return goal.key === entry
      })
        ? entry
        : `${entry}${MISSING_GOAL_KEY_MARK}`
    })
    .join(', ')
}

// goalEvidenceOf は goal 単位なので、purge した goal の delivery 後 evidence は作れない。delivery 側の
// 参照だけ残っている件数・key を出す（retire 妥当性の検証を purge 前に済ませるための案内）
function purgedDeliveryInfo(state: LoopState) {
  const knownGoalKeys = new Set(
    state.goals.map((goal) => {
      return goal.key
    }),
  )
  const goalKeys = new Set<string>()
  let deliveries = 0

  for (const request of state.injectRequests) {
    if (request.status !== 'injected' || request.injectedAt === null) {
      continue
    }

    const missing = request.goalKeys.filter((entry) => {
      return !knownGoalKeys.has(entry)
    })

    if (missing.length === 0) {
      continue
    }

    deliveries += 1

    for (const entry of missing) {
      goalKeys.add(entry)
    }
  }

  return { deliveries, goalKeys: [...goalKeys].sort() }
}

function purgedDeliveryLines(info: ReturnType<typeof purgedDeliveryInfo>) {
  if (info.deliveries === 0) {
    return []
  }

  return [
    `goal 一覧に無い key を参照する delivery: ${info.deliveries} 件（${info.goalKeys
      .slice(0, 8)
      .join(', ')}）`,
    '  purge した goal の delivery 後 evidence は作りません（retire 妥当性の検証は purge 前に /loop evidence で）',
  ]
}

function goalPurgeLines(purged: LoopGoalPurge) {
  const lines = [
    `goal ${purged.key} を state から除去しました（status ${purged.status} / goal ${purged.goalsBefore} → ${purged.goalsAfter} 件）`,
    `  履歴の goalKeys 参照は残しました: runs ${purged.references.runs} / proposals ${purged.references.proposals} / inject requests ${purged.references.injectRequests} 件（一覧では goal 一覧に無し marker 付き）`,
  ]

  if (purged.references.pendingInjectRequests > 0) {
    lines.push(
      `  pending inject ${purged.references.pendingInjectRequests} 件がこの key を参照しています（inject 文面の goal block は「goal が retired / 削除されています…」になります）`,
    )
  }

  if (purged.references.injectedDeliveries > 0) {
    lines.push(
      `  成功 delivery ${purged.references.injectedDeliveries} 件の goal 後 evidence は以後出しません（retire 妥当性の検証は purge 前に /loop evidence で）`,
    )
  }

  lines.push(
    `  取り消しはできません（同じ key の goal は araya loop goal add --key ${purged.key} --objective <text> で作り直せますが、履歴の goalKeys と同じ key になります）`,
  )

  return lines.join('\n')
}

function proposalLine(state: LoopState, proposal: LoopProposal, nowMs = Date.now()) {
  return [
    `- ${proposal.key} [${
      proposal.status !== 'open'
        ? proposal.status
        : isLoopProposalExpired(proposal, nowMs)
          ? 'expired'
          : isLoopProposalPending(proposal, nowMs)
            ? 'open'
            : 'stale'
    }] ${proposal.decision} goals=${goalKeysText(state, proposal.goalKeys)}`,
    `  reason: ${proposal.reason}`,
    `  created: ${toJst(proposal.createdAt)} / confirmed: ${toJst(proposal.updatedAt)} / expires: ${toJst(proposal.expiresAt)} / reminders: ${proposal.reminders}`,
    ...(proposal.closure === undefined
      ? proposal.status === 'open'
        ? []
        : ['  closed: 記録なし（closure を記録する前に閉じた proposal）']
      : [
          `  closed: ${proposal.closure.at} / by: ${proposal.closure.by} / ${proposal.closure.reason}`,
        ]),
  ].join('\n')
}

// proposal に対して inject request がどう対応しているか。delivery で proposal は resolved になるが、
// 対応は inject request 側（proposalKey・injectedAt）に残る。pending inject 中は再提醒を抑止していることも出す
function proposalInjectNotes(
  state: LoopState,
  proposalKey: string,
  options: { showPendingReminder: boolean },
) {
  const related = state.injectRequests.filter((entry) => {
    return entry.proposalKey === proposalKey
  })

  if (related.length === 0) {
    return []
  }

  const latest = related.at(-1)
  const lines = [
    `  inject: ${related.length} 件（latest ${latest?.key ?? '（なし）'} [${latest?.status ?? '（なし）'}]${
      latest?.injectedAt === null || latest?.injectedAt === undefined
        ? ''
        : ` @ ${toJst(latest.injectedAt)}`
    }）`,
  ]

  // 再提醒を抑止している案内は open 側だけ（closed の履歴に載せても人間が打つ列は無い）
  if (
    options.showPendingReminder &&
    related.some((entry) => {
      return entry.status === 'pending'
    })
  ) {
    lines.push('  提醒: main 会話へ渡す列（pending inject）に入っている間は再提醒を抑止中')
  }

  return lines
}

// ISO 8601 UTC 文字列を JST の「yyyy/MM/dd HH:mm:ss」に変換する。parse 不能なら原文を返す
function toJst(isoString: string) {
  const ms = Date.parse(isoString)
  if (Number.isNaN(ms)) return isoString
  return new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(new Date(ms))
}

// 経過時間は表示時点（nowMs）からの差分。startedAt が未来・parse 不能なら経過は出さない
function elapsedText(startedAt: string, nowMs: number) {
  const startedMs = Date.parse(startedAt)
  if (Number.isNaN(startedMs) || startedMs > nowMs) {
    return ''
  }
  const elapsedMs = nowMs - startedMs
  if (elapsedMs < 60_000) {
    return ` (${Math.floor(elapsedMs / 1000)}s 経過)`
  }
  return ` (${Math.floor(elapsedMs / 60_000)}m ${Math.floor((elapsedMs % 60_000) / 1000)}s 経過)`
}

function modelUsageText(usage: LoopModelUsage | null | undefined) {
  if (usage === undefined || usage === null) {
    return 'model/token: 不明'
  }

  return (
    `model: ${usage.models.join(', ')} / tokens: ${usage.totalTokens}` +
    ` (input ${usage.inputTokens}, output ${usage.outputTokens}, cache read ${usage.cacheReadTokens}, cache write ${usage.cacheWriteTokens})`
  )
}

function stallText(stall: LoopInjectRequest['stall']) {
  if (stall === undefined || stall === null) {
    return ''
  }

  return ` / stall: ${LOOP_STALL_LABELS[stall.kind]}（${stall.operation}、${Math.floor(stall.elapsedMs / 60_000)} 分、${toJst(stall.detectedAt)} 時点）`
}

// 実行直前の確認で止めた依頼か。以前の版はこの依頼に取り出し時の startedAt を残したため、実行中の判定から除く
function isHeldInject(request: LoopInjectRequest) {
  return request.status === 'blocked' || request.status === 'awaiting_verification'
}

function countInjects(state: LoopState, status: LoopInjectRequest['status']) {
  return state.injectRequests.filter((request) => {
    return request.status === status
  }).length
}

function workText(request: LoopInjectRequest, nowMs = Date.now()) {
  if (!isHeldInject(request) && request.startedAt !== undefined && request.startedAt !== null) {
    // 実行中について出すのは、永続記録された startedAt と続いている停滞だけ。tool 単位の進捗は記録していないので出さない
    return `running @ ${toJst(request.startedAt)}${elapsedText(request.startedAt, nowMs)}${stallText(request.stall)}`
  }

  // 記録が無いものは成功とは言わない
  if (request.workOutcome === undefined || request.workOutcome === null) {
    return '（記録なし / model/token: 不明）'
  }

  const evidence = request.workEvidence

  if (evidence === undefined || evidence === null) {
    return `${request.workOutcome} / model/token: 不明`
  }

  return (
    `${evidence.outcome} @ ${evidence.finishedAt}` +
    (evidence.durationMs === null ? '' : ` (${Math.floor(evidence.durationMs / 1000)}s)`) +
    ` / ${modelUsageText(evidence.modelUsage)} / ${evidenceTargetText(evidence)} / ${evidenceVerificationText(evidence)} / ${evidenceReportText(evidence)}`
  )
}

type InjectWorkEvidence = NonNullable<LoopInjectRequest['workEvidence']>

function evidenceTargetText(evidence: InjectWorkEvidence) {
  return evidence.target.kind === 'unknown'
    ? `target: unknown (${evidence.target.reason})`
    : `target: ${evidence.target.kind} ${evidence.target.value}`
}

function evidenceVerificationText(evidence: InjectWorkEvidence) {
  return evidence.verification.status === 'unknown'
    ? `verification: unknown (${evidence.verification.reason})`
    : `verification: ${evidence.verification.status} / ${evidence.verification.method} / ${evidence.verification.result}`
}

function evidenceReportText(evidence: InjectWorkEvidence) {
  return evidence.reportRef === null
    ? 'report: unavailable'
    : `report: conversation ${evidence.reportRef.conversationId} items ${evidence.reportRef.itemIds.join(', ')}`
}

function injectLine(state: LoopState, request: LoopInjectRequest, nowMs = Date.now()) {
  return [
    `- ${request.key} [${request.status}] ${request.decision} ${
      request.patrolGoalKey === null
        ? `proposal=${request.proposalKey}`
        : `patrol goal=${request.patrolGoalKey}`
    } goals=${goalKeysText(state, request.goalKeys)}`,
    `  authorized: ${request.authorizedBy} @ ${toJst(request.authorizedAt)} / attempts: ${request.attempts}/${MAX_INJECT_ATTEMPTS}`,
    `  injectedAt: ${request.injectedAt != null ? toJst(request.injectedAt) : '（まだ）'} / work: ${workText(request, nowMs)}${request.lastError === null ? '' : ` / lastError: ${request.lastError}`}`,
  ].join('\n')
}

// 直近の inject 一覧（state の末尾 3 件）では pending / running に押し出されて見えなくなる
// 終了済み作業 session の根拠を、workEvidence を持つものだけ finishedAt の新しい順に別出しする（Paseo 概況の recentWorkSessions と同じ考え方）。
// 一覧（listed）に出ている作業は根拠もそこに出ているので、重ねて出さない
const RECENT_WORK_SESSIONS_SHOWN = 3

function recentWorkSessionLines(
  state: LoopState,
  listed: readonly LoopInjectRequest[],
  nowMs: number,
) {
  const sessions = state.injectRequests
    .filter((request) => {
      return (
        request.workOutcome != null && request.workEvidence != null && !listed.includes(request)
      )
    })
    .sort((left, right) => {
      return (right.workEvidence?.finishedAt ?? '').localeCompare(
        left.workEvidence?.finishedAt ?? '',
      )
    })
    .slice(0, RECENT_WORK_SESSIONS_SHOWN)

  if (sessions.length === 0) {
    return []
  }

  return [
    `recent work sessions (evidence, 上の一覧に無いものを finishedAt の新しい順に最大 ${RECENT_WORK_SESSIONS_SHOWN} 件。workEvidence が無いものは成功としない)`,
    ...sessions.map((request) => {
      return `  - ${request.key} [${request.status}] ${request.decision} work: ${workText(request, nowMs)}`
    }),
  ]
}

function workFollowUpText(
  state: LoopState,
  injectKey: string,
  delta: readonly LoopGoalEvidenceDelta[],
) {
  const followUp = classifyWorkFollowUp(
    state.injectRequests.find((entry) => {
      return entry.key === injectKey
    })?.workEvidence,
    delta,
  )

  switch (followUp.kind) {
    case 'verified_change_observed':
      return '作業の検証: passed / 作業後に観測された変化: merged PR または closed issue あり（この作業によるものとは限りません）'
    case 'verified_no_change_observed':
      return '作業の検証: passed / 作業後に観測された変化: なし（merged PR・closed issue の観測なし）'
    case 'unverified':
      return '作業の検証: passed ではありません（作業後の変化は判定しません）'
    case 'unknown':
      return `作業後に観測された変化: 不明（${followUp.reason}）`
  }
}

// delivery 後の観測差（effect evidence）の human readable な block。
// open list の比較に加えて、after 観測の closed PR list（mergedAt）で merged / closed を区別する。Goal の status は評価しない
function evidenceGoalLines(state: LoopState, evidence: readonly LoopGoalEvidence[]) {
  const lines: string[] = []

  for (const goal of evidence) {
    lines.push(`goal ${goal.goalKey}`)

    for (const delivery of goal.deliveries) {
      lines.push(
        `  inject ${delivery.injectKey} [${delivery.decision}] @ ${toJst(delivery.injectedAt)}（${
          delivery.deliveredEvidenceKey === null
            ? 'delivery までに観測がなく evidence 未取得'
            : `delivery 時点の観測: ${delivery.deliveredEvidenceKey}`
        }）`,
      )

      lines.push(`    ${workFollowUpText(state, delivery.injectKey, delivery.delta)}`)

      if (delivery.delta.length === 0) {
        lines.push(
          '    比較可能な前後の観測 snapshot がありません（before が未取得、または delivery 以降の観測がまだ届いていません。観測は直近 ' +
            OBSERVATION_SNAPSHOTS_KEPT +
            ' occurrence と delivery が参照する snapshot を保持します）',
        )

        continue
      }

      for (const delta of delivery.delta) {
        lines.push(
          `    ${delta.repo}: ${goalEvidenceDeltaText(delta)}（${delta.beforeKey} -> ${delta.afterKey}）`,
        )
      }
    }
  }

  return lines
}

function dailyModelRunLimit(value: number) {
  return value === 0 ? '制限なし' : `${value}回`
}

function nextOccurrenceOf(state: LoopState, nowMs: number) {
  const lastOccurrenceAt = parseIso(state.loop.lastOccurrenceAt)
  const plannedAt =
    lastOccurrenceAt === null ? nowMs : lastOccurrenceAt + state.settings.tickMinutes * 60_000

  return {
    at: isoUtc(plannedAt),
    due: plannedAt <= nowMs,
    pendingSinceLastRun: lastOccurrenceAt === null,
  }
}

function formatLoopStatus(state: LoopState, nowMs: number, dataDir: string) {
  const settings = state.settings
  const next = nextOccurrenceOf(state, nowMs)
  const lastRun = state.runs.at(-1)
  const lines = [
    `state file: ${loopStateFilePath(dataDir)}`,
    `enabled: ${settings.enabled}`,
    `mode: ${settings.mode}（${
      settings.mode === 'dry_run'
        ? '判断の記録だけ。main 会話への inject は作りません'
        : settings.autoDispatch
          ? 'autoDispatch=true: dispatch 判断を inject request にします'
          : 'dispatch は `araya loop dispatch --key <proposal key>` の承認後に inject します'
    }）`,
    `tickMinutes: ${settings.tickMinutes} / 1日あたりの model run 上限: ${dailyModelRunLimit(settings.maxRunsPerDay)}`,
    `notifyDecisions: ${settings.notifyDecisions.join(', ')} / precheck: ${settings.precheckObservation} / watchdogHours: ${settings.watchdogHours}`,
    `digestHourUtc: ${settings.digestHourUtc ?? 'none'} / resetConversationAfterRuns: ${settings.resetConversationAfterRuns} / goalReviewDays: ${settings.goalReviewDays} / goalPatrolMinutes: ${settings.goalPatrolMinutes}`,
    `inject: autoDispatch=${settings.autoDispatch} / maxInjectsPerDay=${settings.maxInjectsPerDay} / cooldown=${settings.injectCooldownMinutes}分`,
    `conversationRead: ${settings.conversationRead}（判断 run が main 会話 transcript を read_conversation で読めるか）`,
    `active goals: ${
      state.goals.filter((goal) => {
        return goal.status === 'active'
      }).length
    }/${state.goals.length}（max ${MAX_GOALS}）`,
    ...state.goals.map(goalLine),
    `lastOccurrenceAt: ${state.loop.lastOccurrenceAt != null ? toJst(state.loop.lastOccurrenceAt) : '（なし）'}`,
    `next occurrence: ${toJst(next.at)}${next.due ? '（now 以降は即実行）' : ''}`,
    `lastRunAt: ${state.loop.lastRunAt != null ? toJst(state.loop.lastRunAt) : '（なし）'}`,
    `loop conversationId: ${state.loop.conversationId ?? '（まだ作っていません）'} / conversationRuns: ${state.loop.conversationRuns}`,
    `lastModelRunAt: ${state.loop.lastModelRunAt != null ? toJst(state.loop.lastModelRunAt) : '（なし）'} / lastDigestAt: ${state.loop.lastDigestAt != null ? toJst(state.loop.lastDigestAt) : '（なし）'}`,
  ]

  const openProposals = state.proposals.filter((proposal) => {
    return isLoopProposalPending(proposal, nowMs)
  })

  if (openProposals.length > 0) {
    lines.push(`open proposals: ${openProposals.length}`)
    lines.push(
      ...openProposals.flatMap((proposal) => {
        return [
          proposalLine(state, proposal, nowMs),
          ...proposalInjectNotes(state, proposal.key, { showPendingReminder: true }),
        ]
      }),
    )
  }

  if (state.injectRequests.length > 0) {
    // worker 状態は配送状態（status）とは分けて数える。startedAt があり workOutcome が未記録のものだけ running
    // （実行直前の確認で止めた依頼は除く）
    const running = state.injectRequests.filter((request) => {
      return (
        !isHeldInject(request) &&
        request.startedAt !== undefined &&
        request.startedAt !== null &&
        request.workOutcome == null
      )
    }).length
    const finished = state.injectRequests.filter((request) => {
      return request.workOutcome !== undefined && request.workOutcome !== null
    }).length

    lines.push(
      `inject requests: pending ${countInjects(state, 'pending')} / injected ${countInjects(state, 'injected')} / failed ${countInjects(state, 'failed')} / awaiting_verification ${countInjects(state, 'awaiting_verification')} / blocked ${countInjects(state, 'blocked')}（保持 ${MAX_INJECTS_KEPT} 件）`,
      `worker sessions: running ${running} / finished ${finished} / no record ${state.injectRequests.length - running - finished}`,
    )
    const listed = state.injectRequests.slice(-3)
    lines.push(
      ...listed.map((request) => {
        return injectLine(state, request, nowMs)
      }),
      ...recentWorkSessionLines(state, listed, nowMs),
    )
  }

  if (lastRun !== undefined) {
    const reads = lastRun.conversationReads

    lines.push(
      `last run: ${toJst(lastRun.decidedAt)} ${lastRun.decision} — ${lastRun.reason}`,
      `  observed: ${lastRun.observedRepos.join(', ') || '（なし）'}`,
      `  gaps: ${lastRun.observationGaps.join(' / ') || '（なし）'}`,
      `  conversation reads: ${reads.calls} calls / ${reads.entries} entries / ${reads.chars} chars`,
    )
  }

  return lines.join('\n')
}

function settingsSummary(settings: LoopSettings) {
  return [
    `enabled: ${settings.enabled}`,
    `mode: ${settings.mode}`,
    `tickMinutes: ${settings.tickMinutes}（既定 ${DEFAULT_TICK_MINUTES}、${TICK_MINUTES_MIN}〜${TICK_MINUTES_MAX}）`,
    `1日あたりの model run 上限: ${dailyModelRunLimit(settings.maxRunsPerDay)}（既定 ${dailyModelRunLimit(DEFAULT_MAX_RUNS_PER_DAY)}）`,
    `notifyDecisions: ${settings.notifyDecisions.join(', ')}（即時 Discord に送る decision。他は digest）`,
    `precheckObservation: ${settings.precheckObservation}（観測 fingerprint が同じなら model を呼ばない）`,
    `watchdogHours: ${settings.watchdogHours}（precheck で飛ばしていてもこの時間以内に 1 回は model で見る）`,
    `digestHourUtc: ${settings.digestHourUtc ?? 'none'}（UTC 1 日 1 回の digest。none で無効）`,
    `resetConversationAfterRuns: ${settings.resetConversationAfterRuns}（この model run 数で loop 会話を新しくする）`,
    `goalReviewDays: ${settings.goalReviewDays}（新しい goal の review 期限。0 で無期限）`,
    `goalPatrolMinutes: ${settings.goalPatrolMinutes}（active goal の定期巡査間隔（分、tickMinutes と同じ整数分）。0 で巡査なし、30 で 30 分間隔、mode=active のときだけ main 会話へ巡査 inject を送る。実効間隔の下限は 30 分）`,
    `proposalTtlHours: ${settings.proposalTtlHours} / maxProposalReminders: ${settings.maxProposalReminders}`,
    `autoDispatch: ${settings.autoDispatch}（mode=active のとき dispatch 判断を自動で inject するか。既定 true）`,
    `conversationRead: ${settings.conversationRead}（true で判断 run に main 会話 transcript を読む read-only tool が入る。既定 false）`,
    `maxInjectsPerDay: ${settings.maxInjectsPerDay}（1 UTC 日の inject 上限、人間の承認も数える。0 で無制限、${MAX_INJECTS_PER_DAY_MIN}〜${MAX_INJECTS_PER_DAY_MAX}）`,
    `injectCooldownMinutes: ${settings.injectCooldownMinutes}（前の inject からの cooldown。0 で無効、${INJECT_COOLDOWN_MINUTES_MIN}〜${INJECT_COOLDOWN_MINUTES_MAX}）`,
  ].join('\n')
}

function goalUpdateDiffLines(before: LoopGoal | undefined, after: LoopGoal) {
  if (before === undefined) {
    return ''
  }

  const lines: string[] = []
  function show(values: readonly string[]) {
    return values.length === 0 ? '（なし）' : values.join(' / ')
  }

  if (before.objective !== after.objective) {
    lines.push(`  objective: ${before.objective} → ${after.objective}`)
  }

  if (before.scope.join('\n') !== after.scope.join('\n')) {
    lines.push(`  scope: ${show(before.scope)} → ${show(after.scope)}`)
  }

  if (before.constraints.join('\n') !== after.constraints.join('\n')) {
    const removed = before.constraints.filter((entry) => {
      return !after.constraints.includes(entry)
    })
    lines.push(`  constraints: ${show(before.constraints)} → ${show(after.constraints)}`)

    if (removed.length > 0) {
      lines.push(
        `  ⚠ constraints ${removed.length} 件が外れました（追記は --constraint-append）: ${removed.join(' / ')}`,
      )
    }
  }

  if (before.autoDispatch !== after.autoDispatch) {
    function show(value: boolean | undefined) {
      return value === undefined ? 'inherit' : String(value)
    }
    lines.push(`  autoDispatch: ${show(before.autoDispatch)} → ${show(after.autoDispatch)}`)
  }

  if (before.permission !== after.permission) {
    lines.push(`  permission: ${before.permission ?? 'inherit'} → ${after.permission ?? 'inherit'}`)
  }

  if (before.reviewAt !== after.reviewAt) {
    lines.push(
      `  reviewAt: ${before.reviewAt != null ? toJst(before.reviewAt) : 'none'} → ${after.reviewAt != null ? toJst(after.reviewAt) : 'none'}`,
    )
  }

  return lines.length === 0 ? '\n（変更はありませんでした）' : `\n変更内容:\n${lines.join('\n')}`
}

// inject request を作らなかった理由ごとの案内
const INJECT_SKIP_GUIDANCE: Record<string, string> = {
  cooldown:
    '前の inject からの cooldown 中です（araya loop settings set --inject-cooldown-minutes <分> / Discord の /loop settings set inject-cooldown-minutes:<分>）',
  daily_limit:
    '1 UTC 日の inject 上限です（araya loop settings set --max-injects-per-day <件数>、0 で無制限 / Discord の /loop settings set max-injects-per-day:<件数>）',
  already_pending: '同じ proposal への inject がまだ未完了です（araya loop inject list）',
  auto_dispatch_off: 'autoDispatch=false では人間の dispatch だけが inject されます',
  verification_required:
    '参照先の確認が必要です。利用できない間は実行されず、明示承認後に再確認します',
}

function recentRunsText(runs: LoopState['runs'], limit: number) {
  if (runs.length === 0) {
    return '判断 run の記録はありません'
  }

  return runs
    .slice(-Math.max(1, Math.min(100, limit)))
    .reverse()
    .map((run) => {
      return `${toJst(run.decidedAt)} ${run.decision} [${run.occurrenceKey}]\n  reason: ${run.reason}${
        run.observationGaps.length > 0 ? ` gaps: ${run.observationGaps.join(' / ')}` : ''
      }${
        run.conversationReads.calls > 0
          ? `\n  reads: ${run.conversationReads.calls} calls / ${run.conversationReads.entries} entries / ${run.conversationReads.chars} chars`
          : ''
      }`
    })
    .join('\n')
}

function preferencesText(preferences: readonly LoopPreference[]) {
  const active = activePreferencesOf(preferences)
  const ended = preferences
    .filter((preference) => {
      return preference.endedAt !== null
    })
    .toReversed()

  // 訂正で終わった好みには理由が無いので、置き換えた好みを示す
  function endReasonText({ id, retireReason }: LoopPreference) {
    if (retireReason !== null) {
      return `取り下げ: ${retireReason}`
    }

    return `訂正後: ${
      preferences.find((preference) => {
        return preference.supersedes === id
      })?.id ?? '不明'
    }`
  }

  return [
    `使っている好み: ${active.length} 件（最大 ${MAX_ACTIVE_PREFERENCES} 件）`,
    ...active.flatMap((preference) => {
      return [
        `- ${preference.id} ${preference.text}`,
        `    出所: ${preference.source} / 登録: ${preference.createdAt}${preference.supersedes === null ? '' : ` / 訂正前: ${preference.supersedes}`}`,
      ]
    }),
    `使わなくなった好み: ${ended.length} 件`,
    ...ended.flatMap((preference) => {
      return [
        `- ${preference.id} ${preference.text}`,
        `    出所: ${preference.source} / 登録: ${preference.createdAt} / 終了: ${preference.endedAt}（${endReasonText(preference)}）`,
      ]
    }),
  ].join('\n')
}

async function runPreferenceCommand(
  subcommand: string | undefined,
  options: Record<string, string>,
  { dataDir, stdout, nowMs }: LoopCommandDependencies,
) {
  // どの項目も必須。足りない・余るときは、保存する前に止める
  function valuesOf<Name extends string>(...names: readonly Name[]) {
    assertKnownOptions(options, [...names, 'data-dir'], PREFERENCE_HELP)

    return (name: Name) => {
      const value = options[name]

      if (value === undefined) {
        throw new Error(`loop_invalid_argument: --${name} が必要です\n${PREFERENCE_HELP}`)
      }

      return value
    }
  }

  if (subcommand === 'list') {
    valuesOf()
    stdout(preferencesText((await readLoopState(dataDir)).preferences ?? []))

    return
  }

  if (subcommand === 'add') {
    const valueOf = valuesOf('text', 'source')
    const added = await recordPreference(
      dataDir,
      { text: valueOf('text'), source: valueOf('source'), supersedes: null },
      nowMs(),
    )
    stdout(`好みを登録しました: ${added.id} ${added.text}\n  次に model を呼ぶ判断から使います`)

    return
  }

  if (subcommand === 'correct') {
    const valueOf = valuesOf('id', 'text', 'source')
    const corrected = await recordPreference(
      dataDir,
      { text: valueOf('text'), source: valueOf('source'), supersedes: valueOf('id') },
      nowMs(),
    )
    stdout(
      `好みを訂正しました: ${corrected.supersedes} → ${corrected.id} ${corrected.text}\n  次に model を呼ぶ判断から使います`,
    )

    return
  }

  if (subcommand === 'retire') {
    const valueOf = valuesOf('id', 'reason')
    const retired = await retirePreference(dataDir, valueOf('id'), valueOf('reason'), nowMs())
    stdout(`好みを取り下げました: ${retired.id} ${retired.text}`)

    return
  }

  throw new Error(`loop_invalid_argument: preference の subcommand が必要です\n${PREFERENCE_HELP}`)
}

export async function runLoopCommand(args: readonly string[], deps: LoopCommandDependencies) {
  const { positionals, options } = parseLoopArguments(args)
  // --data-dir を明示指定しない限り ARAYA_DATA_DIR / config の resolution を使う（常駐 process と同じ file）
  const dataDir = options['data-dir'] ?? deps.dataDir
  const command = positionals[0] ?? 'status'
  const subcommand = positionals[1]
  // subcommand 名を key と取り違えない（--key 必須）。positionals[1] は subcommand なので key にしない
  const key = options.key

  if (command === 'status') {
    deps.stdout(formatLoopStatus(await readLoopState(dataDir), deps.nowMs(), dataDir))

    return
  }

  if (command === 'goal') {
    if (subcommand === 'list') {
      const state = await readLoopState(dataDir)
      deps.stdout(
        state.goals.length === 0
          ? 'goal はありません。araya loop goal add --key <key> --objective "<目的>" [--scope github:owner/repo] で追加してください'
          : state.goals.map(goalLine).join('\n'),
      )

      return
    }

    if (subcommand === 'add' || subcommand === 'update') {
      assertKnownOptions(
        options,
        GOAL_WRITE_OPTIONS,
        subcommand === 'add' ? GOAL_ADD_HELP : GOAL_UPDATE_HELP,
      )

      if (subcommand === 'add' && options['constraint-append'] !== undefined) {
        throw new Error('loop_invalid_argument: --constraint-append は goal update だけで使えます')
      }

      if (key === undefined || key === '') {
        throw new Error('loop_invalid_argument: --key が必要です')
      }

      const requestedObjective = options.objective ?? positionals[2]
      if (requestedObjective !== undefined && requestedObjective.trim() === '') {
        throw new Error('loop_invalid_argument: --objective は空にできません')
      }

      if (subcommand === 'add') {
        if (
          (await readLoopState(dataDir)).goals.some((goal) => {
            return goal.key === key
          })
        ) {
          throw new Error(
            `loop_goal_exists: goal key ${key} は既にあります（update を使ってください）`,
          )
        }
        if (requestedObjective === undefined) {
          throw new Error('loop_invalid_argument: --objective が必要です')
        }

        deps.stdout(
          `追加しました:\n${goalLine(
            (
              await setGoal(
                dataDir,
                {
                  key,
                  objective: requestedObjective,
                  scope: goalListOf(options.scope) ?? [],
                  constraints: goalListOf(options.constraint) ?? [],
                  reviewAt: options['review-at'],
                  ...goalAutoDispatchOf(options['auto-dispatch']),
                  ...goalPermissionOf(options.permission),
                },
                { replace: false },
              )
            ).goal,
          )}`,
        )

        return
      }

      if (
        requestedObjective === undefined &&
        options.scope === undefined &&
        options.constraint === undefined &&
        options['constraint-append'] === undefined &&
        options['review-at'] === undefined &&
        options['auto-dispatch'] === undefined &&
        options.permission === undefined
      ) {
        throw new Error(
          `loop_invalid_argument: goal update では変更する項目を指定してください\n${GOAL_UPDATE_HELP}`,
        )
      }

      if (options.constraint !== undefined && options['constraint-append'] !== undefined) {
        throw new Error(
          'loop_invalid_argument: --constraint（全置換）と --constraint-append（追記）は同時に指定できません',
        )
      }

      const before = (await readLoopState(dataDir)).goals.find((goal) => {
        return goal.key === key.trim()
      })
      const appended = goalListOf(options['constraint-append'])
      const patch: LoopGoalUpdatePatch = {
        ...(requestedObjective !== undefined ? { objective: requestedObjective } : {}),
        ...(options.scope !== undefined ? { scope: goalListOf(options.scope) ?? [] } : {}),
        ...(options.constraint !== undefined
          ? { constraints: goalListOf(options.constraint) ?? [] }
          : {}),
        ...(appended !== undefined && before !== undefined
          ? {
              constraints: [
                ...before.constraints,
                ...appended.filter((entry) => {
                  return !before.constraints.includes(entry)
                }),
              ],
            }
          : {}),
        ...(options['review-at'] !== undefined ? { reviewAt: options['review-at'] } : {}),
        ...(options['auto-dispatch'] !== undefined
          ? { autoDispatch: goalAutoDispatchPatchOf(options['auto-dispatch']) }
          : {}),
        ...(options.permission !== undefined
          ? { permission: goalPermissionPatchOf(options.permission) }
          : {}),
      }
      assertGoalUpdateTransportLimits(key, patch)
      const result = await updateGoal(dataDir, key, patch)

      deps.stdout(
        `更新しました:\n${goalLine(result.goal)}${goalUpdateDiffLines(before, result.goal)}`,
      )

      return
    }

    if (subcommand === 'pause' || subcommand === 'resume' || subcommand === 'retire') {
      if (key === undefined || key === '') {
        throw new Error(
          `loop_invalid_argument: --key が必要です（araya loop goal ${subcommand} --key <key>）`,
        )
      }

      deps.stdout(
        `goal ${key} の status を ${
          (
            await setGoalStatus(
              dataDir,
              key,
              (subcommand === 'pause'
                ? 'paused'
                : subcommand === 'resume'
                  ? 'active'
                  : 'retired') satisfies LoopGoalStatus,
            )
          ).status
        } にしました`,
      )

      return
    }

    if (subcommand === 'purge') {
      // goal key を明示した削除だけ（自動・暗黙の purge はしない）。retire 済みだけ除く
      if (key === undefined || key === '') {
        throw new Error(
          'loop_invalid_argument: --key が必要です（araya loop goal purge --key <key>。retire 済みの goal だけ除きます）',
        )
      }

      deps.stdout(goalPurgeLines(await purgeGoal(dataDir, key)))

      return
    }

    throw new Error(
      'loop_invalid_argument: goal の subcommand は list / add / update / pause / resume / retire / purge',
    )
  }

  if (command === 'settings') {
    if (subcommand === undefined || subcommand === 'show') {
      deps.stdout(settingsSummary((await readLoopState(dataDir)).settings))

      return
    }

    if (subcommand === 'set') {
      assertKnownOptions(options, SETTINGS_SET_OPTIONS, SETTINGS_SET_HELP)

      if (
        Object.keys(options).every((name) => {
          return name === 'data-dir'
        })
      ) {
        throw new Error(
          `loop_invalid_argument: settings set では変更する項目を指定してください\n${SETTINGS_SET_HELP}`,
        )
      }

      const mode = options.mode

      if (mode !== undefined && mode !== 'dry_run' && mode !== 'active') {
        throw new Error('loop_invalid_argument: --mode は dry_run または active')
      }

      deps.stdout(
        `settings を更新しました:\n${settingsSummary(
          await updateSettings(dataDir, {
            enabled: booleanOf('enabled', options.enabled),
            mode,
            tickMinutes: integerOf('tick-minutes', options['tick-minutes']),
            maxRunsPerDay: integerOf('max-runs-per-day', options['max-runs-per-day']),
            notifyDecisions: decisionsOf(options['notify-decisions']),
            precheckObservation: booleanOf('precheck', options.precheck),
            watchdogHours: integerOf('watchdog-hours', options['watchdog-hours']),
            digestHourUtc:
              options['digest-hour-utc'] === undefined
                ? undefined
                : options['digest-hour-utc'].trim().toLowerCase() === 'none'
                  ? null
                  : integerOf('digest-hour-utc', options['digest-hour-utc']),
            resetConversationAfterRuns: integerOf(
              'reset-conversation-after-runs',
              options['reset-conversation-after-runs'],
            ),
            goalReviewDays: integerOf('goal-review-days', options['goal-review-days']),
            goalPatrolMinutes: integerOf('goal-patrol-minutes', options['goal-patrol-minutes']),
            proposalTtlHours: integerOf('proposal-ttl-hours', options['proposal-ttl-hours']),
            maxProposalReminders: integerOf(
              'max-proposal-reminders',
              options['max-proposal-reminders'],
            ),
            autoDispatch: booleanOf('auto-dispatch', options['auto-dispatch']),
            conversationRead: booleanOf('conversation-read', options['conversation-read']),
            maxInjectsPerDay: integerOf('max-injects-per-day', options['max-injects-per-day']),
            injectCooldownMinutes: integerOf(
              'inject-cooldown-minutes',
              options['inject-cooldown-minutes'],
            ),
          }),
        )}`,
      )

      return
    }

    throw new Error('loop_invalid_argument: settings の subcommand は show / set')
  }

  if (command === 'proposal') {
    if (subcommand === undefined || subcommand === 'list') {
      const state = await readLoopState(dataDir)
      const nowMs = deps.nowMs()
      const open = state.proposals.filter((proposal) => {
        return isLoopProposalPending(proposal, nowMs)
      })
      const closed = state.proposals.filter((proposal) => {
        return proposal.status === 'resolved' || !isLoopProposalPending(proposal, nowMs)
      })

      if (open.length === 0 && closed.length === 0) {
        deps.stdout('proposal の記録はありません')

        return
      }

      // closed の中身はここに出さない（総数だけ）。1 件ずつ読む導線は proposal history
      deps.stdout(
        [
          `open ${open.length} / closed ${closed.length}`,
          ...(open.length === 0 ? ['open proposal はありません'] : []),
          ...open.flatMap((proposal) => {
            return [
              proposalLine(state, proposal, nowMs),
              ...proposalInjectNotes(state, proposal.key, { showPendingReminder: true }),
            ]
          }),
          ...(closed.length > 0
            ? [
                '閉案件の履歴を見るには: araya loop proposal history / Discord は /loop proposal history',
              ]
            : []),
        ].join('\n'),
      )

      return
    }

    if (subcommand === 'history') {
      // 読むだけ（closed の status も proposal key も変えず、見た順を変えて出すだけ。保持 bound と life cycle は proposal list と同じ）
      const state = await readLoopState(dataDir)
      const nowMs = deps.nowMs()
      const closed = state.proposals.filter((proposal) => {
        return proposal.status === 'resolved' || !isLoopProposalPending(proposal, nowMs)
      })

      if (closed.length === 0) {
        deps.stdout(
          'closed 0\nclosed proposal はありません（proposal list は open だけを出します）',
        )

        return
      }

      // 総数は総数で出す。1 件ずつは updatedAt（resolved / expired になった時刻）の新しい順に直近 5 件
      closed.sort((left, right) => {
        return right.updatedAt.localeCompare(left.updatedAt)
      })

      deps.stdout(
        [
          `closed ${closed.length}（updatedAt の新しい順に直近 ${PROPOSAL_HISTORY_SHOWN} 件）`,
          ...closed.slice(0, PROPOSAL_HISTORY_SHOWN).flatMap((proposal) => {
            return [
              proposalLine(state, proposal, nowMs),
              ...proposalInjectNotes(state, proposal.key, { showPendingReminder: false }),
            ]
          }),
        ].join('\n'),
      )

      return
    }

    if (subcommand === 'resolve') {
      if (key === undefined || key === '') {
        throw new Error('loop_invalid_argument: araya loop proposal resolve --key <key>')
      }

      const proposal = await resolveProposal(dataDir, key, deps.nowMs())
      deps.stdout(
        [
          `proposal ${proposal.key} を resolved にしました（[${proposal.decision}]）`,
          `REASON: ${proposal.reason}`,
          renderProposalContext(proposal.context),
        ].join('\n'),
      )

      return
    }

    if (subcommand === 'review') {
      if (key === undefined || key === '') {
        throw new Error('loop_invalid_argument: araya loop proposal review --key <key>')
      }

      const proposal = await reviewLoopProposal(dataDir, key, deps.nowMs())
      deps.stdout(
        [
          `proposal ${proposal.key} の曖昧な stale 質問を人間確認済みにしました`,
          '参照先のbaselineは未確認のままです。実行する場合は別途 --ack-unverified true を明示してください',
          renderProposalContext(proposal.context),
        ].join('\n'),
      )

      return
    }

    throw new Error(
      'loop_invalid_argument: proposal の subcommand は list / history / resolve / review',
    )
  }

  if (command === 'preference') {
    await runPreferenceCommand(subcommand, options, { ...deps, dataDir })

    return
  }

  if (command === 'dispatch') {
    if (key === undefined || key === '') {
      throw new Error('loop_invalid_argument: araya loop dispatch --key <proposal key>')
    }

    const enqueued = await enqueueLoopInject(dataDir, {
      proposalKey: key,
      authorizedBy: 'human',
      nowMs: deps.nowMs(),
      acknowledgeUnverified: booleanOf('ack-unverified', options['ack-unverified']) ?? false,
    })

    if (enqueued.request === null) {
      const reason = enqueued.skipped ?? 'unknown'

      deps.stdout(
        `inject request を作りませんでした（${reason}）\n  ${INJECT_SKIP_GUIDANCE[reason] ?? ''}`.trimEnd(),
      )

      return
    }

    deps.stdout(
      [
        `inject request を作りました: ${enqueued.request.key}`,
        `  proposal: ${enqueued.request.proposalKey} [${enqueued.request.decision}] goals=${enqueued.request.goalKeys.join(', ') || '（なし）'}`,
        enqueued.request.status === 'pending'
          ? '  Araya の常駐 process が次の poll で作業 session に渡します（Araya が動いていないと pending のままです）'
          : '  参照先の再確認待ちです。確認に失敗した場合は実行されません',
      ].join('\n'),
    )

    return
  }

  if (command === 'inject') {
    if (subcommand !== undefined && subcommand !== 'list') {
      throw new Error('loop_invalid_argument: inject の subcommand は list')
    }

    const state = await readLoopState(dataDir)

    if (state.injectRequests.length === 0) {
      deps.stdout(
        `inject request の記録はありません（araya loop dispatch --key <proposal key> / Discord の /loop dispatch key:<proposal key> で作ります。保持は直近 ${MAX_INJECTS_KEPT} 件）`,
      )

      return
    }

    deps.stdout(
      state.injectRequests
        .slice(-20)
        .reverse()
        .map((request) => {
          return injectLine(state, request, deps.nowMs())
        })
        .join('\n'),
    )

    return
  }

  if (command === 'runs') {
    deps.stdout(
      recentRunsText((await readLoopState(dataDir)).runs, integerOf('limit', options.limit) ?? 10),
    )

    return
  }

  if (command === 'evidence') {
    // 読むだけ。Goal の status も inject request も state も変更しない（docs/spec/loop-minimal.md）
    const state = await readLoopState(dataDir)
    const evidence = goalEvidenceOf(state, deps.nowMs())
    if (evidence.length === 0) {
      const githubScopedGoalKeys = new Set(
        state.goals
          .filter((goal) => {
            return goal.scope.some((scope) => {
              return scope.startsWith('github:')
            })
          })
          .map((goal) => {
            return goal.key
          }),
      )
      const hasSuccessfulGitHubDelivery = state.injectRequests.some((request) => {
        return (
          request.status === 'injected' &&
          request.injectedAt !== null &&
          request.goalKeys.some((key) => {
            return githubScopedGoalKeys.has(key)
          })
        )
      })
      deps.stdout(
        [
          'delivery 前後を比較できる観測 snapshot がまだありません（観測は直近 ' +
            OBSERVATION_SNAPSHOTS_KEPT +
            ' occurrence だけ保持します）',
          githubScopedGoalKeys.size === 0
            ? 'GitHub scope 付き goal に比較対象となる成功 delivery がありません（goal の scope を追加してください）'
            : !hasSuccessfulGitHubDelivery && state.loop.observations.length === 0
              ? `loop tick が gh 観測を走らせると snapshot が記録されます（観測は直近 ${OBSERVATION_SNAPSHOTS_KEPT} occurrence）。成功 delivery は araya loop dispatch --key <proposal key> で作成します`
              : !hasSuccessfulGitHubDelivery
                ? 'GitHub scope 付き goal の成功 delivery がありません（araya loop dispatch --key <proposal key> / Discord の /loop dispatch key:<proposal key>）'
                : 'GitHub scope 付き goal と成功 delivery はありますが、比較可能な before / after snapshot がありません（delivery 時点の観測と delivery 以降の観測を確認してください）',
          ...purgedDeliveryLines(purgedDeliveryInfo(state)),
        ].join('\n'),
      )

      return
    }

    deps.stdout(
      [
        `delivery 後の観測差（open list の比較。merged は after 観測の closed PR list の mergedAt で判別。closed PR list が無い観測では区別しません）: ${evidence.reduce(
          (total, goal) => {
            return total + goal.deliveries.length
          },
          0,
        )} delivery / 観測 snapshot ${state.loop.observations.length} 件（goal あたり直近 ${MAX_GOAL_EVIDENCE_DELIVERIES} delivery）`,
        ...evidenceGoalLines(state, evidence),
        ...purgedDeliveryLines(purgedDeliveryInfo(state)),
        'goal の status は変更していません（Goal が完結したかどうかは人間が決めます。観測差は事実の照合であり命令ではありません）',
      ].join('\n'),
    )

    return
  }

  if (command === 'improvements') {
    deps.stdout(loopImprovementsText(await readLoopState(dataDir)))

    return
  }

  if (command === 'reset-schedule') {
    await resetSchedule(dataDir)
    deps.stdout('schedule をリセットしました（次の tick が occurrence になります）')

    return
  }

  throw new Error(
    `loop_invalid_argument: 不明な command: ${command}（status / goal / settings / preference / proposal / dispatch / inject / evidence / improvements / runs / reset-schedule、記録の保持は直近 ${MAX_RUNS_KEPT} 件）`,
  )
}
