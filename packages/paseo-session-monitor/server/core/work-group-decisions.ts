import { randomUUID } from 'node:crypto'
import { createConnection } from 'node:net'
import { isAbsolute } from 'node:path'
import { z } from 'zod'

import {
  workGroupDecisionAnswerInputSchema,
  workGroupDecisionItemSchema,
  type WorkGroupDecisionItem,
  type WorkGroupDecisionAnswerInput,
} from '../../shared/monitor.ts'
import { typed } from '../../shared/core/typed.ts'
import { redactSecrets } from '@araya/shared/redaction'

const BRIDGE_PROTOCOL_VERSION = 1
const MAX_BRIDGE_REQUEST_BYTES = 32 * 1024
const MAX_BRIDGE_RESPONSE_BYTES = 4 * 1024 * 1024
const MAX_BRIDGE_SOCKET_PATH_BYTES = 100
const BRIDGE_TIMEOUT_MS = 15_000

type WorkGroupAnswer = WorkGroupDecisionAnswerInput['answers'][number]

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// 返り値の型を書かずに、answered を boolean へ広げない
function asAnswerResult(result: { answered: true; answerSetId: string; created: boolean }) {
  return result
}

async function requestBridge(
  socketPath: string,
  operation: 'decision.work-groups.list' | 'decision.work-groups.answer',
  payload: Record<string, unknown> = {},
) {
  if (
    !isAbsolute(socketPath) ||
    Buffer.byteLength(socketPath, 'utf8') > MAX_BRIDGE_SOCKET_PATH_BYTES
  ) {
    throw new Error('Araya Bridge のsocket pathが不正です')
  }

  const requestId = randomUUID()
  const frame = `${JSON.stringify({
    version: BRIDGE_PROTOCOL_VERSION,
    id: requestId,
    op: operation,
    ...payload,
  })}\n`
  if (Buffer.byteLength(frame, 'utf8') > MAX_BRIDGE_REQUEST_BYTES) {
    throw new Error('Araya Bridgeへの作業グループ要求が上限を超えています')
  }

  return await new Promise<Record<string, unknown>>((resolve, reject) => {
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
      return fail('Araya Bridgeの応答がタイムアウトしました')
    })
    socket.once('connect', () => {
      return socket.write(frame)
    })
    socket.on('data', (chunk: Buffer) => {
      responseBytes += chunk.byteLength
      if (responseBytes > MAX_BRIDGE_RESPONSE_BYTES) {
        fail('Araya Bridgeの応答が上限を超えています')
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
        fail('Araya Bridgeの応答を読み取れませんでした')
        return
      }
      if (
        !isRecord(response) ||
        response.version !== BRIDGE_PROTOCOL_VERSION ||
        response.id !== requestId ||
        typeof response.ok !== 'boolean'
      ) {
        fail('Araya Bridgeの応答形式が不正です')
        return
      }
      if (!response.ok) {
        const error = isRecord(response.error) ? response.error : {}
        fail(
          typeof error.code === 'string' ? error.code.slice(0, 1_000) : 'work_group_request_failed',
        )
        return
      }
      if (!isRecord(response.result)) {
        fail('Araya Bridgeの応答形式が不正です')
        return
      }
      settled = true
      resolve(response.result)
    })
    socket.once('error', () => {
      return fail('Araya Bridgeに接続できませんでした')
    })
    socket.once('close', () => {
      return fail('Araya Bridgeの接続が応答前に終了しました')
    })
  })
}

type WorkGroupDecisionsReadResult = {
  available: boolean
  items: WorkGroupDecisionItem[]
  warnings: string[]
}

export async function readWorkGroupDecisionsThroughBridge(socketPath: string) {
  try {
    const result = await requestBridge(socketPath, 'decision.work-groups.list')
    if (!Array.isArray(result.groups)) throw new Error('invalid_work_group_list')
    return typed<WorkGroupDecisionsReadResult>({
      available: true,
      items: result.groups
        .map((value) => {
          return bridgeGroupSchema.parse(value)
        })
        .map((group) => {
          // Bridge の検査が通ったあとで、画面に出る文だけを伏せる。id は識別子なのでそのまま残す
          return workGroupDecisionItemSchema.parse({
            id: `work-group:${group.workGroupId}`,
            kind: 'work-group-decision',
            workGroupId: group.workGroupId,
            revision: group.revision,
            target: {
              repository: redactSecrets(group.target.repository),
              pullRequestUrl:
                group.target.pullRequestUrl === null
                  ? null
                  : redactSecrets(group.target.pullRequestUrl),
              branch: group.target.branch,
              headSha: group.target.headSha,
            },
            questions: group.questions.map((question) => {
              return {
                ...question,
                question: redactSecrets(question.question),
                context: redactSecrets(question.context),
                choices: question.choices.map((choice) => {
                  return {
                    ...choice,
                    label: redactSecrets(choice.label),
                    meaning: redactSecrets(choice.meaning),
                  }
                }),
              }
            }),
            createdAt: new Date(group.createdAt).toISOString(),
          })
        }),
      warnings: [],
    })
  } catch (error) {
    return typed<WorkGroupDecisionsReadResult>({
      available: false,
      items: [],
      warnings: [
        error instanceof Error && error.message === 'unsupported_operation'
          ? 'Araya Bridgeが作業グループ操作に未対応です。Araya側を更新してください。'
          : '作業グループの確認待ちをAraya Bridgeから読み込めませんでした。接続状態を確認してください。',
      ],
    })
  }
}

export async function answerWorkGroupDecisionThroughBridge(
  socketPath: string,
  input: WorkGroupDecisionAnswerInput,
) {
  const validatedInput = workGroupDecisionAnswerInputSchema.parse(input)
  const result = await requestBridge(socketPath, 'decision.work-groups.answer', {
    workGroupId: validatedInput.workGroupId,
    expectedRevision: validatedInput.expectedRevision,
    answerRequestId: validatedInput.answerRequestId,
    answers: validatedInput.answers satisfies WorkGroupAnswer[],
  })
  if (
    result.answered !== true ||
    typeof result.answerSetId !== 'string' ||
    result.answerSetId.length === 0 ||
    typeof result.created !== 'boolean'
  ) {
    throw new Error('Araya Bridgeの作業グループ回答結果が不正です')
  }
  return asAnswerResult({
    answered: true,
    answerSetId: result.answerSetId,
    created: result.created,
  })
}
