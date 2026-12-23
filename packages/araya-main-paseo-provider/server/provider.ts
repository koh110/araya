import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { createConnection } from 'node:net'

import type {
  ProviderCapability,
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
  ProviderRegistration,
  ProviderTimelineItem,
} from '@getpaseo/plugin/server/provider'
import { defaultBridgeSocketPath, readBridgeSocketPath } from './config.ts'

const PROVIDER_PROTOCOL_VERSION = 1
const BRIDGE_PROTOCOL_VERSION = 1
const MAX_BRIDGE_REQUEST_BYTES = 16 * 1024
const MAX_CONTENT_BYTES = 6 * 1024

const MAX_ACTIVE_TURNS = 32
const MAX_RETAINED_TURNS = 128
const MAX_BRIDGE_FAILURES = 5
const HISTORY_REPLAY_ITEMS = 10
const BRIDGE_WAIT_MS = 10_000
const BRIDGE_WAIT_TIMEOUT_MS = 15_000
const LOOP_HISTORY_POLL_MS = 5_000
const LOOP_HISTORY_MAX_BACKOFF_MS = 30_000
const NOTIFICATION_HISTORY_POLL_MS = 1_000
const MAX_NOTIFICATION_SOURCE_ITEM_IDS = 8
const TRANSCRIPT_ITEM_ID_PATTERN = /^\d+:\d+$/u
const INSTANCE_ID_PATTERN = /^[a-f0-9]{64}$/u
const MODEL_ID = 'araya-main'
const MODEL_LABEL = 'Araya main conversation'
const SUPPORTED_CAPABILITIES = [
  'prompt.message',
  'prompt.command',
  'session.list',
  'timeline.plugin',
  'session.persistence',
  'session.can_stop_runtime',
] as const satisfies readonly ProviderCapability[]
const MODELS = [{ id: MODEL_ID, label: MODEL_LABEL, isDefault: true }] as const

type BridgeRequestBody =
  | { op: 'conversation.attach' }
  | {
      op: 'control.execute'
      requestId: string
      commandName: 'araya' | 'loop'
      subcommandGroup: string | null
      subcommand: string
      options: Record<string, string>
    }
  | { op: 'loop.history'; cursor: string | null; limit: number }
  | { op: 'notifications.history'; cursor: number | null; limit: number }
  | {
      op: 'conversation.history'
      cursor: string | null
      limit: number
      includeTools?: boolean
      chunkLargeItems?: boolean
    }
  | { op: 'conversation.submit'; requestId: string; content: string }
  | { op: 'conversation.wait'; requestId: string; waitMs: number }
type BridgeResponse = {
  version: number
  id: string | null
  ok: boolean
  result?: unknown
  error?: { code?: unknown; message?: unknown }
}
type ProviderSession = {
  sessionId: string
  socketPath: string
  conversationId: number
  instanceId: string
  cwd: string
  cursor: string | null
  closed: boolean
  controller: AbortController
  turns: Map<string, ProviderTurn>
  deliveredItemIds: Set<string>
  deliveredLoopRunKeys: Set<string>
  notificationCursor: number
  deliveredNotificationIds: Set<string>
  transcriptItemIds: Set<string>
  // history=replay で流した transcript item の ID 全件。transcriptItemIds は最新 256 件に絞るため、
  // 長い履歴の古い通知（source が 256 件より古い）を通知 catch-up で card と二重表示しないよう、
  // open 時に確定した ID を session の間だけ保持する。replay 後は増えない
  replayedTranscriptItemIds: Set<string>
  recentUserMessages: Map<string, string>
}
type ProviderTurn = {
  clientMessageId: string
  requestId: string
  contentDigest: string
  content: string | undefined
  turnId: string
  status: 'submitting' | 'accepted' | 'done' | 'failed'
  controller: AbortController
}
type PersistedTurn = {
  clientMessageId: string
  requestId: string
  contentDigest: string
  turnId: string
}
type PersistedUserMessage = { itemId: string; clientMessageId: string }
type PersistedBinding = {
  sessionId: 'araya:main'
  conversationId: number
  instanceId: string
  pendingTurns: PersistedTurn[]
  userMessages: PersistedUserMessage[]
  notificationCursor: number
}

type BridgeError = Error & { code: string; kind: 'BridgeError' }

function createBridgeError(code: string, message?: string): BridgeError {
  const error: BridgeError = Object.assign(new Error(message ?? code), {
    code,
    kind: 'BridgeError' as const,
  })
  error.name = 'BridgeError'
  return error
}

function isBridgeError(error: unknown): error is BridgeError {
  return error instanceof Error && 'kind' in error && error.kind === 'BridgeError'
}

const PASEO_COMMANDS = [
  {
    name: 'araya',
    description: 'Araya の main conversation を操作する',
    argumentHint: 'status | stop | reset | model | help',
  },
  {
    name: 'loop',
    description: 'loop の状態・履歴・goal・proposal を操作する',
    argumentHint:
      'status | runs | dispatch ... | goal ... | settings ... | proposal ... | inject ...',
  },
] as const
const ARAYA_COMMANDS = new Set(['status', 'stop', 'reset', 'model', 'help'])
const LOOP_GROUPS = new Set(['inject', 'goal', 'settings', 'proposal'])
const MAX_CONTROL_ARGUMENT_BYTES = 6 * 1024

// parser が拒否したとき code ではなく使い方を示す message を添える（host は message を表出する）。
// subcommand の一覧は Discord 側（packages/araya/src/discord/commands.ts）が基準。plugin は
// forwarded する subcommand を検証しないため、一覧の同期は control.execute 応答の message が担う
const ARAYA_COMMAND_USAGE =
  'araya の使い方: status / stop / reset / model [<provider>/<model id>] / help'
const LOOP_COMMAND_USAGE =
  'loop の使い方: status / runs / evidence / reset-schedule / dispatch --key <key> / ' +
  'goal list / add / update / pause / resume / retire / purge / ' +
  'settings show / set / proposal list / history / resolve / inject list'
const CONTROL_ARGUMENTS_USAGE =
  'コマンド引数の形式が不正です。オプションは --key <value> の形で指定してください'
const CONTROL_ARGUMENTS_TOO_LARGE = 'コマンド引数が長すぎます'

function tokenizeControlArguments(value: string) {
  if (Buffer.byteLength(value, 'utf8') > MAX_CONTROL_ARGUMENT_BYTES) {
    throw createBridgeError('control_arguments_too_large', CONTROL_ARGUMENTS_TOO_LARGE)
  }

  const tokens: string[] = []
  let token = ''
  let quote: '"' | "'" | null = null
  let escaped = false
  let started = false

  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0
    if (codePoint < 0x20 || codePoint === 0x7f) {
      throw createBridgeError('control_arguments_invalid', CONTROL_ARGUMENTS_USAGE)
    }

    if (escaped) {
      token += character
      escaped = false
      started = true
      continue
    }

    if (character === '\\' && quote !== "'") {
      escaped = true
      started = true
      continue
    }

    if (quote !== null) {
      if (character === quote) {
        quote = null
      } else {
        token += character
      }
      started = true
      continue
    }

    if (character === '"' || character === "'") {
      quote = character
      started = true
      continue
    }

    if (character.trim() === '') {
      if (started) {
        tokens.push(token)
        token = ''
        started = false
      }
      continue
    }

    token += character
    started = true
  }

  if (escaped || quote !== null) {
    throw createBridgeError('control_arguments_invalid', CONTROL_ARGUMENTS_USAGE)
  }
  if (started) tokens.push(token)
  if (
    tokens.length > 64 ||
    tokens.some((part) => {
      return Buffer.byteLength(part, 'utf8') > 1_000
    })
  ) {
    throw createBridgeError('control_arguments_invalid', CONTROL_ARGUMENTS_USAGE)
  }
  return tokens
}

function parseControlOptions(tokens: string[]) {
  const options: Record<string, string> = {}
  while (tokens.length > 0) {
    const optionName = tokens.shift()
    if (optionName === undefined || !/^--[a-z][a-z0-9-]{0,31}$/u.test(optionName)) {
      throw createBridgeError('control_arguments_invalid', CONTROL_ARGUMENTS_USAGE)
    }
    const optionValue = tokens.shift()
    if (optionValue === undefined || optionValue.startsWith('--')) {
      throw createBridgeError('control_arguments_invalid', CONTROL_ARGUMENTS_USAGE)
    }
    const key = optionName.slice(2)
    if (Object.hasOwn(options, key)) {
      throw createBridgeError('control_arguments_invalid', CONTROL_ARGUMENTS_USAGE)
    }
    options[key] = optionValue
  }
  return options
}

// /araya model の引数パーサ。positional <provider>/<model id> と --model / --thinking option の
// 両方を受け付ける。不正なとき code ではなく使い方を示す message を添える（host は message を表出する）
const MODEL_COMMAND_USAGE =
  'model の指定が不正です。切り替えは /araya model <provider>/<model id> [--thinking <level>]、一覧は /araya model'

// model 参照は <provider>/<model id>。provider（最初の / より前）と model id はどちらも空でなく
// 空白を含まない。bridge の parseModelReference と同じ形を parser で先行検証し、bare id などを
// code ではなく使い方の message を添えて拒否する（bridge の error 応答は code のみ運ぶため）
const MODEL_REFERENCE_SHAPE = /^[^\s/]+\/[^\s]+$/u

function parseModelArguments(tokens: string[]) {
  const options: Record<string, string> = {}
  let positionalModel: string | undefined

  while (tokens.length > 0) {
    const token = tokens.shift()
    if (token === undefined) break

    if (token.startsWith('--')) {
      if (!/^--[a-z][a-z0-9-]{0,31}$/u.test(token)) {
        throw createBridgeError('control_arguments_invalid', MODEL_COMMAND_USAGE)
      }
      const optionValue = tokens.shift()
      if (optionValue === undefined || optionValue.startsWith('--')) {
        throw createBridgeError('control_arguments_invalid', MODEL_COMMAND_USAGE)
      }
      const key = token.slice(2)
      if (Object.hasOwn(options, key)) {
        throw createBridgeError('control_arguments_invalid', MODEL_COMMAND_USAGE)
      }
      options[key] = optionValue
    } else if (positionalModel !== undefined) {
      throw createBridgeError('control_arguments_invalid', MODEL_COMMAND_USAGE)
    } else {
      positionalModel = token
    }
  }

  if (positionalModel !== undefined) {
    if (Object.hasOwn(options, 'model')) {
      throw createBridgeError('control_arguments_invalid', MODEL_COMMAND_USAGE)
    }
    options.model = positionalModel
  }

  // positional でも --model でも options.model になる。格式不正（bare id など）は使い方を示す
  // message を添えて拒否する
  if (options.model !== undefined && !MODEL_REFERENCE_SHAPE.test(options.model)) {
    throw createBridgeError('control_arguments_invalid', MODEL_COMMAND_USAGE)
  }

  return options
}

function parseControlCommand(name: string, argumentsText: string, requestId: string) {
  const tokens = tokenizeControlArguments(argumentsText)
  const first = tokens.shift()?.toLowerCase()

  if (name === 'araya') {
    if (first === undefined || !ARAYA_COMMANDS.has(first)) {
      throw createBridgeError('control_command_invalid', ARAYA_COMMAND_USAGE)
    }
    // model だけ positional <provider>/<model id> と --model / --thinking option を受ける。
    // 他の subcommand は引数を従来どおり拒否する
    if (first !== 'model' && tokens.length > 0) {
      throw createBridgeError('control_command_invalid', ARAYA_COMMAND_USAGE)
    }
    return {
      op: 'control.execute' as const,
      requestId,
      commandName: 'araya' as const,
      subcommandGroup: null,
      subcommand: first,
      options: first === 'model' ? parseModelArguments(tokens) : {},
    }
  }

  if (name !== 'loop') {
    throw createBridgeError(
      'control_command_invalid',
      'コマンドが不正です。/araya か /loop を使ってください',
    )
  }
  if (first === undefined) {
    throw createBridgeError('control_command_invalid', LOOP_COMMAND_USAGE)
  }

  const group = LOOP_GROUPS.has(first) ? first : null
  const subcommand = (group === null ? first : tokens.shift())?.toLowerCase()
  if (subcommand === undefined) {
    throw createBridgeError('control_command_invalid', LOOP_COMMAND_USAGE)
  }

  const options = parseControlOptions(tokens)

  return {
    op: 'control.execute' as const,
    requestId,
    commandName: 'loop' as const,
    subcommandGroup: group,
    subcommand,
    options,
  }
}

function isLoopOccurrenceKey(value: string) {
  if (!value.startsWith('loop:')) return false
  const timestamp = value.slice('loop:'.length)
  const parsed = new Date(timestamp)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === timestamp
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value)
}

function isNotificationKind(
  value: unknown,
): value is 'task-report' | 'task-abort' | 'progress' | 'loop' {
  return (
    value === 'task-report' || value === 'task-abort' || value === 'progress' || value === 'loop'
  )
}

function isBridgeResponse(value: unknown, id: string): value is BridgeResponse {
  return (
    isRecord(value) &&
    value.version === BRIDGE_PROTOCOL_VERSION &&
    value.id === id &&
    typeof value.ok === 'boolean'
  )
}

function readBridgeResult(response: BridgeResponse) {
  if (!response.ok || !isRecord(response.result)) {
    const code =
      isRecord(response.error) && typeof response.error.code === 'string'
        ? response.error.code
        : 'bridge_request_failed'
    // bridge の error 応答は command handler の validation message を運ぶことがある
    // （control_failed の loop_invalid_argument など）。code だけだと原因が追えないため、
    // message があればそのまま表出する（無いときは従来どおり code を message に使う）
    const message =
      isRecord(response.error) && typeof response.error.message === 'string'
        ? response.error.message
        : undefined

    throw createBridgeError(code, message)
  }

  return response.result
}

// bridge の conversation.history を 1 ページ読む。cursor は null で最古ページ、文字列なら
// その item の後。bridge が応答サイズ超過（bridge_response_too_large）を返したら limit を
// 半減して再試行する。includeTools/chunkLargeItems は false 固定で、full message の
// user/assistant text だけを返させる（tool 呼ば chunk 分割による断片化を避ける）。
type BridgeHistoryPage = {
  items: unknown[]
  cursor: string | null
  hasMore: boolean
  cursorReset?: boolean
}

async function readHistory(
  socketPath: string,
  cursor: string | null,
  signal?: AbortSignal,
): Promise<BridgeHistoryPage> {
  let limit = HISTORY_REPLAY_ITEMS
  for (;;) {
    try {
      const history = readBridgeResult(
        await requestBridge(
          socketPath,
          {
            op: 'conversation.history',
            cursor,
            limit,
            includeTools: false,
            chunkLargeItems: false,
          },
          signal,
        ),
      )
      return {
        items: Array.isArray(history.items) ? history.items : [],
        cursor: typeof history.cursor === 'string' ? history.cursor : null,
        hasMore: history.hasMore === true,
        ...(history.cursorReset === true ? { cursorReset: true } : {}),
      }
    } catch (error) {
      if (isBridgeError(error) && error.code === 'bridge_response_too_large' && limit > 1) {
        limit = Math.max(1, Math.floor(limit / 2))
        continue
      }
      throw error
    }
  }
}

// main conversation の履歴を cursor=null から全ページ取得して時系列に集める。
// hasMore=false で終了。cursor が進まない・seen 済み・hasMore が true でない場合は
// history_cursor_invalid として打ち切る（無効な cursor による無限ループ防止）。
// 返る cursor は最終ページまでの transcriptCursor（後段の watch 増分 sync の起点）。
async function replayFullHistory(
  socketPath: string,
  signal?: AbortSignal,
): Promise<{ items: unknown[]; cursor: string | null }> {
  const items: unknown[] = []
  const seenCursors = new Set<string>()
  let cursor: string | null = null
  let transcriptCursor: string | null = null
  for (;;) {
    const page = await readHistory(socketPath, cursor, signal)
    items.push(...page.items)
    if (typeof page.cursor === 'string') transcriptCursor = page.cursor
    if (page.hasMore === false) break
    const nextCursor = typeof page.cursor === 'string' ? page.cursor : null
    if (page.hasMore !== true || nextCursor === null || seenCursors.has(nextCursor)) {
      throw createBridgeError('history_cursor_invalid')
    }
    seenCursors.add(nextCursor)
    cursor = nextCursor
  }
  return { items, cursor: transcriptCursor }
}

// bridge の control 応答に載る構造化 card（追加 payload）。text 契約は不変で、card が
// 有れば timeline の plugin item として流し、巨大な text blob の描画を避ける
type ModelListCard = {
  kind: 'model-list'
  total: number
  shown: number
  overflow: number
  current: { provider: string; id: string } | null
  groups: { provider: string; models: { id: string; current: boolean }[] }[]
}

function isModelListCard(value: unknown): value is ModelListCard {
  if (!isRecord(value) || value.kind !== 'model-list') return false
  if (
    typeof value.total !== 'number' ||
    typeof value.shown !== 'number' ||
    typeof value.overflow !== 'number'
  ) {
    return false
  }

  if (value.current !== null) {
    if (!isRecord(value.current)) return false
    if (typeof value.current.provider !== 'string' || typeof value.current.id !== 'string') {
      return false
    }
  }

  if (!Array.isArray(value.groups)) return false
  for (const group of value.groups) {
    if (!isRecord(group) || typeof group.provider !== 'string' || !Array.isArray(group.models)) {
      return false
    }
    for (const model of group.models) {
      if (!isRecord(model) || typeof model.id !== 'string' || typeof model.current !== 'boolean') {
        return false
      }
    }
  }

  return true
}

async function requestBridge(
  socketPath: string,
  body: BridgeRequestBody,
  signal?: AbortSignal,
  timeoutMs = 5_000,
) {
  if (signal?.aborted) {
    throw createBridgeError('bridge_request_aborted')
  }

  const id = randomUUID()
  const frame = Buffer.from(
    `${JSON.stringify({ version: BRIDGE_PROTOCOL_VERSION, id, ...body })}\n`,
    'utf8',
  )

  if (frame.byteLength > MAX_BRIDGE_REQUEST_BYTES) {
    throw createBridgeError('bridge_request_too_large')
  }

  return await new Promise<BridgeResponse>((resolve, reject) => {
    const socket = createConnection(socketPath)
    let responseFrame = Buffer.alloc(0)
    let settled = false
    const timer = setTimeout(() => {
      fail(createBridgeError('bridge_timeout'))
    }, timeoutMs)

    function cleanup() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    }

    function fail(error: Error) {
      if (settled) {
        return
      }

      settled = true
      cleanup()
      socket.destroy()
      reject(error)
    }

    function abort() {
      fail(createBridgeError('bridge_request_aborted'))
    }

    signal?.addEventListener('abort', abort, { once: true })
    socket.once('connect', () => {
      socket.write(frame)
    })
    socket.on('data', (chunk: Buffer) => {
      responseFrame = Buffer.concat([responseFrame, chunk])

      const newlineIndex = responseFrame.indexOf(0x0a)

      if (newlineIndex < 0) {
        return
      }

      let parsed: unknown

      try {
        parsed = JSON.parse(responseFrame.subarray(0, newlineIndex).toString('utf8'))
      } catch {
        fail(createBridgeError('bridge_response_invalid'))
        return
      }

      if (!isBridgeResponse(parsed, id)) {
        fail(createBridgeError('bridge_response_invalid'))
        return
      }

      if (!parsed.ok) {
        const code =
          isRecord(parsed.error) && typeof parsed.error.code === 'string'
            ? parsed.error.code
            : 'bridge_request_failed'
        // bridge の error 応答は command handler の validation message を運ぶことがある
        // （control_failed の loop_invalid_argument など）。code だけだと原因が追えないため、
        // message があればそのまま BridgeError に載せる（readBridgeResult より先にここが
        // error 応答を処理する）
        const message =
          isRecord(parsed.error) && typeof parsed.error.message === 'string'
            ? parsed.error.message
            : undefined
        fail(createBridgeError(code, message))
        return
      }

      settled = true
      cleanup()
      socket.destroy()
      resolve(parsed)
    })
    socket.once('end', () => {
      fail(createBridgeError('bridge_connection_closed'))
    })
    socket.once('error', () => {
      fail(createBridgeError('bridge_unavailable'))
    })
  })
}

function requestFailed(requestId: string, message: string, code: string) {
  return {
    type: 'request.failed' as const,
    requestId,
    error: { message, code },
  }
}

function promptFailed(sessionId: string, clientMessageId: string, message: string, code: string) {
  return {
    type: 'session.prompt_result' as const,
    sessionId,
    clientMessageId,
    result: { type: 'failed' as const, error: { message, code } },
  }
}

function stableRequestId(sessionId: string, clientMessageId: string) {
  const digest = createHash('sha256').update(`${sessionId}\0${clientMessageId}`).digest('hex')

  return `paseo-${digest}`
}

function contentDigest(content: string) {
  return createHash('sha256').update(content).digest('hex')
}

function readPersistedBinding(
  value: unknown,
  paseoSessionId: string,
): PersistedBinding | undefined {
  if (value === undefined) {
    return undefined
  }

  if (
    !isRecord(value) ||
    Object.keys(value).some((key) => {
      return !['version', 'data'].includes(key)
    }) ||
    (value.version !== 2 && value.version !== 3) ||
    !isRecord(value.data) ||
    Object.keys(value.data).some((key) => {
      return ![
        'sessionId',
        'conversationId',
        'instanceId',
        'pendingTurns',
        'userMessages',
        ...(value.version === 3 ? ['notificationCursor'] : []),
      ].includes(key)
    }) ||
    value.data.sessionId !== 'araya:main' ||
    !isSafeInteger(value.data.conversationId) ||
    typeof value.data.instanceId !== 'string' ||
    !INSTANCE_ID_PATTERN.test(value.data.instanceId) ||
    !Array.isArray(value.data.pendingTurns) ||
    value.data.pendingTurns.length > MAX_RETAINED_TURNS ||
    !Array.isArray(value.data.userMessages) ||
    value.data.userMessages.length > MAX_RETAINED_TURNS
  ) {
    throw createBridgeError('session_persistence_invalid')
  }

  const conversationId = value.data.conversationId
  const notificationCursor = value.version === 2 ? 0 : value.data.notificationCursor
  if (!isSafeInteger(notificationCursor) || notificationCursor < 0) {
    throw createBridgeError('session_persistence_invalid')
  }
  const seenClientMessageIds = new Set<string>()
  const pendingTurns: PersistedTurn[] = []

  for (const candidate of value.data.pendingTurns) {
    if (
      !isRecord(candidate) ||
      Object.keys(candidate).some((key) => {
        return !['clientMessageId', 'requestId', 'contentDigest', 'turnId'].includes(key)
      }) ||
      typeof candidate.clientMessageId !== 'string' ||
      candidate.clientMessageId.length === 0 ||
      candidate.clientMessageId.length > 128 ||
      seenClientMessageIds.has(candidate.clientMessageId) ||
      candidate.requestId !== stableRequestId(paseoSessionId, candidate.clientMessageId) ||
      typeof candidate.contentDigest !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(candidate.contentDigest) ||
      typeof candidate.turnId !== 'string' ||
      !candidate.turnId.startsWith(`araya:${conversationId}:`)
    ) {
      throw createBridgeError('session_persistence_invalid')
    }

    const submissionIdText = candidate.turnId.slice(`araya:${conversationId}:`.length)
    const submissionId = Number(submissionIdText)
    if (
      !/^\d+$/u.test(submissionIdText) ||
      !Number.isSafeInteger(submissionId) ||
      submissionId < 1 ||
      candidate.turnId !== `araya:${conversationId}:${submissionId}`
    ) {
      throw createBridgeError('session_persistence_invalid')
    }

    seenClientMessageIds.add(candidate.clientMessageId)
    pendingTurns.push({
      clientMessageId: candidate.clientMessageId,
      requestId: candidate.requestId,
      contentDigest: candidate.contentDigest,
      turnId: candidate.turnId,
    })
  }

  const seenUserItemIds = new Set<string>()
  const userMessages: PersistedUserMessage[] = []
  for (const candidate of value.data.userMessages) {
    if (
      !isRecord(candidate) ||
      Object.keys(candidate).some((key) => {
        return !['itemId', 'clientMessageId'].includes(key)
      }) ||
      typeof candidate.itemId !== 'string' ||
      !TRANSCRIPT_ITEM_ID_PATTERN.test(candidate.itemId) ||
      seenUserItemIds.has(candidate.itemId) ||
      typeof candidate.clientMessageId !== 'string' ||
      candidate.clientMessageId.length === 0 ||
      candidate.clientMessageId.length > 128
    ) {
      throw createBridgeError('session_persistence_invalid')
    }

    seenUserItemIds.add(candidate.itemId)
    userMessages.push({ itemId: candidate.itemId, clientMessageId: candidate.clientMessageId })
  }

  return {
    sessionId: 'araya:main' as const,
    conversationId,
    instanceId: value.data.instanceId,
    pendingTurns,
    userMessages,
    notificationCursor,
  }
}

function validatedSubmissionReceipt(value: unknown, requestId: string, conversationId: number) {
  const candidate = isRecord(value) && isRecord(value.receipt) ? value.receipt : value
  if (
    !isRecord(candidate) ||
    candidate.requestId !== requestId ||
    !isSafeInteger(candidate.submissionId) ||
    candidate.conversationId !== conversationId
  ) {
    throw createBridgeError('bridge_receipt_invalid')
  }

  return {
    requestId,
    submissionId: candidate.submissionId,
    conversationId,
  }
}

function waitForRetry(milliseconds: number, signal: AbortSignal) {
  if (signal.aborted) {
    return Promise.resolve(false)
  }

  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve(true)
    }, milliseconds)

    function abort() {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      resolve(false)
    }

    signal.addEventListener('abort', abort, { once: true })
  })
}

export function createProvider() {
  return {
    id: 'araya-main',
    label: 'Araya Main',
    description: 'Paseo chat access to the existing Araya main conversation.',
    requiresConfiguration: true,
    async connect(request) {
      if (!request.versions.includes(PROVIDER_PROTOCOL_VERSION)) {
        throw new Error('araya_provider_protocol_unsupported')
      }

      const capabilities = SUPPORTED_CAPABILITIES.filter((capability) => {
        return request.capabilities.includes(capability)
      })
      const sessions = new Map<string, ProviderSession>()
      const openingSessions = new Map<string, AbortController>()
      const listeners = new Set<(event: ProviderEvent) => void>()
      const connectionController = new AbortController()
      let closed = false
      let lastKnownSocketPath: string | undefined

      function emit(event: ProviderEvent) {
        if (closed) {
          return
        }

        for (const listener of listeners) {
          try {
            listener(event)
          } catch {
            // One Paseo event listener must not block delivery to the remaining listeners.
          }
        }
      }

      function activeTurnCount() {
        return [...sessions.values()].reduce((count, session) => {
          return (
            count +
            [...session.turns.values()].filter((turn) => {
              return turn.status === 'submitting' || turn.status === 'accepted'
            }).length
          )
        }, 0)
      }

      function persistenceFor(session: ProviderSession) {
        return {
          version: 3,
          data: {
            sessionId: 'araya:main',
            conversationId: session.conversationId,
            instanceId: session.instanceId,
            pendingTurns: [...session.turns.values()]
              .filter((turn) => {
                return turn.status === 'accepted'
              })
              .map((turn) => {
                return {
                  clientMessageId: turn.clientMessageId,
                  requestId: turn.requestId,
                  contentDigest: turn.contentDigest,
                  turnId: turn.turnId,
                }
              }),
            userMessages: [...session.recentUserMessages].map(([itemId, clientMessageId]) => {
              return {
                itemId,
                clientMessageId,
              }
            }),
            notificationCursor: session.notificationCursor,
          },
        }
      }

      function persistSession(session: ProviderSession) {
        if (session.closed) return
        emit({
          type: 'session.persistence',
          sessionId: session.sessionId,
          persistence: persistenceFor(session),
        })
      }

      function rememberUserMessage(
        session: ProviderSession,
        itemId: string,
        clientMessageId: string,
      ) {
        session.recentUserMessages.delete(itemId)
        session.recentUserMessages.set(itemId, clientMessageId)
        while (session.recentUserMessages.size > MAX_RETAINED_TURNS) {
          const oldestItemId = session.recentUserMessages.keys().next().value
          if (oldestItemId === undefined) {
            break
          }
          session.recentUserMessages.delete(oldestItemId)
        }
      }

      function emitTimelineItem(session: ProviderSession, item: ProviderTimelineItem) {
        // 閉じた session（取得中に close・再 open された旧 session）からは何も出さない
        if (session.closed || session.deliveredItemIds.has(item.id)) {
          return
        }

        session.deliveredItemIds.add(item.id)
        while (session.deliveredItemIds.size > MAX_RETAINED_TURNS * 2) {
          const oldestItemId = session.deliveredItemIds.values().next().value
          if (oldestItemId === undefined) {
            break
          }
          session.deliveredItemIds.delete(oldestItemId)
        }
        emit({ type: 'timeline.item', sessionId: session.sessionId, item })
      }

      function rememberTranscriptItemId(session: ProviderSession, itemId: string) {
        if (!TRANSCRIPT_ITEM_ID_PATTERN.test(itemId)) return
        session.transcriptItemIds.delete(itemId)
        session.transcriptItemIds.add(itemId)
        while (session.transcriptItemIds.size > MAX_RETAINED_TURNS * 2) {
          const oldestItemId = session.transcriptItemIds.values().next().value
          if (oldestItemId === undefined) break
          session.transcriptItemIds.delete(oldestItemId)
        }
      }

      // この session で transcript item として流した ID か。最新の item は transcriptItemIds、history replay
      // で流した item は replayedTranscriptItemIds が覚えている
      function hasTranscriptItem(session: ProviderSession, itemId: string) {
        return (
          session.transcriptItemIds.has(itemId) || session.replayedTranscriptItemIds.has(itemId)
        )
      }

      function emitTranscriptItem(
        session: ProviderSession,
        item: { id: string; role: 'user' | 'assistant'; text: string },
      ) {
        // rememberTranscriptItemId は有効な transcript ID のみを保持する。
        // emit は ID 形式に関係なく全 item を対象とし、history replay の完全性を保つ。
        rememberTranscriptItemId(session, item.id)
        emitTimelineItem(session, {
          type: item.role === 'user' ? 'user_message' : 'assistant_message',
          id: item.id,
          text: item.text,
          ...(item.role === 'user' && session.recentUserMessages.has(item.id)
            ? { clientMessageId: session.recentUserMessages.get(item.id) }
            : {}),
        })
      }

      // history の raw item（{id, role, text}）を timeline item として流す。role は
      // user/assistant のみ adopt する。transcript ID の保持と user の clientMessageId 付与は
      // emitTranscriptItem に、dedup は emitTimelineItem（deliveredItemIds）に任せる。
      // replay で流した ID は、最新 256 件に絞る transcriptItemIds とは別に全件を覚える
      function emitHistoryItems(session: ProviderSession, items: unknown[]) {
        for (const item of items) {
          if (!isRecord(item) || typeof item.id !== 'string' || typeof item.text !== 'string') {
            continue
          }
          if (item.role !== 'user' && item.role !== 'assistant') {
            continue
          }
          emitTranscriptItem(session, { id: item.id, role: item.role, text: item.text })
          if (TRANSCRIPT_ITEM_ID_PATTERN.test(item.id))
            session.replayedTranscriptItemIds.add(item.id)
        }
      }

      function rememberDeliveredNotificationId(session: ProviderSession, id: string) {
        session.deliveredNotificationIds.add(id)
        while (session.deliveredNotificationIds.size > MAX_RETAINED_TURNS * 4) {
          const oldestId = session.deliveredNotificationIds.values().next().value
          if (oldestId === undefined) break
          session.deliveredNotificationIds.delete(oldestId)
        }
      }

      async function submitUntilAccepted(session: ProviderSession, turn: ProviderTurn) {
        const transientErrors = new Set([
          'bridge_timeout',
          'bridge_connection_closed',
          'bridge_unavailable',
          'bridge_response_invalid',
          'request_timeout',
        ])
        let sendSubmit = true
        let failures = 0

        while (!closed && !session.closed && !turn.controller.signal.aborted) {
          if (sendSubmit) {
            try {
              const result = readBridgeResult(
                await requestBridge(
                  session.socketPath,
                  {
                    op: 'conversation.submit',
                    requestId: turn.requestId,
                    content: turn.content ?? '',
                  },
                  turn.controller.signal,
                ),
              )
              if (result.status !== 'accepted') {
                throw createBridgeError('bridge_receipt_invalid')
              }

              return validatedSubmissionReceipt(result, turn.requestId, session.conversationId)
            } catch (error) {
              if (!isBridgeError(error) || !transientErrors.has(error.code)) {
                throw error
              }
              sendSubmit = false
              failures += 1
            }
          }

          try {
            const status = readBridgeResult(
              await requestBridge(
                session.socketPath,
                { op: 'conversation.wait', requestId: turn.requestId, waitMs: BRIDGE_WAIT_MS },
                turn.controller.signal,
                BRIDGE_WAIT_TIMEOUT_MS,
              ),
            )
            failures = 0

            if (status.requestId !== turn.requestId) {
              throw createBridgeError('bridge_status_invalid')
            }
            if (status.status === 'unknown') {
              sendSubmit = true
              continue
            }
            if (status.status === 'queued') {
              sendSubmit = false
              continue
            }
            if (status.status === 'failed') {
              throw createBridgeError(
                typeof status.errorCode === 'string' ? status.errorCode : 'submission_failed',
              )
            }
            if (status.status === 'accepted' || status.status === 'done') {
              return validatedSubmissionReceipt(status, turn.requestId, session.conversationId)
            }

            throw createBridgeError('bridge_status_invalid')
          } catch (error) {
            if (!isBridgeError(error) || !transientErrors.has(error.code)) {
              throw error
            }
            failures += 1
          }

          const shouldRetry = await waitForRetry(
            Math.min(2_000, 250 * 2 ** Math.min(failures, 3)),
            turn.controller.signal,
          )
          if (!shouldRetry) {
            throw createBridgeError('bridge_request_aborted')
          }
        }

        throw createBridgeError('bridge_request_aborted')
      }

      async function syncLoopHistory(session: ProviderSession) {
        if (!capabilities.includes('timeline.plugin') || session.closed) return
        const history = readBridgeResult(
          await requestBridge(
            session.socketPath,
            { op: 'loop.history', cursor: null, limit: 5 },
            session.controller.signal,
          ),
        )
        if (!Array.isArray(history.runs)) throw createBridgeError('loop_history_invalid')

        for (const candidate of history.runs) {
          if (!isRecord(candidate)) throw createBridgeError('loop_history_invalid')
          const {
            occurrenceKey,
            plannedAt,
            decidedAt,
            source,
            decision,
            reason,
            summary,
            goalKeys,
            missedOccurrences,
            dispatched,
          } = candidate
          if (
            typeof occurrenceKey !== 'string' ||
            !isLoopOccurrenceKey(occurrenceKey) ||
            typeof plannedAt !== 'string' ||
            typeof decidedAt !== 'string' ||
            typeof source !== 'string' ||
            typeof decision !== 'string' ||
            typeof reason !== 'string' ||
            typeof summary !== 'string' ||
            !Array.isArray(goalKeys) ||
            goalKeys.length > 20 ||
            !goalKeys.every((key) => {
              return typeof key === 'string' && key.length <= 64
            }) ||
            typeof missedOccurrences !== 'number' ||
            !Number.isSafeInteger(missedOccurrences) ||
            missedOccurrences < 0 ||
            typeof dispatched !== 'boolean' ||
            Buffer.byteLength(reason, 'utf8') > 300 ||
            Buffer.byteLength(summary, 'utf8') > 700
          ) {
            throw createBridgeError('loop_history_invalid')
          }
          if (session.deliveredLoopRunKeys.has(occurrenceKey)) continue

          const run = {
            occurrenceKey,
            plannedAt,
            decidedAt,
            source,
            decision,
            reason,
            summary,
            goalKeys,
            missedOccurrences,
            dispatched,
          }
          emitTimelineItem(session, {
            type: 'plugin',
            id: occurrenceKey,
            pluginId: 'araya-main',
            kind: 'loop-run',
            version: 1,
            data: run,
          })
          session.deliveredLoopRunKeys.add(occurrenceKey)
          while (session.deliveredLoopRunKeys.size > MAX_RETAINED_TURNS) {
            const oldestRunKey = session.deliveredLoopRunKeys.values().next().value
            if (oldestRunKey === undefined) break
            session.deliveredLoopRunKeys.delete(oldestRunKey)
          }
        }
      }

      async function loopHistoryLoop(session: ProviderSession) {
        let failures = 0
        while (!closed && !session.closed && !session.controller.signal.aborted) {
          try {
            await syncLoopHistory(session)
            failures = 0
          } catch {
            if (closed || session.closed || session.controller.signal.aborted) return
            failures += 1
          }
          const delayMs =
            failures === 0
              ? LOOP_HISTORY_POLL_MS
              : Math.min(LOOP_HISTORY_MAX_BACKOFF_MS, 1_000 * 2 ** Math.min(failures - 1, 5))
          if (!(await waitForRetry(delayMs, session.controller.signal))) return
        }
      }

      async function syncNotificationHistory(session: ProviderSession) {
        if (!capabilities.includes('timeline.plugin') || session.closed) return
        const history = readBridgeResult(
          await requestBridge(
            session.socketPath,
            {
              op: 'notifications.history',
              cursor: session.notificationCursor,
              limit: 100,
            },
            session.controller.signal,
          ),
        )
        // cursor は接続先の conversation と instance に属する。自動再接続で別の Araya main へ繋がった
        // 場合に、その通知を旧 session へ取り込まない
        if (
          history.conversationId !== session.conversationId ||
          history.instanceId !== session.instanceId
        ) {
          throw createBridgeError('notification_history_identity_mismatch')
        }
        if (
          !Array.isArray(history.events) ||
          history.events.length > 100 ||
          !isSafeInteger(history.nextCursor) ||
          history.nextCursor < session.notificationCursor ||
          !isSafeInteger(history.oldestCursor) ||
          !isSafeInteger(history.droppedThrough) ||
          typeof history.reset !== 'boolean'
        ) {
          throw createBridgeError('notification_history_invalid')
        }

        const sourceItemIds = new Set<string>()
        for (const candidate of history.events) {
          if (!isRecord(candidate)) throw createBridgeError('notification_history_invalid')
          if (candidate.sourceItemIds === undefined) continue
          if (
            !Array.isArray(candidate.sourceItemIds) ||
            candidate.sourceItemIds.length < 1 ||
            candidate.sourceItemIds.length > MAX_NOTIFICATION_SOURCE_ITEM_IDS ||
            !candidate.sourceItemIds.every((itemId) => {
              return typeof itemId === 'string' && TRANSCRIPT_ITEM_ID_PATTERN.test(itemId)
            }) ||
            new Set(candidate.sourceItemIds).size !== candidate.sourceItemIds.length
          ) {
            throw createBridgeError('notification_history_invalid')
          }
          for (const itemId of candidate.sourceItemIds) sourceItemIds.add(itemId)
        }

        const missingSourceItemIds = new Set(
          [...sourceItemIds].filter((itemId) => {
            return !hasTranscriptItem(session, itemId)
          }),
        )
        // source transcript の投影候補。lookup で収集し、sequence scan で参照元 card の位置に
        // 実 emit する。scan 前に即投影すると全 notification card より先に映り順序が壊れる
        const pendingProjectionItems = new Map<
          string,
          { id: string; role: 'user' | 'assistant'; text: string }
        >()
        if (missingSourceItemIds.size > 0) {
          try {
            const transcript = readBridgeResult(
              await requestBridge(
                session.socketPath,
                { op: 'conversation.history', cursor: 'latest', limit: HISTORY_REPLAY_ITEMS },
                session.controller.signal,
              ),
            )
            if (
              !Array.isArray(transcript.items) ||
              transcript.items.length > HISTORY_REPLAY_ITEMS
            ) {
              throw createBridgeError('conversation_history_invalid')
            }
            for (const item of transcript.items) {
              if (
                !isRecord(item) ||
                typeof item.id !== 'string' ||
                !missingSourceItemIds.has(item.id)
              ) {
                continue
              }
              if (
                (item.role !== 'user' && item.role !== 'assistant') ||
                typeof item.text !== 'string' ||
                !TRANSCRIPT_ITEM_ID_PATTERN.test(item.id)
              ) {
                throw createBridgeError('conversation_history_invalid')
              }
              pendingProjectionItems.set(item.id, { id: item.id, role: item.role, text: item.text })
            }
          } catch {
            // 補助 transcript fetch の失敗は notification replay 全体を止めない。dedup は
            // card 表示へ劣化させ、gap 防止（sequence scan）は影響を受けない
            pendingProjectionItems.clear()
          }
        }
        // 補助取得の間に session が閉じられた・同じ sessionId で開き直された場合は、旧 session から
        // 通知も cursor の persistence も出さない
        if (
          closed ||
          session.closed ||
          session.controller.signal.aborted ||
          sessions.get(session.sessionId) !== session
        ) {
          return
        }

        const nextCursor = history.nextCursor
        const droppedThrough = history.droppedThrough
        let previousSequence = 0
        let sequenceCursor = session.notificationCursor
        function emitGap(fromSequence: number, throughSequence: number) {
          if (fromSequence > throughSequence) return
          emitTimelineItem(session, {
            type: 'plugin',
            id: `notification-gap:${fromSequence}:${throughSequence}`,
            pluginId: 'araya-main',
            kind: 'notification-gap',
            version: 1,
            data: {
              fromSequence,
              throughSequence,
              reason: 'notification_history_retention',
            },
          })
        }
        for (const candidate of history.events) {
          if (!isRecord(candidate)) {
            throw createBridgeError('notification_history_invalid')
          }
          const sequence = candidate.sequence
          const id = candidate.id
          const kind = candidate.kind
          const createdAtMs = candidate.createdAtMs
          const title = candidate.title
          const body = candidate.body
          if (
            !isSafeInteger(sequence) ||
            sequence <= previousSequence ||
            sequence > nextCursor ||
            typeof id !== 'string' ||
            !/^[A-Za-z0-9._:-]{1,128}$/u.test(id) ||
            !isNotificationKind(kind) ||
            !isSafeInteger(createdAtMs) ||
            createdAtMs < 0 ||
            (title !== null && typeof title !== 'string') ||
            (typeof title === 'string' && Buffer.byteLength(title, 'utf8') > 1024) ||
            typeof body !== 'string' ||
            Buffer.byteLength(body, 'utf8') > 64 * 1024
          ) {
            throw createBridgeError('notification_history_invalid')
          }
          previousSequence = sequence
          if (sequence <= session.notificationCursor) continue
          const missingThrough = Math.min(sequence - 1, droppedThrough)
          emitGap(sequenceCursor + 1, missingThrough)
          sequenceCursor = sequence
          if (session.deliveredNotificationIds.has(id)) continue
          // この card が参照する source transcript item を、card の位置で sequence scan 中に
          // emit する。scan 前に即投影すると全 notification card より先に映り順序が壊れる
          if (Array.isArray(candidate.sourceItemIds)) {
            for (const sourceItemId of candidate.sourceItemIds) {
              if (typeof sourceItemId !== 'string') continue
              const pending = pendingProjectionItems.get(sourceItemId)
              if (pending === undefined || hasTranscriptItem(session, sourceItemId)) continue
              // transcript の本文は取得時の redaction で変わり得る。通知の body は全 transport が共通に
              // 受け取る redaction 済みの内容なので、投影する item の本文にはそれを使う。1 つの通知が複数の
              // item を指す場合は本文を割り当てられないので投影せず、通知の card を表示する
              if (candidate.sourceItemIds.length !== 1) continue
              emitTranscriptItem(session, { ...pending, text: body })
              pendingProjectionItems.delete(sourceItemId)
            }
          }
          if (
            Array.isArray(candidate.sourceItemIds) &&
            candidate.sourceItemIds.some((itemId: unknown) => {
              return typeof itemId === 'string' && hasTranscriptItem(session, itemId)
            })
          ) {
            rememberDeliveredNotificationId(session, id)
            continue
          }

          emitTimelineItem(session, {
            type: 'plugin',
            id: `notification:${id}`,
            pluginId: 'araya-main',
            kind: 'notification',
            version: 1,
            data: {
              notificationId: id,
              sequence,
              kind,
              createdAtMs,
              title,
              body,
            },
          })
          rememberDeliveredNotificationId(session, id)
        }

        if (history.events.length < 100) {
          emitGap(sequenceCursor + 1, Math.min(nextCursor, droppedThrough))
        }

        const cursorChanged = nextCursor !== session.notificationCursor
        session.notificationCursor = nextCursor
        if (cursorChanged) persistSession(session)
      }

      async function notificationHistoryLoop(session: ProviderSession) {
        let failures = 0
        while (!closed && !session.closed && !session.controller.signal.aborted) {
          try {
            await syncNotificationHistory(session)
            failures = 0
          } catch {
            if (closed || session.closed || session.controller.signal.aborted) return
            failures += 1
          }
          const delayMs =
            failures === 0
              ? NOTIFICATION_HISTORY_POLL_MS
              : Math.min(LOOP_HISTORY_MAX_BACKOFF_MS, 1_000 * 2 ** Math.min(failures - 1, 5))
          if (!(await waitForRetry(delayMs, session.controller.signal))) return
        }
      }

      function closeSession(session: ProviderSession) {
        if (session.closed) {
          return
        }

        session.closed = true
        session.controller.abort()

        for (const turn of session.turns.values()) {
          turn.controller.abort()
          turn.content = undefined
        }

        sessions.delete(session.sessionId)
      }

      // Paseo の session import 一覧。稼働中の Araya main conversation 1 件だけを
      // session.open と同じ conversation.attach identity のみで列挙し、transcript 本文・
      // socket path・新しい submit は返さない。
      function listBridgeSocketPath() {
        return (
          readBridgeSocketPath(
            lastKnownSocketPath === undefined ? undefined : { socketPath: lastKnownSocketPath },
          ) ??
          readBridgeSocketPath(undefined, request.launch?.env) ??
          defaultBridgeSocketPath()
        )
      }

      async function listSessions(input: Extract<ProviderInput, { type: 'sessions' }>) {
        const socketPath = listBridgeSocketPath()

        if (socketPath === undefined) {
          emit(
            requestFailed(
              input.requestId,
              'Araya main conversation is unavailable. Set the Araya Bridge socketPath or enable the Bridge in Araya.',
              'araya_bridge_unavailable',
            ),
          )
          return
        }

        try {
          const attached = readBridgeResult(
            await requestBridge(
              socketPath,
              { op: 'conversation.attach' },
              connectionController.signal,
            ),
          )
          const conversationId = attached.conversationId

          if (
            attached.sessionId !== 'araya:main' ||
            !isSafeInteger(conversationId) ||
            typeof attached.instanceId !== 'string' ||
            !INSTANCE_ID_PATTERN.test(attached.instanceId)
          ) {
            throw createBridgeError('bridge_session_invalid')
          }

          const title = MODEL_LABEL
          const description = `Existing Araya main conversation (Pi Durable conversation ${conversationId})`
          const query =
            typeof input.query === 'string' ? input.query.trim().toLocaleLowerCase() : ''
          const limit =
            typeof input.limit === 'number' && Number.isInteger(input.limit)
              ? Math.max(0, Math.min(input.limit, 1))
              : 1

          if (
            limit === 0 ||
            (query !== '' &&
              !`${title} ${description} ${conversationId}`.toLocaleLowerCase().includes(query))
          ) {
            emit({ type: 'sessions', requestId: input.requestId, sessions: [] })
            return
          }

          emit({
            type: 'sessions',
            requestId: input.requestId,
            sessions: [
              {
                persistence: {
                  version: 2,
                  data: {
                    sessionId: 'araya:main',
                    conversationId,
                    instanceId: attached.instanceId,
                    pendingTurns: [],
                    userMessages: [],
                  },
                },
                cwd:
                  typeof input.cwd === 'string' && path.isAbsolute(input.cwd)
                    ? input.cwd
                    : process.cwd(),
                title,
                description,
              },
            ],
          })
        } catch (error) {
          if (closed || connectionController.signal.aborted) {
            return
          }

          const invalidIdentity = isBridgeError(error) && error.code === 'bridge_session_invalid'
          emit(
            requestFailed(
              input.requestId,
              invalidIdentity
                ? 'The Araya Bridge did not report a usable main conversation.'
                : 'Araya main conversation is unavailable. Check the local Bridge socket and enable the Bridge in Araya.',
              'araya_bridge_unavailable',
            ),
          )
        }
      }

      async function openSession(input: Extract<ProviderInput, { type: 'session.open' }>) {
        openingSessions.get(input.sessionId)?.abort()
        const controller = new AbortController()
        function abortForConnectionClose() {
          controller.abort()
        }
        openingSessions.set(input.sessionId, controller)
        connectionController.signal.addEventListener('abort', abortForConnectionClose, {
          once: true,
        })
        let socketPath: string

        try {
          const persistedBinding = readPersistedBinding(input.persistence, input.sessionId)
          const configuredSocketPath = readBridgeSocketPath(input.config.providerOptions)
          if (configuredSocketPath === undefined) {
            throw createBridgeError('bridge_socket_not_configured')
          }
          socketPath = configuredSocketPath
          lastKnownSocketPath = socketPath
          const attached = readBridgeResult(
            await requestBridge(socketPath, { op: 'conversation.attach' }, controller.signal),
          )
          const conversationId = attached.conversationId

          if (
            attached.sessionId !== 'araya:main' ||
            !isSafeInteger(conversationId) ||
            typeof attached.instanceId !== 'string' ||
            !INSTANCE_ID_PATTERN.test(attached.instanceId)
          ) {
            throw createBridgeError('bridge_session_invalid')
          }

          if (
            persistedBinding !== undefined &&
            (persistedBinding.sessionId !== attached.sessionId ||
              persistedBinding.conversationId !== attached.conversationId ||
              persistedBinding.instanceId !== attached.instanceId)
          ) {
            throw createBridgeError('session_persistence_mismatch')
          }

          const replay =
            input.history === 'replay'
              ? await replayFullHistory(socketPath, controller.signal)
              : null
          if (closed || controller.signal.aborted) {
            return
          }

          const providerSession: ProviderSession = {
            sessionId: input.sessionId,
            socketPath,
            conversationId,
            instanceId: attached.instanceId,
            cwd: input.config.cwd,
            cursor: replay !== null ? replay.cursor : null,
            closed: false,
            controller: new AbortController(),
            turns: new Map(
              (persistedBinding?.pendingTurns ?? []).map((turn) => {
                return [
                  turn.clientMessageId,
                  {
                    ...turn,
                    content: undefined,
                    status: 'accepted' as const,
                    controller: new AbortController(),
                  },
                ]
              }),
            ),
            deliveredItemIds: new Set(),
            deliveredLoopRunKeys: new Set(),
            notificationCursor: persistedBinding?.notificationCursor ?? 0,
            deliveredNotificationIds: new Set(),
            transcriptItemIds: new Set(),
            replayedTranscriptItemIds: new Set(),
            recentUserMessages: new Map(
              (persistedBinding?.userMessages ?? []).map(({ itemId, clientMessageId }) => {
                return [itemId, clientMessageId]
              }),
            ),
          }

          const previous = sessions.get(input.sessionId)

          if (previous !== undefined) {
            closeSession(previous)
          }

          sessions.set(input.sessionId, providerSession)
          emit({
            type: 'session.opened',
            requestId: input.requestId,
            sessionId: input.sessionId,
            capabilities,
            restoration: 'core',
            persistence: persistenceFor(providerSession),
            title: input.config.title ?? 'Araya Main',
            cwd: input.config.cwd,
          })
          emit({
            type: 'session.config',
            sessionId: input.sessionId,
            config: {
              model: MODEL_ID,
              models: MODELS,
              modes: [],
              thinkingOptions: [],
              controls: [],
              providerOptions: { socketPath },
            },
          })

          if (replay !== null) {
            emitHistoryItems(providerSession, replay.items)
          }

          emit({
            type: 'session.ready',
            requestId: input.requestId,
            sessionId: input.sessionId,
          })
          if (capabilities.includes('prompt.command')) {
            emit({
              type: 'session.commands',
              sessionId: input.sessionId,
              commands: PASEO_COMMANDS.map((command) => {
                return { ...command, kind: 'command' }
              }),
            })
          }
          void loopHistoryLoop(providerSession)
          void notificationHistoryLoop(providerSession)
          for (const turn of providerSession.turns.values()) {
            emit({
              type: 'session.turn',
              sessionId: providerSession.sessionId,
              turnId: turn.turnId,
              state: 'started',
            })
            void trackTurn(providerSession, turn)
          }
        } catch (error) {
          if (!closed && !controller.signal.aborted) {
            const persistenceCode =
              isBridgeError(error) &&
              (error.code === 'session_persistence_invalid' ||
                error.code === 'session_persistence_mismatch')
                ? error.code
                : undefined
            emit(
              requestFailed(
                input.requestId,
                persistenceCode === 'session_persistence_mismatch'
                  ? 'The saved Paseo session belongs to a different Araya conversation. Open a new session to attach to this Araya instance.'
                  : persistenceCode === 'session_persistence_invalid'
                    ? 'The saved Paseo session uses an unsupported Araya identity. Open a new session to attach safely.'
                    : 'Araya main conversation is unavailable. Check the local Bridge socket and enable the Bridge in Araya.',
                persistenceCode ?? 'araya_bridge_unavailable',
              ),
            )
          }
        } finally {
          connectionController.signal.removeEventListener('abort', abortForConnectionClose)

          if (openingSessions.get(input.sessionId) === controller) {
            openingSessions.delete(input.sessionId)
          }
        }
      }

      async function submitControlCommand(
        session: ProviderSession,
        prompt: Extract<ProviderInput, { type: 'session.prompt' }>['prompt'],
      ) {
        if (prompt.delivery !== 'auto' || prompt.outputSchema !== undefined) {
          emit(
            promptFailed(
              session.sessionId,
              prompt.clientMessageId,
              'Paseo control commands only support direct, unstructured execution.',
              'araya_control_prompt_unsupported',
            ),
          )
          return
        }

        const visibleCommand = `/${prompt.input.type === 'command' ? prompt.input.name : ''}${
          prompt.input.type === 'command' && prompt.input.arguments !== ''
            ? ` ${prompt.input.arguments}`
            : ''
        }`

        // parser reject は使い方の案内でありシステムエラーではない。host は prompt_result
        // failed に [System Error] を付与するため、案内は completed + assistant_message の
        // 通常メッセージとして描画し、bridge の実行失敗だけを failed に残す
        let control
        try {
          control = parseControlCommand(
            prompt.input.type === 'command' ? prompt.input.name : '',
            prompt.input.type === 'command' ? prompt.input.arguments : '',
            prompt.clientMessageId,
          )
        } catch (error) {
          const guidance = isBridgeError(error) ? error.message : 'control_failed'
          emitTimelineItem(session, {
            type: 'user_message',
            id: `paseo:control:${prompt.clientMessageId}:user`,
            text: visibleCommand,
            clientMessageId: prompt.clientMessageId,
          })
          emitTimelineItem(session, {
            type: 'assistant_message',
            id: `paseo:control:${prompt.clientMessageId}:guidance`,
            text: guidance,
          })
          emit({
            type: 'session.prompt_result',
            sessionId: session.sessionId,
            clientMessageId: prompt.clientMessageId,
            result: { type: 'completed' },
          })
          return
        }

        try {
          const result = readBridgeResult(
            await requestBridge(session.socketPath, control, session.controller.signal),
          )
          if (typeof result.text !== 'string') throw createBridgeError('control_response_invalid')
          emitTimelineItem(session, {
            type: 'user_message',
            id: `paseo:control:${prompt.clientMessageId}:user`,
            text: visibleCommand,
            clientMessageId: prompt.clientMessageId,
          })
          // 構造化 card が載っていれば plugin item として流し、text blob の描画を避ける。
          // card が無い・schema 違反のときは従来どおり assistant_message の text に fallback する
          const card = isModelListCard(result.card) ? result.card : null
          if (card !== null) {
            emitTimelineItem(session, {
              type: 'plugin',
              id: `paseo:control:${prompt.clientMessageId}:model-list`,
              pluginId: MODEL_ID,
              kind: 'model-list',
              version: 1,
              data: card,
            })
          } else {
            emitTimelineItem(session, {
              type: 'assistant_message',
              id: `paseo:control:${prompt.clientMessageId}:result`,
              text: result.text === '' ? 'コマンドの出力はありません。' : result.text,
            })
          }
          emit({
            type: 'session.prompt_result',
            sessionId: session.sessionId,
            clientMessageId: prompt.clientMessageId,
            result: { type: 'completed' },
          })
        } catch (error) {
          const code = isBridgeError(error) ? error.code : 'control_failed'
          const message = isBridgeError(error) ? error.message : 'control_failed'
          emit(promptFailed(session.sessionId, prompt.clientMessageId, message, code))
        }
      }

      async function submitPrompt(
        session: ProviderSession,
        input: Extract<ProviderInput, { type: 'session.prompt' }>,
      ) {
        const { prompt } = input

        if (prompt.input.type === 'command') {
          await submitControlCommand(session, prompt)
          return
        }

        if (
          prompt.delivery !== 'auto' ||
          prompt.input.type !== 'message' ||
          prompt.outputSchema !== undefined
        ) {
          emit(
            promptFailed(
              session.sessionId,
              prompt.clientMessageId,
              'Araya Main accepts plain text messages only; steering, commands, and structured output are not supported.',
              'araya_prompt_unsupported',
            ),
          )
          return
        }

        if (
          !prompt.input.content.every((part) => {
            return part.type === 'text'
          })
        ) {
          emit(
            promptFailed(
              session.sessionId,
              prompt.clientMessageId,
              'Araya Main accepts plain text messages only; attachments and images are not supported.',
              'araya_prompt_unsupported',
            ),
          )
          return
        }

        const content = prompt.input.content
          .map((part) => {
            return part.text
          })
          .join('\n')
          .trim()

        if (content === '' || Buffer.byteLength(content, 'utf8') > MAX_CONTENT_BYTES) {
          emit(
            promptFailed(
              session.sessionId,
              prompt.clientMessageId,
              'The message is empty or exceeds the Araya Bridge size limit.',
              'araya_prompt_invalid',
            ),
          )
          return
        }

        const digest = contentDigest(content)
        const existing = session.turns.get(prompt.clientMessageId)

        if (existing !== undefined) {
          if (existing.contentDigest !== digest) {
            emit(
              promptFailed(
                session.sessionId,
                prompt.clientMessageId,
                'This Paseo message ID was already used for different content.',
                'araya_request_id_conflict',
              ),
            )
          }

          return
        }

        if (activeTurnCount() >= MAX_ACTIVE_TURNS) {
          emit(
            promptFailed(
              session.sessionId,
              prompt.clientMessageId,
              'Araya Main has too many active Paseo turns. Try again after one finishes.',
              'araya_bridge_busy',
            ),
          )
          return
        }

        const requestId = stableRequestId(session.sessionId, prompt.clientMessageId)
        if (session.turns.size >= MAX_RETAINED_TURNS) {
          const oldestFinished = [...session.turns].find(([, existingTurn]) => {
            return existingTurn.status === 'done' || existingTurn.status === 'failed'
          })
          if (oldestFinished !== undefined) {
            session.turns.delete(oldestFinished[0])
          }
        }
        if (session.turns.size >= MAX_RETAINED_TURNS) {
          emit(
            promptFailed(
              session.sessionId,
              prompt.clientMessageId,
              'Araya Main has too many retained Paseo turns. Close and reopen the session before retrying.',
              'araya_bridge_busy',
            ),
          )
          return
        }

        const turn: ProviderTurn = {
          clientMessageId: prompt.clientMessageId,
          requestId,
          contentDigest: digest,
          content,
          turnId: `araya:pending:${requestId}`,
          status: 'submitting',
          controller: new AbortController(),
        }
        session.turns.set(prompt.clientMessageId, turn)

        try {
          const submitted = await submitUntilAccepted(session, turn)
          if (closed || session.closed) {
            return
          }

          const turnId = `araya:${submitted.conversationId}:${submitted.submissionId}`
          turn.turnId = turnId
          turn.status = 'accepted'
          persistSession(session)
          emit({
            type: 'session.prompt_result',
            sessionId: session.sessionId,
            clientMessageId: prompt.clientMessageId,
            result: { type: 'turn', turnId },
          })
          emit({ type: 'session.turn', sessionId: session.sessionId, turnId, state: 'started' })
          void trackTurn(session, turn)
        } catch (error) {
          if (closed || session.closed) {
            return
          }

          turn.status = 'failed'
          turn.content = undefined
          const code = isBridgeError(error) ? error.code : 'bridge_request_failed'
          emit(
            promptFailed(
              session.sessionId,
              prompt.clientMessageId,
              'Araya did not accept the message. Check the Bridge connection and try again.',
              code,
            ),
          )
        }
      }

      async function resubmit(session: ProviderSession, turn: ProviderTurn) {
        if (turn.content === undefined) {
          throw createBridgeError('bridge_submission_unknown')
        }

        const result = readBridgeResult(
          await requestBridge(
            session.socketPath,
            {
              op: 'conversation.submit',
              requestId: turn.requestId,
              content: turn.content,
            },
            turn.controller.signal,
          ),
        )

        if (
          result.status !== 'accepted' ||
          result.requestId !== turn.requestId ||
          result.submissionId !== Number(turn.turnId.split(':').at(-1)) ||
          result.conversationId !== session.conversationId
        ) {
          throw createBridgeError('bridge_receipt_changed')
        }
      }

      async function trackTurn(session: ProviderSession, turn: ProviderTurn) {
        let bridgeFailures = 0
        let noticeSent = false

        while (!closed && !session.closed && !turn.controller.signal.aborted) {
          try {
            const result = readBridgeResult(
              await requestBridge(
                session.socketPath,
                { op: 'conversation.wait', requestId: turn.requestId, waitMs: BRIDGE_WAIT_MS },
                turn.controller.signal,
                BRIDGE_WAIT_TIMEOUT_MS,
              ),
            )
            bridgeFailures = 0

            if (result.requestId !== turn.requestId) {
              throw createBridgeError('bridge_status_invalid')
            }

            if (result.status === 'unknown') {
              await resubmit(session, turn)
              continue
            }

            if (result.status === 'failed') {
              turn.status = 'failed'
              turn.content = undefined
              persistSession(session)
              emit({
                type: 'session.turn',
                sessionId: session.sessionId,
                turnId: turn.turnId,
                state: 'failed',
                error: {
                  code:
                    typeof result.errorCode === 'string' ? result.errorCode : 'araya_turn_failed',
                  message:
                    'Araya accepted the message but could not complete the turn. The Araya process was not interrupted.',
                },
              })
              return
            }

            if (result.status !== 'done') {
              continue
            }

            const text = result.assistantText
            const userItemId = result.userItemId
            const userText = result.userText
            const resultItemId = result.resultItemId
            if (
              typeof userItemId !== 'string' ||
              !TRANSCRIPT_ITEM_ID_PATTERN.test(userItemId) ||
              typeof userText !== 'string' ||
              typeof resultItemId !== 'string' ||
              !TRANSCRIPT_ITEM_ID_PATTERN.test(resultItemId) ||
              typeof text !== 'string'
            ) {
              throw createBridgeError('bridge_transcript_projection_invalid')
            }

            validatedSubmissionReceipt(result, turn.requestId, session.conversationId)
            turn.status = 'done'
            turn.content = undefined
            rememberUserMessage(session, userItemId, turn.clientMessageId)
            persistSession(session)
            emitTranscriptItem(session, {
              id: userItemId,
              role: 'user',
              text: userText,
            })
            emitTranscriptItem(session, {
              id: resultItemId,
              role: 'assistant',
              text,
            })
            emit({
              type: 'session.turn',
              sessionId: session.sessionId,
              turnId: turn.turnId,
              state: 'completed',
            })
            return
          } catch {
            if (turn.controller.signal.aborted || session.closed || closed) {
              return
            }

            bridgeFailures += 1

            if (bridgeFailures >= MAX_BRIDGE_FAILURES) {
              bridgeFailures = 0
              if (!noticeSent) {
                noticeSent = true
                emit({
                  type: 'session.notice',
                  sessionId: session.sessionId,
                  notice: {
                    id: `araya-bridge-recovery-${turn.requestId}`,
                    severity: 'warning',
                    title: 'Waiting for Araya Bridge',
                    description:
                      'Araya may still be processing this accepted turn. Paseo is retrying the durable status check; do not submit it again.',
                  },
                })
              }
            }

            const shouldRetry = await waitForRetry(
              Math.min(2_000, 250 * 2 ** bridgeFailures),
              turn.controller.signal,
            )

            if (!shouldRetry) {
              return
            }
          }
        }
      }

      async function close() {
        if (closed) {
          return
        }

        closed = true
        connectionController.abort()

        for (const controller of openingSessions.values()) {
          controller.abort()
        }

        for (const session of sessions.values()) {
          closeSession(session)
        }

        listeners.clear()
      }

      return {
        version: PROVIDER_PROTOCOL_VERSION,
        capabilities,
        async send(input: ProviderInput) {
          if (closed) {
            return
          }

          if (input.type === 'catalog') {
            emit({
              type: 'catalog',
              requestId: input.requestId,
              catalog: { models: MODELS, modes: [], thinkingOptions: [], defaultModel: MODEL_ID },
            })
            return
          }

          if (input.type === 'session.open') {
            await openSession(input)
            return
          }

          if (input.type === 'session.prompt') {
            const session = sessions.get(input.sessionId)

            if (session === undefined || session.closed) {
              emit(
                promptFailed(
                  input.sessionId,
                  input.prompt.clientMessageId,
                  'The Araya Main Paseo session is not open.',
                  'araya_session_not_open',
                ),
              )
              return
            }

            void submitPrompt(session, input)
            return
          }

          if (input.type === 'session.close') {
            openingSessions.get(input.sessionId)?.abort()
            const session = sessions.get(input.sessionId)

            if (session !== undefined) {
              closeSession(session)
            }

            emit({ type: 'session.closed', sessionId: input.sessionId })
            return
          }

          if (input.type === 'session.can_stop_runtime') {
            emit({
              type: 'session.can_stop_runtime',
              requestId: input.requestId,
              sessionId: input.sessionId,
              canStop: activeTurnCount() === 0,
            })
            return
          }

          if (input.type === 'session.interrupt') {
            emit(
              requestFailed(
                input.requestId,
                'Araya Main is shared with Discord and cannot be interrupted from Paseo.',
                'araya_shared_session_not_interruptible',
              ),
            )
            return
          }

          if (input.type === 'session.configure') {
            emit(
              requestFailed(
                input.requestId,
                'Araya Main settings are managed by Araya and cannot be changed from Paseo.',
                'araya_session_configuration_read_only',
              ),
            )
            return
          }

          if (input.type === 'sessions') {
            await listSessions(input)
            return
          }

          if (input.type === 'session.archive' || input.type === 'session.unarchive') {
            emit(
              requestFailed(
                input.requestId,
                'Araya Main does not support archiving.',
                'araya_archive_unsupported',
              ),
            )
            return
          }

          if (input.type === 'request.cancel') {
            return
          }

          if (input.type === 'session.permission') {
            return
          }
        },
        onEvent(listener: (event: ProviderEvent) => void) {
          listeners.add(listener)

          return () => {
            listeners.delete(listener)
          }
        },
        close,
      } satisfies ProviderConnection
    },
  } satisfies ProviderRegistration
}
