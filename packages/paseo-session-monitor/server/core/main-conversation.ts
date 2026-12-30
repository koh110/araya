import { randomUUID } from 'node:crypto'
import { createConnection } from 'node:net'
import { isAbsolute } from 'node:path'
import type { PluginServerContext } from '@getpaseo/plugin/server'
import {
  mainConversationHistoryRpc,
  mainConversationStopRpc,
  mainConversationSubmitRpc,
  mainConversationWatchRpc,
  sessionSteerResultSchema,
  sessionSteerRpc,
  sessionStopRpc,
} from '../../shared/monitor.ts'

import { latestEntryId, listSessions, tailEntriesAfter, tailSession } from './agent-db.ts'

const BRIDGE_PROTOCOL_VERSION = 1
const MAX_BRIDGE_REQUEST_BYTES = 32 * 1024
const MAX_BRIDGE_RESPONSE_BYTES = 4 * 1024 * 1024
const MAX_SOCKET_PATH_BYTES = 100
const BRIDGE_TIMEOUT_MS = 15_000
const HISTORY_PAGE_SIZE = 40
const MAX_CONTENT_BYTES = 6 * 1024
const WATCH_PAGE_SIZE = 40
const WATCH_MAX_ENTRIES_PER_FLUSH = 400
const WATCH_RECONNECT_DELAY_MS = 1_000
const WATCH_RECONNECT_MAX_DELAY_MS = 10_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function requestBridge(socketPath: string, operation: Record<string, unknown>) {
  if (!isAbsolute(socketPath) || Buffer.byteLength(socketPath, 'utf8') > MAX_SOCKET_PATH_BYTES) {
    throw new Error('Araya Bridge socket path が不正です')
  }
  const id = randomUUID()
  const frame = `${JSON.stringify({ version: BRIDGE_PROTOCOL_VERSION, id, ...operation })}\n`
  if (Buffer.byteLength(frame, 'utf8') > MAX_BRIDGE_REQUEST_BYTES) {
    throw new Error('Araya Bridge の要求上限を超えています')
  }

  return await new Promise<unknown>((resolve, reject) => {
    const socket = createConnection(socketPath)
    const chunks: Buffer[] = []
    let bytes = 0
    let settled = false
    function fail(message: string) {
      if (settled) return
      settled = true
      socket.destroy()
      reject(new Error(message))
    }
    socket.setTimeout(BRIDGE_TIMEOUT_MS, () => {
      return fail('Araya Bridge の応答がタイムアウトしました')
    })
    socket.once('connect', () => {
      return socket.write(frame)
    })
    socket.on('data', (chunk: Buffer) => {
      bytes += chunk.byteLength
      if (bytes > MAX_BRIDGE_RESPONSE_BYTES) return fail('Araya Bridge の応答上限を超えています')
      chunks.push(chunk)
    })
    socket.once('end', () => {
      if (settled) return
      let response: unknown
      try {
        response = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        return fail('Araya Bridge の応答を読み取れませんでした')
      }
      if (
        !isRecord(response) ||
        response.version !== BRIDGE_PROTOCOL_VERSION ||
        response.id !== id ||
        typeof response.ok !== 'boolean'
      ) {
        return fail('Araya Bridge の応答形式が不正です')
      }
      if (!response.ok) {
        return fail(
          (isRecord(response.error) && typeof response.error.code === 'string'
            ? response.error.code
            : 'bridge_request_failed'
          ).slice(0, 1_000),
        )
      }
      settled = true
      resolve(response.result)
    })
    socket.once('error', () => {
      return fail('Araya Bridge に接続できませんでした')
    })
    socket.once('close', () => {
      return fail('Araya Bridge が応答前に接続を閉じました')
    })
  })
}

async function attachMainConversation(socketPath: string) {
  const result = await requestBridge(socketPath, { op: 'conversation.attach' })
  if (
    !isRecord(result) ||
    result.sessionId !== 'araya:main' ||
    typeof result.conversationId !== 'number' ||
    !Number.isSafeInteger(result.conversationId) ||
    typeof result.instanceId !== 'string' ||
    result.instanceId === ''
  ) {
    throw new Error('Araya Bridge が有効な main conversation identity を返しませんでした')
  }
  return { conversationId: result.conversationId, instanceId: result.instanceId }
}

type ConversationWatchHandlers = {
  /** ready フレーム受信直後 (購読確定)。 */
  onReady(): void
  /** entry 追記シグナル。changed フレームごとに呼ばれる。 */
  onChanged(): void
  /** エラー応答またはプロトコル違反。subscription をこのエラーで終了させる。 */
  onFatal(message: string): void
  /** 予期しない切断。呼び出し側が再接続する。 */
  onClosed(): void
}

/**
 * Araya Bridge の conversation.watch (長時間接続) を購読する。
 * フレーム: {ready:true,conversationId} → 以後 {changed:true,conversationId}。
 * エラー応答 ({ok:false,error:{code}}) は恒久的なので fatal として終了する。
 */
function connectConversationWatch(
  socketPath: string,
  conversationId: number,
  handlers: ConversationWatchHandlers,
) {
  if (!isAbsolute(socketPath) || Buffer.byteLength(socketPath, 'utf8') > MAX_SOCKET_PATH_BYTES) {
    throw new Error('Araya Bridge socket path が不正です')
  }
  const id = randomUUID()
  const socket = createConnection(socketPath)
  let chunks: Buffer[] = []
  let ready = false
  let finished = false

  function finishFatal(message: string) {
    if (finished) return
    finished = true
    socket.destroy()
    handlers.onFatal(message)
  }
  function finishClosed() {
    if (finished) return
    finished = true
    socket.destroy()
    handlers.onClosed()
  }

  function handleFrameLine(line: string) {
    if (line.trim() === '') return
    let response: unknown
    try {
      response = JSON.parse(line)
    } catch {
      return finishFatal('Araya Bridge の応答を読み取れませんでした')
    }
    if (
      !isRecord(response) ||
      response.version !== BRIDGE_PROTOCOL_VERSION ||
      response.id !== id ||
      typeof response.ok !== 'boolean'
    ) {
      return finishFatal('Araya Bridge の応答形式が不正です')
    }
    if (!response.ok) {
      return finishFatal(
        describeWatchErrorCode(
          (isRecord(response.error) && typeof response.error.code === 'string'
            ? response.error.code
            : 'bridge_request_failed'
          ).slice(0, 1_000),
        ),
      )
    }
    const result = response.result
    if (!isRecord(result)) return finishFatal('Araya Bridge の応答形式が不正です')
    if (!ready) {
      if (result.ready !== true || result.conversationId !== conversationId) {
        return finishFatal('Araya Bridge が有効な main conversation watch を返しませんでした')
      }
      ready = true
      handlers.onReady()
      return
    }
    if (result.changed === true && result.conversationId === conversationId) {
      handlers.onChanged()
    }
    // 予期されたフレーム以外は黙って無視する (watch は無害な拡張を許容する owner 実装がある)
  }

  socket.once('connect', () => {
    socket.write(
      `${JSON.stringify({
        version: BRIDGE_PROTOCOL_VERSION,
        id,
        op: 'conversation.watch',
        conversationId,
      })}\n`,
    )
  })
  socket.on('data', (chunk: Buffer) => {
    chunks.push(chunk)
    let buffered = Buffer.concat(chunks)
    for (;;) {
      const newlineIndex = buffered.indexOf(0x0a)
      // 接続は会話が続く限り切れないので、受信の合計ではなく 1 フレームごとに上限を見る
      if ((newlineIndex === -1 ? buffered.length : newlineIndex) > MAX_BRIDGE_RESPONSE_BYTES) {
        return finishFatal('Araya Bridge の応答上限を超えています')
      }
      if (newlineIndex === -1) break
      handleFrameLine(buffered.subarray(0, newlineIndex).toString('utf8'))
      buffered = buffered.subarray(newlineIndex + 1)
      if (finished) return
    }
    chunks = buffered.length > 0 ? [buffered] : []
  })
  socket.on('error', () => {
    return finishClosed()
  })
  socket.on('close', () => {
    return finishClosed()
  })

  return {
    close() {
      if (finished) return
      finished = true
      socket.destroy()
    },
  }
}

function describeWatchErrorCode(code: string) {
  switch (code) {
    case 'conversation_identity_changed':
      return 'Araya main conversation が切り替わりました。履歴を再読み込みしてください。'
    case 'history_watch_unavailable':
      return 'Araya Bridge が履歴 watch に対応していません (history_watch_unavailable)'
    case 'session_unavailable':
      return 'Araya main conversation が利用できません (session_unavailable)'
    default:
      return `Araya Bridge の履歴 watch を開始できませんでした: ${code}`
  }
}

export type MainConversationHandlerOptions = {
  /** Bridge watch 切断時の再接続待機時間。テストでは短縮する。 */
  readonly watchReconnectDelayMs?: number
}

export function registerMainConversationHandlers(
  server: PluginServerContext,
  socketPath: string,
  dbPath: string,
  options: MainConversationHandlerOptions = {},
) {
  server.handle(mainConversationHistoryRpc, async (input) => {
    const identity = await attachMainConversation(socketPath)
    if (
      (input.conversationId !== undefined && input.conversationId !== identity.conversationId) ||
      (input.instanceId !== undefined && input.instanceId !== identity.instanceId)
    ) {
      throw new Error('Araya main conversation が切り替わりました。履歴を再読み込みしてください。')
    }
    const { entries: fetchedEntries, warnings } = tailSession(dbPath, identity.conversationId, {
      limit: HISTORY_PAGE_SIZE + 1,
      beforeEntryId: input.beforeEntryId,
    })
    const hasMore = fetchedEntries.length > HISTORY_PAGE_SIZE
    return {
      ...identity,
      entries: hasMore ? fetchedEntries.slice(1) : fetchedEntries,
      hasMore,
      warnings,
    }
  })
  server.handle(mainConversationSubmitRpc, async (input) => {
    if (
      Buffer.byteLength(input.content, 'utf8') > MAX_CONTENT_BYTES ||
      !/^[A-Za-z0-9._:-]{1,128}$/u.test(input.requestId)
    ) {
      throw new Error('メッセージが長すぎるか、要求IDが不正です')
    }
    const identity = await attachMainConversation(socketPath)
    if (
      identity.conversationId !== input.conversationId ||
      identity.instanceId !== input.instanceId
    ) {
      throw new Error('Araya main conversation が切り替わりました。送信を中止しました。')
    }
    await requestBridge(socketPath, {
      op: 'conversation.submit',
      requestId: input.requestId,
      content: input.content,
      conversationId: identity.conversationId,
    })
    return { accepted: true }
  })
  server.handle(mainConversationStopRpc, async (input) => {
    const identity = await attachMainConversation(socketPath)
    if (
      identity.conversationId !== input.conversationId ||
      identity.instanceId !== input.instanceId
    ) {
      throw new Error('Araya main conversation が切り替わりました。停止を中止しました。')
    }
    const result = await requestBridge(socketPath, {
      op: 'control.execute',
      requestId: randomUUID(),
      commandName: 'araya',
      conversationId: identity.conversationId,
      subcommandGroup: null,
      subcommand: 'stop',
      options: {},
    })
    if (!isRecord(result) || typeof result.text !== 'string') {
      throw new Error('Araya Bridge の停止応答形式が不正です')
    }
    return { stopped: true as const }
  })
  server.handle(sessionStopRpc, async (input) => {
    const session = listSessions(dbPath, { now: Date.now() }).sessions.find((candidate) => {
      return candidate.conversationId === input.conversationId
    })
    if (
      session?.role !== 'child' ||
      session.parentConversationId !== input.parentConversationId ||
      (session.state !== 'running' && session.state !== 'waiting')
    ) {
      throw new Error('停止対象のchild sessionが見つからないか、すでに実行中ではありません。')
    }

    const result = await requestBridge(socketPath, {
      op: 'conversation.stop-child',
      conversationId: session.conversationId,
      ownerConversationId: input.parentConversationId,
    })
    if (!isRecord(result) || result.stopped !== true) {
      throw new Error('Araya Bridge のchild session停止応答形式が不正です')
    }
    return { stopped: true as const }
  })
  server.handle(sessionSteerRpc, async (input) => {
    const content = input.content.trim()
    if (content === '') {
      throw new Error('指示を入力してください')
    }
    if (Buffer.byteLength(content, 'utf8') > MAX_CONTENT_BYTES) {
      throw new Error('指示が長すぎます')
    }
    const session = listSessions(dbPath, { now: Date.now() }).sessions.find((candidate) => {
      return candidate.conversationId === input.conversationId
    })
    if (
      session?.role !== 'child' ||
      session.parentConversationId !== input.parentConversationId ||
      session.loopWork === null
    ) {
      throw new Error('指示を送る作業 session が見つかりません')
    }

    // 作業が終わったか、停止を要求済みかは、作業を動かしている Araya が受付と同時に確かめる
    const result = sessionSteerResultSchema.safeParse(
      await requestBridge(socketPath, {
        op: 'conversation.steer-worker',
        ownerConversationId: input.parentConversationId,
        requestId: session.loopWork.requestId,
        content,
      }),
    )
    if (!result.success) {
      throw new Error('Araya Bridge の応答形式が不正です')
    }
    return result.data
  })
  server.handle(mainConversationWatchRpc, async (input, context) => {
    if (input.conversationId === undefined || input.instanceId === undefined) {
      throw new Error(
        'Araya main conversation の identity がまだ確定していません。履歴の読み込み完了を待ってください。',
      )
    }
    const identity = await attachMainConversation(socketPath)
    if (
      input.conversationId !== identity.conversationId ||
      input.instanceId !== identity.instanceId
    ) {
      throw new Error('Araya main conversation が切り替わりました。履歴を再読み込みしてください。')
    }
    const { conversationId, instanceId } = identity
    // cache が持つ最新 entryId (履歴取得時点)。省略時は DB 側の最新を基準にする。
    let cursor = input.sinceEntryId ?? latestEntryId(dbPath, conversationId) ?? 0
    let flushing = false
    let flushQueued = false

    function failFlush(error: unknown) {
      return error instanceof Error ? error : new Error(String(error))
    }

    async function pushNewEntries() {
      if (flushing) {
        // flush 中の changed 通知はまとまり、完了後に一度だけ再実行する
        flushQueued = true
        return
      }
      flushing = true
      try {
        do {
          flushQueued = false
          let remaining = WATCH_MAX_ENTRIES_PER_FLUSH
          while (remaining > 0 && !context.signal.aborted) {
            const limit = Math.min(WATCH_PAGE_SIZE, remaining)
            const { entries, warnings } = tailEntriesAfter(dbPath, conversationId, cursor, {
              limit,
            })
            if (entries.length === 0) break
            const lastEntry = entries.at(-1)
            if (lastEntry === undefined) break
            cursor = lastEntry.entryId
            remaining -= entries.length
            await context.push({ conversationId, instanceId, entries, warnings })
            if (entries.length < limit) break
          }
        } while (flushQueued && !context.signal.aborted)
      } finally {
        flushing = false
      }
    }

    // subscription は切断 (abort) または恒久エラーまで解決しない Promise を返す。
    await new Promise<void>((resolve, reject) => {
      let connection: { close(): void } | null = null
      let reconnectTimer: NodeJS.Timeout | null = null
      let delay = options.watchReconnectDelayMs ?? WATCH_RECONNECT_DELAY_MS
      let finished = false

      function finishWatch(error?: Error) {
        if (finished) return
        finished = true
        if (reconnectTimer !== null) clearTimeout(reconnectTimer)
        reconnectTimer = null
        connection?.close()
        connection = null
        context.signal.removeEventListener('abort', onAbort)
        if (error === undefined) resolve()
        else reject(error)
      }
      function onAbort() {
        return finishWatch()
      }
      function scheduleReconnect() {
        if (finished || context.signal.aborted) return
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null
          delay = Math.min(delay * 2, WATCH_RECONNECT_MAX_DELAY_MS)
          connectWatch()
        }, delay)
      }
      function connectWatch() {
        if (finished || context.signal.aborted) return
        try {
          connection = connectConversationWatch(socketPath, conversationId, {
            onReady: () => {
              delay = options.watchReconnectDelayMs ?? WATCH_RECONNECT_DELAY_MS
              // watch は新規変更のみ通知し過去のものは再生しないため、
              // 切断前・切断中に commit された entry を ready 時点で DB からキャッチアップする。
              pushNewEntries().catch((error: unknown) => {
                return finishWatch(failFlush(error))
              })
            },
            onChanged: () => {
              pushNewEntries().catch((error: unknown) => {
                return finishWatch(failFlush(error))
              })
            },
            onFatal: (message) => {
              return finishWatch(new Error(message))
            },
            onClosed: scheduleReconnect,
          })
        } catch (error: unknown) {
          finishWatch(failFlush(error))
        }
      }

      context.signal.addEventListener('abort', onAbort, { once: true })
      if (context.signal.aborted) {
        finishWatch()
        return
      }
      connectWatch()
    })
  })
}
