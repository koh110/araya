import { randomUUID } from 'node:crypto'
import { createConnection } from 'node:net'
import { isDecisionInboxDeliveryStatus, type DecisionInboxAnswerResult } from '@araya/shared'
import { redactSecrets } from '@araya/shared/redaction'
import { isAbsolute } from 'node:path'
import {
  decisionInboxArchiveSnapshotSchema,
  decisionInboxSnapshotSchema,
  type DecisionInboxArchiveSnapshot,
  type DecisionInboxSnapshot,
} from '../../shared/monitor.ts'

const BRIDGE_PROTOCOL_VERSION = 1
const MAX_BRIDGE_REQUEST_BYTES = 32 * 1024
const MAX_BRIDGE_RESPONSE_BYTES = 4 * 1024 * 1024
const MAX_BRIDGE_SOCKET_PATH_BYTES = 100
const BRIDGE_TIMEOUT_MS = 15_000
const MAX_INBOX_LIMIT = 20

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Bridge の検査が通ったあとで、画面に出る文だけを伏せる。id・choice の id・reply は識別子なのでそのまま残す
type DecisionInboxDisplayItem =
  | DecisionInboxSnapshot['items'][number]
  | DecisionInboxSnapshot['answered'][number]

function redactDecisionItem(
  item: DecisionInboxSnapshot['items'][number],
): DecisionInboxSnapshot['items'][number]
function redactDecisionItem(
  item: DecisionInboxSnapshot['answered'][number],
): DecisionInboxSnapshot['answered'][number]
function redactDecisionItem(
  item: DecisionInboxArchiveSnapshot['items'][number]['item'],
): DecisionInboxArchiveSnapshot['items'][number]['item']
function redactDecisionItem(item: DecisionInboxDisplayItem): DecisionInboxDisplayItem {
  return {
    ...item,
    title: redactSecrets(item.title),
    question: redactSecrets(item.question),
    context: redactSecrets(item.context),
    choices: item.choices.map((choice) => {
      return { ...choice, label: redactSecrets(choice.label) }
    }),
    ...(item.questions === undefined
      ? {}
      : {
          questions: item.questions.map((question) => {
            return {
              ...question,
              ask: redactSecrets(question.ask),
              choices: question.choices.map((choice) => {
                return { ...choice, meaning: redactSecrets(choice.meaning) }
              }),
              answer:
                question.answer === null
                  ? null
                  : {
                      ...question.answer,
                      text: redactSecrets(question.answer.text),
                      delivery: {
                        ...question.answer.delivery,
                        lastError:
                          question.answer.delivery.lastError === null
                            ? null
                            : redactSecrets(question.answer.delivery.lastError),
                      },
                    },
            }
          }),
        }),
  }
}

function redactDecisionInboxSnapshot(snapshot: DecisionInboxSnapshot): DecisionInboxSnapshot {
  return {
    ...snapshot,
    items: snapshot.items.map((item) => {
      return redactDecisionItem(item)
    }),
    answered: snapshot.answered.map((item) => {
      return redactDecisionItem(item)
    }),
    sources: snapshot.sources.map((source) => {
      return { ...source, warnings: source.warnings.map(redactSecrets) }
    }),
  }
}

function redactDecisionInboxArchiveSnapshot(
  snapshot: DecisionInboxArchiveSnapshot,
): DecisionInboxArchiveSnapshot {
  return {
    ...snapshot,
    items: snapshot.items.map((entry) => {
      return { ...entry, item: redactDecisionItem(entry.item) }
    }),
  }
}

export async function readDecisionInboxThroughBridge(
  socketPath: string,
  input: { cursor: string | null; limit: number },
) {
  if (
    !isAbsolute(socketPath) ||
    Buffer.byteLength(socketPath, 'utf8') > MAX_BRIDGE_SOCKET_PATH_BYTES ||
    !Number.isInteger(input.limit) ||
    input.limit < 1 ||
    input.limit > MAX_INBOX_LIMIT ||
    (input.cursor !== null && Buffer.byteLength(input.cursor, 'utf8') > 4 * 1024)
  ) {
    throw new Error('判断待ち一覧の要求が不正です')
  }

  const requestId = randomUUID()
  const frame = `${JSON.stringify({
    version: BRIDGE_PROTOCOL_VERSION,
    id: requestId,
    op: 'decision.inbox',
    cursor: input.cursor,
    limit: input.limit,
  })}\n`
  if (Buffer.byteLength(frame, 'utf8') > MAX_BRIDGE_REQUEST_BYTES) {
    throw new Error('判断待ち一覧の要求が Araya Bridge の上限を超えています')
  }

  return await new Promise<DecisionInboxSnapshot>((resolve, reject) => {
    const socket = createConnection(socketPath)
    const chunks: Buffer[] = []
    let responseBytes = 0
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
      responseBytes += chunk.byteLength
      if (responseBytes > MAX_BRIDGE_RESPONSE_BYTES) {
        fail('Araya Bridge の応答が上限を超えています')
        return
      }
      chunks.push(chunk)
    })
    socket.once('end', () => {
      if (settled) return
      let response: unknown
      try {
        response = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        fail('Araya Bridge の応答を読み取れませんでした')
        return
      }
      if (
        !isRecord(response) ||
        response.version !== BRIDGE_PROTOCOL_VERSION ||
        response.id !== requestId ||
        typeof response.ok !== 'boolean'
      ) {
        fail('Araya Bridge の応答形式が不正です')
        return
      }
      if (!response.ok) {
        const error = isRecord(response.error) ? response.error : {}
        fail(
          (typeof error.code === 'string' ? error.code : 'decision_inbox_unavailable').slice(
            0,
            1_000,
          ),
        )
        return
      }
      const parsed = decisionInboxSnapshotSchema.safeParse(response.result)
      if (!parsed.success) {
        fail('Araya Bridge の判断待ち一覧が不正です')
        return
      }
      settled = true
      resolve(redactDecisionInboxSnapshot(parsed.data))
    })
    socket.once('error', () => {
      return fail('Araya Bridge に接続できませんでした')
    })
    socket.once('close', () => {
      return fail('Araya Bridge が応答前に接続を閉じました')
    })
  })
}

export async function readDecisionInboxArchiveThroughBridge(
  socketPath: string,
  input: { cursor: string | null; limit: number },
) {
  if (
    !isAbsolute(socketPath) ||
    Buffer.byteLength(socketPath, 'utf8') > MAX_BRIDGE_SOCKET_PATH_BYTES ||
    !Number.isInteger(input.limit) ||
    input.limit < 1 ||
    input.limit > MAX_INBOX_LIMIT ||
    (input.cursor !== null && Buffer.byteLength(input.cursor, 'utf8') > 4 * 1024)
  ) {
    throw new Error('判断待ちアーカイブの要求が不正です')
  }

  const requestId = randomUUID()
  const frame = `${JSON.stringify({
    version: BRIDGE_PROTOCOL_VERSION,
    id: requestId,
    op: 'decision.inbox.archive.list',
    cursor: input.cursor,
    limit: input.limit,
  })}\n`
  if (Buffer.byteLength(frame, 'utf8') > MAX_BRIDGE_REQUEST_BYTES) {
    throw new Error('判断待ちアーカイブの要求が Araya Bridge の上限を超えています')
  }

  return await new Promise<DecisionInboxArchiveSnapshot>((resolve, reject) => {
    const socket = createConnection(socketPath)
    const chunks: Buffer[] = []
    let responseBytes = 0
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
      responseBytes += chunk.byteLength
      if (responseBytes > MAX_BRIDGE_RESPONSE_BYTES) {
        fail('Araya Bridge の応答が上限を超えています')
        return
      }
      chunks.push(chunk)
    })
    socket.once('end', () => {
      if (settled) return
      let response: unknown
      try {
        response = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        fail('Araya Bridge の応答を読み取れませんでした')
        return
      }
      if (
        !isRecord(response) ||
        response.version !== BRIDGE_PROTOCOL_VERSION ||
        response.id !== requestId ||
        typeof response.ok !== 'boolean'
      ) {
        fail('Araya Bridge の応答形式が不正です')
        return
      }
      if (!response.ok) {
        const error = isRecord(response.error) ? response.error : {}
        fail(
          (typeof error.code === 'string'
            ? error.code
            : 'decision_inbox_archive_unavailable'
          ).slice(0, 1_000),
        )
        return
      }
      const parsed = decisionInboxArchiveSnapshotSchema.safeParse(response.result)
      if (!parsed.success) {
        fail('Araya Bridge の判断待ちアーカイブが不正です')
        return
      }
      settled = true
      resolve(redactDecisionInboxArchiveSnapshot(parsed.data))
    })
    socket.once('error', () => {
      return fail('Araya Bridge に接続できませんでした')
    })
    socket.once('close', () => {
      return fail('Araya Bridge が応答前に接続を閉じました')
    })
  })
}

export async function archiveDecisionInboxThroughBridge(socketPath: string, itemId: string) {
  if (
    !isAbsolute(socketPath) ||
    Buffer.byteLength(socketPath, 'utf8') > MAX_BRIDGE_SOCKET_PATH_BYTES ||
    itemId.length < 1 ||
    Buffer.byteLength(itemId, 'utf8') > 512
  ) {
    throw new Error('期限切れの判断待ちアーカイブ要求が不正です')
  }

  const requestId = randomUUID()
  const frame = `${JSON.stringify({
    version: BRIDGE_PROTOCOL_VERSION,
    id: requestId,
    op: 'decision.inbox.archive',
    itemId,
  })}\n`
  if (Buffer.byteLength(frame, 'utf8') > MAX_BRIDGE_REQUEST_BYTES) {
    throw new Error('期限切れの判断待ちアーカイブ要求が Araya Bridge の上限を超えています')
  }

  return await new Promise<void>((resolve, reject) => {
    const socket = createConnection(socketPath)
    const chunks: Buffer[] = []
    let responseBytes = 0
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
      responseBytes += chunk.byteLength
      if (responseBytes > MAX_BRIDGE_RESPONSE_BYTES) {
        fail('Araya Bridge の応答が上限を超えています')
        return
      }
      chunks.push(chunk)
    })
    socket.once('end', () => {
      if (settled) return
      let response: unknown
      try {
        response = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        fail('Araya Bridge の応答を読み取れませんでした')
        return
      }
      if (
        !isRecord(response) ||
        response.version !== BRIDGE_PROTOCOL_VERSION ||
        response.id !== requestId ||
        typeof response.ok !== 'boolean'
      ) {
        fail('Araya Bridge の応答形式が不正です')
        return
      }
      if (!response.ok) {
        const error = isRecord(response.error) ? response.error : {}
        fail(
          (typeof error.code === 'string' ? error.code : 'decision_inbox_archive_failed').slice(
            0,
            1_000,
          ),
        )
        return
      }
      if (!isRecord(response.result) || response.result.archived !== true) {
        fail('Araya Bridge の判断待ちアーカイブ結果が不正です')
        return
      }
      settled = true
      resolve()
    })
    socket.once('error', () => {
      return fail('Araya Bridge に接続できませんでした')
    })
    socket.once('close', () => {
      return fail('Araya Bridge が応答前に接続を閉じました')
    })
  })
}

export async function answerDecisionInboxThroughBridge(
  socketPath: string,
  input: {
    itemId: string
    questionId: string
    choiceId: string | null
    text: string
    correctsAnswerId: string | null
    requestId: string
  },
) {
  if (
    !isAbsolute(socketPath) ||
    Buffer.byteLength(socketPath, 'utf8') > MAX_BRIDGE_SOCKET_PATH_BYTES ||
    Buffer.byteLength(input.itemId, 'utf8') > 512 ||
    Buffer.byteLength(input.questionId, 'utf8') > 512 ||
    Buffer.byteLength(input.text, 'utf8') > 16_000 ||
    input.itemId.length === 0 ||
    input.questionId.length === 0
  )
    throw new Error('回答要求が不正です')
  const id = randomUUID()
  const frame = `${JSON.stringify({ version: BRIDGE_PROTOCOL_VERSION, id, op: 'decision.inbox.answer', ...input })}\n`
  return await new Promise<DecisionInboxAnswerResult>((resolve, reject) => {
    const socket = createConnection(socketPath)
    const chunks: Buffer[] = []
    let settled = false
    function fail(message: string) {
      if (!settled) {
        settled = true
        socket.destroy()
        reject(new Error(message))
      }
    }
    socket.setTimeout(BRIDGE_TIMEOUT_MS, () => {
      fail('回答の配送がタイムアウトしました')
    })
    socket.once('connect', () => {
      socket.write(frame)
    })
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
    })
    socket.once('end', () => {
      try {
        const response: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        // Bridge が回答を受け付けなかったときは、UI が次にすることを案内できるよう理由コードを返す
        if (isRecord(response) && response.id === id && response.ok === false) {
          const error = isRecord(response.error) ? response.error : {}
          return fail(
            typeof error.code === 'string'
              ? error.code.slice(0, 1_000)
              : 'decision_inbox_answer_failed',
          )
        }
        if (
          !isRecord(response) ||
          response.id !== id ||
          response.ok !== true ||
          !isRecord(response.result) ||
          typeof response.result.answerId !== 'string' ||
          !isDecisionInboxDeliveryStatus(response.result.deliveryStatus)
        )
          return fail('回答結果が不正です')
        settled = true
        resolve({
          answerId: response.result.answerId,
          deliveryStatus: response.result.deliveryStatus,
        })
      } catch {
        fail('回答結果を読み取れませんでした')
      }
    })
    socket.once('error', () => {
      fail('Araya Bridge に接続できませんでした')
    })
  })
}
