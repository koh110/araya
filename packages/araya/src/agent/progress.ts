import { createHash } from 'node:crypto'

import type { Context, JsonValue } from '@earendil-works/chord'
import {
  defineDoc,
  LiveDoc,
  type Conversation,
  type ConversationId,
  type ConversationView,
  type DocumentWatch,
  type EntryRecord,
  type Harness,
  type TaskGraph,
  type TaskGraphWatch,
  type ConversationWatch,
} from '@earendil-works/pi-durable'

export type ProgressOperation =
  | 'generation'
  | 'read'
  | 'write'
  | 'edit'
  | 'bash'
  | 'task'
  | 'compaction'
  | 'waiting'
  | 'preparing'
  | 'other'

export type ProgressActivity = {
  operation: ProgressOperation
  /** 実行中の tool の 1 行要約（bash の command / file tool の path）。secret と tool 出力は含まない */
  detail?: string | null
  phaseStartedAtMs: number | null
  phaseStartedAtIsEstimated: boolean
  requestStartedAtMs?: number | null
}

export type ProgressSnapshot = {
  main: ProgressActivity | null
  children: readonly (ProgressActivity & { name: string })[]
}

export type SubagentRecord = { conversationId: ConversationId; updatedAt: number }
export type SubagentsState = { agents: Record<string, SubagentRecord> }

export const SubagentsDoc = defineDoc<SubagentsState>({
  kind: 'araya.subagents',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'current',
  initial: () => {
    return { agents: {} }
  },
  checkpointWhen: () => {
    return false
  },
})

export const PROGRESS_OPERATION_LABELS: Record<ProgressOperation, string> = {
  generation: 'モデル応答を生成中',
  read: 'ファイルを読み取り中',
  write: 'ファイルを書き込み中',
  edit: 'ファイルを編集中',
  bash: 'コマンドを実行中',
  task: 'background task を操作中',
  compaction: '会話文脈を整理中',
  waiting: 'ツールの実行待ち',
  preparing: '次の処理を準備中',
  other: 'その他の処理中',
}

type ToolSignal = {
  operation: ProgressOperation
  runKey: string
  eventKey: string
  callId: string | undefined
  /** nested call の slot は arguments を持つ。model が issued した call の引数は assistant entry 側にある */
  slotArguments: Record<string, unknown> | undefined
}

type LiveSignal = {
  operation: ProgressOperation
  runKey: string
  eventKey: string
  /** snapshot と `/araya status` 用の 1 行平坦要約（120 字）。表示仕様を変えないのでここは従来どおり */
  detail: string | null
  /** Discord の progress notice 用の本文材料。bash は改行を保つ command 全文、file tool は path */
  noticeDetail: string | null
}

/** 通知の種類。実行中の activity と bash 完了時の tool 出力を log で区別する */
type ProgressNoticeKind = 'activity' | 'tool_output'

/** ConversationView の entries に現れた tool 結果。同じ callId は 1 度だけ candidate になる */
type ToolResultCandidate = {
  callId: string
  operation: ProgressOperation
  label: string
  text: string
}

type ProgressNotice = {
  kind: ProgressNoticeKind
  operation: ProgressOperation
  hasDetail: boolean
  text: string
  nonce: string
}

type TrackedActivity = ProgressActivity & {
  runKey: string
  eventKey: string
}

type TrackedConversation = {
  id: ConversationId
  kind: 'main' | 'child'
  notifyInitial: boolean
  current: TrackedActivity | null
  lastNotifiedOperation: ProgressOperation | null
  lastNotifiedEventKey: string | null
  lastNotifiedAtMs: number | null
  windowSkippedCount: number
  notifiedCount: number
  noticeCapLogged: boolean
  outputNotifiedCount: number
  outputNoticeCapLogged: boolean
  /**
   * すでに watch した view に現れた tool result の callId（新しい順、PROGRESS_TOOL_RESULT_MEMORY で trim）。
   * runKey が変わっても消さない: callId は call ごとに一意なので保持でき、消すと watch window に残る
   * 前の run の result を新しい run の完了 notice として再通知してしまう。
   */
  observedToolResultCallIds: Set<string>
}

type ChildMetadata = {
  name: string
  requestStartedAtMs: number
}

type ProgressMonitorInput = {
  harness: Pick<Harness, 'getTask' | 'watchDoc' | 'watchTaskGraph'> & {
    conversation(
      id: ConversationId,
      context: Context,
    ): Promise<Pick<Conversation, 'id' | 'watch'> | undefined>
  }
  root: Pick<Conversation, 'id' | 'watch'>
  context: Context
  deliverProgress?: (text: string, nonce: string) => Promise<void>
  log?: (entry: Record<string, unknown>) => void
  nowMs?: () => number
  /** 同一 conversation の自動通知を空ける最小間隔。省略時は PROGRESS_NOTICE_MIN_INTERVAL_MS */
  noticeMinIntervalMs?: number
}

export type ArayaProgressMonitor = {
  snapshot(): ProgressSnapshot
  registerChild(name: string, conversationId: ConversationId, requestStartedAtMs: number): void
  close(): Promise<void>
}

function asObject(value: JsonValue | undefined) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined
  }

  return value
}

function asArray(value: JsonValue | undefined) {
  if (!Array.isArray(value)) {
    return []
  }

  return value
}

function fieldString(object: ReturnType<typeof asObject>, key: string) {
  const value = object?.[key]

  return typeof value === 'string' ? value : undefined
}

function fieldKey(object: ReturnType<typeof asObject>, key: string) {
  const value = object?.[key]

  if (typeof value === 'string' || typeof value === 'number') {
    return value.toString()
  }

  return undefined
}

const PROGRESS_DETAIL_MAX_CHARS = 120
// 実行中 notice の command 全文は code block に出すので 1 行要約より長く見せる
const PROGRESS_COMMAND_MAX_CHARS = 600
// 完了 notice の tool 出力抜粋は「読める量」に抑える
const PROGRESS_OUTPUT_NOTICE_MAX_CHARS = 400
const PROGRESS_NOTICE_CAP_PER_RUN = 8
const PROGRESS_OUTPUT_NOTICE_CAP_PER_RUN = 4
const PROGRESS_NOTICE_MIN_INTERVAL_MS = 10_000
// 報告済み callId の記憶は watch window に残る result をカバーできるまま、run が続いても増えないように抑える
const PROGRESS_TOOL_RESULT_MEMORY = 200
const PROGRESS_DETAIL_OPERATIONS = new Set<ProgressOperation>(['read', 'write', 'edit', 'bash'])
// tool 結果を notice にする tool と、その完了ラベル。read / write / edit は path だけで足りるので result 本文を出さない
const PROGRESS_TOOL_RESULT_LABELS = new Map<string, { ok: string; failed: string }>([
  ['bash', { ok: 'コマンド完了', failed: 'コマンドが失敗' }],
])
// command 本文: \n と tab はレイアウトとして残し、それ以外の制御文字だけ空白に置き換える
const PROGRESS_COMMAND_CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu
// tool 出力: \n 以外の制御文字（tab・vertical tab・form feed など）は空白に置き換える
const PROGRESS_OUTPUT_CONTROL_PATTERN = /[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f]/gu
// CSI・OSC・2 文字 escape sequence。残った \u001b は上の制御文字置換で空白になる
const PROGRESS_ANSI_ESCAPE_PATTERN =
  /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007|\u001b[()#][0-9A-Za-z]?|\u001b[@-Z]/gu
const PROGRESS_SECRET_PATTERN =
  /op:\/\/|ov2\.[A-Za-z0-9+/=_-]{4,}|ghp_[A-Za-z0-9]{4,}|github_pat_[A-Za-z0-9_]{4,}|xox[baprs]-|sk-[A-Za-z0-9-]{4,}|AKIA[0-9A-Z]{8,}|PRIVATE KEY|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/u

function flattenDetail(value: string) {
  return value.replace(/[\u0000-\u001f\u007f]+/gu, ' ').replace(/\s+/gu, ' ').trim()
}

function maskedToken(token: string) {
  if (PROGRESS_SECRET_PATTERN.test(token)) {
    return '[secret]'
  }

  // 区切り文字を含まない長い opaque token は credential の形なので伏せる。path 引数はここに掛からない
  if (
    !token.includes('/') &&
    !token.includes('.') &&
    token.length >= 32 &&
    /^[A-Za-z0-9_-]+$/u.test(token)
  ) {
    return '[secret]'
  }

  return token
}

/**
 * 空白で切れる token だけ maskedToken に通す。改行・tab・行頭インデントは token ではないのでそのまま残り、
 * multi-line の本文でも secret mask が効く（flattenDetail 済みの 1 行 text にも同じ結果になる）
 */
function maskedLayout(value: string) {
  return value.replace(/\S+/gu, (token) => {
    return maskedToken(token)
  })
}

function truncateDetail(value: string) {
  const flat = flattenDetail(value)

  if (flat.length === 0) {
    return null
  }

  const safe = maskedLayout(flat)

  if (safe.length <= PROGRESS_DETAIL_MAX_CHARS) {
    return safe
  }

  return `${safe.slice(0, PROGRESS_DETAIL_MAX_CHARS - 1).trimEnd()}…`
}

function truncateNoticeText(value: string, maxChars: number) {
  if (value.length <= maxChars) {
    return value
  }

  return `${value.slice(0, maxChars - 1).trimEnd()}…`
}

/** 実行中 notice の command 全文。改行とインデントを保ち、先頭から PROGRESS_COMMAND_MAX_CHARS 字で切る */
function commandNoticeOf(command: string) {
  const layout = command
    .replace(/\r\n/gu, '\n')
    // CRLF は改行に寄せた後の lone \r は progress bar などの残りで、本文の中では空白として扱う
    .replace(/\r/gu, ' ')
    .replace(PROGRESS_COMMAND_CONTROL_PATTERN, ' ')
    .trim()

  if (layout.length === 0) {
    return null
  }

  const masked = maskedLayout(layout)

  if (masked.length === 0) {
    return null
  }

  return truncateNoticeText(masked, PROGRESS_COMMAND_MAX_CHARS)
}

/** 完了 notice の tool 出力抜粋。ANSI escape sequence と \r・制御文字（\n 以外）を除き、先頭から 400 字 */
function toolOutputNoticeOf(text: string) {
  const layout = text
    .replace(PROGRESS_ANSI_ESCAPE_PATTERN, '')
    .replace(/\r\n/gu, '\n')
    // CRLF は改行に寄せた後の lone \r は progress bar などの残りで、本文の中では空白として扱う
    .replace(/\r/gu, ' ')
    .replace(PROGRESS_OUTPUT_CONTROL_PATTERN, ' ')
    .trim()

  if (layout.length === 0) {
    return null
  }

  const masked = maskedLayout(layout)

  if (masked.length === 0) {
    return null
  }

  return truncateNoticeText(masked, PROGRESS_OUTPUT_NOTICE_MAX_CHARS)
}

function longestBacktickRun(value: string) {
  let longest = 0

  for (const match of value.matchAll(/`+/gu)) {
    longest = Math.max(longest, match[0].length)
  }

  return longest
}

/**
 * 本文を fenced code block に包む。command や tool 出力に ``` が混ざると fence が壊れるので、
 * 本文の最も長い backtick run より長い fence を開く（fence より短い backtick run は本文として読める）
 */
function fencedNotice(label: string, language: string, body: string) {
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(body) + 1))

  return `${label}\n${fence}${language}\n${body}\n${fence}`
}

/** read / write / edit の path は 1 行のまま inline code（path を 1 個の backtick で囲む）で出す */
function inlineCodeNotice(label: string, body: string) {
  // path に backtick が混ざると inline code が壊れるので backslash で逃がす
  const code = body.replace(/`/gu, '\\`')

  return `${label}: \`${code}\``
}

/** snapshot と `/araya status` 用の 1 行要約。notice の command 全文とは違い、連結より後を出さない */
function commandDetailOf(command: string) {
  // 後続の pipe・連結・リダイレクト・command 置換は output の形や別の引数を拾うので、最初の segment だけ表示する
  const firstSegment = command.split(/\|\||&&|;|\||>>|\$\(|>|<</u)[0] ?? ''

  return truncateDetail(firstSegment)
}

function progressDetailOf(operation: ProgressOperation, args: Record<string, unknown> | undefined) {
  if (args === undefined) {
    return null
  }

  if (operation === 'bash') {
    const command = args['command']

    return typeof command === 'string' ? commandDetailOf(command) : null
  }

  if (operation === 'read' || operation === 'write' || operation === 'edit') {
    const path = args['path']

    return typeof path === 'string' ? truncateDetail(path) : null
  }

  // task と未知 tool は名前も引数も出さない
  return null
}

/** notice の本文材料。bash は command 全文、read / write / edit は path（120 字上限は従来どおり） */
function noticeDetailOf(operation: ProgressOperation, args: Record<string, unknown> | undefined) {
  if (args === undefined) {
    return null
  }

  if (operation === 'bash') {
    const command = args['command']

    return typeof command === 'string' ? commandNoticeOf(command) : null
  }

  if (operation === 'read' || operation === 'write' || operation === 'edit') {
    const path = args['path']

    return typeof path === 'string' ? truncateDetail(path) : null
  }

  return null
}

function toolCallOf(view: ConversationView, callId: string) {
  for (let index = view.entries.length - 1; index >= 0; index -= 1) {
    const messages = view.entries[index]?.model

    if (messages === undefined) {
      continue
    }

    for (const message of messages) {
      if (message.role !== 'assistant') {
        continue
      }

      for (const item of message.content) {
        if (item.type !== 'toolCall' || item.id !== callId) {
          continue
        }

        return item
      }
    }
  }

  return undefined
}

function toolArgumentsOf(view: ConversationView, callId: string) {
  return toolCallOf(view, callId)?.arguments
}

type ToolResultEntryMessage = Extract<NonNullable<EntryRecord['model']>[number], { role: 'toolResult' }>

function toolResultTextOf(message: ToolResultEntryMessage) {
  const parts: string[] = []

  // 画像 content は text として読める形ではないので捨てる
  for (const item of message.content) {
    if (item.type === 'text') {
      parts.push(item.text)
    }
  }

  return parts.join('\n')
}

function rememberToolResultCallId(state: TrackedConversation, callId: string) {
  const observed = state.observedToolResultCallIds

  observed.add(callId)

  if (observed.size > PROGRESS_TOOL_RESULT_MEMORY) {
    const oldest = observed.values().next()

    if (!oldest.done) {
      observed.delete(oldest.value)
    }
  }
}

/**
 * view.entries を新しい順に見て、まだ candidate になっていない tool result だけを返す。
 * ここで callId を observed に記録するので、cap・window・initial 抑制で出さなかった result は再試行しない
 * （実行中 activity と違い、result は entries に残り続けるため、後から拾い直すと古い command の通知になる）
 */
function toolResultCandidatesOf(view: ConversationView, state: TrackedConversation) {
  const candidates: ToolResultCandidate[] = []

  for (let index = view.entries.length - 1; index >= 0; index -= 1) {
    const messages = view.entries[index]?.model

    if (messages === undefined) {
      continue
    }

    for (let position = messages.length - 1; position >= 0; position -= 1) {
      const message = messages[position]

      if (message === undefined || message.role !== 'toolResult') {
        continue
      }

      // tool name は model が issued した call 側から引く。assistant entry が watch window から消えた結果は toolName を見る
      const name = toolCallOf(view, message.toolCallId)?.name ?? message.toolName
      const labels = PROGRESS_TOOL_RESULT_LABELS.get(name)

      // bash 以外の tool 結果は path だけで足りるため、read / write / edit の出力は出さない
      if (labels === undefined) {
        continue
      }

      if (state.observedToolResultCallIds.has(message.toolCallId)) {
        continue
      }

      rememberToolResultCallId(state, message.toolCallId)

      candidates.push({
        callId: message.toolCallId,
        operation: operationForTool(name),
        // 失敗した command を「完了」にすると出力抜粋の error 文と食い違うので、ラベルを分ける
        label: message.isError === true ? labels.failed : labels.ok,
        text: toolResultTextOf(message),
      })
    }
  }

  return candidates
}

function operationForTool(name: string) {
  if (name === 'read') {
    return 'read' satisfies ProgressOperation
  }

  if (name === 'write') {
    return 'write' satisfies ProgressOperation
  }

  if (name === 'edit') {
    return 'edit' satisfies ProgressOperation
  }

  if (name === 'bash') {
    return 'bash' satisfies ProgressOperation
  }

  if (name === 'task') {
    return 'task' satisfies ProgressOperation
  }

  return 'other' satisfies ProgressOperation
}

function toolSignal(
  value: JsonValue | undefined,
  runKey: string,
  wantedStatus: 'running' | 'pending',
) {
  const slots = asArray(value)

  for (const [index, candidate] of slots.entries()) {
    const slot = asObject(candidate)

    if (slot === undefined || fieldString(slot, 'status') !== wantedStatus) {
      continue
    }

    const name = fieldString(slot, 'name')

    if (name === undefined) {
      continue
    }

    return {
      operation: wantedStatus === 'running' ? operationForTool(name) : 'waiting',
      runKey,
      eventKey: `tool:${fieldString(slot, 'callId') ?? index.toString()}`,
      callId: fieldString(slot, 'callId'),
      slotArguments: asObject(slot.arguments),
    } satisfies ToolSignal
  }

  return undefined
}

function withDetail(signal: ToolSignal, view: ConversationView) {
  const args:
    | Record<string, unknown>
    | undefined =
    signal.slotArguments ??
    (signal.callId === undefined ? undefined : toolArgumentsOf(view, signal.callId))

  return {
    operation: signal.operation,
    runKey: signal.runKey,
    eventKey: signal.eventKey,
    detail: PROGRESS_DETAIL_OPERATIONS.has(signal.operation)
      ? progressDetailOf(signal.operation, args)
      : null,
    noticeDetail: PROGRESS_DETAIL_OPERATIONS.has(signal.operation)
      ? noticeDetailOf(signal.operation, args)
      : null,
  } satisfies LiveSignal
}

function liveSignal(view: ConversationView, conversationId: ConversationId) {
  const live = asObject(view.docs[LiveDoc.definition.kind])
  const run = asObject(live?.run)

  if (live === undefined || run === undefined) {
    return null
  }

  const inputIds: string[] = []

  for (const value of asArray(run.inputs)) {
    if (typeof value === 'string' || typeof value === 'number') {
      inputIds.push(value.toString())
    }
  }

  const runKey = `${conversationId.toString()}:${inputIds.length > 0 ? inputIds.join(',') : (fieldKey(run, 'taskId') ?? 'active')}`
  const compactions = asArray(live.compactions)

  if (compactions.length > 0) {
    return {
      operation: 'compaction',
      runKey,
      eventKey: `compaction:${fieldKey(asObject(compactions[0]), 'taskId') ?? 'active'}`,
      detail: null,
      noticeDetail: null,
    } satisfies LiveSignal
  }

  const nestedTool = toolSignal(live.nestedTools, runKey, 'running')

  if (nestedTool !== undefined) {
    return withDetail(nestedTool, view)
  }

  const runningTool = toolSignal(live.tools, runKey, 'running')

  if (runningTool !== undefined) {
    return withDetail(runningTool, view)
  }

  const generation = asObject(live.generation)

  if (generation !== undefined) {
    return {
      operation: 'generation',
      runKey,
      eventKey: `generation:${fieldKey(generation, 'attempt') ?? 'active'}`,
      detail: null,
      noticeDetail: null,
    } satisfies LiveSignal
  }

  const pendingTool =
    toolSignal(live.nestedTools, runKey, 'pending') ?? toolSignal(live.tools, runKey, 'pending')

  if (pendingTool !== undefined) {
    return withDetail({ ...pendingTool, operation: 'waiting' }, view) satisfies LiveSignal
  }

  return {
    operation: 'preparing',
    runKey,
    eventKey: `preparing:${runKey}`,
    detail: null,
    noticeDetail: null,
  } satisfies LiveSignal
}

function progressNonce(signal: LiveSignal, conversationId: ConversationId) {
  return `araya-progress-${createHash('sha256')
    .update(`${conversationId.toString()}:${signal.runKey}:${signal.eventKey}:${signal.operation}`)
    .digest('hex')
    .slice(0, 8)}`
}

/** 完了 notice の nonce。同じ callId の実行中 notice とは別の message なので、hash の key も分ける */
function progressOutputNonce(candidate: ToolResultCandidate, conversationId: ConversationId) {
  return `araya-progress-${createHash('sha256')
    .update(
      `${conversationId.toString()}:${candidate.operation}:tool_output:${candidate.callId}`,
    )
    .digest('hex')
    .slice(0, 8)}`
}

function safeLog(log: ProgressMonitorInput['log'], entry: Record<string, unknown>) {
  try {
    log?.(entry)
  } catch {
    // progress 通知と診断の失敗で会話処理を止めない
  }
}

export async function createArayaProgressMonitor(input: ProgressMonitorInput) {
  let closed = false
  let ready = false
  let graph: TaskGraph | undefined
  let mainWatch: ConversationWatch | undefined
  let graphWatch: TaskGraphWatch | undefined
  let subagentsWatch: DocumentWatch<SubagentsState> | undefined
  let childSyncTail = Promise.resolve()
  const main: TrackedConversation = createTracker(input.root.id, 'main', false)
  const childMetadata = new Map<ConversationId, ChildMetadata>()
  const newlyRegisteredChildren = new Set<ConversationId>()
  const activeChildIds = new Set<ConversationId>()
  const childTrackers = new Map<ConversationId, TrackedConversation>()
  const childWatches = new Map<ConversationId, ConversationWatch>()
  const attachingChildren = new Set<ConversationId>()
  const pendingDeliveries = new Set<Promise<void>>()
  const deliveryTails = new Map<ConversationId, Promise<void>>()

  function createTracker(id: ConversationId, kind: 'main' | 'child', notifyInitial: boolean) {
    return {
      id,
      kind,
      notifyInitial,
      current: null,
      lastNotifiedOperation: null,
      lastNotifiedEventKey: null,
      lastNotifiedAtMs: null,
      windowSkippedCount: 0,
      notifiedCount: 0,
      noticeCapLogged: false,
      outputNotifiedCount: 0,
      outputNoticeCapLogged: false,
      observedToolResultCallIds: new Set<string>(),
    }
  }

  function noticePrefix(state: TrackedConversation) {
    return state.kind === 'child' ? 'background task: ' : ''
  }

  /** 実行中 notice の本文。bash は ```bash fence の command 全文、read / write / edit は inline code の path、task と未知 tool はラベルのみ */
  function activityNoticeText(state: TrackedConversation, signal: LiveSignal) {
    const label = `${noticePrefix(state)}${PROGRESS_OPERATION_LABELS[signal.operation]}`

    if (signal.noticeDetail === null) {
      return label
    }

    return signal.operation === 'bash'
      ? fencedNotice(label, 'bash', signal.noticeDetail)
      : inlineCodeNotice(label, signal.noticeDetail)
  }

  function notify(state: TrackedConversation, notice: ProgressNotice) {
    const deliver = input.deliverProgress

    if (deliver === undefined) {
      return
    }

    const delivery = (deliveryTails.get(state.id) ?? Promise.resolve())
      .then(async () => {
        await deliver(notice.text, notice.nonce)

        // 送出成功を実測できるようにする（本文・command・path・tool 出力は log に残さない）
        safeLog(input.log, {
          type: 'discord_progress_delivered',
          operation: notice.operation,
          kind: state.kind,
          noticeKind: notice.kind,
          hasDetail: notice.hasDetail,
        })
      })
      .catch(() => {
        safeLog(input.log, {
          type: 'discord_progress_delivery_failed',
          operation: notice.operation,
          noticeKind: notice.kind,
        })
      })

    deliveryTails.set(state.id, delivery)
    pendingDeliveries.add(delivery)
    void delivery.then(() => {
      pendingDeliveries.delete(delivery)

      if (deliveryTails.get(state.id) === delivery) {
        deliveryTails.delete(state.id)
      }
    })
  }

  /** bash 完了 notice。per-run cap は tool_output 専用で実行中 notice の cap と独立、10 s window は共有する */
  function notifyToolResult(state: TrackedConversation, candidate: ToolResultCandidate) {
    const deliver = input.deliverProgress

    if (deliver === undefined) {
      return
    }

    const nowMs = (input.nowMs ?? Date.now)()
    const minIntervalMs = input.noticeMinIntervalMs ?? PROGRESS_NOTICE_MIN_INTERVAL_MS

    if (state.outputNotifiedCount >= PROGRESS_OUTPUT_NOTICE_CAP_PER_RUN) {
      if (!state.outputNoticeCapLogged) {
        state.outputNoticeCapLogged = true
        safeLog(input.log, {
          type: 'discord_progress_notice_capped',
          // 実行中 notice の打ち切りと区別できるようにする（本文・command・path は出さない）
          noticeKind: 'tool_output',
          operation: candidate.operation,
          kind: state.kind,
          cap: PROGRESS_OUTPUT_NOTICE_CAP_PER_RUN,
          minIntervalMs,
          skipped: state.windowSkippedCount,
        })
      }

      return
    }

    const windowOpen =
      state.lastNotifiedAtMs === null || nowMs - state.lastNotifiedAtMs >= minIntervalMs

    if (!windowOpen) {
      // 実行中 notice と同じ window を使う。この result は observed 済みなので次 update では再試行しない
      state.windowSkippedCount += 1

      return
    }

    const excerpt = toolOutputNoticeOf(candidate.text)
    const label = `${noticePrefix(state)}${candidate.label}`

    state.lastNotifiedAtMs = nowMs
    state.outputNotifiedCount += 1
    notify(state, {
      kind: 'tool_output',
      operation: candidate.operation,
      // tool 結果が空のときは fenced block を出さずラベルだけにする
      hasDetail: excerpt !== null,
      text: excerpt === null ? label : fencedNotice(label, 'text', excerpt),
      nonce: progressOutputNonce(candidate, state.id),
    })
  }

  function applyView(state: TrackedConversation, view: ConversationView, initial: boolean) {
    const signal = liveSignal(view, state.id)
    // tool result の観測は signal が無い update（run が終わった / answer と同じ commit）でも行う。
    // 観測を後回しにすると watch window に残る result を次の run で candidate にしてしまう
    const toolResults = toolResultCandidatesOf(view, state)

    if (signal === null) {
      state.current = null
      state.lastNotifiedOperation = null
      state.lastNotifiedEventKey = null
      state.lastNotifiedAtMs = null
      state.windowSkippedCount = 0
      state.notifiedCount = 0
      state.noticeCapLogged = false
      state.outputNotifiedCount = 0
      state.outputNoticeCapLogged = false
      state.notifyInitial = false

      // run が終わった update で未通知の result を出さない。直後に answer が届く時点で
      // 実行中の通知ではない tool 出力を並べることになる
      return
    }

    const previous = state.current
    const suppressInitial = initial && !state.notifyInitial

    if (previous === null || previous.runKey !== signal.runKey) {
      state.lastNotifiedOperation = null
      state.lastNotifiedEventKey = null
      state.lastNotifiedAtMs = null
      state.windowSkippedCount = 0
      state.notifiedCount = 0
      state.noticeCapLogged = false
      state.outputNotifiedCount = 0
      state.outputNoticeCapLogged = false
    }

    state.current = {
      ...signal,
      phaseStartedAtMs:
        previous !== null &&
        previous.operation === signal.operation &&
        previous.eventKey === signal.eventKey
          ? previous.phaseStartedAtMs
          : (input.nowMs ?? Date.now)(),
      phaseStartedAtIsEstimated: true,
    }

    if (suppressInitial) {
      state.lastNotifiedOperation = signal.operation
      state.lastNotifiedEventKey = signal.eventKey
    }

    // bash 完了 notice を実行中 notice より先に組み立てる。同じ update で実行中 notice が window を使うと
    // 完了 notice は捨てられるが、実行中 activity は工程が続く限り window が開くたび再試行されるので
    // 失う情報が少なくなる。initial view の result は観測だけにする（watch 開始前の出力は出さない）
    if (!initial) {
      for (const candidate of toolResults) {
        notifyToolResult(state, candidate)
      }
    }

    const changed =
      signal.operation !== state.lastNotifiedOperation || signal.eventKey !== state.lastNotifiedEventKey

    if (
      !suppressInitial &&
      signal.operation !== 'waiting' &&
      signal.operation !== 'preparing' &&
      signal.operation !== 'generation' &&
      changed
    ) {
      // 実行中の command / path を call 単位で出す。同じ window 内の複数の change は 1 通にまとめ、
      // 同一 run 内の通知数は上限で抑える
      const nowMs = (input.nowMs ?? Date.now)()
      const minIntervalMs = input.noticeMinIntervalMs ?? PROGRESS_NOTICE_MIN_INTERVAL_MS
      const windowOpen = state.lastNotifiedAtMs === null || nowMs - state.lastNotifiedAtMs >= minIntervalMs

      if (state.notifiedCount >= PROGRESS_NOTICE_CAP_PER_RUN) {
        if (!state.noticeCapLogged) {
          state.noticeCapLogged = true
          safeLog(input.log, {
            type: 'discord_progress_notice_capped',
            noticeKind: 'activity',
            operation: signal.operation,
            kind: state.kind,
            cap: PROGRESS_NOTICE_CAP_PER_RUN,
            minIntervalMs,
            skipped: state.windowSkippedCount,
          })
        }
      } else if (!windowOpen) {
        // lastNotified を更新しないので、window が開いた次の watch update で現在の activity を再試行する
        state.windowSkippedCount += 1
      } else {
        state.lastNotifiedOperation = signal.operation
        state.lastNotifiedEventKey = signal.eventKey
        state.lastNotifiedAtMs = nowMs
        state.notifiedCount += 1
        notify(state, {
          kind: 'activity',
          operation: signal.operation,
          hasDetail: signal.noticeDetail !== null,
          text: activityNoticeText(state, signal),
          nonce: progressNonce(signal, state.id),
        })
      }
    }

    state.notifyInitial = false
  }

  async function childIdsInGraph(nextGraph: TaskGraph) {
    const ids = new Set<string>()

    for (const node of Object.values(nextGraph.tasks)) {
      if (
        node.kind !== 'araya-task-report' ||
        !('phase' in node.state) ||
        node.state.phase !== 'deliver'
      ) {
        continue
      }

      const childId = fieldKey(
        asObject((await input.harness.getTask(node.id, input.context))?.input),
        'childConversationId',
      )

      if (childId !== undefined) {
        ids.add(childId)
      }
    }

    return ids
  }

  function reconcileAgents(agents: Readonly<Record<string, SubagentRecord>>, allowNew: boolean) {
    const next = new Map<ConversationId, ChildMetadata>()

    for (const [name, record] of Object.entries(agents)) {
      next.set(record.conversationId, { name, requestStartedAtMs: record.updatedAt })
    }

    if (allowNew && ready) {
      for (const id of next.keys()) {
        if (!childMetadata.has(id)) {
          newlyRegisteredChildren.add(id)
        }
      }
    }

    for (const id of newlyRegisteredChildren) {
      if (!next.has(id)) {
        newlyRegisteredChildren.delete(id)
      }
    }

    childMetadata.clear()

    for (const [id, metadata] of next) {
      childMetadata.set(id, metadata)
    }
  }

  async function attachChild(id: ConversationId) {
    const conversation = await input.harness.conversation(id, input.context)

    if (conversation === undefined) {
      return
    }

    const watch = await conversation.watch(input.context, { min: 1, max: 8 })

    if (closed || childMetadata.get(id) === undefined || !activeChildIds.has(id)) {
      await watch.stop()

      return
    }

    const state: TrackedConversation = createTracker(id, 'child', newlyRegisteredChildren.has(id))
    childTrackers.set(id, state)
    childWatches.set(id, watch)
    applyView(state, watch.value, true)
    newlyRegisteredChildren.delete(id)
    watch.start(async (call) => {
      if (closed || call.kind !== 'value') {
        return
      }

      if (childMetadata.has(id)) {
        await applyView(state, call.value, false)
      }
    })
  }

  async function reconcileChildWatches() {
    if (closed || graph === undefined) {
      return
    }

    const graphIds = await childIdsInGraph(graph)
    activeChildIds.clear()

    for (const id of childMetadata.keys()) {
      if (graphIds.has(id.toString())) {
        activeChildIds.add(id)
      }
    }

    for (const [id, watch] of childWatches) {
      if (!activeChildIds.has(id)) {
        childWatches.delete(id)
        childTrackers.delete(id)
        void watch.stop().catch(() => {})
      }
    }

    for (const id of activeChildIds) {
      if (childTrackers.has(id)) {
        continue
      }

      if (attachingChildren.has(id)) {
        continue
      }

      attachingChildren.add(id)

      try {
        await attachChild(id)
      } catch {
        safeLog(input.log, { type: 'discord_progress_watch_failed', source: 'child' })
      } finally {
        attachingChildren.delete(id)
      }
    }
  }

  function queueChildReconciliation() {
    childSyncTail = childSyncTail
      .then(async () => {
        await reconcileChildWatches()
      })
      .catch(() => {
        safeLog(input.log, { type: 'discord_progress_watch_failed', source: 'children' })
      })

    return childSyncTail
  }

  function registerChild(name: string, conversationId: ConversationId, requestStartedAtMs: number) {
    if (ready && !childTrackers.has(conversationId)) {
      newlyRegisteredChildren.add(conversationId)
    }

    childMetadata.set(conversationId, { name, requestStartedAtMs })

    void queueChildReconciliation()
  }

  async function close() {
    if (closed) {
      return
    }

    closed = true
    await childSyncTail.catch(() => {})

    const stops: Promise<unknown>[] = []

    if (mainWatch !== undefined) {
      stops.push(mainWatch.stop())
    }

    if (graphWatch !== undefined) {
      stops.push(graphWatch.stop())
    }

    if (subagentsWatch !== undefined) {
      stops.push(subagentsWatch.stop())
    }

    for (const watch of childWatches.values()) {
      stops.push(watch.stop())
    }

    await Promise.allSettled(stops)
    pendingDeliveries.clear()
    deliveryTails.clear()
  }

  try {
    mainWatch = await input.root.watch(input.context, { min: 1, max: 8 })
    applyView(main, mainWatch.value, true)
    mainWatch.start(async (call) => {
      if (closed || call.kind !== 'value') {
        return
      }

      applyView(main, call.value, false)
    })

    graphWatch = await input.harness.watchTaskGraph(input.context)
    graph = graphWatch.value
    graphWatch.start(async (call) => {
      if (closed || call.kind !== 'value') {
        return
      }

      graph = call.value
      await queueChildReconciliation()
    })

    subagentsWatch = await input.harness.watchDoc(SubagentsDoc, input.root.id, input.context)

    if (subagentsWatch !== undefined) {
      reconcileAgents(subagentsWatch.value.agents, false)
      subagentsWatch.start(async (call) => {
        if (closed || call.kind !== 'value') {
          return
        }

        reconcileAgents(call.value.agents, true)
        await queueChildReconciliation()
      })
    }

    ready = true
    await queueChildReconciliation()
  } catch (error) {
    await close()
    throw error
  }

  return {
    snapshot: () => {
      const currentMain = main.current
      const children: (ProgressActivity & { name: string })[] = []

      for (const id of activeChildIds) {
        const metadata = childMetadata.get(id)

        if (metadata === undefined) {
          continue
        }

        const activity = childTrackers.get(id)?.current

        children.push({
          name: metadata.name,
          operation: activity?.operation ?? 'preparing',
          detail: activity?.detail ?? null,
          phaseStartedAtMs: activity?.phaseStartedAtMs ?? null,
          phaseStartedAtIsEstimated: activity?.phaseStartedAtIsEstimated ?? false,
          requestStartedAtMs: metadata.requestStartedAtMs,
        })
      }

      children.sort((left, right) => {
        if (left.name < right.name) {
          return -1
        }

        if (left.name > right.name) {
          return 1
        }

        return 0
      })

      return {
        main:
          currentMain === null
            ? null
            : {
                operation: currentMain.operation,
                detail: currentMain.detail ?? null,
                phaseStartedAtMs: currentMain.phaseStartedAtMs,
                phaseStartedAtIsEstimated: currentMain.phaseStartedAtIsEstimated,
              },
        children,
      }
    },
    registerChild,
    close,
  }
}

export async function createArayaProgressMonitorBestEffort(input: ProgressMonitorInput) {
  try {
    return await createArayaProgressMonitor(input)
  } catch {
    safeLog(input.log, { type: 'discord_progress_monitor_initialization_failed' })

    return undefined
  }
}
