import { randomUUID } from 'node:crypto'
import { createConnection } from 'node:net'
import { z } from 'zod'

import { getArayaBridgeSocketPath, validateArayaBridgeSocketPath } from './config'

const BRIDGE_PROTOCOL_VERSION = 1
const MAX_REQUEST_BYTES = 32 * 1024
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024
const BRIDGE_TIMEOUT_MS = 15_000

const bridgeQuestionSchema = z
  .object({
    questionId: z.string().min(1).max(128),
    question: z.string().max(1200),
    context: z.string().max(6000),
    allowFreeText: z.boolean(),
    choices: z
      .array(
        z
          .object({
            id: z.string().min(1).max(80),
            label: z.string().max(180),
            meaning: z.string().max(2000),
          })
          .strict(),
      )
      .max(12),
  })
  .strict()

const bridgeGroupSchema = z
  .object({
    workGroupId: z.string().min(1).max(128),
    revision: z.number().int().positive(),
    target: z
      .object({
        repositoryId: z.string().min(1).max(256),
        repository: z.string().min(1).max(512),
        branch: z.string().min(1).max(512),
        headSha: z.string().min(1).max(128),
        pullRequestUrl: z.string().max(2048).nullable(),
      })
      .strict(),
    questions: z.array(bridgeQuestionSchema).min(1).max(12),
    createdAt: z.number().int().nonnegative().safe(),
  })
  .strict()

type WorkGroupAnswer = {
  questionId: string
  choiceId: string | null
  text: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function requestBridge(
  operation: 'decision.work-groups.list' | 'decision.work-groups.answer',
  payload: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const socketPath = getArayaBridgeSocketPath()
  if (!validateArayaBridgeSocketPath(socketPath))
    throw new Error('Araya Bridge のsocket pathが不正です。')

  const requestId = randomUUID()
  const frame = `${JSON.stringify({
    version: BRIDGE_PROTOCOL_VERSION,
    id: requestId,
    op: operation,
    ...payload,
  })}\n`
  if (Buffer.byteLength(frame, 'utf8') > MAX_REQUEST_BYTES) {
    throw new Error('Araya Bridgeへの要求が上限を超えています。')
  }

  return await new Promise((resolve, reject) => {
    const socket = createConnection(socketPath)
    const chunks: Buffer[] = []
    let responseBytes = 0
    let settled = false
    const fail = (error: Error) => {
      if (settled) return
      settled = true
      socket.destroy()
      reject(error)
    }

    socket.setTimeout(BRIDGE_TIMEOUT_MS, () => {
      return fail(new Error('Araya Bridgeの応答がタイムアウトしました。'))
    })
    socket.once('connect', () => {
      return socket.write(frame)
    })
    socket.on('data', (chunk: Buffer) => {
      responseBytes += chunk.byteLength
      if (responseBytes > MAX_RESPONSE_BYTES) {
        fail(new Error('Araya Bridgeの応答が上限を超えています。'))
        return
      }
      chunks.push(chunk)
    })
    socket.once('error', (error) => {
      return fail(new Error(`Araya Bridgeに接続できませんでした: ${error.message}`))
    })
    socket.once('end', () => {
      if (settled) return
      let response: unknown
      try {
        response = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        fail(new Error('Araya Bridgeの応答を読み取れませんでした。'))
        return
      }
      if (
        !isRecord(response) ||
        response.version !== BRIDGE_PROTOCOL_VERSION ||
        response.id !== requestId ||
        typeof response.ok !== 'boolean'
      ) {
        fail(new Error('Araya Bridgeの応答形式が不正です。'))
        return
      }
      if (!response.ok) {
        const error =
          isRecord(response.error) && typeof response.error.code === 'string'
            ? response.error.code
            : 'araya_bridge_request_failed'
        fail(new Error(error))
        return
      }
      if (!isRecord(response.result)) {
        fail(new Error('Araya Bridgeの応答形式が不正です。'))
        return
      }
      settled = true
      resolve(response.result)
    })
    socket.once('close', () => {
      if (!settled) fail(new Error('Araya Bridgeの接続が応答前に終了しました。'))
    })
  })
}

export async function readWorkGroupDecisionItems(): Promise<{
  items: Array<{
    id: string
    kind: 'work-group-decision'
    workGroupId: string
    revision: number
    target: { repository: string; pullRequestUrl: string | null; branch: string; headSha: string }
    questions: Array<z.output<typeof bridgeQuestionSchema>>
    createdAt: string
  }>
  warnings: string[]
}> {
  try {
    const result = await requestBridge('decision.work-groups.list')
    if (!Array.isArray(result.groups)) throw new Error('Araya Bridgeの応答形式が不正です。')
    const groups = result.groups.map((value) => {
      return bridgeGroupSchema.parse(value)
    })
    return {
      items: groups.map((group) => {
        return {
          id: `work-group:${group.workGroupId}`,
          kind: 'work-group-decision' as const,
          workGroupId: group.workGroupId,
          revision: group.revision,
          target: {
            repository: group.target.repository,
            pullRequestUrl: group.target.pullRequestUrl,
            branch: group.target.branch,
            headSha: group.target.headSha,
          },
          questions: group.questions,
          createdAt: new Date(group.createdAt).toISOString(),
        }
      }),
      warnings: [],
    }
  } catch (error) {
    if (error instanceof Error && error.message === 'unsupported_operation') {
      return {
        items: [],
        warnings: ['Araya Bridgeが作業グループ操作に未対応です。Araya側を更新してください。'],
      }
    }
    return {
      items: [],
      warnings: [
        '作業グループの確認待ちをAraya Bridgeから読み込めませんでした。接続状態を確認してください。',
      ],
    }
  }
}

export async function answerWorkGroupDecision(input: {
  workGroupId: string
  expectedRevision: number
  answerRequestId: string
  answers: readonly WorkGroupAnswer[]
}): Promise<{ answered: true; answerSetId: string; created: boolean }> {
  const result = await requestBridge('decision.work-groups.answer', {
    workGroupId: input.workGroupId,
    expectedRevision: input.expectedRevision,
    answerRequestId: input.answerRequestId,
    answers: input.answers,
  })
  if (
    result.answered !== true ||
    typeof result.answerSetId !== 'string' ||
    typeof result.created !== 'boolean'
  ) {
    throw new Error('Araya Bridgeの回答結果が不正です。')
  }
  return { answered: true, answerSetId: result.answerSetId, created: result.created }
}
