import type { LoopModelUsage, LoopWorkOutcome } from '../loop/model.ts'
import { createHash } from 'node:crypto'

import type { Context } from '@earendil-works/chord/context'
import type { JsonValue } from '@earendil-works/chord/json'
import type { Redactor } from '../infrastructure/redaction.ts'
import { replaceAsciiControlCharacters } from '../infrastructure/ascii-controls.ts'
import {
  defineDoc,
  LiveDoc,
  type Conversation,
  type ConversationId,
  type TaskId,
  type ConversationView,
  type DocumentWatch,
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
  /** 生成の試行回数。再試行していなければ持たない */
  attempt?: number
}

export type ProgressSnapshot = {
  main: ProgressActivity | null
  children: readonly (ProgressActivity & { name: string })[]
}

export type SubagentRecord = {
  conversationId: ConversationId
  updatedAt: number
  // loop の作業 session は報告 task の id を持ち、再起動後も完了を待てる
  taskId?: TaskId<{
    report: string
    work?: LoopWorkOutcome
    modelUsage?: LoopModelUsage | null
  }>
}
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
  attempt?: number
}

/** 実行中 notice の本文。tool の結果本文は出さない */
type ProgressNotice = {
  operation: ProgressOperation
  hasDetail: boolean
  text: string
  eventId: string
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
  redactor?: Redactor
  deliverProgress?: (text: string, eventId: string) => Promise<void>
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
const PROGRESS_NOTICE_CAP_PER_RUN = 8
const PROGRESS_NOTICE_MIN_INTERVAL_MS = 10_000
const PROGRESS_DETAIL_OPERATIONS = new Set<ProgressOperation>(['read', 'write', 'edit', 'bash'])
// command 本文: \n と tab はレイアウトとして残し、それ以外の制御文字だけ空白に置き換える
const PROGRESS_COMMAND_PRESERVED_CODE_POINTS = new Set([0x09, 0x0a])
// 明示的な credential の形。git 行でも常に伏せる
const PROGRESS_SECRET_PATTERN =
  /op:\/\/|ov2\.[A-Za-z0-9+/=_-]{4,}|ghp_[A-Za-z0-9]{4,}|github_pat_[A-Za-z0-9_]{4,}|xox[baprs]-|sk-[A-Za-z0-9-]{4,}|AKIA[0-9A-Z]{8,}|PRIVATE KEY|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/u

function flattenDetail(value: string) {
  return replaceAsciiControlCharacters(value).replace(/\s+/gu, ' ').trim()
}

/**
 * 40 字（sha1）か 64 字（sha256）の 16 進。GitHub classic PAT も 40 字の 16 進なので、形だけでは credential を区別できない
 * （token 単体 = quote や punctuation を伴わない bare な形だけを見る）
 */
const GIT_OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u
// shell の command 区切り。`=` や `,` は引数の中に出てくるので区切りにしない
const PROGRESS_COMMAND_SEPARATOR_PATTERN = /&&|\|\||[;|&()\n]/gu
const PROGRESS_ENV_ASSIGNMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/u

type TokenContext = {
  /** token が git を command word として実行している command 区間にあるか */
  gitCommand: boolean
  /** token の先頭が shell の quote の内側にあるか（-m "… <hex> …" の中の語） */
  quoted: boolean
}

/** 1 つの command 区間が git 実行か。行頭の env 指定（`GIT_DIR=... git show`）は飛ばす */
function commandRegionRunsGit(region: string) {
  // 継続行（\ で改行を繋いだ form）は同じ command の続きなので結合してから command word を見る
  const words = region
    .replace(/\\[ \t]*\n/gu, ' ')
    .trimStart()
    .split(/\s+/u)
  let index = 0

  while (index < words.length && PROGRESS_ENV_ASSIGNMENT_PATTERN.test(words[index] ?? '')) {
    index += 1
  }

  return words[index] === 'git'
}

/**
 * command を shell の command 区切り（&& ・ || ・ ; ・ | ・ & ・括弧・改行）で切った区間。
 * 継続行（行末 \ ）は区切らず同じ区間に寄せる。git 実行の区間だけを判別できるようにする
 */
function commandRegions(value: string) {
  const regions: { start: number; end: number; gitCommand: boolean }[] = []
  let start = 0

  for (const match of value.matchAll(PROGRESS_COMMAND_SEPARATOR_PATTERN)) {
    const index = match.index

    // 行末 \ の直後の改行は継続行なので、ここで区切ると continuation 行の token が git 行でなくなる
    if (match[0] === '\n' && /\\[ \t]*$/u.test(value.slice(start, index))) {
      continue
    }

    const region = value.slice(start, index)

    regions.push({ start, end: index, gitCommand: commandRegionRunsGit(region) })
    start = index + match[0].length
  }

  const last = value.slice(start)

  regions.push({ start, end: value.length, gitCommand: commandRegionRunsGit(last) })

  return regions
}

const OPAQUE_CREDENTIAL_LENGTH = 32
const OPAQUE_CORE_PATTERN = /^[A-Za-z0-9_-]+$/u
// token の両端にある shell の quote・括弧・区切り。core の判定時に剥がし、mask 時は残す
const TOKEN_EDGE_PATTERN = /^([("'`[{<]*)(.*?)([)"'`\]}>,;]*)$/su
// `name=value` / `name:value` の value 部分
const ASSIGNED_VALUE_PATTERN = /^([^/.]*[=:])([A-Za-z0-9_-]+)$/u
// URL の userinfo（`scheme://user:password@host`）。userinfo 部分だけを伏せ、host・path は追跡できるまま残す
const URL_USERINFO_PATTERN = /(\b[A-Za-z][A-Za-z0-9+.-]*:\/\/)([^\s/@"'`:]*)(?::([^\s/@"'`]*))?@/gu

function isOpaqueCredential(value: string) {
  return (
    !value.includes('/') &&
    !value.includes('.') &&
    value.length >= OPAQUE_CREDENTIAL_LENGTH &&
    OPAQUE_CORE_PATTERN.test(value)
  )
}

function maskedUrlUserinfo(token: string) {
  return token.replace(
    URL_USERINFO_PATTERN,
    (_whole, scheme: string, user: string, password: string | undefined) => {
      if (password !== undefined) {
        return `${scheme}${user}:***@`
      }

      // password の無い userinfo は token そのものを入れる形（https://<token>@host）がある
      return user.length >= OPAQUE_CREDENTIAL_LENGTH ? `${scheme}***@` : `${scheme}${user}@`
    },
  )
}

function maskedCore(core: string) {
  if (isOpaqueCredential(core)) {
    return '[secret]'
  }

  const assigned = ASSIGNED_VALUE_PATTERN.exec(core)

  if (assigned !== null && isOpaqueCredential(assigned[2] ?? '')) {
    return `${assigned[1] ?? ''}[secret]`
  }

  return core
}

function maskedToken(token: string, context: TokenContext) {
  if (PROGRESS_SECRET_PATTERN.test(token)) {
    return '[secret]'
  }

  const urlMasked = maskedUrlUserinfo(token)

  if (urlMasked !== token) {
    return urlMasked
  }

  const edges = TOKEN_EDGE_PATTERN.exec(token)
  const lead = edges?.[1] ?? ''
  const core = edges?.[2] ?? token
  const trail = edges?.[3] ?? ''

  // 40 / 64 字の 16 進は git の object id と credential（GitHub classic PAT など）の両方の形。
  // git を実行している command 区間の、quote の付かない bare な引数だけ伏せない。
  // quote 付き（-m "… <hex> …"、-H "Authorization: <hex>"）は credential の形を素通ししない側に倒す
  if (
    lead === '' &&
    trail === '' &&
    !context.quoted &&
    context.gitCommand &&
    GIT_OBJECT_ID_PATTERN.test(token)
  ) {
    return token
  }

  // 区切り文字を含まない長い opaque token は credential の形なので伏せる。path 引数はここに掛からない。
  // quote・括弧で囲まれていても core で判定し、囲み文字は残す（Issue #95）
  return `${lead}${maskedCore(core)}${trail}`
}

/**
 * 空白で切れる token だけ maskedToken に通す。改行・tab・行頭インデントは token ではないのでそのまま残り、
 * multi-line の本文でも secret mask が効く。token にはどちらの command 区間にあるかの context を渡すので、
 * git 実行の区間以外にある 16 進 token は伏せたままにできる
 */
function maskedLayout(value: string) {
  const regions = commandRegions(value)
  let regionIndex = 0
  // token の直前までの quote の開閉を、前進だけで追う（backslash の次の文字は数えない）
  let scanned = 0
  let openQuote: string | null = null

  return value.replace(/\S+/gu, (token: string, offset: number) => {
    while (regionIndex + 1 < regions.length && offset >= (regions[regionIndex]?.end ?? 0)) {
      regionIndex += 1
    }

    for (; scanned < offset; scanned += 1) {
      const char = value[scanned] ?? ''

      if (char === '\\' && openQuote !== "'") {
        scanned += 1
      } else if (openQuote === null && (char === '"' || char === "'")) {
        openQuote = char
      } else if (char === openQuote) {
        openQuote = null
      }
    }

    const quoted = openQuote !== null
    const masked = maskedToken(token, {
      gitCommand: regions[regionIndex]?.gitCommand === true,
      quoted,
    })

    return masked
  })
}

function truncateDetail(value: string) {
  // mask を flatten より前に置く: flatten は改行を畳むので、後で畳むと multi-line command の
  // git 実行以外の行まで git 行扱いになってしまう（1 行要約でも行単位の mask 判定を保つ）
  const safe = flattenDetail(maskedLayout(value))

  if (safe.length === 0) {
    return null
  }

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
  // CRLF は改行に寄せた後の lone \r は progress bar などの残りで、本文の中では空白として扱う
  const normalizedCommand = command.replace(/\r\n/gu, '\n').replace(/\r/gu, ' ')
  const layout = replaceAsciiControlCharacters(
    normalizedCommand,
    PROGRESS_COMMAND_PRESERVED_CODE_POINTS,
  ).trim()

  if (layout.length === 0) {
    return null
  }

  const masked = maskedLayout(layout)

  if (masked.length === 0) {
    return null
  }

  return truncateNoticeText(masked, PROGRESS_COMMAND_MAX_CHARS)
}

function longestBacktickRun(value: string) {
  let longest = 0

  for (const match of value.matchAll(/`+/gu)) {
    longest = Math.max(longest, match[0].length)
  }

  return longest
}

/**
 * 本文を fenced code block に包む。command に ``` が混ざると fence が壊れるので、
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

function progressDetailOf(
  operation: ProgressOperation,
  args: Record<string, unknown> | undefined,
  redactor?: Redactor,
) {
  if (args === undefined) {
    return null
  }

  if (operation === 'bash') {
    const command = args['command']

    return typeof command === 'string'
      ? commandDetailOf(redactor?.redact(command) ?? command)
      : null
  }

  if (operation === 'read' || operation === 'write' || operation === 'edit') {
    const path = args['path']

    return typeof path === 'string' ? truncateDetail(redactor?.redact(path) ?? path) : null
  }

  // task と未知 tool は名前も引数も出さない
  return null
}

/** notice の本文材料。bash は command 全文、read / write / edit は path（120 字上限は従来どおり） */
function noticeDetailOf(
  operation: ProgressOperation,
  args: Record<string, unknown> | undefined,
  redactor?: Redactor,
) {
  if (args === undefined) {
    return null
  }

  if (operation === 'bash') {
    const command = args['command']

    return typeof command === 'string'
      ? commandNoticeOf(redactor?.redact(command) ?? command)
      : null
  }

  if (operation === 'read' || operation === 'write' || operation === 'edit') {
    const path = args['path']

    return typeof path === 'string' ? truncateDetail(redactor?.redact(path) ?? path) : null
  }

  return null
}

function toolArgumentsOf(view: ConversationView, callId: string) {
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

        return item.arguments
      }
    }
  }

  return undefined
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

function withDetail(signal: ToolSignal, view: ConversationView, redactor?: Redactor) {
  const args: Record<string, unknown> | undefined =
    signal.slotArguments ??
    (signal.callId === undefined ? undefined : toolArgumentsOf(view, signal.callId))

  return {
    operation: signal.operation,
    runKey: signal.runKey,
    eventKey: signal.eventKey,
    detail: PROGRESS_DETAIL_OPERATIONS.has(signal.operation)
      ? progressDetailOf(signal.operation, args, redactor)
      : null,
    noticeDetail: PROGRESS_DETAIL_OPERATIONS.has(signal.operation)
      ? noticeDetailOf(signal.operation, args, redactor)
      : null,
  } satisfies LiveSignal
}

function liveSignal(view: ConversationView, conversationId: ConversationId, redactor?: Redactor) {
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
    return withDetail(nestedTool, view, redactor)
  }

  const runningTool = toolSignal(live.tools, runKey, 'running')

  if (runningTool !== undefined) {
    return withDetail(runningTool, view, redactor)
  }

  const generation = asObject(live.generation)

  if (generation !== undefined) {
    return {
      operation: 'generation',
      runKey,
      eventKey: `generation:${fieldKey(generation, 'attempt') ?? 'active'}`,
      detail: null,
      noticeDetail: null,
      ...(typeof generation['attempt'] === 'number' && generation['attempt'] > 1
        ? { attempt: generation['attempt'] }
        : {}),
    } satisfies LiveSignal
  }

  const pendingTool =
    toolSignal(live.nestedTools, runKey, 'pending') ?? toolSignal(live.tools, runKey, 'pending')

  if (pendingTool !== undefined) {
    return withDetail({ ...pendingTool, operation: 'waiting' }, view, redactor) satisfies LiveSignal
  }

  return {
    operation: 'preparing',
    runKey,
    eventKey: `preparing:${runKey}`,
    detail: null,
    noticeDetail: null,
  } satisfies LiveSignal
}

function progressEventId(signal: LiveSignal, conversationId: ConversationId) {
  return `araya-progress-${createHash('sha256')
    .update(`${conversationId.toString()}:${signal.runKey}:${signal.eventKey}:${signal.operation}`)
    .digest('hex')
    .slice(0, 32)}`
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
        await deliver(notice.text, notice.eventId)

        // 送出成功を実測できるようにする（本文・command・path は log に残さない）
        safeLog(input.log, {
          type: 'progress_delivered',
          operation: notice.operation,
          kind: state.kind,
          hasDetail: notice.hasDetail,
        })
      })
      .catch(() => {
        safeLog(input.log, {
          type: 'progress_delivery_failed',
          operation: notice.operation,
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

  function applyView(state: TrackedConversation, view: ConversationView, initial: boolean) {
    const signal = liveSignal(view, state.id, input.redactor)

    if (signal === null) {
      state.current = null
      state.lastNotifiedOperation = null
      state.lastNotifiedEventKey = null
      state.lastNotifiedAtMs = null
      state.windowSkippedCount = 0
      state.notifiedCount = 0
      state.noticeCapLogged = false
      state.notifyInitial = false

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

    const changed =
      signal.operation !== state.lastNotifiedOperation ||
      signal.eventKey !== state.lastNotifiedEventKey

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
      const windowOpen =
        state.lastNotifiedAtMs === null || nowMs - state.lastNotifiedAtMs >= minIntervalMs

      if (state.notifiedCount >= PROGRESS_NOTICE_CAP_PER_RUN) {
        if (!state.noticeCapLogged) {
          state.noticeCapLogged = true
          safeLog(input.log, {
            type: 'discord_progress_notice_capped',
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
          operation: signal.operation,
          hasDetail: signal.noticeDetail !== null,
          text: activityNoticeText(state, signal),
          eventId: progressEventId(signal, state.id),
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
          ...(activity?.attempt === undefined ? {} : { attempt: activity.attempt }),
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
