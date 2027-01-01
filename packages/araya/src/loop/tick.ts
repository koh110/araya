// loop の Wakeup loop（Issue #21）の最小形。interval の schedule occurrence（手動 wake があれば
// 間隔を迂回して一度だけ now）を deterministic に決め、
// 判断 run を 1 回走らせて record し、必要なら Discord へ 1 件送る。
// 実行前の gate（enabled・active goal の有無・daily limit・occurrence の重複）と、観測 fingerprint の
// precheck（変化がなければ model を呼ばない）を deterministic な code だけで通す。

import { createHash } from 'node:crypto'
import fs from 'node:fs'

import { collectSecretValues, createRedactor, type Redactor } from '../infrastructure/redaction.ts'
import {
  OBSERVATION_TIMEOUT_MS,
  OBSERVATION_SECTIONS_MAX,
  OBSERVATION_SECTION_LINES_MAX,
  type LoopObservation,
} from './observe.ts'
import type {
  AnyDiscoveryPlugin,
  PluginContext,
  PluginObservation,
  PluginOccurrenceView,
  PluginRun,
} from './plugin.ts'
import {
  PROMPT_RECENT_RUNS,
  buildDecisionPrompt,
  buildGoalPatrolPrompt,
  buildInjectPrompt,
  buildProposalAnswerPrompt,
  loopConversationInstructions,
} from './prompt.ts'
import {
  captureProposalContext,
  markProposalContextUnavailable,
  proposalContextSections,
  refreshProposalContext,
} from './proposal-context.ts'
import { maskNonexistentReferences } from './reference-guard.ts'
import {
  EMPTY_CONVERSATION_READS,
  INJECTABLE_DECISIONS,
  DEFAULT_MAX_CONCURRENT_WORKERS,
  MAX_INJECT_ERROR_CHARS,
  MAX_REASON_CHARS,
  MAX_SCOPE_CHARS,
  MAX_SCOPE_ENTRIES,
  MAX_SUMMARY_CHARS,
  PROPOSAL_DECISIONS,
  DISCOVERY_PLUGIN_ID_PATTERN,
  activeGoalsOf,
  appendObservationSnapshot,
  approvedProposalOf,
  anyGoalChanged,
  OBSERVATION_SNAPSHOT_REPOS_MAX,
  goalHasUnknownFingerprint,
  goalPatrolDue,
  lastInjectAtOf,
  nextPatrolAtOf,
  goalFingerprintsOf,
  isLoopProposalExpired,
  isObservationsShape,
  isProposalAnswerDeliveryDue,
  nextProposalAnswerDeliveryDelayMs,
  pluginTargetsOf,
  isoUtc,
  parseDecision,
  isProposalAutoDispatchAllowed,
  parseIso,
  pinnedEvidenceKeysOf,
  conversationReadsOf,
  proposalAnswerRequestIdOf,
  proposalKeyOf,
  reviewPassed,
  tickMinutesOf,
  utcDayKey,
  utcHour,
  type LoopDecision,
  type LoopGoal,
  type LoopWorkEvidencePayload,
  type LoopModelUsage,
  type LoopObservationSnapshot,
  type LoopProposal,
  type LoopProposalAnswer,
  type LoopWorkOutcome,
  type LoopProposalContext,
  type LoopRun,
  type LoopSettings,
  type LoopState,
} from './model.ts'
import { nextQueued } from './queue.ts'
import {
  closeReconciledProposal,
  enqueueGoalPatrolInject,
  enqueueLoopInject,
  finishLoopInject,
  finishProposalAnswerDelivery,
  gatePendingInjectOnProposalVerification,
  loopDirectory,
  goalEvidenceOf,
  pauseExpiredGoals,
  readLoopState,
  recordLoopDigest,
  recordLoopRun,
  setLoopConversationId,
  takePendingInject,
  releaseProposalAnswerDelivery,
  takePendingProposalAnswer,
  takeProposalReminder,
  updateLoopState,
  upsertProposal,
  type LoopInjectSkip,
} from './store.ts'
import { typed } from '../typed.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const LOOP_TICK_POLL_MS = 60_000
// 期限が何も無い（disabled 等）idle 時の sleep 上限。state.json の watch が効いている間だけ
// この上限まで寝て、外部からの変更（wake）で起きたら期限を再計算する
export const LOOP_SLEEP_MAX_MS = 15 * 60_000
export const LOOP_NOTICE_MAX_CHARS = 1800
const LOOP_FAILURE_NOTICE_AFTER = 3
const LOOP_DIGEST_DECISION_LINES = 6
// digest に並べる open proposal の行数（全部は Discord に流さない。full list は CLI）
const LOOP_DIGEST_PROPOSAL_LINES = 3
// 巡査の配送が試行の上限まで失敗したときの案内
const PATROL_FAILED_GUIDE =
  'loop inject list（CLI か Discord）で状態を確認してください。次の巡査は、失敗から巡査の間隔（goalPatrolMinutes）だけ待って自動で始めます（lastPatrolAt は delivery 成功まで進みません）'

type LoopDecideInput = {
  prompt: string
  requestId: string
  conversationId: number | null
  instructions: string
  // settings.conversationRead。true のときだけ判断会話に main 会話を読む read-only tool が入る
  conversationRead: boolean
}

type LoopDecideResult = {
  text: string
  conversationId: number
  // 判断 run が tool を使った実績。host 以外（test・fake）は省略できる
  conversationReads?: { calls: number; entries: number; chars: number }
}

// メイン会話への inject。常駐 process が chatHandler 経由で実装する（tool を持つのは main 会話だけ）
export type LoopInjectInput = {
  content: string
  notice: string
  requestId: string
  proposalKey: string
  injectKey: string
  // goal の定期巡査 request かどうか（proposal 経由の inject では null / 未設定）
  patrolGoalKey?: string | null
  // どの goal の作業か。作業の記録に残し、結果の集計に使う（Issue #10）
  goalKeys?: readonly string[]
}

// 判断待ちへの人間の回答を main 会話へ届ける input（Issue #239）。requestId は answer ID から決めるので、
// 再試行や再起動後の再配送でも main 会話の turn は重複しない
type LoopAnswerInput = {
  content: string
  notice: string
  requestId: string
  answerId: string
  proposalKey: string
  // 回答先の proposal の goal。proposal が state から消えていれば無い
  goalKeys?: readonly string[]
}

// 作業 session の結果。main 会話への fallback 配送では結末が無い
type LoopDispatchResult =
  | LoopWorkOutcome
  | {
      outcome: LoopWorkOutcome
      modelUsage: LoopModelUsage | null
      workEvidence?: LoopWorkEvidencePayload
    }
  | void

export type LoopTickDeps = {
  dataDir: string
  devRoot: string
  decide: (input: LoopDecideInput) => Promise<LoopDecideResult>
  // 通知の配送。host（transport.ts）は main session への注入で実装する（main session が本体、
  // Discord・Paseo・CLI は写し）。test・fake では省略できる
  deliver?: (text: string, eventId: string) => Promise<void>
  dispatchInject?: (input: LoopInjectInput) => Promise<LoopDispatchResult>
  // 回答の配送 port。持たない process（CLI など）は回答を取り出さない（試行回数を消費しない）。
  // responseItemId は main 会話の応答の transcript item（分かれば）
  dispatchAnswer?: (
    input: LoopAnswerInput,
  ) => Promise<{ responseItemId: string | null; workOutcome?: LoopWorkOutcome }>
  redactor: Redactor
  log: (entry: Record<string, unknown>) => void
  nowMs: () => number
  env?: Readonly<Record<string, string | undefined>>
  pollMs?: number
  // 同時に動かす作業 session の数（config.json の loop.maxConcurrentWorkers）
  maxConcurrentWorkers?: number
  // deadline ベース sleep の上限（既定 LOOP_SLEEP_MAX_MS）。watch が使えない環境では pollMs に
  // フォールバックする。test では短い値を渡して loop の再評価間隔を制御できる
  sleepMaxMs?: number
  runCommand?: PluginContext['runCommand']
  observationTimeoutMs?: number
  // 注入する discovery plugin。class 固有 plugin は host 側 assembly で決める
  plugins?: readonly AnyDiscoveryPlugin[]
}

export type LoopInjectOutcome =
  | { kind: 'nothing' }
  | {
      kind: 'injected'
      injectKey: string
      proposalKey: string
      attempts: number
      patrolGoalKey?: string | null
    }
  | {
      kind: 'failed'
      injectKey: string
      proposalKey: string
      attempts: number
      message: string
      patrolGoalKey?: string | null
    }
  | { kind: 'unavailable'; injectKey: string; message: string }
  | { kind: 'blocked'; injectKey: string; proposalKey: string; message: string }
  | { kind: 'awaiting_verification'; injectKey: string; proposalKey: string; message: string }

// 判断待ちへの回答の配送結果（Issue #239）
export type LoopAnswerDeliveryOutcome =
  | { kind: 'nothing' }
  | { kind: 'delivered'; answerId: string; attempts: number }
  | { kind: 'failed'; answerId: string; attempts: number; final: boolean; message: string }

// goal 定期巡査の enqueue 結果（inject の delivery は injectOnce が別の poll で担う）
export type LoopPatrolOutcome =
  | { kind: 'disabled' }
  | { kind: 'nothing' }
  | { kind: 'skipped'; goalKey: string; skipped: LoopInjectSkip | null }
  | { kind: 'queued'; goalKey: string; injectKey: string }

export type LoopTickOutcome =
  | { kind: 'disabled' }
  | { kind: 'no_active_goal' }
  | { kind: 'failure_cooldown'; cooldownUntil: string }
  | { kind: 'goals_review_paused'; goals: string[] }
  | { kind: 'not_due'; occurrenceKey: string; dueAt: string }
  | { kind: 'occurrence_recorded'; occurrenceKey: string }
  | { kind: 'daily_limit'; runsToday: number; maxRunsPerDay: number }
  | { kind: 'already_running' }
  | {
      kind: 'prechecked_noop'
      occurrenceKey: string
      reason: string
      remindersSent: number
      digestSent: boolean
    }
  | {
      kind: 'ran'
      occurrenceKey: string
      decision: LoopDecision
      notified: boolean
      proposalKey: string | null
      injectKey: string | null
      injectSkipped: LoopInjectSkip | null
      remindersSent: number
      digestSent: boolean
    }
  | { kind: 'failed'; occurrenceKey: string; consecutiveFailures: number; message: string }

function occurrenceKeyOf(plannedAtMs: number) {
  return `loop:${isoUtc(plannedAtMs)}`
}

function noticeEventId(occurrenceKey: string) {
  // この値は loop/host が main conversation への inject requestId（冪等性キー）として
  // そのまま使う。base（旧版）は 18 桁だったため、桁を拡張すると更新をまたぐ同一 loop
  // 通知の requestId が既存の durable 記録と一致せず、既存回答の再利用ではなく新しい
  // turn になり得る。通知ID側の桁要件はないので、冪等性キーを安定させるため base と
  // 同じ 18 桁に固定する。
  return `loop-${createHash('sha256').update(occurrenceKey).digest('hex').slice(0, 18)}`
}

function buildLoopNotice(run: LoopRun, settings: LoopSettings) {
  const lines = [
    `loop 判断 [${run.decision}] ${run.plannedAt}`,
    `REASON: ${run.reason}`,
    `goals: ${run.goalKeys.length > 0 ? run.goalKeys.join(', ') : '（なし）'}`,
    dispatchNoteOf(run.decision, settings),
  ]

  if (run.summary !== '') {
    lines.push(`根拠: ${run.summary.split('\n').slice(0, 4).join(' / ')}`)
  }

  if (run.observationGaps.length > 0) {
    lines.push(`observation gaps: ${run.observationGaps.join(' / ')}`)
  }

  return lines.join('\n').slice(0, LOOP_NOTICE_MAX_CHARS)
}

// dispatch が何を意味するかを通知に書く（mode と autoDispatch で変わる）
function dispatchNoteOf(decision: LoopDecision, settings: LoopSettings) {
  if (decision !== 'dispatch' && decision !== 'investigate') {
    return `mode: ${settings.mode}`
  }

  if (settings.mode === 'dry_run') {
    return 'mode: dry_run（提案の記録だけ。作業は実行していません）'
  }

  if (decision === 'investigate') {
    // investigate は「main 会話に read-only 調査をさせる」案件として承認できる
    return settings.autoDispatch
      ? 'mode: active + autoDispatch（investigate も次の poll で作業 session へ渡します）'
      : 'mode: active（araya loop dispatch --key <proposal key>（CLI）か Discord の `loop dispatch --key <proposal key>` で承認するとメイン会話で調査・必要な作業を進めます）'
  }

  return settings.autoDispatch
    ? 'mode: active + autoDispatch（次の poll で作業 session へ渡します）'
    : 'mode: active（araya loop dispatch --key <proposal key>（CLI）か Discord の `loop dispatch --key <proposal key>` で承認すると作業 session へ渡します）'
}

function buildReviewPauseNotice(goal: LoopGoal) {
  return [
    `loop goal review: ${goal.key} を自動 paused にしました（reviewAt ${goal.reviewAt}）`,
    '続けるには araya loop goal resume --key ' +
      goal.key +
      '（Discord なら `loop goal resume --key ' +
      goal.key +
      '`）、終わらせるなら araya loop goal retire --key ' +
      goal.key +
      '（`loop goal retire --key ' +
      goal.key +
      '`）',
  ]
    .join('\n')
    .slice(0, LOOP_NOTICE_MAX_CHARS)
}

function formatRemaining(nowMs: number, expiresAt: string) {
  const remainingMs = Date.parse(expiresAt) - nowMs
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
    return null
  }
  const totalMinutes = Math.floor(remainingMs / 60_000)
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  const parts: string[] = []
  if (hours > 0) {
    parts.push(`${hours} 時間`)
  }
  if (minutes > 0) {
    parts.push(`${minutes} 分`)
  }
  if (parts.length === 0) {
    return 'まもなく期限切れ'
  }
  return `${parts.join(' ')}残り`
}

function buildReminderNotices(
  proposal: LoopProposal,
  context: LoopProposalContext,
  reminderIndex: number,
  maxReminders: number,
  nowMs: number,
  heading = `loop 提案の再提醒 ${reminderIndex}/${maxReminders}`,
  extraLine = '',
) {
  const remaining = formatRemaining(nowMs, proposal.expiresAt)
  const deadline = remaining === null ? proposal.expiresAt : `${proposal.expiresAt}（${remaining}）`
  const response = `応答: /loop proposal resolve key:${proposal.key}（Discord） | araya loop proposal resolve --key ${proposal.key}（CLI）`
  const sections = proposalContextSections(context)
  const notices: string[] = []
  function paginatedNotices(
    title: string,
    lines: readonly string[],
    footerLines: readonly string[],
  ) {
    const titleTemplate = `${title} · page 999/999`
    const bodyBudget =
      LOOP_NOTICE_MAX_CHARS - titleTemplate.length - footerLines.join('\n').length - 2
    if (bodyBudget <= 0) {
      throw new Error('proposal reminder の固定文が通知上限を超えています')
    }

    const fragments = lines.flatMap((line) => {
      const chunks: string[] = []
      let chunk = ''
      for (const character of line) {
        if (chunk.length + character.length > bodyBudget && chunk !== '') {
          chunks.push(chunk)
          chunk = ''
        }
        chunk += character
      }
      if (chunk !== '' || chunks.length === 0) chunks.push(chunk)
      return chunks
    })
    const pages: string[][] = [[]]
    let pageLength = 0

    for (const fragment of fragments) {
      const page = pages.at(-1)
      if (page === undefined) continue
      const addedLength = fragment.length + (page.length > 0 ? 1 : 0)
      if (pageLength + addedLength > bodyBudget) {
        pages.push([fragment])
        pageLength = fragment.length
      } else {
        page.push(fragment)
        pageLength += addedLength
      }
    }

    return pages.map((page, pageIndex) => {
      const notice = [
        titleTemplate.replace('page 999/999', `page ${pageIndex + 1}/${pages.length}`),
        ...page,
        ...footerLines,
      ].join('\n')
      if (notice.length > LOOP_NOTICE_MAX_CHARS) {
        throw new Error('proposal reminder の分割後通知が上限を超えています')
      }
      return notice
    })
  }

  for (const section of sections) {
    const title = `${heading} [${proposal.decision}] ${proposal.key} · Q${section.questionNumber}`
    const deadlineLine = `期限: ${deadline}（応答がなければ期限切れになります）`
    const completeNotice = [
      title,
      `REASON: ${proposal.reason}`,
      ...(extraLine === '' ? [] : [extraLine]),
      `状態確認: ${context.checkedAt}`,
      ...section.lines,
      deadlineLine,
      response,
      section.askLine,
    ].join('\n')

    if (completeNotice.length <= LOOP_NOTICE_MAX_CHARS) {
      notices.push(completeNotice)
      continue
    }

    const footerLines = [deadlineLine, response, section.askLine]
    notices.push(
      ...paginatedNotices(
        title,
        [
          `REASON: ${proposal.reason}`,
          ...(extraLine === '' ? [] : [extraLine]),
          `状態確認: ${context.checkedAt}`,
          section.lines[0] ?? '質問',
        ],
        footerLines,
      ),
    )
    notices.push(
      ...paginatedNotices(
        `${title} context`,
        [`状態確認: ${context.checkedAt}`, ...section.lines.slice(1)],
        footerLines,
      ),
    )
  }

  return notices
}

function buildDigestNotice(
  runs: readonly LoopRun[],
  openProposals: readonly LoopProposal[],
  gaps: number,
  nowMs: number,
) {
  const counts = new Map<string, number>()

  for (const run of runs) {
    counts.set(run.decision, (counts.get(run.decision) ?? 0) + 1)
  }

  const decisionLines = [...counts.entries()]
    .sort((left, right) => {
      return right[1] - left[1]
    })
    .slice(0, LOOP_DIGEST_DECISION_LINES)
    .map(([decision, count]) => {
      return `${decision}: ${count}`
    })
  const latestRequest = runs.findLast((run) => {
    return run.decision === 'request_human'
  })
  const lines = [
    `loop digest ${utcDayKey(nowMs)}`,
    `runs: ${runs.length}（model 判断 ${
      runs.filter((run) => {
        return run.source === 'model'
      }).length
    } / precheck noop ${
      runs.length -
      runs.filter((run) => {
        return run.source === 'model'
      }).length
    }）`,
    decisionLines.length > 0 ? decisionLines.join(' / ') : '判断なし',
  ]

  if (latestRequest !== undefined) {
    lines.push(`最新の request_human: ${latestRequest.reason}`)
  }

  lines.push(`open proposals: ${openProposals.length}`)

  for (const proposal of openProposals.slice(0, LOOP_DIGEST_PROPOSAL_LINES)) {
    // 人間が `araya loop proposal resolve --key <key>` で応答できるよう key をそのまま出す。
    // reason は途中切断だと意味が読めなくなるため全文を入れる（全体は下の上限で抑える）
    lines.push(`  - [${proposal.decision}] ${proposal.key}: ${proposal.reason}`)
  }

  if (openProposals.length > LOOP_DIGEST_PROPOSAL_LINES) {
    lines.push(
      `  （他 ${openProposals.length - LOOP_DIGEST_PROPOSAL_LINES} 件は araya loop proposal list）`,
    )
  }

  if (openProposals.length > 0) {
    lines.push(
      `応答: /loop proposal resolve key:<key>（Discord）または araya loop proposal resolve --key <key>（CLI）`,
    )
  }

  if (gaps > 0) {
    lines.push(`observation gaps: ${gaps} 件`)
  }

  const text = lines.join('\n')
  if (text.length <= LOOP_NOTICE_MAX_CHARS) {
    return text
  }

  // 全体上限を超えた場合は意味のある位置で切り、全文は CLI で読めることを案内する
  const tail = '\n…（long、全文は araya loop proposal list）'
  return `${text.slice(0, LOOP_NOTICE_MAX_CHARS - tail.length)}${tail}`
}

// model を呼ばずに 1 日の run を数える。precheck noop は model budget を使わない
function modelRunsOfToday(state: LoopState, nowMs: number) {
  const day = utcDayKey(nowMs)

  return state.runs.filter((run) => {
    const decidedAt = parseIso(run.decidedAt)

    return run.source === 'model' && decidedAt !== null && utcDayKey(decidedAt) === day
  }).length
}

// 提案の作業と定期巡査で、worker の結果を同じ形で保存する
function workResultOf(result: LoopDispatchResult) {
  if (result === undefined) return {}
  if (typeof result === 'string') return { workOutcome: result }

  return {
    workOutcome: result.outcome,
    modelUsage: result.modelUsage,
    workEvidence: result.workEvidence,
  }
}

export function createLoop(deps: LoopTickDeps) {
  const pollMs = deps.pollMs ?? LOOP_TICK_POLL_MS
  const controller = new AbortController()
  // 実行中 flag だけ memory。連続失敗・cooldown・fingerprint・proposal は state file（durable）
  let running = false

  // deadline ベース sleep の interrupt 機構。wake() と state.json の directory watch の両方から
  // requestWake() が呼ばれ、sleep 中の run() を即座に起きた後に期限を再計算させる
  let wakeWaiters: Array<() => void> = []

  function requestWake() {
    const waiters = wakeWaiters
    wakeWaiters = []

    for (const resolve of waiters) {
      resolve()
    }
  }

  async function sleepUntilWake(ms: number) {
    if (controller.signal.aborted || ms <= 0) {
      return
    }

    await new Promise<void>((resolve) => {
      let settled = false
      let timer: NodeJS.Timeout | undefined

      function finish() {
        if (settled) {
          return
        }

        settled = true

        if (timer !== undefined) {
          clearTimeout(timer)
        }

        controller.signal.removeEventListener('abort', onAbort)
        wakeWaiters = wakeWaiters.filter((waiter) => {
          return waiter !== onWake
        })
        resolve()
      }

      function onWake() {
        finish()
      }
      function onAbort() {
        finish()
      }

      timer = setTimeout(finish, ms)
      wakeWaiters.push(onWake)
      controller.signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  // loop directory を watch して state.json の変更（CLI / Discord / 他 process からの書き込み、
  // 自身含む）で wake する。writeLoopState は一時 file に書いてから rename するため、file 単位の
  // watch は inode が壊れる。directory watch に絞って state.json の event だけ拾う
  function startStateWatcher() {
    try {
      const directory = loopDirectory(deps.dataDir)
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
      const watcher = fs.watch(directory, { persistent: false }, (_event, filename) => {
        if (filename === null || filename === 'state.json') {
          requestWake()
        }
      })
      // watch 自体の失敗（directory 削除など）は sleep 上限フォールバックに任せる
      watcher.on('error', () => {})

      return () => {
        watcher.close()
      }
    } catch {
      return null
    }
  }

  const plugins = deps.plugins ?? []
  const pluginCtx: PluginContext = Object.freeze({
    cwd: deps.devRoot,
    env: Object.freeze({ ...deps.env }),
    nowMs: deps.nowMs,
    runCommand: deps.runCommand,
    timeoutMs: deps.observationTimeoutMs,
  })
  const proposalContextCtx = Object.freeze({
    cwd: pluginCtx.cwd,
    env: pluginCtx.env,
    runCommand: pluginCtx.runCommand,
    timeoutMs: pluginCtx.timeoutMs,
    redact: (text: string) => {
      return deps.redactor.redact(text)
    },
  })

  function pluginTextRedactor(secretValues: readonly string[]) {
    const redactor = createRedactor([...collectSecretValues(pluginCtx.env ?? {}), ...secretValues])

    return (text: string) => {
      return deps.redactor.redact(redactor.redact(text))
    }
  }

  function safePluginText(text: string, secretValues: readonly string[] = []) {
    try {
      return pluginTextRedactor(secretValues)(text)
    } catch {
      return '[REDACTED]'
    }
  }

  function readPluginSecretValues(
    plugin: AnyDiscoveryPlugin,
    previous: readonly string[] = [],
    onValue?: (value: string) => void,
  ) {
    const declared = plugin.secretValues(pluginCtx)

    if (!Array.isArray(declared)) {
      throw new Error('invalid plugin secret values')
    }

    const values = new Set(previous)
    const length = declared.length

    for (let index = 0; index < length; index += 1) {
      const value: unknown = declared[index]

      if (typeof value !== 'string') {
        throw new Error('invalid plugin secret values')
      }

      if (value !== '') {
        values.add(value)
        onValue?.(value)
      }
    }

    return Object.freeze([...values])
  }

  function queuePluginFailureLog(
    queue: Array<{ pluginId: string; message: string }>,
    pluginId: string,
    message: string,
  ) {
    queue.push({ pluginId, message })
  }

  function flushPluginFailureLogs(
    queue: Array<{ pluginId: string; message: string }>,
    secretValues: readonly string[],
  ) {
    for (const entry of queue) {
      deps.log({
        type: 'loop_observation_failed',
        pluginId: safePluginText(entry.pluginId, secretValues),
        message: safePluginText(entry.message, secretValues),
      })
    }
  }

  function safePluginFailure(phase: string) {
    // arbitrary error message には secretValues 未申告の値も含まれ得るので、内容を state/log に出さない
    return `plugin ${phase} failed`
  }

  function immutablePluginObservation<TData>(observation: PluginObservation<TData>) {
    return Object.freeze({
      ...observation,
      gaps: Object.freeze(
        mapHostArray(observation.gaps, (gap) => {
          return gap
        }),
      ),
    }) satisfies PluginObservation<TData>
  }

  function immutablePluginObservations<TData>(observations: readonly PluginObservation<TData>[]) {
    return Object.freeze(observations.map(immutablePluginObservation))
  }

  function redactPluginObservation<TData>(
    observation: PluginObservation<TData>,
    redactionSecrets: readonly string[],
    target = observation.target,
  ) {
    const redact = pluginTextRedactor(redactionSecrets)
    const observedAt = observation.observedAt
    const originalFingerprint = observation.fingerprint
    const fingerprint = originalFingerprint === null ? null : redact(originalFingerprint)
    const data = observation.data

    return immutablePluginObservation({
      target: redact(target),
      ...(observedAt === undefined ? {} : { observedAt: redact(observedAt) }),
      fingerprint: fingerprint === originalFingerprint ? fingerprint : null,
      gaps: mapHostArray(observation.gaps, (gap) => {
        return redact(redact(gap).replace(/\s+/gu, ' ').trim())
      }),
      ...(data === undefined ? {} : { data }),
    })
  }

  function redactPluginObservations<TData>(
    observations: readonly PluginObservation<TData>[],
    redactionSecrets: readonly string[],
  ) {
    return Object.freeze(
      observations.map((observation) => {
        return redactPluginObservation(observation, redactionSecrets)
      }),
    )
  }

  // 引数は plugin の値を読んだ順に受け取り、検証してから凍結した observation にする
  function frozenPluginObservation(
    target: string,
    observedAt: unknown,
    fingerprint: unknown,
    gaps: string[],
    data: unknown,
  ) {
    if (
      (observedAt !== undefined && typeof observedAt !== 'string') ||
      (fingerprint !== null && typeof fingerprint !== 'string')
    ) {
      throw new Error('invalid plugin observation')
    }

    return Object.freeze({
      target,
      ...(observedAt === undefined ? {} : { observedAt }),
      fingerprint,
      gaps: Object.freeze(gaps),
      ...(data === undefined ? {} : { data }),
    })
  }

  function safePluginObservations(
    targets: readonly string[],
    collected: readonly PluginObservation<unknown>[],
  ) {
    const selected = new Set(targets)
    const byTarget = new Map<string, PluginObservation<unknown>>()
    const collectedLength = collected.length

    for (let index = 0; index < collectedLength; index += 1) {
      const entry = collected[index]

      if (entry === undefined) {
        continue
      }

      const target = entry.target

      if (typeof target !== 'string') {
        throw new Error('invalid plugin observation target')
      }

      if (!selected.has(target) || byTarget.has(target)) {
        continue
      }

      byTarget.set(
        target,
        frozenPluginObservation(
          target,
          entry.observedAt,
          entry.fingerprint,
          copyPluginStringArray(entry.gaps),
          entry.data,
        ),
      )
    }

    return Object.freeze(
      targets.map((target) => {
        return (
          byTarget.get(target) ??
          immutablePluginObservation({
            target,
            fingerprint: null,
            gaps: ['plugin omitted observation for selected target'],
          })
        )
      }),
    )
  }

  function mapHostArray<TValue, TResult>(
    values: readonly TValue[],
    transform: (value: TValue, index: number) => TResult,
  ) {
    const copied: TResult[] = []
    for (const [index, value] of values.entries()) {
      copied.push(transform(value, index))
    }

    return copied
  }

  function safePluginView(
    view: PluginOccurrenceView,
    secretValues: readonly string[],
    maxGapChars?: number,
  ) {
    const redact = pluginTextRedactor(secretValues)
    function redactGap(gap: string) {
      const redacted = redact(redact(gap).replace(/\s+/gu, ' ').trim())

      return maxGapChars === undefined ? redacted : redacted.slice(0, maxGapChars)
    }

    let snapshot: LoopObservationSnapshot | null = null

    if (view.snapshot !== null) {
      const candidate: LoopObservationSnapshot = {
        occurrenceKey: redact(view.snapshot.occurrenceKey),
        observedAt: redact(view.snapshot.observedAt),
        repos: mapHostArray(view.snapshot.repos, (repo) => {
          return {
            repo: redact(repo.repo),
            openIssues: repo.openIssues,
            openPrs: repo.openPrs,
            draftPrs: repo.draftPrs,
            issueNumbers: mapHostArray(repo.issueNumbers, redact),
            prNumbers: mapHostArray(repo.prNumbers, redact),
            ...(repo.mergedPrNumbers === undefined || repo.closedPrNumbers === undefined
              ? {}
              : {
                  mergedPrNumbers: mapHostArray(repo.mergedPrNumbers, redact),
                  closedPrNumbers: mapHostArray(repo.closedPrNumbers, redact),
                }),
            fingerprint: repo.fingerprint === null ? null : redact(repo.fingerprint),
          }
        }),
      }

      // secret redaction で GitHub snapshot の識別子/時刻/fingerprint が壊れた場合は保存しない
      if (isObservationsShape([candidate])) {
        snapshot = candidate
      }
    }

    return {
      observation: {
        collectedAt: redact(view.observation.collectedAt),
        repos: mapHostArray(view.observation.repos, (repo) => {
          return {
            repo: redact(repo.repo),
            openIssues: repo.openIssues,
            openPrs: repo.openPrs,
            draftPrs: repo.draftPrs,
            items: mapHostArray(repo.items, redact),
            issueNumbers: mapHostArray(repo.issueNumbers, redact),
            prNumbers: mapHostArray(repo.prNumbers, redact),
            gaps: mapHostArray(repo.gaps, redactGap),
            fingerprint: repo.fingerprint === null ? null : redact(repo.fingerprint),
          }
        }),
        ...(view.observation.sections === undefined
          ? {}
          : {
              // section 名と行も plugin 由来の外部 text として redaction・截断を通す（命令ではないが注入面は塞ぐ）
              sections: mapHostArray(view.observation.sections, (section) => {
                return {
                  section: redact(section.section).replace(/\s+/gu, ' ').trim(),
                  lines: mapHostArray(section.lines, (line) => {
                    return redact(line).replace(/\s+/gu, ' ').trim().slice(0, 240)
                  }).slice(0, OBSERVATION_SECTION_LINES_MAX),
                }
              }).slice(0, OBSERVATION_SECTIONS_MAX),
            }),
      } satisfies LoopObservation,
      snapshot,
    }
  }

  function copyPluginStringArray(value: unknown) {
    if (!Array.isArray(value)) {
      throw new Error('invalid plugin string array')
    }

    const length = value.length
    const copied: string[] = []

    for (let index = 0; index < length; index += 1) {
      const item: unknown = value[index]

      if (typeof item !== 'string') {
        throw new Error('invalid plugin string array')
      }

      copied.push(item)
    }

    return copied
  }

  function copyObservationRepo(repo: LoopObservation['repos'][number]) {
    if (repo === null || typeof repo !== 'object') {
      throw new Error('invalid plugin observation repo')
    }

    // plugin の値を 1 回ずつ読んで複製してから検証する
    const copied = {
      repo: repo.repo,
      openIssues: repo.openIssues,
      openPrs: repo.openPrs,
      draftPrs: repo.draftPrs,
      fingerprint: repo.fingerprint,
      items: copyPluginStringArray(repo.items),
      issueNumbers: copyPluginStringArray(repo.issueNumbers),
      prNumbers: copyPluginStringArray(repo.prNumbers),
      gaps: copyPluginStringArray(repo.gaps),
    }

    if (
      typeof copied.repo !== 'string' ||
      (copied.openIssues !== null && !Number.isSafeInteger(copied.openIssues)) ||
      (copied.openPrs !== null && !Number.isSafeInteger(copied.openPrs)) ||
      (copied.draftPrs !== null && !Number.isSafeInteger(copied.draftPrs)) ||
      (copied.fingerprint !== null && typeof copied.fingerprint !== 'string')
    ) {
      throw new Error('invalid plugin observation repo')
    }

    return copied
  }

  // section は class-neutral な観測テキスト。plugin 由来の外部 text なので deep copy で検証する
  function copyObservationSections(rawSections: unknown) {
    if (rawSections !== undefined && !Array.isArray(rawSections)) {
      throw new Error('invalid plugin observation section')
    }

    if (rawSections === undefined) {
      return {}
    }

    return {
      sections: mapHostArray(rawSections, (value) => {
        if (!isRecord(value)) {
          throw new Error('invalid plugin observation section')
        }

        const sectionName = value.section
        const rawLines = value.lines

        if (typeof sectionName !== 'string' || !Array.isArray(rawLines)) {
          throw new Error('invalid plugin observation section')
        }

        return {
          section: sectionName,
          lines: mapHostArray(rawLines, (line) => {
            if (typeof line !== 'string') {
              throw new Error('invalid plugin observation section')
            }

            return line
          }),
        }
      }),
    }
  }

  function copyPluginSnapshot(rawSnapshot: PluginOccurrenceView['snapshot']) {
    if (rawSnapshot === null) {
      return null
    }

    if (typeof rawSnapshot !== 'object') {
      throw new Error('invalid plugin occurrence snapshot')
    }

    const occurrenceKey = rawSnapshot.occurrenceKey
    const observedAt = rawSnapshot.observedAt
    const rawSnapshotRepos = rawSnapshot.repos

    if (
      typeof occurrenceKey !== 'string' ||
      typeof observedAt !== 'string' ||
      !Array.isArray(rawSnapshotRepos)
    ) {
      throw new Error('invalid plugin occurrence snapshot')
    }

    return {
      occurrenceKey,
      observedAt,
      repos: mapHostArray(rawSnapshotRepos, copySnapshotRepo),
    } satisfies LoopObservationSnapshot
  }

  function copySnapshotRepo(repo: LoopObservationSnapshot['repos'][number]) {
    if (repo === null || typeof repo !== 'object') {
      throw new Error('invalid plugin snapshot repo')
    }

    const copied = {
      repo: repo.repo,
      openIssues: repo.openIssues,
      openPrs: repo.openPrs,
      draftPrs: repo.draftPrs,
      fingerprint: repo.fingerprint,
      issueNumbers: copyPluginStringArray(repo.issueNumbers),
      prNumbers: copyPluginStringArray(repo.prNumbers),
    }
    const mergedPrNumbers = repo.mergedPrNumbers
    const closedPrNumbers = repo.closedPrNumbers

    if (
      typeof copied.repo !== 'string' ||
      (copied.openIssues !== null && !Number.isSafeInteger(copied.openIssues)) ||
      (copied.openPrs !== null && !Number.isSafeInteger(copied.openPrs)) ||
      (copied.draftPrs !== null && !Number.isSafeInteger(copied.draftPrs)) ||
      (copied.fingerprint !== null && typeof copied.fingerprint !== 'string')
    ) {
      throw new Error('invalid plugin snapshot repo')
    }

    return {
      ...copied,
      // closed PR list を取得できなかった repo には両方とも無い。片方だけなら不正として拒否する
      ...(mergedPrNumbers === undefined && closedPrNumbers === undefined
        ? {}
        : {
            mergedPrNumbers: copyPluginStringArray(mergedPrNumbers),
            closedPrNumbers: copyPluginStringArray(closedPrNumbers),
          }),
    }
  }

  function copyPluginView(view: PluginOccurrenceView) {
    if (view === null || typeof view !== 'object') {
      throw new Error('invalid plugin occurrence view')
    }

    const rawObservation: unknown = view.observation

    if (!isRecord(rawObservation)) {
      throw new Error('invalid plugin observation view')
    }

    const collectedAt = rawObservation.collectedAt
    const rawObservationRepos = rawObservation.repos

    if (typeof collectedAt !== 'string' || !Array.isArray(rawObservationRepos)) {
      throw new Error('invalid plugin observation view')
    }

    return {
      observation: {
        collectedAt,
        repos: mapHostArray(rawObservationRepos, copyObservationRepo),
        ...copyObservationSections(rawObservation.sections),
      },
      snapshot: copyPluginSnapshot(view.snapshot),
    } satisfies PluginOccurrenceView
  }

  // 注入された discovery plugin を宣言順に走らせる。plugin ごとの失敗は loop を止めない
  // （境界 doc 受け入れ条件 3: safeObserve と同型の failure path）
  async function observeAll(
    goals: LoopState['goals'],
    failureLogs: Array<{ pluginId: string; message: string }>,
  ) {
    const runs: PluginRun[] = []

    for (const plugin of plugins) {
      let pluginId: string

      try {
        const candidate = plugin.id

        if (typeof candidate !== 'string' || !DISCOVERY_PLUGIN_ID_PATTERN.test(candidate)) {
          throw new Error('invalid plugin id')
        }

        pluginId = candidate
      } catch {
        const message = safePluginFailure('identity')
        queuePluginFailureLog(failureLogs, 'unknown', message)
        runs.push({
          plugin,
          pluginId: 'unknown',
          redactionSecrets: Object.freeze([]),
          pluginGaps: Object.freeze([message]),
          skipAssembly: true,
          targets: Object.freeze([]),
          unobservedTargets: Object.freeze([]),
          observations: Object.freeze([]),
        })
        continue
      }

      const scopeTargets = pluginTargetsOf(goals, pluginId)

      if (scopeTargets.length === 0) {
        continue
      }

      let redactionSecrets: readonly string[]
      const capturedSecrets = new Set<string>()

      try {
        redactionSecrets = readPluginSecretValues(plugin, [], (secret) => {
          capturedSecrets.add(secret)
        })
      } catch {
        redactionSecrets = Object.freeze([...capturedSecrets])
        const message = safePluginFailure('secret values')
        queuePluginFailureLog(failureLogs, pluginId, message)
        runs.push({
          plugin,
          pluginId,
          redactionSecrets,
          pluginGaps: Object.freeze([message]),
          skipAssembly: true,
          targets: Object.freeze([]),
          unobservedTargets: Object.freeze([]),
          observations: Object.freeze([]),
        })
        continue
      }

      const acceptedTargets: string[] = []
      let targetValidationFailed = false

      for (const target of scopeTargets) {
        try {
          if (plugin.acceptsTarget(target)) {
            acceptedTargets.push(target)
          }
        } catch {
          targetValidationFailed = true
          break
        }
      }

      if (targetValidationFailed) {
        const message = safePluginFailure('target validation')
        queuePluginFailureLog(failureLogs, pluginId, message)
        runs.push({
          plugin,
          pluginId,
          redactionSecrets,
          pluginGaps: Object.freeze(acceptedTargets.length === 0 ? [message] : []),
          skipAssembly: true,
          targets: Object.freeze([...acceptedTargets]),
          unobservedTargets: Object.freeze([]),
          observations: immutablePluginObservations(
            acceptedTargets.map((target) => {
              return {
                target,
                fingerprint: null,
                gaps: [message],
              }
            }),
          ),
        })
        continue
      }

      if (acceptedTargets.length === 0) {
        runs.push({
          plugin,
          pluginId,
          redactionSecrets,
          pluginGaps: Object.freeze([]),
          skipAssembly: true,
          targets: Object.freeze([]),
          unobservedTargets: Object.freeze([]),
          observations: Object.freeze([]),
        })
        continue
      }

      let selectedTargets: readonly string[]
      let unobservedTargets: readonly string[]

      try {
        selectedTargets = Object.freeze(acceptedTargets.slice(0, plugin.maxTargets))
        unobservedTargets = Object.freeze(acceptedTargets.slice(selectedTargets.length))
      } catch {
        const message = safePluginFailure('target selection')
        queuePluginFailureLog(failureLogs, pluginId, message)
        runs.push({
          plugin,
          pluginId,
          redactionSecrets,
          pluginGaps: Object.freeze([]),
          skipAssembly: false,
          targets: Object.freeze([...acceptedTargets]),
          unobservedTargets: Object.freeze([]),
          observations: immutablePluginObservations(
            acceptedTargets.map((target) => {
              return {
                target,
                fingerprint: null,
                gaps: [message],
              }
            }),
          ),
        })
        continue
      }

      if (selectedTargets.length === 0) {
        runs.push({
          plugin,
          pluginId,
          redactionSecrets,
          pluginGaps: Object.freeze([]),
          skipAssembly: false,
          targets: selectedTargets,
          unobservedTargets,
          observations: Object.freeze([]),
        })
        continue
      }

      try {
        function pushCollected(collected: readonly PluginObservation<unknown>[]) {
          // observation を読むときに失敗しても、直前に得た secrets を failure path へ残す
          redactionSecrets = readPluginSecretValues(plugin, redactionSecrets, (secret) => {
            capturedSecrets.add(secret)
          })
          runs.push({
            plugin,
            pluginId,
            redactionSecrets,
            pluginGaps: Object.freeze([]),
            skipAssembly: false,
            targets: selectedTargets,
            unobservedTargets,
            observations: safePluginObservations(selectedTargets, collected),
          })
        }
        pushCollected(await plugin.collect(selectedTargets, pluginCtx))
      } catch {
        redactionSecrets = Object.freeze([...capturedSecrets])
        try {
          redactionSecrets = readPluginSecretValues(plugin, redactionSecrets, (secret) => {
            capturedSecrets.add(secret)
          })
        } catch {
          redactionSecrets = Object.freeze([...capturedSecrets])
          // collect 失敗時に秘密値を再取得できなくても、以前の値を failure path に維持する
        }
        const message = safePluginFailure('collect')
        queuePluginFailureLog(failureLogs, pluginId, message)
        runs.push({
          plugin,
          pluginId,
          redactionSecrets,
          pluginGaps: Object.freeze([]),
          skipAssembly: false,
          targets: selectedTargets,
          unobservedTargets,
          observations: immutablePluginObservations(
            selectedTargets.map((target) => {
              return {
                target,
                fingerprint: null,
                gaps: [message],
              }
            }),
          ),
        })
      }
    }

    return runs
  }

  // plugin が assemble する occurrence view（prompt・evidence snapshot）を plugin 順に連結する。
  // view を持たない plugin の観測は fingerprint・gap だけ lifecycle に出す（class 中立 snapshot は実装順 2）
  function mergeOccurrence(
    occurrenceKey: string,
    runs: PluginRun[],
    failureLogs: Array<{ pluginId: string; message: string }>,
  ) {
    const views: Array<{ runIndex: number; run: PluginRun; view: PluginOccurrenceView }> = []
    const safeRuns: PluginRun[] = []
    const assemblyFailureGaps = new Map<number, string>()
    const preparationFailures = new Set<AnyDiscoveryPlugin>()
    const preparedRuns = runs.map((run) => {
      const capturedSecrets = new Set(run.redactionSecrets)
      try {
        return {
          ...run,
          redactionSecrets: readPluginSecretValues(run.plugin, run.redactionSecrets, (secret) => {
            capturedSecrets.add(secret)
          }),
        }
      } catch {
        preparationFailures.add(run.plugin)
        return { ...run, redactionSecrets: Object.freeze([...capturedSecrets]) }
      }
    })
    const occurrenceSecrets = new Set(
      preparedRuns.flatMap((run) => {
        return run.redactionSecrets
      }),
    )
    const assembleRedactionSecrets = [...occurrenceSecrets]
    function failedAssemblyRun(
      run: PluginRun,
      redactionSecrets: readonly string[],
      runIndex: number,
    ) {
      const message = safePluginFailure('assemble')
      queuePluginFailureLog(failureLogs, run.pluginId, message)
      assemblyFailureGaps.set(runIndex, message)

      return {
        ...run,
        redactionSecrets,
        pluginGaps: Object.freeze([...run.pluginGaps]),
        observations: immutablePluginObservations(
          run.targets.map((target, index) => {
            const observation = run.observations[index]
            return {
              target,
              fingerprint: observation?.fingerprint ?? null,
              gaps: [...(observation?.gaps ?? [])],
            }
          }),
        ),
      }
    }

    for (const [runIndex, run] of preparedRuns.entries()) {
      if (run.skipAssembly) {
        safeRuns.push(
          preparationFailures.has(run.plugin)
            ? failedAssemblyRun(run, run.redactionSecrets, runIndex)
            : run,
        )
        continue
      }

      let redactionSecrets = run.redactionSecrets
      const capturedSecrets = new Set(redactionSecrets)
      let observations = run.observations

      try {
        if (preparationFailures.has(run.plugin)) {
          throw new Error('plugin secret values unavailable')
        }
        observations = redactPluginObservations(observations, assembleRedactionSecrets)
        const view = run.plugin.assemble(occurrenceKey, observations, pluginCtx)
        redactionSecrets = readPluginSecretValues(run.plugin, redactionSecrets, (secret) => {
          capturedSecrets.add(secret)
          occurrenceSecrets.add(secret)
        })
        for (const secret of redactionSecrets) occurrenceSecrets.add(secret)

        if (view !== null) {
          views.push({ runIndex, run, view: copyPluginView(view) })
        }
        safeRuns.push({ ...run, redactionSecrets, observations: run.observations })
      } catch {
        redactionSecrets = Object.freeze([...capturedSecrets])
        const retryCapturedSecrets = new Set(redactionSecrets)
        try {
          redactionSecrets = readPluginSecretValues(run.plugin, redactionSecrets, (secret) => {
            retryCapturedSecrets.add(secret)
            occurrenceSecrets.add(secret)
          })
        } catch {
          // assemble failure 後も、取得済みの値を failure path に保持する
        }
        redactionSecrets = Object.freeze([...retryCapturedSecrets])
        for (const secret of redactionSecrets) occurrenceSecrets.add(secret)
        safeRuns.push(failedAssemblyRun(run, redactionSecrets, runIndex))
      }
    }
    let finalViews = views.map(({ view }) => {
      return view
    })

    if (views.length > 0 && occurrenceSecrets.size > assembleRedactionSecrets.length) {
      let stabilized = false
      const failedRunIndices = new Set<number>()

      for (let pass = 0; pass < 3 && !stabilized; pass += 1) {
        const passSecrets = [...occurrenceSecrets]
        const passViews: Array<{ runIndex: number; view: PluginOccurrenceView }> = []
        let expanded = false

        for (const { runIndex, run } of views) {
          if (failedRunIndices.has(runIndex)) continue
          let redactionSecrets = safeRuns[runIndex]?.redactionSecrets ?? run.redactionSecrets
          const capturedSecrets = new Set(redactionSecrets)

          try {
            const view = run.plugin.assemble(
              occurrenceKey,
              redactPluginObservations(run.observations, passSecrets),
              pluginCtx,
            )
            redactionSecrets = readPluginSecretValues(run.plugin, redactionSecrets, (secret) => {
              if (!occurrenceSecrets.has(secret)) expanded = true
              occurrenceSecrets.add(secret)
              capturedSecrets.add(secret)
            })

            for (const secret of redactionSecrets) {
              if (!occurrenceSecrets.has(secret)) expanded = true
              occurrenceSecrets.add(secret)
            }
            if (view !== null) passViews.push({ runIndex, view: copyPluginView(view) })
            safeRuns[runIndex] = { ...run, redactionSecrets, observations: run.observations }
          } catch {
            redactionSecrets = Object.freeze([...capturedSecrets])
            try {
              redactionSecrets = readPluginSecretValues(run.plugin, redactionSecrets, (secret) => {
                if (!occurrenceSecrets.has(secret)) expanded = true
                occurrenceSecrets.add(secret)
                capturedSecrets.add(secret)
              })
            } catch {
              // 途中まで取得できた値も capturedSecrets と occurrenceSecrets に保持する
            }
            redactionSecrets = Object.freeze([...capturedSecrets])
            safeRuns[runIndex] = failedAssemblyRun(run, redactionSecrets, runIndex)
            failedRunIndices.add(runIndex)
          }
        }

        if (!expanded) {
          stabilized = true
          finalViews = passViews.map(({ view }) => {
            return view
          })
        }
      }

      if (!stabilized) {
        finalViews = []

        for (const { runIndex, run: originalRun } of views) {
          if (failedRunIndices.has(runIndex)) continue
          const run = safeRuns[runIndex] ?? originalRun
          safeRuns[runIndex] = failedAssemblyRun(run, run.redactionSecrets, runIndex)
        }
      }
    }

    const completeSecretSet = [...occurrenceSecrets]
    const safeViews = finalViews.map((view) => {
      return safePluginView(view, completeSecretSet)
    })
    const firstView = safeViews[0]
    const sections = safeViews
      .flatMap((view) => {
        return [...(view.observation.sections ?? [])]
      })
      .slice(0, OBSERVATION_SECTIONS_MAX)
    const observation: LoopObservation = {
      collectedAt:
        firstView === undefined ? isoUtc(pluginCtx.nowMs()) : firstView.observation.collectedAt,
      repos: safeViews.flatMap((view) => {
        return view.observation.repos
      }),
      ...(sections.length === 0 ? {} : { sections }),
    }
    const snapshots = safeViews.flatMap((view) => {
      return view.snapshot === null ? [] : [view.snapshot]
    })

    // evidence view が無い occurrence（client 故障・観測可能な scope 無し）は比較 side を作らない
    if (observation.repos.length === 0 || snapshots.length === 0) {
      return {
        observation,
        snapshot: null,
        pluginRuns: safeRuns,
        assemblyFailureGaps: [...assemblyFailureGaps.entries()]
          .sort(([left], [right]) => {
            return left - right
          })
          .map(([, gap]) => {
            return gap
          }),
      }
    }

    if (snapshots.length === 1) {
      return {
        observation,
        snapshot: snapshots[0] ?? null,
        pluginRuns: safeRuns,
        assemblyFailureGaps: [...assemblyFailureGaps.entries()]
          .sort(([left], [right]) => {
            return left - right
          })
          .map(([, gap]) => {
            return gap
          }),
      }
    }

    // 複数 class の evidence view は実装順 2 までの暫定連結（上限は state validation の上限に揃える）
    return {
      observation,
      snapshot: {
        occurrenceKey,
        observedAt: snapshots[0]?.observedAt ?? observation.collectedAt,
        repos: snapshots
          .flatMap((snapshot) => {
            return snapshot.repos
          })
          .slice(0, OBSERVATION_SNAPSHOT_REPOS_MAX),
      },
      pluginRuns: safeRuns,
      assemblyFailureGaps: [...assemblyFailureGaps.entries()]
        .sort(([left], [right]) => {
          return left - right
        })
        .map(([, gap]) => {
          return gap
        }),
    }
  }

  async function notify(text: string, eventId: string) {
    if (deps.deliver === undefined) {
      return false
    }

    try {
      await deps.deliver(text, eventId)

      return true
    } catch {
      deps.log({
        type: 'loop_notice_failed',
        eventId,
        code: 'notification_delivery_failed',
      })

      return false
    }
  }

  // review 期限を過ぎた goal を自動 paused にし、goal ごとに 1 件だけ案内する
  async function pauseExpiredGoalsAndNotify(now: number) {
    const paused = await pauseExpiredGoals(deps.dataDir, now)

    for (const goal of paused) {
      deps.log({ type: 'loop_goal_review_paused', key: goal.key, reviewAt: goal.reviewAt ?? '' })
      await notify(
        buildReviewPauseNotice(goal),
        noticeEventId(`review:${goal.key}:${goal.reviewAt ?? ''}`),
      )
    }

    return paused
  }

  async function refreshOpenProposalContexts(now: number) {
    // 再提醒やモデルの再提案に依存せず、期限内の open proposal を各 occurrence で再検証する。
    const proposals = (await readLoopState(deps.dataDir)).proposals.filter((proposal) => {
      return proposal.status === 'open' && !isLoopProposalExpired(proposal, now)
    })

    for (const proposal of proposals) {
      let refreshedContext: LoopProposalContext
      try {
        refreshedContext = await refreshProposalContext(proposal.context, proposalContextCtx, now)
      } catch (error) {
        refreshedContext = markProposalContextUnavailable(proposal.context, now)
        deps.log({
          type: 'loop_proposal_context_refresh_failed',
          key: proposal.key,
          message: deps.redactor.redact(errorMessage(error)),
        })
      }

      await updateLoopState(deps.dataDir, (next) => {
        const current = next.proposals.find((entry) => {
          return (
            entry.key === proposal.key &&
            entry.createdAt === proposal.createdAt &&
            entry.updatedAt === proposal.updatedAt &&
            entry.status === 'open'
          )
        })

        if (current === undefined) return
        current.context = refreshedContext
        const allResolved =
          refreshedContext.questions.length > 0 &&
          refreshedContext.questions.every((question) => {
            return question.status === 'resolved'
          })
        current.status = allResolved
          ? 'resolved'
          : refreshedContext.questions.some((question) => {
                return question.status === 'active'
              })
            ? 'open'
            : 'archived'
        current.updatedAt = isoUtc(now)
        if (current.status !== 'open') {
          current.closure = {
            at: current.updatedAt,
            by: allResolved ? 'context_resolved' : 'context_stale',
            reason: allResolved
              ? 'すべての質問の対象が解決済みになった'
              : '未解決の質問がすべて stale になり、回答対象が残っていない',
          }
        }
      })
    }

    return (await readLoopState(deps.dataDir)).proposals
  }

  // 未解決 proposal の再提醒を 1 件だけ送る（backoff: tickMinutes * 2^n、上限 maxProposalReminders）
  async function sendOneReminder(now: number, everyMs: number) {
    const taken = await takeProposalReminder(deps.dataDir, { nowMs: now, everyMs })

    if (taken === null) {
      return 0
    }

    const expectedUpdatedAt = taken.proposal.updatedAt
    const refreshedContext = taken.proposal.context

    const refreshed = await updateLoopState(deps.dataDir, (next) => {
      const current = next.proposals.find((proposal) => {
        return (
          proposal.key === taken.proposal.key &&
          proposal.status === 'open' &&
          proposal.updatedAt === expectedUpdatedAt
        )
      })

      if (current === undefined) return null
      current.context = refreshedContext
      current.status =
        refreshedContext.questions.length > 0 &&
        refreshedContext.questions.every((question) => {
          return question.status === 'resolved'
        })
          ? 'resolved'
          : 'open'
      current.updatedAt = isoUtc(now)
      return { ...current }
    })

    if (
      refreshed === null ||
      refreshed.status !== 'open' ||
      !refreshed.context.questions.some((question) => {
        return question.status === 'active'
      })
    ) {
      deps.log({
        type: 'loop_proposal_reminder_skipped',
        key: taken.proposal.key,
        reason: refreshed?.status ?? 'proposal changed before reminder',
      })
      return 0
    }

    const state = await readLoopState(deps.dataDir)
    const notices = buildReminderNotices(
      refreshed,
      refreshedContext,
      taken.reminderIndex,
      state.settings.maxProposalReminders,
      now,
      undefined,
      dispatchNoteOf(refreshed.decision, state.settings),
    )
    let sent = true
    for (const [pageIndex, notice] of notices.entries()) {
      // 失敗した page があっても残りは送る（await を左辺に置く）
      sent =
        (await notify(
          notice,
          noticeEventId(
            `reminder:${taken.proposal.key}:${taken.proposal.createdAt}:${taken.reminderIndex}:${pageIndex + 1}`,
          ),
        )) && sent
    }
    deps.log({
      type: 'loop_proposal_reminder',
      key: refreshed.key,
      decision: refreshed.decision,
      reminderIndex: taken.reminderIndex,
      pages: notices.length,
      sent,
    })

    return notices.length > 0 ? 1 : 0
  }

  async function sendDigestIfNeeded(now: number) {
    const state = await readLoopState(deps.dataDir)
    const settings = state.settings

    if (settings.digestHourUtc === null || utcHour(now) !== settings.digestHourUtc) {
      return false
    }

    const last = parseIso(state.loop.lastDigestAt)

    if (last !== null && utcDayKey(last) === utcDayKey(now)) {
      return false
    }

    const day = utcDayKey(now)
    const runs = state.runs.filter((run) => {
      const decidedAt = parseIso(run.decidedAt)

      return decidedAt !== null && utcDayKey(decidedAt) === day
    })
    const openProposals = state.proposals.filter((proposal) => {
      return proposal.status === 'open'
    })
    const sent = await notify(
      buildDigestNotice(
        runs,
        openProposals,
        runs.reduce((total, run) => {
          return total + run.observationGaps.length
        }, 0),
        now,
      ),
      noticeEventId(`digest:${day}`),
    )

    if (sent) {
      await recordLoopDigest(deps.dataDir, now)
    }

    deps.log({
      type: 'loop_digest',
      day,
      runs: runs.length,
      openProposals: openProposals.length,
      sent,
    })

    return sent
  }

  // 判断待ちへの人間の回答を 1 件、作業 session へ渡す（Issue #239）。loop の enabled 設定には依存しない
  // （loop を止めている間も、人間の回答は届ける）。配送 port を持たない process は取り出さない
  async function deliverAnswerOnce(onDispatch: () => void = () => {}) {
    if (deps.dispatchAnswer === undefined) {
      return { kind: 'nothing' } satisfies LoopAnswerDeliveryOutcome
    }

    // 取り出しは lock つきで state.json を書き直す（watcher が runner を起こす）。対象が無ければ読み取りだけで終える
    const now = deps.nowMs()
    if (
      !isProposalAnswerDeliveryDue(
        (await readLoopState(deps.dataDir)).proposalAnswers,
        now,
        answersInFlight,
      )
    ) {
      return { kind: 'nothing' } satisfies LoopAnswerDeliveryOutcome
    }

    const taken = await takePendingProposalAnswer(deps.dataDir, now, answersInFlight)

    if (taken === null) {
      return { kind: 'nothing' } satisfies LoopAnswerDeliveryOutcome
    }

    answersInFlight.add(taken.id)

    try {
      return typed<LoopAnswerDeliveryOutcome>(
        await deliverAnswer(taken, deps.dispatchAnswer, onDispatch),
      )
    } finally {
      answersInFlight.delete(taken.id)
    }
  }

  async function deliverAnswer(
    taken: LoopProposalAnswer,
    dispatchAnswer: NonNullable<typeof deps.dispatchAnswer>,
    onDispatch: () => void,
  ) {
    // 訂正元の配送状態を文面に反映し、提案の種類は回答時に紐づいた proposal record から導出する
    const fresh = await readLoopState(deps.dataDir)
    const proposal = fresh.proposals.find((entry) => {
      return entry.key === taken.proposalKey && taken.proposalCreatedAts.includes(entry.createdAt)
    })
    const prompt = buildProposalAnswerPrompt({
      answer: taken,
      answers: fresh.proposalAnswers ?? [],
      decision: proposal?.decision ?? null,
    })

    try {
      onDispatch()
      const result = await untilStopped(
        dispatchAnswer({
          content: prompt.content,
          notice: prompt.notice,
          requestId: proposalAnswerRequestIdOf(taken.id),
          answerId: taken.id,
          proposalKey: taken.proposalKey,
          goalKeys: proposal?.goalKeys,
        }),
      )
      const settled = await finishProposalAnswerDelivery(deps.dataDir, taken.id, {
        ok: true,
        nowMs: deps.nowMs(),
        responseItemId: result.responseItemId,
        workOutcome: result.workOutcome,
      })
      deps.log({
        type: 'loop_answer_delivered',
        answerId: taken.id,
        proposalKey: taken.proposalKey,
        attempts: settled?.delivery.attempts ?? taken.delivery.attempts,
      })

      return {
        kind: 'delivered',
        answerId: taken.id,
        attempts: settled?.delivery.attempts ?? taken.delivery.attempts,
      } satisfies LoopAnswerDeliveryOutcome
    } catch (error) {
      if (controller.signal.aborted) {
        await releaseProposalAnswerDelivery(deps.dataDir, taken.id)

        return { kind: 'nothing' } satisfies LoopAnswerDeliveryOutcome
      }

      const message = deps.redactor.redact(errorMessage(error)).slice(0, MAX_INJECT_ERROR_CHARS)
      const settled = await finishProposalAnswerDelivery(deps.dataDir, taken.id, {
        ok: false,
        nowMs: deps.nowMs(),
        error: message,
      })
      const final = settled?.delivery.status === 'failed'
      deps.log({
        type: 'loop_answer_delivery_failed',
        answerId: taken.id,
        proposalKey: taken.proposalKey,
        attempts: settled?.delivery.attempts ?? taken.delivery.attempts,
        final,
        message,
      })

      if (final) {
        await notify(
          [
            `判断待ちへの回答を作業 session で実行できませんでした（answer: ${taken.id} / proposal: ${taken.proposalKey} / Q${taken.questionNumber}）`,
            `error: ${message}`,
            '判断待ち一覧の「回答済み」で配送失敗を確認し、必要なら同じ内容で訂正して送り直してください（自動では再送しません）',
          ].join('\n'),
          noticeEventId(`answer-delivery-failed:${taken.id}`),
        )
      }

      return {
        kind: 'failed',
        answerId: taken.id,
        attempts: settled?.delivery.attempts ?? taken.delivery.attempts,
        final,
        message,
      } satisfies LoopAnswerDeliveryOutcome
    }
  }

  // pending inject request を 1 件メイン会話へ渡す。schedule の occurrence とは独立に動く
  // （人間が承認した案件を次の tick まで待たない）
  // 実行中の request key。並行数と goal の重複はこの集合で判断する
  const inFlight = new Set<string>()
  // 実行中の回答 ID。回答は人が待っているので、定期巡査などとは別の枠で並行させる
  const answersInFlight = new Set<string>()
  const answerLimit = deps.maxConcurrentWorkers ?? DEFAULT_MAX_CONCURRENT_WORKERS

  const pendingStarts = new Set<Promise<unknown>>()
  let workerFinished = false

  // 停止時は少しだけ完了を待ち、長い作業は打ち切る。打ち切った request は startedAt を残し、次の起動で繋ぎ直す
  async function untilStopped<T>(work: Promise<T>) {
    const stopped = Promise.withResolvers<never>()
    let timer: NodeJS.Timeout | undefined
    function onAbort() {
      timer = setTimeout(() => {
        stopped.reject(new Error('loop_stopped'))
      }, STOP_GRACE_MS)
    }
    controller.signal.addEventListener('abort', onAbort, { once: true })
    // 起動中に停止した場合、abort event はもう来ない
    if (controller.signal.aborted) {
      onAbort()
    }

    try {
      return await Promise.race([work, stopped.promise])
    } finally {
      controller.signal.removeEventListener('abort', onAbort)
      clearTimeout(timer)
    }
  }

  async function injectOnce(onDispatch: () => void = () => {}) {
    let takenKey: string | undefined

    try {
      return typed<LoopInjectOutcome>(
        await runQueued((key) => {
          takenKey = key
        }, onDispatch),
      )
    } finally {
      if (takenKey !== undefined) {
        inFlight.delete(takenKey)
      }
    }
  }

  // 始める作業が無くなるまで起動する。作業の完了は待たず、終わった時点で loop を起こす
  async function startWhileAvailable(
    once: (onDispatch: () => void) => Promise<unknown>,
    onError: (error: unknown) => void,
    hasRoom: () => boolean,
  ) {
    while (!controller.signal.aborted && hasRoom()) {
      const dispatched = Promise.withResolvers<boolean>()
      let startedWork = false
      const started: Promise<unknown> = once(() => {
        startedWork = true
        dispatched.resolve(true)
      })
        .catch(onError)
        .finally(() => {
          pendingStarts.delete(started)
          dispatched.resolve(false)
          // 始める作業が無かった回で印を立てると、loop が寝なくなる
          if (startedWork) {
            // loop が処理中だと wake は届かないので、寝る前に確認する印も残す
            workerFinished = true
            requestWake()
          }
        })
      pendingStarts.add(started)

      if (!(await dispatched.promise)) {
        return
      }
    }
  }

  // queue が空くか上限に達するまで始める。
  // 起動前の確認（proposal の参照確認）は判断 run と競合しないよう、run() の中で順に進める
  async function startQueued() {
    await startWhileAvailable(
      injectOnce,
      (error) => {
        deps.log({
          type: 'loop_inject_poll_failed',
          message: deps.redactor.redact(errorMessage(error)).slice(0, 500),
        })
      },
      () => {
        // 上限は takePendingInject が見る
        return true
      },
    )
  }

  async function runQueued(claim: (key: string) => void, onDispatch: () => void) {
    if (!(await readLoopState(deps.dataDir)).settings.enabled) {
      return { kind: 'nothing' } satisfies LoopInjectOutcome
    }

    const taken = await takePendingInject(
      deps.dataDir,
      deps.nowMs(),
      inFlight,
      deps.maxConcurrentWorkers,
    )

    if (taken === null) {
      return { kind: 'nothing' } satisfies LoopInjectOutcome
    }

    claim(taken.key)

    if (deps.dispatchInject === undefined) {
      const settled = await finishLoopInject(deps.dataDir, taken.key, {
        ok: false,
        nowMs: deps.nowMs(),
        error: 'loop_inject_unavailable: main 会話を持つ Araya の常駐 process で実行してください',
      })
      // ok: false なので proposal は open のまま（人間が dispatch をやり直せる）
      deps.log({
        type: 'loop_inject_unavailable',
        injectKey: taken.key,
        attempts: settled.request.attempts,
      })

      if (settled.request.status === 'failed') {
        await notify(
          (taken.patrolGoalKey === null
            ? [
                `loop dispatch の inject をできませんでした（proposal: ${taken.proposalKey} / attempt ${settled.request.attempts}）。main 会話を持つ Araya の常駐 process で動かしてください`,
                `loop inject list（CLI か Discord）で状態を確認し、必要なら loop dispatch --key ${taken.proposalKey} で新しい承認を作り直してください（同じ案件は自動で再実行しません）`,
              ]
            : [
                `loop goal 定期巡査の inject をできませんでした（goal: ${taken.patrolGoalKey} / attempt ${settled.request.attempts}）。main 会話を持つ Araya の常駐 process で動かしてください`,
                PATROL_FAILED_GUIDE,
              ]
          ).join('\n'),
          noticeEventId(`inject-unavailable:${taken.key}`),
        )
      }

      return {
        kind: 'unavailable',
        injectKey: taken.key,
        message: settled.request.lastError ?? 'loop_inject_unavailable',
      } satisfies LoopInjectOutcome
    }

    // prompt を作るための proposal・goal を取り出し後に読み直す（tick 本体や CLI の変更を反映する）
    const fresh = await readLoopState(deps.dataDir)

    // goal 定期巡査の request は proposal を持たない。巡査対象 goal の現状を渡す別の prompt を使う
    if (taken.patrolGoalKey !== null) {
      const patrolGoal = fresh.goals.find((goal) => {
        return goal.key === taken.patrolGoalKey
      })

      if (patrolGoal === undefined) {
        const settled = await finishLoopInject(deps.dataDir, taken.key, {
          ok: false,
          nowMs: deps.nowMs(),
          error: `loop_goal_missing: patrol 対象の goal ${taken.patrolGoalKey} が state から消えました`,
        })
        deps.log({
          type: 'loop_patrol_inject_goal_missing',
          injectKey: taken.key,
          goalKey: taken.patrolGoalKey,
          attempts: settled.request.attempts,
        })

        return {
          kind: 'failed',
          injectKey: taken.key,
          proposalKey: taken.proposalKey,
          attempts: settled.request.attempts,
          message: settled.request.lastError ?? 'loop_goal_missing',
          patrolGoalKey: taken.patrolGoalKey,
        } satisfies LoopInjectOutcome
      }

      const patrolPrompt = buildGoalPatrolPrompt({
        goal: patrolGoal,
        request: taken,
        allowWork:
          fresh.settings.enabled &&
          fresh.settings.mode === 'active' &&
          patrolGoal.status === 'active' &&
          (patrolGoal.autoDispatch ?? fresh.settings.autoDispatch),
      })

      let result: LoopDispatchResult

      try {
        onDispatch()
        result = await untilStopped(
          deps.dispatchInject({
            content: patrolPrompt.content,
            notice: patrolPrompt.notice,
            requestId: taken.requestId,
            proposalKey: taken.proposalKey,
            injectKey: taken.key,
            patrolGoalKey: taken.patrolGoalKey,
            goalKeys: taken.goalKeys,
          }),
        )
      } catch (error) {
        if (controller.signal.aborted) return { kind: 'nothing' } satisfies LoopInjectOutcome
        const message = deps.redactor.redact(errorMessage(error)).slice(0, MAX_INJECT_ERROR_CHARS)
        const settled = await finishLoopInject(deps.dataDir, taken.key, {
          ok: false,
          nowMs: deps.nowMs(),
          error: message,
        })
        deps.log({
          type: 'loop_patrol_inject_failed',
          injectKey: taken.key,
          goalKey: taken.patrolGoalKey,
          attempts: settled.request.attempts,
          status: settled.request.status,
          message,
        })

        if (settled.request.status === 'failed') {
          await notify(
            [
              `loop goal 定期巡査の inject に失敗しました（goal: ${taken.patrolGoalKey} / attempt ${settled.request.attempts}）`,
              `error: ${message}`,
              PATROL_FAILED_GUIDE,
            ].join('\n'),
            noticeEventId(`patrol-inject-failed:${taken.key}`),
          )
        }

        return {
          kind: 'failed',
          injectKey: taken.key,
          proposalKey: taken.proposalKey,
          attempts: settled.request.attempts,
          message,
          patrolGoalKey: taken.patrolGoalKey,
        } satisfies LoopInjectOutcome
      }

      const settled = await finishLoopInject(deps.dataDir, taken.key, {
        ok: true,
        ...workResultOf(result),
        nowMs: deps.nowMs(),
      })
      deps.log({
        type: 'loop_patrol_inject',
        injectKey: taken.key,
        goalKey: taken.patrolGoalKey,
        authorizedBy: taken.authorizedBy,
        attempts: settled.request.attempts,
        contentChars: patrolPrompt.content.length,
      })

      return {
        kind: 'injected',
        injectKey: taken.key,
        proposalKey: taken.proposalKey,
        attempts: settled.request.attempts,
        patrolGoalKey: taken.patrolGoalKey,
      } satisfies LoopInjectOutcome
    }

    const proposal = approvedProposalOf(fresh.proposals, taken)

    if (proposal === undefined) {
      const settled = await finishLoopInject(deps.dataDir, taken.key, {
        ok: false,
        nowMs: deps.nowMs(),
        error: `loop_proposal_not_found: 承認した proposal ${taken.proposalKey} が state にありません`,
      })
      deps.log({
        type: 'loop_inject_proposal_missing',
        injectKey: taken.key,
        proposalKey: taken.proposalKey,
      })

      if (settled.request.status === 'failed') {
        await notify(
          [
            `loop dispatch の inject をできませんでした（承認した proposal ${taken.proposalKey} が state にありません / attempt ${settled.request.attempts}）`,
            `araya loop proposal list / araya loop inject list で状態を確認してください`,
          ].join('\n'),
          noticeEventId(`inject-proposal-missing:${taken.key}`),
        )
      }

      return {
        kind: 'failed',
        injectKey: taken.key,
        proposalKey: taken.proposalKey,
        attempts: settled.request.attempts,
        message: settled.request.lastError ?? 'loop_proposal_not_found',
      } satisfies LoopInjectOutcome
    }

    let verifiedContext: LoopProposalContext
    try {
      verifiedContext = await refreshProposalContext(
        proposal.context,
        proposalContextCtx,
        deps.nowMs(),
        { acknowledgeUnverified: taken.verificationAcknowledgedAt !== null },
      )
    } catch {
      verifiedContext = markProposalContextUnavailable(proposal.context, deps.nowMs())
    }

    const verificationGate = await gatePendingInjectOnProposalVerification(deps.dataDir, {
      key: taken.key,
      context: verifiedContext,
      expectedContext: proposal.context,
      nowMs: deps.nowMs(),
    })

    if (verificationGate.status === 'not_pending') {
      return { kind: 'nothing' } satisfies LoopInjectOutcome
    }

    if (verificationGate.status !== 'ready') {
      deps.log({
        type: `loop_inject_${verificationGate.status}`,
        injectKey: taken.key,
        proposalKey: taken.proposalKey,
      })
      return {
        kind: verificationGate.status,
        injectKey: taken.key,
        proposalKey: taken.proposalKey,
        message:
          verificationGate.status === 'blocked'
            ? '参照先の状態が変わったか解決済みのため、判断を見直してください'
            : '参照先を確認できないため、requestは実行せず確認待ちに戻しました',
      } satisfies LoopInjectOutcome
    }

    const { content, notice } = buildInjectPrompt({
      goals: taken.goalKeys
        .map((key) => {
          return fresh.goals.find((goal) => {
            return goal.key === key
          })
        })
        .filter(isDefinedGoal),
      proposal: verificationGate.proposal,
      request: verificationGate.request,
    })

    let result: LoopDispatchResult

    try {
      onDispatch()
      result = await untilStopped(
        deps.dispatchInject({
          content,
          notice,
          requestId: taken.requestId,
          proposalKey: taken.proposalKey,
          injectKey: taken.key,
          goalKeys: taken.goalKeys,
        }),
      )
    } catch (error) {
      if (controller.signal.aborted) return { kind: 'nothing' } satisfies LoopInjectOutcome
      const message = deps.redactor.redact(errorMessage(error)).slice(0, MAX_INJECT_ERROR_CHARS)
      const settled = await finishLoopInject(deps.dataDir, taken.key, {
        ok: false,
        nowMs: deps.nowMs(),
        error: message,
      })
      deps.log({
        type: 'loop_inject_failed',
        injectKey: taken.key,
        proposalKey: taken.proposalKey,
        attempts: settled.request.attempts,
        status: settled.request.status,
        message,
      })

      if (settled.request.status === 'failed') {
        await notify(
          [
            `loop dispatch の inject に失敗しました（proposal: ${taken.proposalKey} / attempt ${settled.request.attempts}）`,
            `error: ${message}`,
            `loop inject list（CLI か Discord）で状態を確認し、必要なら loop dispatch --key ${taken.proposalKey} で新しい承認を作り直してください（同じ案件は自動で再実行しません）`,
          ].join('\n'),
          noticeEventId(`inject-failed:${taken.key}`),
        )
      }

      return {
        kind: 'failed',
        injectKey: taken.key,
        proposalKey: taken.proposalKey,
        attempts: settled.request.attempts,
        message,
      } satisfies LoopInjectOutcome
    }

    const settled = await finishLoopInject(deps.dataDir, taken.key, {
      ok: true,
      ...workResultOf(result),
      nowMs: deps.nowMs(),
    })
    deps.log({
      type: 'loop_inject',
      injectKey: taken.key,
      proposalKey: taken.proposalKey,
      authorizedBy: taken.authorizedBy,
      attempts: settled.request.attempts,
      contentChars: content.length,
      // proposal を resolved に寄せたかどうか（寄せた場合は後続 run には「inject 済み」側で見る）
      proposalResolved: settled.proposalResolved,
    })

    return {
      kind: 'injected',
      injectKey: taken.key,
      proposalKey: taken.proposalKey,
      attempts: settled.request.attempts,
    } satisfies LoopInjectOutcome
  }

  async function tickOnce() {
    if (running) {
      return { kind: 'already_running' } satisfies LoopTickOutcome
    }

    running = true
    return typed<Promise<LoopTickOutcome>>(
      tickOnceBody().finally(() => {
        running = false
      }),
    )
  }

  async function tickOnceBody() {
    const state = await readLoopState(deps.dataDir)

    if (!state.settings.enabled) {
      return { kind: 'disabled' } satisfies LoopTickOutcome
    }

    const now = deps.nowMs()
    const cooldownUntil = parseIso(state.loop.failureCooldownUntil)

    if (cooldownUntil !== null && cooldownUntil > now) {
      return {
        kind: 'failure_cooldown',
        cooldownUntil: state.loop.failureCooldownUntil ?? '',
      } satisfies LoopTickOutcome
    }

    const settings = state.settings
    const everyMs = tickMinutesOf(settings)
    // state file への write は本当に期限切れの goal があるときだけ（60 秒 poll で毎回書き換えない）
    const reviewPaused = state.goals.some((goal) => {
      return goal.status === 'active' && reviewPassed(goal, now)
    })
      ? await pauseExpiredGoalsAndNotify(now)
      : []

    if (reviewPaused.length > 0) {
      return {
        kind: 'goals_review_paused',
        goals: reviewPaused.map((goal) => {
          return goal.key
        }),
      } satisfies LoopTickOutcome
    }

    const goals = activeGoalsOf(state)

    if (goals.length === 0) {
      return { kind: 'no_active_goal' } satisfies LoopTickOutcome
    }

    // 停止中に過ぎた occurrence は catch-up せず、now 以下の最新の occurrence 1 件で判断する
    const lastOccurrenceAt = parseIso(state.loop.lastOccurrenceAt)
    const elapsed = lastOccurrenceAt === null ? 0 : Math.floor((now - lastOccurrenceAt) / everyMs)
    let plannedAt: number
    let missedOccurrences = 0

    if (lastOccurrenceAt === null) {
      plannedAt = now
    } else if (elapsed < 1) {
      plannedAt = lastOccurrenceAt + everyMs
    } else {
      plannedAt = lastOccurrenceAt + elapsed * everyMs
      missedOccurrences = elapsed - 1
    }

    // 手動 wake は間隔だけ迂回する。enabled・cooldown・daily limit・precheck は後段の gate のまま
    if (plannedAt > now && parseIso(state.loop.wakeRequestedAt ?? null) !== null) {
      plannedAt = now
    }

    const occurrenceKey = occurrenceKeyOf(plannedAt)

    if (plannedAt > now) {
      return { kind: 'not_due', occurrenceKey, dueAt: isoUtc(plannedAt) } satisfies LoopTickOutcome
    }

    if (
      state.runs.some((run) => {
        return run.occurrenceKey === occurrenceKey
      })
    ) {
      // crash などで schedule だけ戻っていない状態。同じ occurrence を再び走らせない
      await updateLoopState(deps.dataDir, (next) => {
        next.loop.lastOccurrenceAt = isoUtc(plannedAt)
        next.loop.wakeRequestedAt = null
      })

      return { kind: 'occurrence_recorded', occurrenceKey } satisfies LoopTickOutcome
    }

    const runsToday = modelRunsOfToday(state, now)

    const startedAt = now
    // 観測 snapshot は model 判断の成否に関わらず occurrence の事実として残す（失敗 path でも追記する）
    let occurrenceSnapshot: LoopObservationSnapshot | null = null

    try {
      const refreshedProposals = await refreshOpenProposalContexts(startedAt)
      const hasProposalToReview = refreshedProposals.some((proposal) => {
        return proposal.status === 'open' && !isLoopProposalExpired(proposal, startedAt)
      })
      const dailyLimitReached = settings.maxRunsPerDay > 0 && runsToday >= settings.maxRunsPerDay
      const proposalReviewOnly = dailyLimitReached && hasProposalToReview

      if (dailyLimitReached && !hasProposalToReview) {
        // proposal の参照先確認は LLM run とは別の保守処理。60秒 poll で GitHub を再読込し続けないよう、
        // この schedule occurrence は処理済みにする。
        await updateLoopState(deps.dataDir, (next) => {
          next.loop.lastOccurrenceAt = isoUtc(plannedAt)
          next.loop.wakeRequestedAt = null
        })
        return {
          kind: 'daily_limit',
          runsToday,
          maxRunsPerDay: settings.maxRunsPerDay,
        } satisfies LoopTickOutcome
      }
      const failureLogs: Array<{ pluginId: string; message: string }> = []
      const merged = mergeOccurrence(
        occurrenceKey,
        await observeAll(goals, failureLogs),
        failureLogs,
      )
      const occurrenceRedactionSecrets = merged.pluginRuns.flatMap((run) => {
        return run.redactionSecrets
      })
      flushPluginFailureLogs(failureLogs, occurrenceRedactionSecrets)
      const safeOccurrence = safePluginView(
        { observation: merged.observation, snapshot: merged.snapshot },
        occurrenceRedactionSecrets,
        200,
      )
      const observationRuns = merged.pluginRuns.map((run) => {
        return {
          ...run,
          pluginGaps: Object.freeze(
            run.pluginGaps.map((gap) => {
              return safePluginText(gap, occurrenceRedactionSecrets)
            }),
          ),
          observations: redactPluginObservations(run.observations, occurrenceRedactionSecrets),
          rawObservations: run.observations,
        }
      })
      const observation = safeOccurrence.observation
      const observedRepos = observation.repos
        .map((repo) => {
          return repo.repo
        })
        .filter((repo) => {
          return repo.trim().length > 0 && repo.length <= MAX_SCOPE_CHARS
        })
        .slice(0, MAX_SCOPE_ENTRIES)
      function safeGapText(gap: string) {
        return safePluginText(
          safePluginText(gap, occurrenceRedactionSecrets).replace(/\s+/gu, ' ').trim(),
          occurrenceRedactionSecrets,
        ).slice(0, 200)
      }
      const gaps = [
        ...merged.assemblyFailureGaps.map(safeGapText),
        ...observationRuns.flatMap((run) => {
          return [
            ...run.pluginGaps.map(safeGapText),
            // class 内の label に target を含む gap text はそのまま使う（prefix の重複を避ける）
            ...run.rawObservations.flatMap((entry) => {
              return entry.gaps.map((gap) => {
                return safeGapText(gap.includes(entry.target) ? gap : `${entry.target}: ${gap}`)
              })
            }),
          ]
        }),
      ]
      const repoFingerprints = observationRuns.flatMap((run) => {
        return [
          ...run.observations.map((entry, index) => {
            return {
              pluginId: run.pluginId,
              repo: run.targets[index] ?? entry.target,
              fingerprint: run.rawObservations[index]?.fingerprint ?? entry.fingerprint,
            }
          }),
          ...run.unobservedTargets.map((repo) => {
            return {
              pluginId: run.pluginId,
              repo,
              fingerprint: null,
              observed: false,
            }
          }),
        ]
      })
      const fingerprints = goalFingerprintsOf(goals, repoFingerprints)
      // 今回の occurrence の観測 snapshot（model run にも precheck noop にも付ける）。
      // evidence view を作れる plugin が無い occurrence は比較 side に使えないので作らない
      occurrenceSnapshot = safeOccurrence.snapshot
      const lastModelRunAt = parseIso(state.loop.lastModelRunAt)
      const watchdogDue =
        settings.watchdogHours > 0 &&
        (lastModelRunAt === null || lastModelRunAt + settings.watchdogHours * 3_600_000 <= now)
      if (gaps.length > 0) {
        deps.log({ type: 'loop_observation_gaps', occurrenceKey, gaps: gaps.slice(0, 12) })
      }

      // 変化がない occurrence で model を叩かない（#21「変化がない場合は不要な LLM 呼出しを抑制」）。
      // precheck が発動するのは fingerprint 不変・watchdog 前・**gap なし**のときだけ。観測に gap が
      // 1 件でもある occurrence は precheck しない（証拠が欠けている状態で code 側の noop を確定させず、
      // model 側に request_human を出す機会を残す。model 呼び出しは maxRunsPerDay で抑止し、件数は digest に出す）
      if (
        settings.precheckObservation &&
        !hasProposalToReview &&
        !(
          goals.some((goal) => {
            return goalHasUnknownFingerprint(goal, repoFingerprints)
          }) || anyGoalChanged(state.loop.goalFingerprints, fingerprints)
        ) &&
        !watchdogDue &&
        gaps.length === 0
      ) {
        const run: LoopRun = {
          occurrenceKey,
          plannedAt: isoUtc(plannedAt),
          decidedAt: isoUtc(deps.nowMs()),
          source: 'precheck',
          decision: 'noop',
          reason: '観測 fingerprint が前回と同じため model を呼ばない',
          summary: '',
          goalKeys: goals.map((goal) => {
            return goal.key
          }),
          missedOccurrences: Math.min(1000, missedOccurrences),
          dispatched: false,
          observedRepos,
          observationGaps: [],
          conversationReads: { ...EMPTY_CONVERSATION_READS },
        }
        if (
          (
            await recordLoopRun(deps.dataDir, run, (next) => {
              next.loop.goalFingerprints = fingerprints
              next.loop.consecutiveFailures = 0
              next.loop.failureCooldownUntil = null

              if (occurrenceSnapshot !== null) {
                next.loop.observations = appendObservationSnapshot(
                  next.loop.observations,
                  occurrenceSnapshot,
                  pinnedEvidenceKeysOf(next),
                )
              }
            })
          ).run.occurrenceKey !== occurrenceKey
        ) {
          deps.log({ type: 'loop_run_conflict', occurrenceKey })

          return { kind: 'occurrence_recorded', occurrenceKey } satisfies LoopTickOutcome
        }

        // precheck noop の occurrence も観測 snapshot を残す。delivery 後の evidence 比較で
        // before / after の side になる（model を呼ばない occurrence でも effect は起きる）
        deps.log({ type: 'loop_precheck_noop', occurrenceKey, goals: run.goalKeys })

        return {
          kind: 'prechecked_noop',
          occurrenceKey,
          reason: 'observation_unchanged',
          remindersSent: await sendOneReminder(deps.nowMs(), everyMs),
          digestSent: await sendDigestIfNeeded(deps.nowMs()),
        } satisfies LoopTickOutcome
      }

      const reuseConversation =
        settings.resetConversationAfterRuns === 0 ||
        state.loop.conversationRuns < settings.resetConversationAfterRuns

      if (!reuseConversation) {
        deps.log({
          type: 'loop_conversation_reset',
          conversationRuns: state.loop.conversationRuns,
        })
      }

      const openProposals = refreshedProposals.filter((proposal) => {
        return proposal.status === 'open' && !isLoopProposalExpired(proposal, plannedAt)
      })
      const decided = await deps.decide({
        prompt: pluginTextRedactor(
          observationRuns.flatMap((run) => {
            return run.redactionSecrets
          }),
        )(
          buildDecisionPrompt({
            goals,
            settings,
            observation,
            recentRuns: state.runs.slice(-PROMPT_RECENT_RUNS),
            openProposals,
            recentInjects: state.injectRequests.filter((request) => {
              return request.status === 'injected'
            }),
            // 回答で閉じた提案は open 一覧から消えるので、最近の回答を見せて同じ質問の再提案を抑える
            recentAnswers: state.proposalAnswers ?? [],
            preferences: state.preferences ?? [],
            proposalReviewOnly,
            // delivery 後の観測差（effect evidence）。state.json と今回の観測だけから決定的に計算した事実
            goalEvidence: goalEvidenceOf(
              stateWithSnapshot(state, occurrenceSnapshot),
              deps.nowMs(),
            ),
            nowMs: plannedAt,
          }),
        ),
        requestId: occurrenceKey,
        conversationId: reuseConversation ? state.loop.conversationId : null,
        instructions: loopConversationInstructions(settings.conversationRead),
        conversationRead: settings.conversationRead,
      })
      const parsed = parseDecision(decided.text)
      const decidedAtMs = deps.nowMs()
      const requestedProposalKey = PROPOSAL_DECISIONS.includes(parsed.decision)
        ? proposalKeyOf({
            goalKeys: goals.map((goal) => {
              return goal.key
            }),
            decision: parsed.decision,
          })
        : null
      const canUpsertExistingProposal =
        requestedProposalKey !== null &&
        openProposals.some((proposal) => {
          return proposal.key === requestedProposalKey
        })
      const effectiveDecision =
        proposalReviewOnly && requestedProposalKey !== null && !canUpsertExistingProposal
          ? 'noop'
          : parsed.decision
      // 存在しない issue・PR 番号を人間向けの理由へ出さない（Issue #220）。確認できないだけの番号は残す
      const guardedReason = await maskNonexistentReferences(parsed.reason, observedRepos, {
        cwd: pluginCtx.cwd,
        env: pluginCtx.env,
        runCommand: pluginCtx.runCommand,
        timeoutMs: pluginCtx.timeoutMs ?? OBSERVATION_TIMEOUT_MS,
      })

      if (guardedReason.masked.length > 0) {
        deps.log({
          type: 'loop_reason_reference_masked',
          occurrenceKey,
          references: guardedReason.masked,
        })
      }

      const run: LoopRun = {
        occurrenceKey,
        plannedAt: isoUtc(plannedAt),
        decidedAt: isoUtc(decidedAtMs),
        source: 'model',
        decision: effectiveDecision,
        reason:
          effectiveDecision === 'noop' && parsed.decision !== 'noop'
            ? '1日の通常判断上限に達したため、既存 proposal の確認だけを行いました'
            : deps.redactor.redact(guardedReason.text).slice(0, MAX_REASON_CHARS),
        summary: deps.redactor.redact(parsed.summary).slice(0, MAX_SUMMARY_CHARS),
        goalKeys: goals.map((goal) => {
          return goal.key
        }),
        missedOccurrences: Math.min(1000, missedOccurrences),
        // 判断 run 自身は dispatch しない。P0 では dispatch・investigate も提案の記録だけ
        dispatched: false,
        observedRepos,
        observationGaps: gaps.slice(0, 12),
        // 判断 run が main 会話を読んだ実績。tool を使わなかった run は 0
        conversationReads: conversationReadsOf(
          decided.conversationReads?.calls ?? 0,
          decided.conversationReads?.entries ?? 0,
          decided.conversationReads?.chars ?? 0,
        ),
      }
      const recorded = await recordLoopRun(deps.dataDir, run, (next) => {
        next.loop.goalFingerprints = fingerprints
        next.loop.conversationRuns = reuseConversation ? next.loop.conversationRuns + 1 : 1
        next.loop.consecutiveFailures = 0
        next.loop.failureCooldownUntil = null

        if (occurrenceSnapshot !== null) {
          next.loop.observations = appendObservationSnapshot(
            next.loop.observations,
            occurrenceSnapshot,
            pinnedEvidenceKeysOf(next),
          )
        }
      })

      if (recorded.run.occurrenceKey !== occurrenceKey) {
        deps.log({ type: 'loop_run_conflict', occurrenceKey })

        return { kind: 'occurrence_recorded', occurrenceKey } satisfies LoopTickOutcome
      }

      if (decided.conversationId !== state.loop.conversationId) {
        // 会話を新しくしたのは tick 側か host 側か。host 側（resume 失敗）も state に新しい id を覚えさせる
        if (reuseConversation) {
          deps.log({
            type: 'loop_conversation_recreated',
            previousConversationId: state.loop.conversationId,
            conversationId: decided.conversationId,
          })
        }

        await setLoopConversationId(deps.dataDir, decided.conversationId)
        deps.log({
          type: 'loop_conversation_id_saved',
          reason: reuseConversation ? 'host_recreated' : 'threshold',
          conversationId: decided.conversationId,
        })
      }

      let proposalKey: string | null = null
      let proposalForNotice: LoopProposal | null = null

      if (
        PROPOSAL_DECISIONS.includes(parsed.decision) &&
        (!proposalReviewOnly || canUpsertExistingProposal)
      ) {
        proposalKey = proposalKeyOf({
          goalKeys: run.goalKeys,
          decision: parsed.decision,
        })
        if (parsed.proposalContext === null) {
          throw new Error('proposal decision に REQUEST_CONTEXT がありません')
        }
        const upserted = await upsertProposal(deps.dataDir, {
          key: proposalKey,
          decision: parsed.decision,
          goalKeys: run.goalKeys,
          reason: run.reason,
          occurrenceKey,
          nowMs: decidedAtMs,
          context: await captureProposalContext(
            parsed.proposalContext,
            proposalContextCtx,
            decidedAtMs,
          ),
        })

        if (upserted.proposal === null) {
          deps.log({ type: 'loop_proposal_limit', occurrenceKey, key: proposalKey })
          proposalKey = null
        } else {
          proposalForNotice = upserted.proposal
          deps.log({
            type: 'loop_proposal',
            occurrenceKey,
            key: upserted.proposal.key,
            decision: upserted.proposal.decision,
            created: upserted.created,
          })
        }
      }

      if (parsed.parsed) {
        for (const close of parsed.proposalClosures) {
          if (
            !openProposals.some((proposal) => {
              return (
                proposal.key === close.key &&
                proposal.createdAt === close.createdAt &&
                proposal.updatedAt === close.updatedAt
              )
            }) ||
            proposalKey === close.key
          ) {
            continue
          }

          if (
            await closeReconciledProposal(deps.dataDir, {
              ...close,
              reason: deps.redactor.redact(close.reason),
              nowMs: decidedAtMs,
            })
          ) {
            deps.log({
              type: 'loop_proposal_reconciled',
              occurrenceKey,
              key: close.key,
              action: 'closed',
            })
          }
        }
      }

      // mode=active + autoDispatch のときだけ、inject 可能な判断（dispatch / investigate）を inject request にする（Issue #31）。
      // dry_run・autoDispatch=false では人間の CLI 承認が無い限り main 会話に流さない
      let injectKey: string | null = null
      let injectSkipped: LoopInjectSkip | null = null

      if (
        !proposalReviewOnly &&
        settings.mode === 'active' &&
        isProposalAutoDispatchAllowed(run.goalKeys, goals, settings.autoDispatch) &&
        INJECTABLE_DECISIONS.includes(parsed.decision) &&
        proposalKey !== null
      ) {
        const enqueued = await enqueueLoopInject(deps.dataDir, {
          proposalKey,
          authorizedBy: 'mode_active',
          nowMs: decidedAtMs,
        })
        injectKey = enqueued.request?.key ?? null
        injectSkipped = enqueued.skipped

        deps.log({
          type: enqueued.request === null ? 'loop_inject_skipped' : 'loop_inject_queued',
          occurrenceKey,
          proposalKey,
          injectKey: enqueued.request?.key ?? null,
          skipped: injectSkipped,
        })
      }

      const shouldNotify = settings.notifyDecisions.includes(run.decision)

      if (shouldNotify) {
        if (proposalForNotice !== null) {
          const notices = buildReminderNotices(
            proposalForNotice,
            proposalForNotice.context,
            0,
            settings.maxProposalReminders,
            deps.nowMs(),
            'loop 提案の提示',
            dispatchNoteOf(proposalForNotice.decision, settings),
          )
          for (const [pageIndex, notice] of notices.entries()) {
            await notify(
              notice,
              noticeEventId(
                `${occurrenceKey}:proposal:${proposalForNotice.key}:initial:${pageIndex + 1}`,
              ),
            )
          }
        } else {
          await notify(buildLoopNotice(recorded.run, settings), noticeEventId(occurrenceKey))
        }
      }

      deps.log({
        type: 'loop_run',
        occurrenceKey,
        decision: run.decision,
        parsed: parsed.parsed,
        durationMs: decidedAtMs - startedAt,
        missedOccurrences: run.missedOccurrences,
        notify: shouldNotify,
        watchdog: watchdogDue,
      })

      return {
        kind: 'ran',
        occurrenceKey,
        decision: run.decision,
        notified: shouldNotify,
        proposalKey,
        injectKey,
        injectSkipped,
        remindersSent: hasOpenProposals(state) ? await sendOneReminder(deps.nowMs(), everyMs) : 0,
        digestSent: await sendDigestIfNeeded(deps.nowMs()),
      } satisfies LoopTickOutcome
    } catch (error) {
      const consecutiveFailures = state.loop.consecutiveFailures + 1
      const cooldownAt = deps.nowMs() + everyMs

      try {
        await updateLoopState(deps.dataDir, (next) => {
          next.loop.consecutiveFailures = consecutiveFailures
          next.loop.failureCooldownUntil = isoUtc(cooldownAt)

          // 判断に失敗した occurrence でも観測は届いている。delivery 後の evidence の side を失わない
          // （delivery が参照する snapshot は window より古くなっても保持する）
          if (occurrenceSnapshot !== null) {
            next.loop.observations = appendObservationSnapshot(
              next.loop.observations,
              occurrenceSnapshot,
              pinnedEvidenceKeysOf(next),
            )
          }
        })
      } catch (stateError) {
        deps.log({
          type: 'loop_state_update_failed',
          message: deps.redactor.redact(errorMessage(stateError)),
        })
      }

      deps.log({
        type: 'loop_run_failed',
        occurrenceKey,
        consecutiveFailures,
        // model・gh 由来の error text は秘密を含みうるので log に書く前に伏せる
        message: deps.redactor.redact(errorMessage(error)).slice(0, 500),
      })

      // 同じ streak の通知を 1 回にする（durable な連続失敗数の 3 件目で 1 件送る）
      if (consecutiveFailures === LOOP_FAILURE_NOTICE_AFTER) {
        await notify(
          `loop 判断 run が ${consecutiveFailures} 回続けて失敗しました。araya loop status と araya.log を確認してください`,
          noticeEventId(`${occurrenceKey}:failure:${consecutiveFailures}`),
        )
      }

      return {
        kind: 'failed',
        occurrenceKey,
        consecutiveFailures,
        message: deps.redactor.redact(errorMessage(error)).slice(0, 500),
      } satisfies LoopTickOutcome
    }
  }

  // 巡査期限が来ている active goal を 1 件選び、patrol inject request を enqueue する。
  // autoDispatch の対象外（巡査は schedule 由来）。mode=dry_run / enabled=false では何もしない。
  // delivery は injectOnce が担う（同じ poll 内で patrol を先に queue してから inject する）
  async function patrolOnce() {
    const state = await readLoopState(deps.dataDir)

    if (
      !state.settings.enabled ||
      state.settings.mode !== 'active' ||
      state.settings.goalPatrolMinutes === 0
    ) {
      return { kind: 'disabled' } satisfies LoopPatrolOutcome
    }

    const now = deps.nowMs()
    // 期限が来た goal はまとめて依頼する。配送は 1 件ずつなので、最後の巡査が古い順に積む
    const due = state.goals
      .filter((entry) => {
        return goalPatrolDue(entry, state.injectRequests, state.settings, now)
      })
      .toSorted((left, right) => {
        return (left.lastPatrolAt ?? '').localeCompare(right.lastPatrolAt ?? '')
      })
    const outcomes: Extract<LoopPatrolOutcome, { kind: 'queued' | 'skipped' }>[] = []

    for (const goal of due) {
      const enqueued = await enqueueGoalPatrolInject(deps.dataDir, goal.key, now)
      deps.log({
        type: enqueued.request === null ? 'loop_patrol_skipped' : 'loop_patrol_queued',
        goalKey: goal.key,
        injectKey: enqueued.request?.key ?? null,
        skipped: enqueued.skipped,
      })
      outcomes.push(
        enqueued.request === null
          ? { kind: 'skipped', goalKey: goal.key, skipped: enqueued.skipped }
          : { kind: 'queued', goalKey: goal.key, injectKey: enqueued.request.key },
      )
    }

    return typed<LoopPatrolOutcome>(
      outcomes.find((outcome) => {
        return outcome.kind === 'queued'
      }) ??
        outcomes[0] ?? { kind: 'nothing' },
    )
  }

  async function run() {
    const stopWatching = startStateWatcher()
    // watch が効いている間は deadline まで寝る（上限 sleepMaxMs）。効かない環境では従来の pollMs
    // 上限にフォールバックして、CLI 等からの変更検知の遅延を既存の 60s のままに保つ
    const capMs = stopWatching === null ? pollMs : (deps.sleepMaxMs ?? LOOP_SLEEP_MAX_MS)

    try {
      while (!controller.signal.aborted) {
        // 判断待ちへの人間の回答は loop の enabled に関係なく、ほかの処理より先に作業 session へ渡す
        let answerPollFailed = false

        await startWhileAvailable(
          deliverAnswerOnce,
          (error) => {
            answerPollFailed = true
            deps.log({
              type: 'loop_answer_poll_failed',
              message: deps.redactor.redact(errorMessage(error)).slice(0, 500),
            })
          },
          () => {
            return answersInFlight.size < answerLimit
          },
        )

        workerFinished = false

        // inject は schedule より先に処理する（承認済みの案件を次の occurrence まで待たない）
        try {
          await startQueued()
        } catch (error) {
          deps.log({
            type: 'loop_inject_poll_failed',
            message: deps.redactor.redact(errorMessage(error)).slice(0, 500),
          })
        }

        // goal 定期巡査の enqueue も poll ごりに行う（期限が来たら patrol request を 1 件 queue）
        let patrolSkipped = false

        try {
          patrolSkipped = (await patrolOnce()).kind === 'skipped'
        } catch (error) {
          deps.log({
            type: 'loop_patrol_poll_failed',
            message: deps.redactor.redact(errorMessage(error)).slice(0, 500),
          })
        }

        try {
          await tickOnce()
        } catch (error) {
          deps.log({
            type: 'loop_tick_failed',
            message: deps.redactor.redact(errorMessage(error)).slice(0, 500),
          })
        }

        // 次の行動期限まで寝る。期限計算は state read に失敗したら pollMs にフォールバック
        let delayMs: number

        try {
          const state = await readLoopState(deps.dataDir)
          const now = deps.nowMs()
          delayMs = nextWakeDelayMs(state, now, inFlight, deps.maxConcurrentWorkers)

          // 回答の配送待ちは loop の enabled に関係なく期限に含める（配送 port を持つ process だけ）
          const answerDelayMs =
            deps.dispatchAnswer === undefined || answersInFlight.size >= answerLimit
              ? null
              : nextProposalAnswerDeliveryDelayMs(state.proposalAnswers, now, answersInFlight)

          if (answerDelayMs !== null) {
            // 取り出し自体が失敗した回は即時に再試行しない（busy loop にしない）
            delayMs = Math.min(
              delayMs,
              answerPollFailed ? Math.max(answerDelayMs, pollMs) : answerDelayMs,
            )
          }

          // patrol が cooldown / daily limit で skip されて delay 0 になるケース（busy loop）は
          // pollMs まで引き上げる
          if (delayMs <= 0 && patrolSkipped) {
            delayMs = pollMs
          }
        } catch {
          delayMs = pollMs
        }

        // この周回の途中で枠が空いた場合は、寝ずに次を取り出す
        if (!workerFinished) {
          await sleepUntilWake(Math.min(Math.max(delayMs, 0), capMs))
        }
      }
    } finally {
      await Promise.allSettled(pendingStarts)
      stopWatching?.()
    }
  }

  function stop() {
    controller.abort()
  }

  return { tickOnce, injectOnce, deliverAnswerOnce, patrolOnce, run, stop, wake: requestWake }
}

function isDefinedGoal(goal: LoopGoal | undefined): goal is LoopGoal {
  return goal !== undefined
}

// delivery 後の evidence を prompt に載せるため、state file へ追記する予定の snapshot を加えた
// state を作る（追記しないと同じ値になる。計算は state.json の値だけから決定的）
function stateWithSnapshot(state: LoopState, snapshot: LoopObservationSnapshot | null) {
  if (snapshot === null) {
    return state
  }

  return {
    ...state,
    loop: {
      ...state.loop,
      observations: appendObservationSnapshot(
        state.loop.observations,
        snapshot,
        pinnedEvidenceKeysOf(state),
      ),
    },
  }
}

function hasOpenProposals(state: LoopState) {
  return state.proposals.some((proposal) => {
    return proposal.status === 'open'
  })
}

// 停止を受けてから実行中の依頼の完了を待つ時間
const STOP_GRACE_MS = 2_000

// 次の行動期限までの sleep 時間（ms）。tickOnce / patrolOnce / enqueueGoalPatrolInject の gate を
// mirror した pure 関数で、実際の発火より遅くならない値（期限超過は 0）を返す。期限が何も無い
// ときは LOOP_SLEEP_MAX_MS（idle 上限。state watch / wake() で interrupt される）。
export function nextWakeDelayMs(
  state: LoopState,
  nowMs: number,
  running: ReadonlySet<string> = new Set(),
  limit: number = DEFAULT_MAX_CONCURRENT_WORKERS,
) {
  if (!state.settings.enabled) {
    return LOOP_SLEEP_MAX_MS
  }

  // 今すぐ始められる request があれば即 wake。上限や同じ goal で待つ分は完了時の wake に任せる
  if (nextQueued(state.injectRequests, running, limit) !== null) {
    return 0
  }

  // 手動 wake の要求が残っていれば即 wake（tickOnce が間隔を迂回して一度だけ走る）。
  // cooldown 中と active goal が無い間は tickOnce が要求を残して戻るので、0 を返すと空回りする
  if (
    parseIso(state.loop.wakeRequestedAt ?? null) !== null &&
    activeGoalsOf(state).length > 0 &&
    (parseIso(state.loop.failureCooldownUntil) ?? 0) <= nowMs
  ) {
    return 0
  }

  const candidates: number[] = []
  const activeGoals = activeGoalsOf(state)
  const cooldownUntil = parseIso(state.loop.failureCooldownUntil)

  if (cooldownUntil !== null && cooldownUntil > nowMs) {
    // 失敗の cooldown 中、tickOnce は予定にも review 期限にも手を付けずに戻る。解除まで寝ないと空回りする
    candidates.push(cooldownUntil - nowMs)
  } else if (activeGoals.length > 0) {
    // tick occurrence 期限（tickOnce の no-catch-up 規則を mirror）。active goal が無い間は tick が
    // 走らないので期限にしない（goal が増えれば state.json の変更で起きる）
    const everyMs = tickMinutesOf(state.settings)
    const lastOccurrenceAt = parseIso(state.loop.lastOccurrenceAt)

    if (lastOccurrenceAt === null) {
      candidates.push(0)
    } else {
      const elapsed = Math.floor((nowMs - lastOccurrenceAt) / everyMs)
      candidates.push(
        (elapsed < 1 ? lastOccurrenceAt + everyMs : lastOccurrenceAt + elapsed * everyMs) - nowMs,
      )
    }

    // goal review 期限切れ（tickOnce が expired goal を pause する）
    for (const goal of activeGoals) {
      if (reviewPassed(goal, nowMs)) {
        candidates.push(0)
      }
    }
  }

  // goal 巡査の期限（patrolOnce + enqueueGoalPatrolInject の pending / cooldown gate を mirror）
  if (state.settings.mode === 'active' && state.settings.goalPatrolMinutes > 0) {
    for (const goal of activeGoals) {
      // 同じ goal の巡査が pending なら enqueue は already_pending で skip する。delivery は
      // 上の deliverable 候補で別途 wake されるので、ここでは期限 candidate を作らない
      if (
        state.injectRequests.some((entry) => {
          return entry.patrolGoalKey === goal.key && entry.status === 'pending'
        })
      ) {
        continue
      }

      const lastInjectAt = lastInjectAtOf(state.injectRequests, { goalKeys: [goal.key] })
      const cooldownEndMs =
        lastInjectAt === null ? nowMs : lastInjectAt + state.settings.injectCooldownMinutes * 60_000

      if (cooldownEndMs > nowMs) {
        candidates.push(cooldownEndMs - nowMs)
        continue
      }

      candidates.push((nextPatrolAtOf(goal, state.injectRequests, state.settings) ?? nowMs) - nowMs)
    }
  }

  if (candidates.length === 0) {
    return LOOP_SLEEP_MAX_MS
  }

  return Math.max(0, Math.min(...candidates))
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
