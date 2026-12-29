import { createHash, randomUUID, type Hash } from 'node:crypto'
import { createConnection } from 'node:net'
import { Readable, Writable } from 'node:stream'

import {
  agent,
  ndJsonStream,
  RequestError,
  type SessionConfigOption,
} from '@agentclientprotocol/sdk'

import { formatModel } from '../config/model.ts'

const MAX_REQUEST_FRAME_BYTES = 16 * 1024
const MAX_RESPONSE_FRAME_BYTES = 2 * 1024 * 1024
const MAX_HISTORY_PAGE_ITEMS = 10
const MAX_PROMPT_BYTES = 6 * 1024
const MAX_CONTROL_ARGUMENT_BYTES = 6 * 1024
const BRIDGE_PROTOCOL_VERSION = 1
const MODEL_CONFIG_ID = 'model'
// session/load の直後に model を知らせる回数。Paseo 0.22.4 の実測では、消えるのは先頭の 2 件まで
const MODEL_NOTICES_AFTER_LOAD = 5
export const ARAYA_SESSION_ID = 'araya:main'

type BridgeResponse = {
  version: number
  id: string | null
  ok: boolean
  result?: Record<string, unknown>
  error?: { code?: unknown }
}

type BridgeRequest = Record<string, unknown> & { op: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isBridgeResponse(value: unknown): value is BridgeResponse {
  return (
    isRecord(value) &&
    typeof value.version === 'number' &&
    (typeof value.id === 'string' || value.id === null) &&
    typeof value.ok === 'boolean' &&
    (value.result === undefined || isRecord(value.result)) &&
    (value.error === undefined || isRecord(value.error))
  )
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

type AcpBridgeError = Error & { code: string; kind: 'AcpBridgeError' }

function createAcpBridgeError(code: string) {
  const error: AcpBridgeError = Object.assign(new Error(code), {
    code,
    kind: 'AcpBridgeError' as const,
  })
  error.name = 'AcpBridgeError'
  return error
}

function isAcpBridgeError(error: unknown): error is AcpBridgeError {
  return error instanceof Error && 'kind' in error && error.kind === 'AcpBridgeError'
}

async function requestBridge(
  socketPath: string,
  body: BridgeRequest,
  timeoutMs = 15_000,
  signal?: AbortSignal,
) {
  const id = randomUUID()
  const frame = Buffer.from(
    `${JSON.stringify({ version: BRIDGE_PROTOCOL_VERSION, id, ...body })}\n`,
  )
  if (frame.byteLength > MAX_REQUEST_FRAME_BYTES)
    throw createAcpBridgeError('bridge_request_too_large')

  return await new Promise<BridgeResponse>((resolve, reject) => {
    const socket = createConnection(socketPath)
    let response = Buffer.alloc(0)
    let settled = false
    const timer = setTimeout(() => {
      return fail(createAcpBridgeError('bridge_timeout'))
    }, timeoutMs)
    function onAbort() {
      return fail(createAcpBridgeError('bridge_request_cancelled'))
    }

    function cleanup() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      socket.destroy()
    }
    function fail(error: Error) {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }

    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    socket.once('connect', () => {
      return socket.write(frame)
    })
    socket.on('data', (chunk: Buffer) => {
      response = Buffer.concat([response, chunk])
      if (response.byteLength > MAX_RESPONSE_FRAME_BYTES) {
        fail(createAcpBridgeError('bridge_response_too_large'))
        return
      }
      const newline = response.indexOf(0x0a)
      if (newline < 0) return
      let parsed: unknown
      try {
        parsed = JSON.parse(response.subarray(0, newline).toString('utf8'))
      } catch {
        fail(createAcpBridgeError('bridge_response_invalid'))
        return
      }
      if (!isBridgeResponse(parsed) || parsed.id !== id) {
        fail(createAcpBridgeError('bridge_response_invalid'))
        return
      }
      const result = parsed
      if (!result.ok) {
        fail(
          createAcpBridgeError(
            typeof result.error?.code === 'string' ? result.error.code : 'bridge_request_failed',
          ),
        )
        return
      }
      settled = true
      cleanup()
      resolve(result)
    })
    socket.once('end', () => {
      return fail(createAcpBridgeError('bridge_connection_closed'))
    })
    socket.once('error', () => {
      return fail(createAcpBridgeError('bridge_unavailable'))
    })
  })
}

type BridgeHistoryWatch = {
  nextChange(): Promise<void>
  close(): void
}

function openHistoryWatch(socketPath: string, conversationId: number, signal?: AbortSignal) {
  const id = randomUUID()
  const frame = Buffer.from(
    `${JSON.stringify({ version: BRIDGE_PROTOCOL_VERSION, id, op: 'conversation.watch', conversationId })}\n`,
  )
  if (frame.byteLength > MAX_REQUEST_FRAME_BYTES) {
    return Promise.reject(createAcpBridgeError('bridge_request_too_large'))
  }

  return new Promise<BridgeHistoryWatch>((resolve, reject) => {
    const socket = createConnection(socketPath)
    const waiters = new Set<{ resolve: () => void; reject: (error: Error) => void }>()
    let response = Buffer.alloc(0)
    let ready = false
    let closed = false
    let pendingChange = false
    let terminalError: Error | undefined
    let handshakeTimer: ReturnType<typeof setTimeout> | undefined

    function removeSignal() {
      return signal?.removeEventListener('abort', onAbort)
    }
    function onAbort() {
      return finish(createAcpBridgeError('bridge_request_cancelled'))
    }

    function finish(error: Error) {
      if (closed) return
      closed = true
      terminalError = error
      if (handshakeTimer !== undefined) clearTimeout(handshakeTimer)
      removeSignal()
      socket.destroy()
      for (const waiter of waiters) {
        waiters.delete(waiter)
        waiter.reject(error)
      }
      if (!ready) {
        ready = true
        reject(error)
      }
    }

    function wake() {
      const waiter = waiters.values().next().value
      if (waiter === undefined) {
        pendingChange = true
        return
      }
      waiters.delete(waiter)
      waiter.resolve()
    }

    function nextChange() {
      if (pendingChange) {
        pendingChange = false
        return Promise.resolve()
      }
      if (terminalError !== undefined) return Promise.reject(terminalError)
      return new Promise<void>((resolveChange, rejectChange) => {
        waiters.add({ resolve: resolveChange, reject: rejectChange })
      })
    }

    function receiveFrame(line: Buffer) {
      let parsed: unknown
      try {
        parsed = JSON.parse(line.toString('utf8'))
      } catch {
        finish(createAcpBridgeError('bridge_response_invalid'))
        return
      }
      const responseRecord = asRecord(parsed)
      if (
        responseRecord === undefined ||
        responseRecord.id !== id ||
        responseRecord.version !== BRIDGE_PROTOCOL_VERSION ||
        typeof responseRecord.ok !== 'boolean'
      ) {
        finish(createAcpBridgeError('bridge_response_invalid'))
        return
      }
      if (responseRecord.ok === false) {
        const error = asRecord(responseRecord.error)
        finish(
          createAcpBridgeError(
            typeof error?.code === 'string' ? error.code : 'bridge_request_failed',
          ),
        )
        return
      }
      const result = asRecord(responseRecord.result)
      if (result === undefined || result.conversationId !== conversationId) {
        finish(createAcpBridgeError('conversation_identity_changed'))
        return
      }
      if (!ready) {
        if (result.ready !== true) {
          finish(createAcpBridgeError('bridge_response_invalid'))
          return
        }
        if (signal?.aborted) {
          finish(createAcpBridgeError('bridge_request_cancelled'))
          return
        }
        ready = true
        if (handshakeTimer !== undefined) clearTimeout(handshakeTimer)
        removeSignal()
        signal?.addEventListener('abort', onAbort, { once: true })
        resolve({
          nextChange,
          close: () => {
            return finish(createAcpBridgeError('bridge_request_cancelled'))
          },
        })
        return
      }
      if (result.changed !== true) {
        finish(createAcpBridgeError('bridge_response_invalid'))
        return
      }
      wake()
    }

    // 取り出し済みの frame を buffer から落としてから、呼び出し側へ渡す
    function consumeThrough(newline: number, line: Buffer) {
      response = response.subarray(newline + 1)
      return line
    }

    handshakeTimer = setTimeout(() => {
      return finish(createAcpBridgeError('bridge_timeout'))
    }, 15_000)
    handshakeTimer.unref?.()
    socket.once('connect', () => {
      return socket.write(frame)
    })
    socket.on('data', (chunk: Buffer) => {
      response = Buffer.concat([response, chunk])
      for (;;) {
        const newline = response.indexOf(0x0a)
        if (newline < 0) break
        if (newline > MAX_RESPONSE_FRAME_BYTES) {
          finish(createAcpBridgeError('bridge_response_too_large'))
          return
        }
        receiveFrame(consumeThrough(newline, response.subarray(0, newline)))
        if (closed) return
      }
      if (response.byteLength > MAX_RESPONSE_FRAME_BYTES) {
        finish(createAcpBridgeError('bridge_response_too_large'))
      }
    })
    socket.once('end', () => {
      return finish(createAcpBridgeError('bridge_connection_closed'))
    })
    socket.once('close', () => {
      return finish(createAcpBridgeError('bridge_connection_closed'))
    })
    socket.once('error', () => {
      return finish(createAcpBridgeError('bridge_unavailable'))
    })
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function waitForRetry(delayMs: number, signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    function finish() {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, delayMs)
    signal.addEventListener('abort', finish, { once: true })
  })
}

function resultOf(response: BridgeResponse) {
  if (response.result === undefined) throw createAcpBridgeError('bridge_response_invalid')
  return response.result
}

function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal) {
  if (signal.aborted) return Promise.reject(createAcpBridgeError('bridge_request_cancelled'))

  return new Promise<T>((resolve, reject) => {
    function onAbort() {
      cleanup()
      reject(createAcpBridgeError('bridge_request_cancelled'))
    }
    function cleanup() {
      return signal.removeEventListener('abort', onAbort)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    void promise.then(
      (value) => {
        cleanup()
        resolve(value)
      },
      (error: unknown) => {
        cleanup()
        reject(error)
      },
    )
  })
}

function textPrompt(blocks: unknown) {
  if (!Array.isArray(blocks) || blocks.length === 0) throw createAcpBridgeError('prompt_empty')
  const texts: string[] = []
  for (const block of blocks) {
    const content = asRecord(block)
    if (content === undefined) {
      throw createAcpBridgeError('prompt_content_unsupported')
    }
    if (content.type === 'text') {
      if (typeof content.text !== 'string') throw createAcpBridgeError('prompt_content_invalid')
      texts.push(content.text)
      continue
    }
    if (content.type !== 'resource_link') {
      throw createAcpBridgeError('prompt_content_unsupported')
    }
    if (typeof content.uri !== 'string' || typeof content.name !== 'string') {
      throw createAcpBridgeError('prompt_content_invalid')
    }
    texts.push(
      [
        '[ACP resource link]',
        `Name: ${content.name}`,
        `URI: ${content.uri}`,
        ...(typeof content.title === 'string' ? [`Title: ${content.title}`] : []),
        ...(typeof content.description === 'string' ? [`Description: ${content.description}`] : []),
        ...(typeof content.mimeType === 'string' ? [`MIME type: ${content.mimeType}`] : []),
        ...(typeof content.size === 'number' ? [`Size: ${content.size}`] : []),
      ].join('\n'),
    )
  }
  const content = texts.join('\n')
  if (Buffer.byteLength(content, 'utf8') > MAX_PROMPT_BYTES)
    throw createAcpBridgeError('prompt_too_large')
  return content
}

function tokenizeControlArguments(value: string) {
  if (Buffer.byteLength(value, 'utf8') > MAX_CONTROL_ARGUMENT_BYTES)
    throw createAcpBridgeError('control_arguments_invalid')
  const tokens: string[] = []
  let token = ''
  let quote: '"' | "'" | null = null
  let escaped = false
  let started = false
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0
    if (codePoint < 0x20 || codePoint === 0x7f)
      throw createAcpBridgeError('control_arguments_invalid')
    if (escaped) {
      token += character
      escaped = false
      started = true
    } else if (character === '\\' && quote !== "'") {
      escaped = true
      started = true
    } else if (quote !== null) {
      if (character === quote) quote = null
      else token += character
      started = true
    } else if (character === '"' || character === "'") {
      quote = character
      started = true
    } else if (character.trim() === '') {
      if (started) {
        tokens.push(token)
        token = ''
        started = false
      }
    } else {
      token += character
      started = true
    }
  }
  if (escaped || quote !== null) throw createAcpBridgeError('control_arguments_invalid')
  if (started) tokens.push(token)
  if (
    tokens.length > 64 ||
    tokens.some((part) => {
      return Buffer.byteLength(part, 'utf8') > 1_000
    })
  ) {
    throw createAcpBridgeError('control_arguments_invalid')
  }
  return tokens
}

function parseControlOptions(tokens: string[]) {
  const options: Record<string, string> = {}
  while (tokens.length > 0) {
    const name = tokens.shift()
    const value = tokens.shift()
    if (
      name === undefined ||
      !/^--[a-z][a-z0-9-]{0,31}$/u.test(name) ||
      value === undefined ||
      value.startsWith('--')
    ) {
      throw createAcpBridgeError('control_arguments_invalid')
    }
    const key = name.slice(2)
    if (Object.hasOwn(options, key)) throw createAcpBridgeError('control_arguments_invalid')
    options[key] = value
  }
  return options
}

// 一覧の案内どおり model は位置引数でも受ける（`<provider>/<model id> --thinking high` など）
function parseModelOptions(tokens: string[]) {
  const named: string[] = []
  while (tokens.length > 0) {
    named.push(
      ...(tokens[0]?.startsWith('--') === true
        ? tokens.splice(0, 2)
        : ['--model', ...tokens.splice(0, 1)]),
    )
  }
  return parseControlOptions(named)
}

function parseControlCommand(content: string, requestId: string, conversationId: number) {
  const commandMatch = /^\/(araya|loop)(?:\s+([\s\S]*))?$/u.exec(content.trim())
  if (commandMatch === null) return undefined
  const commandName = commandMatch[1]
  const tokens = tokenizeControlArguments(commandMatch[2] ?? '')
  const first = tokens.shift()?.toLowerCase()
  if (commandName === 'araya') {
    if (first === undefined || !['status', 'stop', 'reset', 'model', 'help'].includes(first)) {
      throw createAcpBridgeError('control_command_invalid')
    }
    // model だけ引数を受ける。他の subcommand は引数を従来どおり拒否する
    if (first !== 'model' && tokens.length > 0) {
      throw createAcpBridgeError('control_command_invalid')
    }
    return {
      op: 'control.execute',
      requestId,
      commandName,
      conversationId,
      subcommandGroup: null,
      subcommand: first,
      options: first === 'model' ? parseModelOptions(tokens) : {},
    }
  }
  if (first === undefined) throw createAcpBridgeError('control_command_invalid')
  const group = ['inject', 'goal', 'settings', 'proposal'].includes(first) ? first : null
  const subcommand = (group === null ? first : tokens.shift())?.toLowerCase()
  if (subcommand === undefined) throw createAcpBridgeError('control_command_invalid')
  return {
    op: 'control.execute',
    requestId,
    commandName: 'loop',
    conversationId,
    subcommandGroup: group,
    subcommand,
    options: parseControlOptions(tokens),
  }
}

function asText(value: unknown) {
  return typeof value === 'string' ? value : ''
}

function asRecord(value: unknown) {
  return isRecord(value) ? value : undefined
}

function modelLabel(value: unknown) {
  const model = asRecord(value)
  return typeof model?.provider === 'string' && typeof model.id === 'string'
    ? formatModel({ provider: model.provider, id: model.id })
    : undefined
}

function toolKind(name: string) {
  if (name === 'read') return 'read'
  if (name === 'write' || name === 'edit') return 'edit'
  if (name === 'bash') return 'execute'
  return 'other'
}

function normalizedToolCalls(value: unknown) {
  if (!Array.isArray(value)) return []
  return value.flatMap((candidate) => {
    const tool = asRecord(candidate)
    if (
      tool === undefined ||
      typeof tool.id !== 'string' ||
      typeof tool.name !== 'string' ||
      typeof tool.isError !== 'boolean' ||
      !isStringOrNull(tool.output)
    )
      return []
    return [
      {
        id: tool.id,
        name: tool.name,
        input: asRecord(tool.input) ?? {},
        output: tool.output,
        isError: tool.isError,
      },
    ]
  })
}

async function emitToolCall(
  client: { notify(method: 'session/update', params: unknown): Promise<void> },
  transcriptItemId: string,
  tool: ReturnType<typeof normalizedToolCalls>[number],
  update = false,
) {
  const id = `${transcriptItemId}:${tool.id}`
  const status = tool.output === null ? 'in_progress' : tool.isError ? 'failed' : 'completed'
  const outputContent =
    tool.output === null
      ? undefined
      : [
          {
            type: 'content',
            content: { type: 'text', text: tool.output },
          },
        ]
  await client.notify('session/update', {
    sessionId: ARAYA_SESSION_ID,
    update: update
      ? {
          sessionUpdate: 'tool_call_update',
          toolCallId: id,
          status,
          ...(outputContent === undefined
            ? {}
            : { content: outputContent, rawOutput: tool.output }),
        }
      : {
          sessionUpdate: 'tool_call',
          toolCallId: id,
          name: tool.name,
          title: tool.name,
          kind: toolKind(tool.name),
          status,
          rawInput: tool.input,
          ...(outputContent === undefined
            ? {}
            : { content: outputContent, rawOutput: tool.output }),
        },
  })
}

type AcpAgentOptions = {
  // 'recent' は末尾の数件から replay する。main session の履歴は長大なので、端末画面は全件を読まない
  history?: 'all' | 'recent'
  // Paseo の chat は、作成 form に残った前回の model を session/new の直後に適用する。chat を開いただけで
  // 共有会話の model を変えないよう、true なら選択肢を応答に載せず、replay の後に知らせる
  deferModelOptions?: boolean
}

export function createAcpAgent(socketPath: string, options: AcpAgentOptions = {}) {
  const sessionId = ARAYA_SESSION_ID
  const pendingTurns = new Map<string, AbortController>()
  const emittedTools = new Map<string, 'in_progress' | 'completed' | 'failed'>()
  const emittedMessages = new Set<string>()
  const emittedHistoryMessages = new Set<string>()
  const emittedHistoryTexts = new Map<string, { hash: Hash; length: number }>()
  const emittedFallbackMessages = new Set<string>()
  const incompleteHistoryMessages = new Set<string>()
  const pendingToolCursors = new Map<string, string>()
  let transcriptCursor: string | null = null
  let attachedConversationId: number | undefined
  let initialReplay: Promise<void> | undefined
  let connectionSignal: AbortSignal | undefined
  let historyWatchController: AbortController | undefined
  let historyWatchTask: Promise<void> | undefined
  let historySyncTail: Promise<void> = Promise.resolve()
  // client に最後に伝えた model
  let announcedModel: string | undefined

  async function attach() {
    const result = resultOf(await requestBridge(socketPath, { op: 'conversation.attach' }))
    if (result.sessionId !== sessionId || typeof result.conversationId !== 'number') {
      throw createAcpBridgeError('session_identity_mismatch')
    }
    if (attachedConversationId !== undefined && result.conversationId !== attachedConversationId) {
      throw createAcpBridgeError('conversation_identity_changed')
    }
    attachedConversationId = result.conversationId
    return result
  }

  async function readHistory(cursor: string | null, signal?: AbortSignal) {
    let limit = MAX_HISTORY_PAGE_ITEMS
    for (;;) {
      try {
        const history = resultOf(
          await requestBridge(
            socketPath,
            {
              op: 'conversation.history',
              cursor,
              limit,
              // 'latest' は末尾を返す代わりに、tool 情報と分割を受け付けない
              ...(cursor === 'latest' ? {} : { includeTools: true, chunkLargeItems: true }),
            },
            15_000,
            signal,
          ),
        )
        if (
          typeof history.conversationId !== 'number' ||
          history.conversationId !== attachedConversationId
        ) {
          throw createAcpBridgeError('conversation_identity_changed')
        }
        return history
      } catch (error) {
        if (!isAcpBridgeError(error) || error.code !== 'bridge_response_too_large' || limit === 1) {
          throw error
        }
        limit = Math.max(1, Math.floor(limit / 2))
      }
    }
  }

  // Bridge が model を扱えないとき（古い resident など）は undefined。選択欄を出さないだけで session は使える
  async function readModel(includeAvailable: boolean, signal?: AbortSignal) {
    try {
      const result = resultOf(
        await requestBridge(
          socketPath,
          { op: 'conversation.model', includeAvailable },
          15_000,
          signal,
        ),
      )
      if (result.conversationId !== attachedConversationId) {
        throw createAcpBridgeError('conversation_identity_changed')
      }
      const current = modelLabel(result.current)
      if (current === undefined) return undefined
      return {
        current,
        available: Array.isArray(result.available)
          ? result.available.flatMap((candidate) => {
              return modelLabel(candidate) ?? []
            })
          : [],
      }
    } catch (error) {
      if (isAcpBridgeError(error) && error.code !== 'conversation_identity_changed') {
        return undefined
      }
      throw error
    }
  }

  // client へ渡す選択肢。渡した model を覚えておき、変わったときだけ syncModel が知らせる
  async function readModelOptions(signal?: AbortSignal) {
    const model = await readModel(true, signal)
    if (model === undefined) return []
    announcedModel = model.current
    return [
      {
        id: MODEL_CONFIG_ID,
        name: 'Model',
        category: 'model',
        type: 'select' as const,
        currentValue: model.current,
        // 認証が切れるなどして一覧から外れていても、使用中の model は選択肢に残す
        options: [...new Set([...model.available, model.current])].map((label) => {
          return { value: label, name: label }
        }),
      },
    ]
  }

  async function notifyModelOptions(
    client: { notify(method: 'session/update', params: unknown): Promise<void> },
    configOptions: SessionConfigOption[],
  ) {
    if (configOptions.length === 0) return
    await client.notify('session/update', {
      sessionId,
      update: { sessionUpdate: 'config_option_update', configOptions },
    })
  }

  // Discord や別の画面で model が変わっても、選択欄を実際の model に合わせる
  async function syncModel(
    client: { notify(method: 'session/update', params: unknown): Promise<void> },
    signal?: AbortSignal,
  ) {
    const model = await readModel(false, signal)
    if (model === undefined || model.current === announcedModel) return
    await notifyModelOptions(client, await readModelOptions(signal))
  }

  // Paseo は session/load の応答に model があると、自分が保存していた model との違いを set_config_option で
  // 埋める。停止中に変わった共有会話の model が戻ってしまうので、応答には載せず、直後の通知で伝える。
  // 応答と一緒に届いた通知の先頭は、Paseo が応答を反映するときに消える。一方で、止まっていた chat で
  // model を選ぶと、反映の数 ms 後には選択肢が要る。時間を空けずに続けて送り、どちらにも間に合わせる
  function notifyModelAfterLoad(
    client: { notify(method: 'session/update', params: unknown): Promise<void> },
    configOptions: SessionConfigOption[],
  ) {
    setImmediate(() => {
      void Promise.all(
        Array.from({ length: MODEL_NOTICES_AFTER_LOAD }, () => {
          return notifyModelOptions(client, configOptions)
        }),
      ).catch(() => {})
    })
  }

  function cursorBeforeTranscriptItem(itemId: string) {
    const match = /^(\d+):(\d+)$/u.exec(itemId)
    if (match === null) throw createAcpBridgeError('history_cursor_invalid')
    return `${match[1]}:${Number(match[2]) - 1}`
  }

  // 'latest' の page は tool 情報を持たないので、その最古の item の直前から通常の読み方で取り直す
  async function replayStartCursor(signal?: AbortSignal) {
    if (options.history !== 'recent') return null
    const latest = await readHistory('latest', signal)
    const oldest = Array.isArray(latest.items) ? asRecord(latest.items[0]) : undefined
    if (typeof oldest?.id === 'string') return cursorBeforeTranscriptItem(oldest.id)
    return typeof latest.cursor === 'string' ? latest.cursor : null
  }

  async function emitHistoryItems(
    client: { notify(method: 'session/update', params: unknown): Promise<void> },
    items: unknown[],
  ) {
    for (const item of items) {
      const candidate = asRecord(item)
      if (candidate === undefined || typeof candidate.id !== 'string') continue
      const update =
        candidate.role === 'user'
          ? 'user_message_chunk'
          : candidate.role === 'assistant'
            ? 'agent_message_chunk'
            : null
      const messageKey = `${candidate.id}:${candidate.role}:${typeof candidate.textOffset === 'number' ? candidate.textOffset : 0}`
      const messageId = typeof candidate.messageId === 'string' ? candidate.messageId : candidate.id
      const historyMessageKey = `${messageId}:${candidate.role}`
      if (candidate.role === 'assistant') {
        if (candidate.textComplete === false) {
          if (!emittedHistoryMessages.has(historyMessageKey)) {
            incompleteHistoryMessages.add(historyMessageKey)
          }
        } else {
          incompleteHistoryMessages.delete(historyMessageKey)
        }
      }
      if (
        candidate.role === 'assistant' &&
        candidate.text === '' &&
        candidate.textComplete !== false
      ) {
        emittedHistoryMessages.add(historyMessageKey)
      }
      if (
        update !== null &&
        typeof candidate.text === 'string' &&
        candidate.text !== '' &&
        !emittedMessages.has(messageKey) &&
        !emittedFallbackMessages.has(historyMessageKey)
      ) {
        emittedMessages.add(messageKey)
        if (candidate.role === 'assistant') {
          const emittedText = emittedHistoryTexts.get(historyMessageKey) ?? {
            hash: createHash('sha256'),
            length: 0,
          }
          emittedText.hash.update(candidate.text)
          emittedText.length += candidate.text.length
          emittedHistoryTexts.set(historyMessageKey, emittedText)
          if (candidate.textComplete !== false) emittedHistoryMessages.add(historyMessageKey)
        }
        await client.notify('session/update', {
          sessionId,
          update: {
            sessionUpdate: update,
            messageId,
            content: { type: 'text', text: candidate.text },
          },
        })
      }
      for (const tool of normalizedToolCalls(candidate.toolCalls)) {
        const key = `${candidate.id}:${tool.id}`
        const status = tool.output === null ? 'in_progress' : tool.isError ? 'failed' : 'completed'
        const previous = emittedTools.get(key)
        if (previous !== undefined && previous !== 'in_progress' && previous !== status) continue
        if (previous === undefined) {
          emittedTools.set(key, status)
          await emitToolCall(client, candidate.id, tool)
        } else if (previous !== status) {
          emittedTools.set(key, status)
          await emitToolCall(client, candidate.id, tool, true)
        }
        if (status === 'in_progress') {
          pendingToolCursors.set(key, cursorBeforeTranscriptItem(candidate.id))
        } else {
          pendingToolCursors.delete(key)
        }
      }
    }
  }

  async function refreshPendingTools(
    client: { notify(method: 'session/update', params: unknown): Promise<void> },
    signal?: AbortSignal,
  ) {
    for (const pendingCursor of new Set(pendingToolCursors.values())) {
      let cursor: string | null = pendingCursor
      const seenCursors = new Set<string>([pendingCursor])
      for (;;) {
        const history = await readHistory(cursor, signal)
        await emitHistoryItems(client, Array.isArray(history.items) ? history.items : [])
        if (
          !Array.from(pendingToolCursors.values()).includes(pendingCursor) ||
          history.hasMore === false
        ) {
          break
        }
        const nextCursor = typeof history.cursor === 'string' ? history.cursor : null
        if (history.hasMore !== true || nextCursor === null || seenCursors.has(nextCursor)) {
          throw createAcpBridgeError('history_cursor_invalid')
        }
        seenCursors.add(nextCursor)
        cursor = nextCursor
      }
    }
  }

  async function performHistorySync(
    client: { notify(method: 'session/update', params: unknown): Promise<void> },
    signal?: AbortSignal,
  ) {
    let cursor = transcriptCursor
    const seenCursors = new Set<string>()
    for (;;) {
      const history = await readHistory(cursor, signal)
      if (history.cursorReset === true) {
        cursor = await replayStartCursor(signal)
        transcriptCursor = cursor
        seenCursors.clear()
        continue
      }
      await emitHistoryItems(client, Array.isArray(history.items) ? history.items : [])
      const nextCursor = typeof history.cursor === 'string' ? history.cursor : null
      if (history.hasMore === false) {
        if (nextCursor !== null) transcriptCursor = nextCursor
        break
      }
      if (history.hasMore !== true || nextCursor === null || seenCursors.has(nextCursor)) {
        throw createAcpBridgeError('history_cursor_invalid')
      }
      seenCursors.add(nextCursor)
      transcriptCursor = nextCursor
      cursor = nextCursor
    }

    await refreshPendingTools(client, signal)
  }

  function serializeHistory<T>(operation: () => Promise<T>) {
    const syncing = historySyncTail.then(operation)
    historySyncTail = syncing.then(
      () => {},
      () => {},
    )
    return syncing
  }

  function syncHistory(
    client: { notify(method: 'session/update', params: unknown): Promise<void> },
    signal?: AbortSignal,
  ) {
    return serializeHistory(() => {
      return performHistorySync(client, signal)
    })
  }

  // 参照を手放してから返すので、abort の処理中には historyWatchController が空になっている
  function releaseWatchController(controller: AbortController | undefined) {
    historyWatchController = undefined
    return controller
  }

  async function pauseHistoryWatching() {
    releaseWatchController(historyWatchController)?.abort()
    const task = historyWatchTask
    if (task !== undefined) await task.catch(() => {})
  }

  function startHistoryWatching(client: {
    notify(method: 'session/update', params: unknown): Promise<void>
  }) {
    if (historyWatchTask !== undefined || connectionSignal?.aborted) return
    const controller = new AbortController()
    historyWatchController = controller
    const signal =
      connectionSignal === undefined
        ? controller.signal
        : AbortSignal.any([connectionSignal, controller.signal])
    const task = (async () => {
      let retryDelayMs = 250
      while (!signal.aborted) {
        let watch: BridgeHistoryWatch | undefined
        try {
          const conversationId = attachedConversationId
          if (conversationId === undefined) return
          watch = await openHistoryWatch(socketPath, conversationId, signal)
          await syncHistory(client, signal)
          await syncModel(client, signal)
          retryDelayMs = 250
          while (!signal.aborted) {
            await watch.nextChange()
            if (signal.aborted) return
            await syncHistory(client, signal)
            await syncModel(client, signal)
          }
        } catch (error) {
          if (signal.aborted) return
          if (isAcpBridgeError(error) && error.code === 'conversation_identity_changed') {
            return
          }
        } finally {
          watch?.close()
        }
        if (signal.aborted) return
        await waitForRetry(retryDelayMs, signal)
        retryDelayMs = Math.min(retryDelayMs * 2, 10_000)
      }
    })()
    historyWatchTask = task
    void task
      .finally(() => {
        if (historyWatchController === controller) historyWatchController = undefined
        if (historyWatchTask === task) historyWatchTask = undefined
      })
      .catch(() => {})
  }

  async function performReplay(
    client: {
      notify(method: 'session/update', params: unknown): Promise<void>
    },
    alreadyAttached = false,
  ) {
    if (!alreadyAttached) await attach()
    emittedMessages.clear()
    emittedHistoryMessages.clear()
    emittedHistoryTexts.clear()
    emittedFallbackMessages.clear()
    pendingToolCursors.clear()
    let cursor: string | null = await replayStartCursor()
    transcriptCursor = cursor
    const seenCursors = new Set<string>()
    for (;;) {
      const history = await readHistory(cursor)
      await emitHistoryItems(client, Array.isArray(history.items) ? history.items : [])
      if (typeof history.cursor === 'string') transcriptCursor = history.cursor
      if (history.hasMore === false) break
      const nextCursor = typeof history.cursor === 'string' ? history.cursor : null
      if (history.hasMore !== true || nextCursor === null || seenCursors.has(nextCursor)) {
        throw createAcpBridgeError('history_cursor_invalid')
      }
      seenCursors.add(nextCursor)
      cursor = nextCursor
    }
    await refreshPendingTools(client)
    await client.notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [
          {
            name: 'araya',
            description: 'Araya main session を操作',
            input: { hint: 'status | stop | reset | model [<provider>/<model id>] | help' },
          },
          {
            name: 'loop',
            description: 'loop の状態・履歴・goal・proposal を操作',
            input: {
              hint: 'status | runs | dispatch ... | goal ... | settings ... | proposal ... | inject ...',
            },
          },
        ],
      },
    })
    startHistoryWatching(client)
  }

  function replay(
    client: { notify(method: 'session/update', params: unknown): Promise<void> },
    alreadyAttached = false,
  ) {
    return serializeHistory(async () => {
      if (!alreadyAttached) await attach()
      await performReplay(client, true)
    })
  }

  function scheduleInitialReplay(client: {
    notify(method: 'session/update', params: unknown): Promise<void>
  }) {
    initialReplay = new Promise<void>((resolve, reject) => {
      setImmediate(() => {
        if (connectionSignal?.aborted) {
          resolve()
          return
        }
        void replay(client, true).then(resolve, reject)
      })
    })
    void initialReplay.catch(() => {})
  }

  async function sendControlText(
    client: { notify(method: 'session/update', params: unknown): Promise<void> },
    requestId: string,
    text: string,
  ) {
    if (text === '') return
    await client.notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: requestId,
        content: { type: 'text', text },
      },
    })
  }

  // /araya model と同じ操作。結果の文は thinking level や設定ファイルへの書き戻しの成否も伝えるので、会話に出す
  async function switchModel(
    client: { notify(method: 'session/update', params: unknown): Promise<void> },
    model: string,
  ) {
    const requestId = randomUUID()
    const text = asText(
      resultOf(
        await requestBridge(socketPath, {
          op: 'control.execute',
          requestId,
          commandName: 'araya',
          conversationId: attachedConversationId,
          subcommandGroup: null,
          subcommand: 'model',
          options: { model },
        }),
      ).text,
    )
    // 切り替えられなくても Bridge は成功で返し、理由を文で伝える。成否は会話の model で確かめる
    if ((await readModel(false))?.current !== model) {
      throw RequestError.internalError(undefined, text)
    }
    await sendControlText(client, requestId, text)
  }

  // model の選択肢は replay の前に読み、通知は replay の後に行う
  async function replayLoadedSession(
    client: Parameters<typeof replay>[0] & Parameters<typeof notifyModelAfterLoad>[0],
    pendingReplay: typeof initialReplay,
    configOptions: Parameters<typeof notifyModelAfterLoad>[1],
  ) {
    await replay(client, true)
    if (initialReplay === pendingReplay) initialReplay = undefined
    notifyModelAfterLoad(client, configOptions)
  }

  return agent()
    .onConnect(({ signal }) => {
      connectionSignal = signal
      signal.addEventListener(
        'abort',
        () => {
          void pauseHistoryWatching()
        },
        { once: true },
      )
    })
    .onRequest('initialize', () => {
      return {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        agentInfo: { name: 'Araya', version: '0.0.1' },
      }
    })
    .onRequest('session/new', async ({ client }) => {
      await attach()
      const configOptions = options.deferModelOptions === true ? [] : await readModelOptions()
      scheduleInitialReplay(client)
      return configOptions.length === 0 ? { sessionId } : { sessionId, configOptions }
    })
    .onRequest('session/load', async ({ params, client }) => {
      if (params.sessionId !== sessionId) throw createAcpBridgeError('session_not_found')
      await pauseHistoryWatching()
      const pendingReplay = initialReplay
      if (pendingReplay !== undefined) await pendingReplay.catch(() => {})
      await pauseHistoryWatching()
      await attach()
      await replayLoadedSession(client, pendingReplay, await readModelOptions())
    })
    .onRequest('session/set_config_option', async ({ params, client }) => {
      if (params.sessionId !== sessionId) throw createAcpBridgeError('session_not_found')
      if (params.configId !== MODEL_CONFIG_ID || typeof params.value !== 'string') {
        throw RequestError.invalidParams(undefined, `unsupported config option: ${params.configId}`)
      }
      await attach()
      if ((await readModel(false))?.current !== params.value) {
        await switchModel(client, params.value)
      }
      return { configOptions: await readModelOptions() }
    })
    .onRequest('session/prompt', async ({ params, client, signal }) => {
      if (params.sessionId !== sessionId) throw createAcpBridgeError('session_not_found')
      const content = textPrompt(params.prompt)
      const requestId = randomUUID()
      const cancellation = new AbortController()
      function onRequestAbort() {
        return cancellation.abort()
      }
      if (signal.aborted) cancellation.abort()
      else signal.addEventListener('abort', onRequestAbort, { once: true })
      pendingTurns.set(sessionId, cancellation)
      try {
        if (initialReplay !== undefined) {
          const pendingReplay = initialReplay
          try {
            await awaitWithSignal(pendingReplay, cancellation.signal)
          } catch {
            if (cancellation.signal.aborted) return { stopReason: 'cancelled' }
            if (initialReplay === pendingReplay) initialReplay = undefined
            await awaitWithSignal(replay(client), cancellation.signal)
          }
        }
        if (cancellation.signal.aborted) return { stopReason: 'cancelled' }
        await attach()
        if (cancellation.signal.aborted) return { stopReason: 'cancelled' }

        const controlConversationId = attachedConversationId
        if (controlConversationId === undefined)
          throw createAcpBridgeError('conversation_unavailable')
        const command = parseControlCommand(content, requestId, controlConversationId)
        if (command !== undefined) {
          await sendControlText(
            client,
            requestId,
            asText(
              resultOf(await requestBridge(socketPath, command, 15_000, cancellation.signal)).text,
            ),
          )
          return { stopReason: 'end_turn' }
        }

        resultOf(
          await requestBridge(
            socketPath,
            {
              op: 'conversation.submit',
              requestId,
              content,
              conversationId: attachedConversationId,
            },
            15_000,
            cancellation.signal,
          ),
        )
        let result: Record<string, unknown>
        let historySyncError: unknown
        for (;;) {
          if (signal.aborted || cancellation.signal.aborted) {
            return { stopReason: 'cancelled' }
          }
          try {
            result = resultOf(
              await requestBridge(
                socketPath,
                {
                  op: 'conversation.wait',
                  requestId,
                  waitMs: 10_000,
                  conversationId: attachedConversationId,
                  includeResult: false,
                },
                15_000,
                cancellation.signal,
              ),
            )
          } catch (error) {
            if (cancellation.signal.aborted) return { stopReason: 'cancelled' }
            throw error
          }
          if (signal.aborted || cancellation.signal.aborted) {
            return { stopReason: 'cancelled' }
          }
          if (result.status === 'done' || result.status === 'failed') {
            try {
              await syncHistory(client, cancellation.signal)
            } catch (error) {
              if (cancellation.signal.aborted) return { stopReason: 'cancelled' }
              if (isAcpBridgeError(error) && error.code === 'conversation_identity_changed')
                throw error
              if (!isAcpBridgeError(error)) throw error
              historySyncError = error
            }
            break
          }
        }
        if (result.status !== 'done') throw createAcpBridgeError('araya_turn_failed')
        const answer = asText(result.assistantText) || asText(result.result)
        const messageId = asText(result.resultItemId) || requestId
        const messageKey = `${messageId}:assistant`
        const emittedText = emittedHistoryTexts.get(messageKey)
        if (answer !== '' && emittedHistoryMessages.has(messageKey)) {
          if (
            emittedText === undefined ||
            emittedText.length !== answer.length ||
            emittedText.hash.copy().digest('hex') !==
              createHash('sha256').update(answer).digest('hex')
          ) {
            throw createAcpBridgeError('history_answer_mismatch')
          }
        }
        if (answer !== '' && !emittedHistoryMessages.has(messageKey)) {
          const emittedLength = emittedText?.length ?? 0
          const emittedPrefix = answer.slice(0, emittedLength)
          if (
            emittedPrefix.length !== emittedLength ||
            (emittedText !== undefined &&
              createHash('sha256').update(emittedPrefix).digest('hex') !==
                emittedText.hash.copy().digest('hex'))
          ) {
            throw createAcpBridgeError('history_answer_mismatch')
          }
          const remaining = answer.slice(emittedLength)
          if (remaining !== '' && !emittedFallbackMessages.has(messageKey)) {
            emittedFallbackMessages.add(messageKey)
            emittedHistoryMessages.add(messageKey)
            emittedHistoryTexts.set(messageKey, {
              hash: createHash('sha256').update(answer),
              length: answer.length,
            })
            emittedMessages.add(messageKey)
            await client.notify('session/update', {
              sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                messageId,
                content: { type: 'text', text: remaining },
              },
            })
          } else if (remaining === '') {
            emittedHistoryMessages.add(messageKey)
          }
        }
        if (answer === '') {
          if (historySyncError !== undefined) throw historySyncError
          if (result.resultItemId === null && incompleteHistoryMessages.size > 0) {
            throw createAcpBridgeError('history_answer_unavailable')
          }
          if (!emittedHistoryMessages.has(messageKey)) {
            if (result.resultItemId === null) return { stopReason: 'end_turn' }
            throw createAcpBridgeError('history_answer_unavailable')
          }
        }
        return { stopReason: 'end_turn' }
      } catch (error) {
        if (cancellation.signal.aborted) return { stopReason: 'cancelled' }
        throw error
      } finally {
        signal.removeEventListener('abort', onRequestAbort)
        if (pendingTurns.get(sessionId) === cancellation) pendingTurns.delete(sessionId)
      }
    })
    .onNotification('session/cancel', async ({ params }) => {
      if (params.sessionId !== sessionId || !pendingTurns.has(sessionId)) return
      pendingTurns.get(sessionId)?.abort()
    })
}

function stdioStream(input: ReadableStream<Uint8Array>) {
  return ndJsonStream(Writable.toWeb(process.stdout), input)
}

export async function runAcpAgent(socketPath: string, options: AcpAgentOptions = {}) {
  const inputReader = Readable.toWeb(process.stdin).getReader()
  createAcpAgent(socketPath, options).connect(
    stdioStream(
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          const { done, value } = await inputReader.read()
          if (done) {
            controller.close()
            return
          }
          if (!(value instanceof Uint8Array)) {
            controller.error(new TypeError('ACP input stream emitted a non-byte chunk'))
            return
          }
          controller.enqueue(value)
        },
        cancel(reason) {
          return inputReader.cancel(reason)
        },
      }),
    ),
  )
}
