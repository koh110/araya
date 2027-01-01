import { createHash } from 'node:crypto'
import type { DecisionInboxAnswerResult } from '@araya/shared'
import { redactSecretValue, redactSecrets } from '@araya/shared/redaction'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createConnection, createServer, type Server, type Socket } from 'node:net'

import type {
  ArayaAgentHistory,
  ArayaAgentSession,
  ArayaAgentSubmissionProjection,
  ArayaAgentSubmissionReceipt,
  ArayaAgentSubmissionStatus,
} from '../agent/host.ts'
import type { ProgressActivity } from '../agent/progress.ts'
import type { LoopRun } from '../loop/model.ts'
import { LOOP_GOAL_IDENTITY_PATTERN, LOOP_GOAL_KEY_PATTERN } from '../loop/model.ts'
import { prepareGoalDeletion, purgeGoal, setGoalStatus } from '../loop/store.ts'
import type { LoopGoalDeletionExpectation } from '../loop/store.ts'
import {
  DECISION_INBOX_DEFAULT_LIMIT,
  DECISION_INBOX_MAX_LIMIT,
  decisionInboxAnswerErrorCodeOf,
} from '../decision-inbox.ts'
import type {
  DecisionInboxAnswer,
  DecisionInboxAnswerInput,
  DecisionInboxArchiveSnapshot,
  DecisionInboxSnapshot,
} from '../decision-inbox.ts'
import type { NotificationHistory } from '../notifications/store.ts'
import type { WorkGroupAnswer, WorkGroupDecisionProjection } from '../agent/work-groups.ts'

const FRONTEND_BRIDGE_PROTOCOL_VERSION = 1
export const FRONTEND_BRIDGE_MAX_REQUEST_BYTES = 32 * 1024
const MAX_LOOP_STATE_JSON_FRAME_BYTES = 5 * 1024 * 1024 * 6 + 16 * 1024
const FRONTEND_BRIDGE_MAX_CHILD_ACTIVITIES = 64
const FRONTEND_BRIDGE_MAX_CONTENT_BYTES = 6 * 1024
const MAX_LOOP_GOAL_UPDATE_OPTION_BYTES = 16 * 1024
const MAX_LOOP_REVIEW_AT_INPUT_BYTES = 64
const LOOP_GOAL_UPDATE_RECEIPT_CAPABILITY = 'loop.goal.update.receipt.v1'
const LOOP_GOAL_DELETE_RECEIPT_CAPABILITY = 'loop.goal.delete.receipt.v1'
const SOCKET_PATH_MAX_BYTES = 100
const SOCKET_IDLE_TIMEOUT_MS = 5_000
const SOCKET_PROBE_TIMEOUT_MS = 500
const MAX_HISTORY_ITEMS = 10
const DEFAULT_HISTORY_ITEMS = 3
const MAX_LOOP_HISTORY_ITEMS = 5
const MAX_DECISION_INBOX_CURSOR_BYTES = 4 * 1024
// 回答の自由記述（2,000 文字）を UTF-8 で受けられる大きさ。文字数の上限は source 側の回答処理が見る
const MAX_DECISION_INBOX_ANSWER_TEXT_BYTES = 8 * 1024
const MAX_NOTIFICATION_HISTORY_ITEMS = 100
const MAX_SUBMISSION_WAIT_MS = 10_000
const MAX_RETAINED_SUBMISSIONS = 128
const MAX_ACTIVE_SUBMISSIONS = 32
const MAX_BRIDGE_CLIENTS = 32
const MAX_BRIDGE_WATCH_CLIENTS = 8
const MAX_BRIDGE_CONNECTIONS = MAX_BRIDGE_CLIENTS + MAX_BRIDGE_WATCH_CLIENTS
const MAX_LOOP_HISTORY_REASON_BYTES = 300
const MAX_LOOP_HISTORY_SUMMARY_BYTES = 700
const DURABLE_STATUS_POLL_INTERVAL_MS = 250
const BRIDGE_DIRECTORY_MODE = 0o700
const BRIDGE_SOCKET_MODE = 0o600
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u
const TRANSCRIPT_CURSOR_PATTERN = /^\d+:(?:-1|\d+)(?::\d+)?$/u
const TRANSCRIPT_HISTORY_CURSOR_PATTERN = /^\d+:(?:-1|\d+)(?::\d+)?(?::t:\d+)?$/u
const LOOP_HISTORY_CURSOR_PATTERN = /^loop:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u

/** @internal Keep over-capacity sockets outside both pools until their close event. */
export function classifyBridgeClient<T>(
  socket: T,
  kind: 'rpc' | 'history-watch',
  clients: ReadonlySet<T>,
  historyWatchClients: Set<T>,
  unclassifiedClients: Set<T>,
) {
  const ordinaryClientCount = clients.size - historyWatchClients.size - unclassifiedClients.size

  if (kind === 'history-watch') {
    if (
      historyWatchClients.size >= MAX_BRIDGE_WATCH_CLIENTS ||
      ordinaryClientCount > MAX_BRIDGE_CLIENTS
    ) {
      return false
    }

    unclassifiedClients.delete(socket)
    historyWatchClients.add(socket)
    return true
  }

  if (ordinaryClientCount >= MAX_BRIDGE_CLIENTS) {
    return false
  }

  unclassifiedClients.delete(socket)
  return true
}

type FrontendBridgeSession = Pick<
  ArayaAgentSession,
  | 'describe'
  | 'history'
  | 'submissionStatus'
  | 'subscribeHistory'
  | 'stopChildConversation'
  | 'steerWorker'
  | 'currentModel'
  | 'listModels'
>
type FrontendBridgeSessionDescription = ReturnType<FrontendBridgeSession['describe']>
type ProgressView = {
  operation: ProgressActivity['operation']
  phaseStartedAtMs: number | null
  phaseStartedAtIsEstimated: boolean
}
type BridgeRequest =
  | { version: 1; id: string; op: 'bridge.status' }
  | { version: 1; id: string; op: 'conversation.attach' }
  | {
      version: 1
      id: string
      op: 'conversation.stop-child'
      conversationId: number
      ownerConversationId: number
    }
  | {
      version: 1
      id: string
      op: 'conversation.steer-worker'
      ownerConversationId: number
      // 作業を始めた依頼の ID。同じ依頼は同じ作業 session を指す
      requestId: string
      content: string
    }
  | { version: 1; id: string; op: 'conversation.watch'; conversationId?: number }
  | { version: 1; id: string; op: 'conversation.model'; includeAvailable: boolean }
  | {
      version: 1
      id: string
      op: 'control.execute'
      requestId: string
      commandName: 'araya' | 'loop'
      conversationId?: number
      subcommandGroup: string | null
      subcommand: string
      options: Record<string, string | number | boolean>
    }
  | { version: 1; id: string; op: 'loop.state-json.read'; statePath: string }
  | {
      version: 1
      id: string
      op: 'loop.state-json.write'
      statePath: string
      json: string
      expectedRevision: string
    }
  | { version: 1; id: string; op: 'loop.goal.pause'; key: string }
  | { version: 1; id: string; op: 'loop.goal.resume'; key: string }
  | {
      version: 1
      id: string
      op: 'loop.goal.delete.prepare'
      key: string
      requiredCapability: typeof LOOP_GOAL_DELETE_RECEIPT_CAPABILITY
    }
  | {
      version: 1
      id: string
      op: 'loop.goal.delete.retire' | 'loop.goal.delete.purge'
      key: string
      identity: string
      revision: string
      requiredCapability: typeof LOOP_GOAL_DELETE_RECEIPT_CAPABILITY
    }
  | { version: 1; id: string; op: 'loop.history'; cursor: string | null; limit: number }
  | { version: 1; id: string; op: 'decision.inbox'; cursor: string | null; limit: number }
  | { version: 1; id: string; op: 'decision.work-groups.list' }
  | ({ version: 1; id: string; op: 'decision.work-groups.answer' } & {
      workGroupId: string
      expectedRevision: number
      answerRequestId: string
      answers: readonly WorkGroupAnswer[]
    })
  | { version: 1; id: string; op: 'notifications.history'; cursor: number | null; limit: number }
  | {
      version: 1
      id: string
      op: 'decision.inbox.archive.list'
      cursor: string | null
      limit: number
    }
  | { version: 1; id: string; op: 'decision.inbox.archive'; itemId: string }
  | ({ version: 1; id: string; op: 'decision.inbox.answer' } & DecisionInboxAnswerInput)
  | {
      version: 1
      id: string
      op: 'conversation.history'
      cursor: string | null
      limit: number
      includeTools?: boolean
      chunkLargeItems?: boolean
    }
  | {
      version: 1
      id: string
      op: 'conversation.submit'
      requestId: string
      content: string
      conversationId?: number
    }
  | {
      version: 1
      id: string
      op: 'conversation.wait'
      requestId: string
      waitMs: number
      conversationId?: number
      includeResult?: boolean
    }
type BridgeResponse =
  | {
      version: 1
      id: string | null
      ok: true
      result: Record<string, unknown>
    }
  | {
      version: 1
      id: string | null
      ok: false
      // message は原因表示用（command handler の validation message など）。code は機械判定で
      // 従来どおり。message は無いとき { code } のみのまま（wire format は後方互換）
      error: { code: string; message?: string }
    }
type BridgeSubmissionState = {
  requestId: string
  contentDigest: string
  status: 'queued' | 'accepted' | 'done' | 'failed'
  receipt?: ArayaAgentSubmissionReceipt
  result?: string
  userItemId?: string
  userText?: string
  assistantText?: string
  resultItemId?: string
  errorCode?: string
  acceptanceResponders: Map<Socket, string>
  waiters: Set<() => void>
}
type LoopHistoryRun = Pick<
  LoopRun,
  | 'occurrenceKey'
  | 'plannedAt'
  | 'decidedAt'
  | 'source'
  | 'decision'
  | 'reason'
  | 'summary'
  | 'goalKeys'
  | 'missedOccurrences'
  | 'dispatched'
>
type SocketIdentity = { dev: number; ino: number }
type BridgeState = 'new' | 'starting' | 'listening' | 'closed'

export type FrontendBridge = {
  readonly socketPath: string
  start(signal?: AbortSignal): Promise<void>
  stopAccepting(): void
  close(): Promise<void>
}

// control.execute の結果。text は常に返り、card は構造化表示を持つ edge（Paseo plugin 等）向けの
// 追加 payload。中身の検証は受け手（plugin 側 schema）の責任で、bridge は透過的に転送する
export type FrontendBridgeControlResult = {
  text: string
  card?: Record<string, unknown>
}

export function frontendBridgeSocketPath(dataDir: string) {
  return path.join(dataDir, 'frontend', 'bridge.sock')
}

export function frontendBridgeErrorCode(error: unknown) {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string' &&
    /^[A-Z0-9_]+$/u.test(error.code)
  ) {
    return error.code
  }

  return 'UNKNOWN'
}

function bridgeError(code: string) {
  return Object.assign(new Error(code), { code })
}

function isErrno(error: unknown, code: string) {
  return error instanceof Error && 'code' in error && error.code === code
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isControlOptions(value: unknown): value is Record<string, string | number | boolean> {
  return (
    isRecord(value) &&
    Object.values(value).every((option) => {
      return (
        typeof option === 'string' ||
        typeof option === 'boolean' ||
        (typeof option === 'number' && Number.isFinite(option))
      )
    })
  )
}

function safeProgressActivity(activity: ProgressActivity) {
  return {
    operation: activity.operation,
    phaseStartedAtMs: activity.phaseStartedAtMs,
    phaseStartedAtIsEstimated: activity.phaseStartedAtIsEstimated,
  } satisfies ProgressView
}

function statusResult(description: FrontendBridgeSessionDescription) {
  const progress = description.progress

  return {
    available: true,
    conversationId: description.conversationId,
    progress:
      progress === undefined
        ? null
        : {
            main: progress.main === null ? null : safeProgressActivity(progress.main),
            children: progress.children
              .slice(0, FRONTEND_BRIDGE_MAX_CHILD_ACTIVITIES)
              .map(safeProgressActivity),
            ...(progress.children.length > FRONTEND_BRIDGE_MAX_CHILD_ACTIVITIES
              ? { childrenTruncated: true }
              : {}),
          },
  }
}

function clipText(value: string, maxBytes: number) {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) {
    return value
  }

  let text = ''
  let bytes = 0
  const textLimit = maxBytes - 3

  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, 'utf8')

    if (bytes + characterBytes > textLimit) {
      break
    }

    text += character
    bytes += characterBytes
  }

  return `${text}…`
}

function loopHistoryResult(runs: readonly LoopRun[], cursor: string | null, limit: number) {
  const cursorIndex =
    cursor === null
      ? runs.length
      : runs.findIndex((run) => {
          return run.occurrenceKey === cursor
        })
  const cursorReset = cursor !== null && cursorIndex < 0
  const end = cursor === null || cursorReset ? runs.length : cursorIndex
  const start = Math.max(0, end - limit)
  const projectedRuns: LoopHistoryRun[] = runs.slice(start, end).map((run) => {
    return {
      occurrenceKey: run.occurrenceKey,
      plannedAt: run.plannedAt,
      decidedAt: run.decidedAt,
      source: run.source,
      decision: run.decision,
      reason: clipText(run.reason, MAX_LOOP_HISTORY_REASON_BYTES),
      summary: clipText(run.summary, MAX_LOOP_HISTORY_SUMMARY_BYTES),
      goalKeys: [...run.goalKeys],
      missedOccurrences: run.missedOccurrences,
      dispatched: run.dispatched,
    }
  })

  return {
    runs: projectedRuns,
    cursor: projectedRuns[0]?.occurrenceKey ?? null,
    hasMore: start > 0,
    cursorReset,
  }
}

type BridgeValidation =
  | { ok: true; request: BridgeRequest }
  | { ok: false; response: BridgeResponse }

// 検証の各 return が BridgeValidation として型付けされるように、callback の型を固定する
function asBridgeValidation(validate: () => BridgeValidation) {
  return validate()
}

function validateRequest(value: unknown) {
  return asBridgeValidation(() => {
    if (!isRecord(value)) {
      return { ok: false, response: errorResponse(null, 'invalid_request') }
    }

    const id = typeof value.id === 'string' && REQUEST_ID_PATTERN.test(value.id) ? value.id : null

    if (value.version !== FRONTEND_BRIDGE_PROTOCOL_VERSION) {
      return { ok: false, response: errorResponse(id, 'unsupported_version') }
    }

    if (id === null || typeof value.op !== 'string') {
      return { ok: false, response: errorResponse(id, 'invalid_request') }
    }

    if (value.op === 'bridge.status') {
      if (
        Object.keys(value).some((key) => {
          return !['version', 'id', 'op'].includes(key)
        })
      ) {
        return { ok: false, response: errorResponse(id, 'invalid_request') }
      }

      return { ok: true, request: { version: 1, id, op: 'bridge.status' } }
    }

    if (value.op === 'conversation.attach') {
      if (
        Object.keys(value).some((key) => {
          return !['version', 'id', 'op'].includes(key)
        })
      ) {
        return { ok: false, response: errorResponse(id, 'invalid_request') }
      }

      return { ok: true, request: { version: 1, id, op: 'conversation.attach' } }
    }

    if (value.op === 'conversation.stop-child') {
      if (
        Object.keys(value).some((key) => {
          return !['version', 'id', 'op', 'conversationId', 'ownerConversationId'].includes(key)
        }) ||
        typeof value.conversationId !== 'number' ||
        !Number.isSafeInteger(value.conversationId) ||
        value.conversationId < 0 ||
        typeof value.ownerConversationId !== 'number' ||
        !Number.isSafeInteger(value.ownerConversationId) ||
        value.ownerConversationId < 0
      ) {
        return { ok: false, response: errorResponse(id, 'invalid_request') }
      }

      return {
        ok: true,
        request: {
          version: 1,
          id,
          op: 'conversation.stop-child',
          conversationId: value.conversationId,
          ownerConversationId: value.ownerConversationId,
        },
      }
    }

    if (value.op === 'conversation.steer-worker') {
      if (
        Object.keys(value).some((key) => {
          return !['version', 'id', 'op', 'ownerConversationId', 'requestId', 'content'].includes(
            key,
          )
        }) ||
        typeof value.ownerConversationId !== 'number' ||
        !Number.isSafeInteger(value.ownerConversationId) ||
        value.ownerConversationId < 0 ||
        typeof value.requestId !== 'string' ||
        !REQUEST_ID_PATTERN.test(value.requestId) ||
        typeof value.content !== 'string' ||
        value.content.trim() === '' ||
        Buffer.byteLength(value.content, 'utf8') > FRONTEND_BRIDGE_MAX_CONTENT_BYTES
      ) {
        return { ok: false, response: errorResponse(id, 'invalid_request') }
      }

      return {
        ok: true,
        request: {
          version: 1,
          id,
          op: 'conversation.steer-worker',
          ownerConversationId: value.ownerConversationId,
          requestId: value.requestId,
          content: value.content,
        },
      }
    }

    if (value.op === 'conversation.watch') {
      if (
        Object.keys(value).some((key) => {
          return !['version', 'id', 'op', 'conversationId'].includes(key)
        }) ||
        (value.conversationId !== undefined &&
          (typeof value.conversationId !== 'number' || !Number.isSafeInteger(value.conversationId)))
      ) {
        return { ok: false, response: errorResponse(id, 'invalid_request') }
      }

      return {
        ok: true,
        request: {
          version: 1,
          id,
          op: 'conversation.watch',
          ...(value.conversationId === undefined ? {} : { conversationId: value.conversationId }),
        },
      }
    }

    if (value.op === 'conversation.model') {
      const includeAvailable = value.includeAvailable ?? false
      if (
        Object.keys(value).some((key) => {
          return !['version', 'id', 'op', 'includeAvailable'].includes(key)
        }) ||
        typeof includeAvailable !== 'boolean'
      ) {
        return { ok: false, response: errorResponse(id, 'invalid_request') }
      }

      return { ok: true, request: { version: 1, id, op: 'conversation.model', includeAvailable } }
    }

    if (value.op === 'control.execute') {
      const isLoopGoalUpdate =
        value.commandName === 'loop' &&
        value.subcommandGroup === 'goal' &&
        value.subcommand === 'update'

      if (
        Object.keys(value).some((key) => {
          return ![
            'version',
            'id',
            'op',
            'requestId',
            'commandName',
            'conversationId',
            'subcommandGroup',
            'subcommand',
            'requiredCapability',
            'options',
          ].includes(key)
        }) ||
        (value.requiredCapability !== undefined &&
          (!isLoopGoalUpdate ||
            value.requiredCapability !== LOOP_GOAL_UPDATE_RECEIPT_CAPABILITY)) ||
        typeof value.requestId !== 'string' ||
        !REQUEST_ID_PATTERN.test(value.requestId) ||
        (value.commandName !== 'araya' && value.commandName !== 'loop') ||
        (value.conversationId !== undefined &&
          (typeof value.conversationId !== 'number' ||
            !Number.isSafeInteger(value.conversationId))) ||
        (value.subcommandGroup !== null &&
          (typeof value.subcommandGroup !== 'string' ||
            !/^[a-z][a-z0-9_-]{0,31}$/u.test(value.subcommandGroup))) ||
        typeof value.subcommand !== 'string' ||
        !/^[a-z][a-z0-9_-]{0,31}$/u.test(value.subcommand) ||
        !isControlOptions(value.options) ||
        Object.keys(value.options).length > 20 ||
        Object.entries(value.options).some(([key, option]) => {
          return (
            !/^[a-z][a-z0-9_-]{0,31}$/u.test(key) ||
            (typeof option === 'string' &&
              Buffer.byteLength(option, 'utf8') >
                (isLoopGoalUpdate && key === 'review-at'
                  ? MAX_LOOP_REVIEW_AT_INPUT_BYTES
                  : isLoopGoalUpdate &&
                      ['objective', 'scope', 'constraint', 'constraint-append'].includes(key)
                    ? MAX_LOOP_GOAL_UPDATE_OPTION_BYTES
                    : 1_000))
          )
        })
      ) {
        return { ok: false, response: errorResponse(id, 'invalid_request') }
      }

      return {
        ok: true,
        request: {
          version: 1,
          id,
          op: 'control.execute',
          requestId: value.requestId,
          commandName: value.commandName,
          ...(value.conversationId === undefined ? {} : { conversationId: value.conversationId }),
          subcommandGroup: value.subcommandGroup,
          subcommand: value.subcommand,
          options: value.options,
        },
      }
    }

    if (value.op === 'loop.goal.pause' || value.op === 'loop.goal.resume') {
      if (
        Object.keys(value).some((key) => {
          return !['version', 'id', 'op', 'key'].includes(key)
        }) ||
        typeof value.key !== 'string' ||
        !LOOP_GOAL_KEY_PATTERN.test(value.key)
      ) {
        return { ok: false, response: errorResponse(id, 'invalid_request') }
      }
      return { ok: true, request: { version: 1, id, op: value.op, key: value.key } }
    }

    if (value.op === 'loop.goal.delete.prepare') {
      if (
        Object.keys(value).some((key) => {
          return !['version', 'id', 'op', 'key', 'requiredCapability'].includes(key)
        }) ||
        typeof value.key !== 'string' ||
        !LOOP_GOAL_KEY_PATTERN.test(value.key) ||
        value.requiredCapability !== LOOP_GOAL_DELETE_RECEIPT_CAPABILITY
      ) {
        return { ok: false, response: errorResponse(id, 'invalid_request') }
      }
      return {
        ok: true,
        request: {
          version: 1,
          id,
          op: 'loop.goal.delete.prepare',
          key: value.key,
          requiredCapability: LOOP_GOAL_DELETE_RECEIPT_CAPABILITY,
        },
      }
    }

    if (value.op === 'loop.goal.delete.retire' || value.op === 'loop.goal.delete.purge') {
      if (
        Object.keys(value).some((key) => {
          return ![
            'version',
            'id',
            'op',
            'key',
            'identity',
            'revision',
            'requiredCapability',
          ].includes(key)
        }) ||
        typeof value.key !== 'string' ||
        !LOOP_GOAL_KEY_PATTERN.test(value.key) ||
        typeof value.identity !== 'string' ||
        !LOOP_GOAL_IDENTITY_PATTERN.test(value.identity) ||
        typeof value.revision !== 'string' ||
        !/^[0-9a-f]{64}$/u.test(value.revision) ||
        value.requiredCapability !== LOOP_GOAL_DELETE_RECEIPT_CAPABILITY
      ) {
        return { ok: false, response: errorResponse(id, 'invalid_request') }
      }
      return {
        ok: true,
        request: {
          version: 1,
          id,
          op: value.op,
          key: value.key,
          identity: value.identity,
          revision: value.revision,
          requiredCapability: LOOP_GOAL_DELETE_RECEIPT_CAPABILITY,
        },
      }
    }

    if (value.op === 'loop.state-json.read') {
      if (
        Object.keys(value).some((key) => {
          return !['version', 'id', 'op', 'statePath'].includes(key)
        }) ||
        typeof value.statePath !== 'string' ||
        !path.isAbsolute(value.statePath) ||
        Buffer.byteLength(value.statePath, 'utf8') > 4 * 1024
      ) {
        return { ok: false, response: errorResponse(id, 'invalid_request') }
      }
      return {
        ok: true,
        request: { version: 1, id, op: 'loop.state-json.read', statePath: value.statePath },
      }
    }

    if (value.op === 'loop.state-json.write') {
      if (
        Object.keys(value).some((key) => {
          return !['version', 'id', 'op', 'statePath', 'json', 'expectedRevision'].includes(key)
        }) ||
        typeof value.statePath !== 'string' ||
        !path.isAbsolute(value.statePath) ||
        Buffer.byteLength(value.statePath, 'utf8') > 4 * 1024 ||
        typeof value.json !== 'string' ||
        Buffer.byteLength(value.json, 'utf8') > 5 * 1024 * 1024 ||
        typeof value.expectedRevision !== 'string' ||
        !/^[0-9a-f]{64}$/u.test(value.expectedRevision)
      ) {
        return { ok: false, response: errorResponse(id, 'invalid_request') }
      }
      return {
        ok: true,
        request: {
          version: 1,
          id,
          op: 'loop.state-json.write',
          statePath: value.statePath,
          json: value.json,
          expectedRevision: value.expectedRevision,
        },
      }
    }

    if (value.op === 'loop.history') {
      if (
        Object.keys(value).some((key) => {
          return !['version', 'id', 'op', 'cursor', 'limit'].includes(key)
        })
      ) {
        return { ok: false, response: errorResponse(id, 'invalid_request') }
      }

      const cursor = value.cursor === undefined ? null : value.cursor
      const limit = value.limit === undefined ? MAX_LOOP_HISTORY_ITEMS : value.limit

      if (
        (cursor !== null &&
          (typeof cursor !== 'string' || !LOOP_HISTORY_CURSOR_PATTERN.test(cursor))) ||
        typeof limit !== 'number' ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > MAX_LOOP_HISTORY_ITEMS
      ) {
        return { ok: false, response: errorResponse(id, 'invalid_request') }
      }

      return { ok: true, request: { version: 1, id, op: 'loop.history', cursor, limit } }
    }

    if (value.op === 'decision.work-groups.list') {
      if (
        Object.keys(value).some((key) => {
          return !['version', 'id', 'op'].includes(key)
        })
      ) {
        return { ok: false, response: errorResponse(id, 'invalid_request') }
      }
      return { ok: true, request: { version: 1, id, op: 'decision.work-groups.list' } }
    }

    if (value.op === 'decision.work-groups.answer') {
      const keys = [
        'version',
        'id',
        'op',
        'workGroupId',
        'expectedRevision',
        'answerRequestId',
        'answers',
      ]
      if (
        Object.keys(value).some((key) => {
          return !keys.includes(key)
        }) ||
        typeof value.workGroupId !== 'string' ||
        value.workGroupId.length < 1 ||
        Buffer.byteLength(value.workGroupId, 'utf8') > 128 ||
        typeof value.expectedRevision !== 'number' ||
        !Number.isSafeInteger(value.expectedRevision) ||
        value.expectedRevision < 1 ||
        typeof value.answerRequestId !== 'string' ||
        value.answerRequestId.length < 1 ||
        Buffer.byteLength(value.answerRequestId, 'utf8') > 512 ||
        !Array.isArray(value.answers) ||
        value.answers.length < 1 ||
        value.answers.length > 12
      ) {
        return { ok: false, response: errorResponse(id, 'invalid_request') }
      }
      const answers: WorkGroupAnswer[] = []
      for (const answer of value.answers) {
        if (
          !isRecord(answer) ||
          Object.keys(answer).some((key) => {
            return !['questionId', 'choiceId', 'text'].includes(key)
          }) ||
          typeof answer.questionId !== 'string' ||
          answer.questionId.length < 1 ||
          Buffer.byteLength(answer.questionId, 'utf8') > 128 ||
          (answer.choiceId !== null &&
            (typeof answer.choiceId !== 'string' ||
              Buffer.byteLength(answer.choiceId, 'utf8') > 80)) ||
          (answer.text !== null &&
            (typeof answer.text !== 'string' ||
              Buffer.byteLength(answer.text, 'utf8') > MAX_DECISION_INBOX_ANSWER_TEXT_BYTES))
        ) {
          return { ok: false, response: errorResponse(id, 'invalid_request') }
        }
        answers.push({
          questionId: answer.questionId,
          choiceId: answer.choiceId,
          text: answer.text,
        })
      }
      if (
        new Set(
          answers.map((answer) => {
            return answer.questionId
          }),
        ).size !== answers.length
      ) {
        return { ok: false, response: errorResponse(id, 'invalid_request') }
      }
      return {
        ok: true,
        request: {
          version: 1,
          id,
          op: 'decision.work-groups.answer',
          workGroupId: value.workGroupId,
          expectedRevision: value.expectedRevision,
          answerRequestId: value.answerRequestId,
          answers,
        },
      }
    }

    if (value.op === 'decision.inbox') {
      if (
        Object.keys(value).some((key) => {
          return !['version', 'id', 'op', 'cursor', 'limit'].includes(key)
        })
      ) {
        return { ok: false, response: errorResponse(id, 'invalid_request') }
      }
      const cursor = value.cursor === undefined ? null : value.cursor
      const limit = value.limit === undefined ? DECISION_INBOX_DEFAULT_LIMIT : value.limit
      if (
        (cursor !== null &&
          (typeof cursor !== 'string' ||
            Buffer.byteLength(cursor, 'utf8') > MAX_DECISION_INBOX_CURSOR_BYTES)) ||
        typeof limit !== 'number' ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > DECISION_INBOX_MAX_LIMIT
      ) {
        return { ok: false, response: errorResponse(id, 'invalid_request') }
      }
      return { ok: true, request: { version: 1, id, op: 'decision.inbox', cursor, limit } }
    }

    if (value.op === 'decision.inbox.archive.list') {
      if (
        Object.keys(value).some((key) => {
          return !['version', 'id', 'op', 'cursor', 'limit'].includes(key)
        })
      ) {
        return { ok: false, response: errorResponse(id, 'invalid_request') }
      }
      const cursor = value.cursor === undefined ? null : value.cursor
      const limit = value.limit === undefined ? DECISION_INBOX_DEFAULT_LIMIT : value.limit
      if (
        (cursor !== null &&
          (typeof cursor !== 'string' ||
            Buffer.byteLength(cursor, 'utf8') > MAX_DECISION_INBOX_CURSOR_BYTES)) ||
        typeof limit !== 'number' ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > DECISION_INBOX_MAX_LIMIT
      ) {
        return { ok: false, response: errorResponse(id, 'invalid_request') }
      }
      return {
        ok: true,
        request: { version: 1, id, op: 'decision.inbox.archive.list', cursor, limit },
      }
    }

    if (value.op === 'decision.inbox.archive') {
      if (
        Object.keys(value).some((key) => {
          return !['version', 'id', 'op', 'itemId'].includes(key)
        }) ||
        typeof value.itemId !== 'string' ||
        value.itemId.length < 1 ||
        Buffer.byteLength(value.itemId, 'utf8') > 512
      ) {
        return { ok: false, response: errorResponse(id, 'invalid_request') }
      }
      return {
        ok: true,
        request: { version: 1, id, op: 'decision.inbox.archive', itemId: value.itemId },
      }
    }

    if (value.op === 'decision.inbox.answer') {
      const keys = [
        'version',
        'id',
        'op',
        'itemId',
        'questionId',
        'choiceId',
        'text',
        'requestId',
        'correctsAnswerId',
      ]
      const { itemId, questionId, choiceId, text, requestId, correctsAnswerId } = value
      // 内容の検証（選択肢・質問 ID・requestId の形式など）は source 側の回答処理が行う。ここでは型と大きさだけを見る
      if (
        Object.keys(value).some((key) => {
          return !keys.includes(key)
        }) ||
        typeof itemId !== 'string' ||
        itemId.length < 1 ||
        Buffer.byteLength(itemId, 'utf8') > 512 ||
        typeof questionId !== 'string' ||
        questionId.length < 1 ||
        Buffer.byteLength(questionId, 'utf8') > 128 ||
        (choiceId !== null && choiceId !== 'a' && choiceId !== 'b' && choiceId !== 'c') ||
        typeof text !== 'string' ||
        Buffer.byteLength(text, 'utf8') > MAX_DECISION_INBOX_ANSWER_TEXT_BYTES ||
        typeof requestId !== 'string' ||
        requestId.length < 1 ||
        Buffer.byteLength(requestId, 'utf8') > 128 ||
        (correctsAnswerId !== null &&
          (typeof correctsAnswerId !== 'string' ||
            correctsAnswerId.length < 1 ||
            Buffer.byteLength(correctsAnswerId, 'utf8') > 128))
      ) {
        return { ok: false, response: errorResponse(id, 'invalid_request') }
      }
      return {
        ok: true,
        request: {
          version: 1,
          id,
          op: 'decision.inbox.answer',
          itemId,
          questionId,
          choiceId,
          text,
          requestId,
          correctsAnswerId,
        },
      }
    }

    if (value.op === 'notifications.history') {
      if (
        Object.keys(value).some((key) => {
          return !['version', 'id', 'op', 'cursor', 'limit'].includes(key)
        })
      ) {
        return { ok: false, response: errorResponse(id, 'invalid_request') }
      }
      const cursor = value.cursor === undefined ? null : value.cursor
      const limit = value.limit === undefined ? MAX_NOTIFICATION_HISTORY_ITEMS : value.limit
      if (
        (cursor !== null &&
          (typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor < 0)) ||
        typeof limit !== 'number' ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > MAX_NOTIFICATION_HISTORY_ITEMS
      ) {
        return { ok: false, response: errorResponse(id, 'invalid_request') }
      }
      return {
        ok: true,
        request: { version: 1, id, op: 'notifications.history', cursor, limit },
      }
    }

    if (value.op === 'conversation.history') {
      if (
        Object.keys(value).some((key) => {
          return ![
            'version',
            'id',
            'op',
            'cursor',
            'limit',
            'includeTools',
            'chunkLargeItems',
          ].includes(key)
        })
      ) {
        return { ok: false, response: errorResponse(id, 'invalid_request') }
      }

      const cursor = value.cursor === undefined ? null : value.cursor
      const limit = value.limit === undefined ? DEFAULT_HISTORY_ITEMS : value.limit

      if (
        (cursor !== null &&
          (typeof cursor !== 'string' ||
            cursor.length > 64 ||
            (cursor !== 'latest' && !TRANSCRIPT_HISTORY_CURSOR_PATTERN.test(cursor)))) ||
        (value.includeTools !== undefined && typeof value.includeTools !== 'boolean') ||
        (value.chunkLargeItems !== undefined && typeof value.chunkLargeItems !== 'boolean') ||
        (typeof cursor === 'string' && /:t:\d+$/u.test(cursor) && value.includeTools !== true) ||
        typeof limit !== 'number' ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > MAX_HISTORY_ITEMS ||
        (cursor === 'latest' && (value.includeTools === true || value.chunkLargeItems === true))
      ) {
        return { ok: false, response: errorResponse(id, 'invalid_request') }
      }

      return {
        ok: true,
        request: {
          version: 1,
          id,
          op: 'conversation.history',
          cursor,
          limit,
          ...(value.includeTools === undefined ? {} : { includeTools: value.includeTools }),
          ...(value.chunkLargeItems === undefined
            ? {}
            : { chunkLargeItems: value.chunkLargeItems }),
        },
      }
    }

    if (value.op === 'conversation.submit') {
      if (
        Object.keys(value).some((key) => {
          return !['version', 'id', 'op', 'requestId', 'content', 'conversationId'].includes(key)
        })
      ) {
        return { ok: false, response: errorResponse(id, 'invalid_request') }
      }

      if (
        typeof value.requestId !== 'string' ||
        !REQUEST_ID_PATTERN.test(value.requestId) ||
        typeof value.content !== 'string' ||
        value.content.trim() === '' ||
        Buffer.byteLength(value.content, 'utf8') > FRONTEND_BRIDGE_MAX_CONTENT_BYTES ||
        (value.conversationId !== undefined &&
          (typeof value.conversationId !== 'number' || !Number.isSafeInteger(value.conversationId)))
      ) {
        return { ok: false, response: errorResponse(id, 'invalid_request') }
      }

      return {
        ok: true,
        request: {
          version: 1,
          id,
          op: 'conversation.submit',
          requestId: value.requestId,
          content: value.content,
          ...(value.conversationId === undefined ? {} : { conversationId: value.conversationId }),
        },
      }
    }

    if (value.op === 'conversation.wait') {
      if (
        Object.keys(value).some((key) => {
          return ![
            'version',
            'id',
            'op',
            'requestId',
            'waitMs',
            'conversationId',
            'includeResult',
          ].includes(key)
        })
      ) {
        return { ok: false, response: errorResponse(id, 'invalid_request') }
      }

      const waitMs = value.waitMs === undefined ? 0 : value.waitMs

      if (
        typeof value.requestId !== 'string' ||
        !REQUEST_ID_PATTERN.test(value.requestId) ||
        typeof waitMs !== 'number' ||
        !Number.isInteger(waitMs) ||
        waitMs < 0 ||
        waitMs > MAX_SUBMISSION_WAIT_MS ||
        (value.conversationId !== undefined &&
          (typeof value.conversationId !== 'number' ||
            !Number.isSafeInteger(value.conversationId))) ||
        (value.includeResult !== undefined && typeof value.includeResult !== 'boolean')
      ) {
        return { ok: false, response: errorResponse(id, 'invalid_request') }
      }

      return {
        ok: true,
        request: {
          version: 1,
          id,
          op: 'conversation.wait',
          requestId: value.requestId,
          waitMs,
          ...(value.conversationId === undefined ? {} : { conversationId: value.conversationId }),
          ...(value.includeResult === undefined ? {} : { includeResult: value.includeResult }),
        },
      }
    }

    return { ok: false, response: errorResponse(id, 'unsupported_operation') }
  })
}

function errorResponse(id: string | null, code: string, message?: string) {
  return {
    version: FRONTEND_BRIDGE_PROTOCOL_VERSION,
    id,
    ok: false,
    error: message === undefined ? { code } : { code, message },
  } satisfies BridgeResponse
}

function successResponse(id: string, result: Record<string, unknown>) {
  return {
    version: FRONTEND_BRIDGE_PROTOCOL_VERSION,
    id,
    ok: true,
    result,
  } satisfies BridgeResponse
}

function encodeResponse(response: BridgeResponse) {
  return Buffer.from(`${JSON.stringify(response)}\n`, 'utf8')
}

function respond(socket: Socket, response: BridgeResponse) {
  socket.end(encodeResponse(response))
}

async function secureBridgeDirectory(directory: string) {
  const uid = process.getuid?.()

  if (uid === undefined) {
    throw bridgeError('frontend_bridge_owner_check_unavailable')
  }

  await fs.mkdir(directory, { recursive: true, mode: BRIDGE_DIRECTORY_MODE })
  let stat = await fs.lstat(directory)

  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== uid) {
    throw bridgeError('frontend_bridge_directory_untrusted')
  }

  if ((stat.mode & 0o777) !== BRIDGE_DIRECTORY_MODE) {
    await fs.chmod(directory, BRIDGE_DIRECTORY_MODE)
    stat = await fs.lstat(directory)
  }

  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    stat.uid !== uid ||
    (stat.mode & 0o777) !== BRIDGE_DIRECTORY_MODE
  ) {
    throw bridgeError('frontend_bridge_directory_permissions')
  }
}

async function lstatOrMissing(socketPath: string) {
  try {
    return await fs.lstat(socketPath)
  } catch (error) {
    if (isErrno(error, 'ENOENT')) {
      return undefined
    }

    throw error
  }
}

function unrefTimer(timeout: unknown) {
  if (
    typeof timeout === 'object' &&
    timeout !== null &&
    'unref' in timeout &&
    typeof timeout.unref === 'function'
  ) {
    timeout.unref()
  }
}

async function probeSocket(socketPath: string) {
  return await new Promise<'active' | 'stale' | 'missing'>((resolve, reject) => {
    const socket = createConnection(socketPath)
    const timeout = setTimeout(() => {
      socket.destroy()
      reject(bridgeError('frontend_bridge_socket_probe_timeout'))
    }, SOCKET_PROBE_TIMEOUT_MS)
    unrefTimer(timeout)

    socket.once('connect', () => {
      clearTimeout(timeout)
      socket.destroy()
      resolve('active')
    })
    socket.once('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timeout)
      socket.destroy()

      if (error.code === 'ECONNREFUSED') {
        resolve('stale')
      } else if (error.code === 'ENOENT') {
        resolve('missing')
      } else {
        reject(bridgeError(error.code ?? 'frontend_bridge_socket_probe_failed'))
      }
    })
  })
}

async function removeStaleSocket(socketPath: string) {
  const before = await lstatOrMissing(socketPath)

  if (before === undefined) {
    return
  }

  const uid = process.getuid?.()

  if (uid === undefined || !before.isSocket() || before.uid !== uid) {
    throw bridgeError('frontend_bridge_socket_path_untrusted')
  }

  const probe = await probeSocket(socketPath)

  if (probe === 'active') {
    throw bridgeError('frontend_bridge_already_running')
  }

  if (probe === 'missing') {
    return
  }

  const after = await lstatOrMissing(socketPath)

  if (after === undefined) {
    return
  }

  if (
    !after.isSocket() ||
    after.uid !== uid ||
    after.dev !== before.dev ||
    after.ino !== before.ino
  ) {
    throw bridgeError('frontend_bridge_socket_changed')
  }

  try {
    await fs.unlink(socketPath)
  } catch (error) {
    if (!isErrno(error, 'ENOENT')) {
      throw error
    }
  }
}

function listen(server: Server, socketPath: string) {
  return new Promise<void>((resolve, reject) => {
    function onListening() {
      server.removeListener('error', onError)
      resolve()
    }
    function onError(error: Error) {
      server.removeListener('listening', onListening)
      reject(error)
    }

    server.once('listening', onListening)
    server.once('error', onError)
    server.listen(socketPath)
  })
}

async function closeServer(server: Server) {
  if (!server.listening) {
    return
  }

  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error !== undefined) {
        reject(error)
      } else {
        resolve()
      }
    })
  })
}

export function createFrontendBridge(deps: {
  dataDir: string
  session: FrontendBridgeSession
  loopHistory?: () => Promise<readonly LoopRun[]>
  loopStateJson?: {
    statePath: string
    read(): Promise<{ json: string; revision: string }>
    write(input: {
      json: string
      expectedRevision: string
    }): Promise<{ json: string; revision: string }>
  }
  decisionInbox?: (input: {
    cursor: string | null
    limit: number
  }) => Promise<DecisionInboxSnapshot>
  decisionInboxArchiveList?: (input: {
    cursor: string | null
    limit: number
  }) => Promise<DecisionInboxArchiveSnapshot>
  decisionInboxArchive?: (input: { itemId: string }) => Promise<void>
  // 判断待ちの質問への回答を source（Loop state）に記録する。Main 会話への配送は Loop runner が行う
  decisionInboxAnswer?: (
    input: DecisionInboxAnswerInput,
  ) => Promise<{ answer: DecisionInboxAnswer; created: boolean }>
  workGroupDecisionList?: () => Promise<readonly WorkGroupDecisionProjection[]>
  workGroupDecisionAnswer?: (input: {
    workGroupId: string
    expectedRevision: number
    answerRequestId: string
    answers: readonly WorkGroupAnswer[]
  }) => Promise<{ answerSetId: string; created: boolean }>
  notificationHistory?: (cursor: number | null, limit: number) => Promise<NotificationHistory>
  control?: (input: {
    requestId: string
    commandName: 'araya' | 'loop'
    conversationId?: number
    subcommandGroup: string | null
    subcommand: string
    options: Record<string, string | number | boolean>
  }) => Promise<FrontendBridgeControlResult>
  submit?: (
    input: { content: string; requestId: string; conversationId?: number },
    onAccepted: (receipt: ArayaAgentSubmissionReceipt) => void,
    onCompleted: (projection: ArayaAgentSubmissionProjection) => void,
  ) => Promise<string>
  onError?: (code: string) => void
}) {
  const socketPath = frontendBridgeSocketPath(deps.dataDir)
  let instanceId: string | undefined
  let state: BridgeState = 'new'
  let accepting = true
  let server: Server | undefined
  let startPromise: Promise<void> | undefined
  let startAbortController: AbortController | undefined
  let closePromise: Promise<void> | undefined
  let socketIdentity: SocketIdentity | undefined
  const clients = new Set<Socket>()
  const historyWatchClients = new Set<Socket>()
  const unclassifiedClients = new Set<Socket>()
  const submissions = new Map<string, BridgeSubmissionState>()

  function notifySubmission(state: BridgeSubmissionState) {
    const waiters = [...state.waiters]
    state.waiters.clear()

    for (const waiter of waiters) {
      waiter()
    }
  }

  function respondIfConnected(socket: Socket, response: BridgeResponse) {
    if (!socket.destroyed && !socket.writableEnded) {
      respond(socket, response)
    }
  }

  function writeIfConnected(socket: Socket, response: BridgeResponse) {
    if (!socket.destroyed && !socket.writableEnded) {
      return socket.write(encodeResponse(response))
    }
    return false
  }

  function submissionAcceptedResponse(id: string, receipt: ArayaAgentSubmissionReceipt) {
    return successResponse(id, {
      status: 'accepted',
      requestId: receipt.requestId,
      submissionId: receipt.submissionId,
      conversationId: receipt.conversationId,
    })
  }

  function pruneSubmissions() {
    if (submissions.size < MAX_RETAINED_SUBMISSIONS) {
      return
    }

    for (const [requestId, submission] of submissions) {
      if (submission.status === 'done' || submission.status === 'failed') {
        submissions.delete(requestId)

        if (submissions.size < MAX_RETAINED_SUBMISSIONS) {
          return
        }
      }
    }
  }

  function reserveSubmission(requestId: string, contentDigest: string) {
    pruneSubmissions()
    if (
      [...submissions.values()].filter((submission) => {
        return submission.status === 'queued' || submission.status === 'accepted'
      }).length >= MAX_ACTIVE_SUBMISSIONS ||
      submissions.size >= MAX_RETAINED_SUBMISSIONS
    ) {
      return undefined
    }

    const submission: BridgeSubmissionState = {
      requestId,
      contentDigest,
      status: 'queued',
      acceptanceResponders: new Map(),
      waiters: new Set(),
    }
    submissions.set(requestId, submission)

    return submission
  }

  function registerAcceptanceResponder(state: BridgeSubmissionState, socket: Socket, id: string) {
    state.acceptanceResponders.set(socket, id)
    socket.once('close', () => {
      state.acceptanceResponders.delete(socket)
    })
  }

  function respondAcceptance(state: BridgeSubmissionState, receipt: ArayaAgentSubmissionReceipt) {
    for (const [socket, id] of state.acceptanceResponders) {
      respondIfConnected(socket, submissionAcceptedResponse(id, receipt))
    }

    state.acceptanceResponders.clear()
  }

  function respondSubmissionFailure(state: BridgeSubmissionState, code: string) {
    for (const [socket, id] of state.acceptanceResponders) {
      respondIfConnected(socket, errorResponse(id, code))
    }

    state.acceptanceResponders.clear()
  }

  // 照会に失敗しても新規受付は止めない
  async function readDurableSubmission(requestId: string) {
    try {
      return await deps.session.submissionStatus?.(requestId)
    } catch {
      return undefined
    }
  }

  async function startSubmission(
    socket: Socket,
    request: Extract<BridgeRequest, { op: 'conversation.submit' }>,
  ) {
    socket.setTimeout(0)
    if (
      request.conversationId !== undefined &&
      deps.session.describe().conversationId !== request.conversationId
    ) {
      respondIfConnected(socket, errorResponse(request.id, 'conversation_identity_changed'))
      return
    }
    const contentDigest = createHash('sha256').update(request.content).digest('hex')
    // bridge 再起動後はメモリ上の受付がないので、durable の受付を照会する
    const durable = submissions.has(request.requestId)
      ? undefined
      : await readDurableSubmission(request.requestId)

    // 照会を待つ間に、同じ requestId が受け付けられることがある。照会の結果よりメモリ上の受付を
    // 優先し、ここから reserveSubmission までは await を挟まない
    const existing = submissions.get(request.requestId)

    if (existing !== undefined) {
      if (existing.contentDigest !== contentDigest) {
        respondIfConnected(socket, errorResponse(request.id, 'request_id_conflict'))
      } else if (existing.receipt !== undefined) {
        if (
          request.conversationId !== undefined &&
          existing.receipt.conversationId !== request.conversationId
        ) {
          respondIfConnected(socket, errorResponse(request.id, 'conversation_identity_changed'))
          return
        }
        respondIfConnected(socket, submissionAcceptedResponse(request.id, existing.receipt))
      } else if (existing.status === 'failed') {
        respondIfConnected(
          socket,
          errorResponse(request.id, existing.errorCode ?? 'submission_failed'),
        )
      } else {
        registerAcceptanceResponder(existing, socket, request.id)
      }

      return
    }

    // durable に受付があれば submit を再呼び出しせず既存の receipt を返す
    // （Pi Durable の再送の意味と一致させる）。unknown・照会失敗は新規受付へ進む
    if (durable?.status === 'accepted' || durable?.status === 'done') {
      if (
        request.conversationId !== undefined &&
        durable.receipt.conversationId !== request.conversationId
      ) {
        respondIfConnected(socket, errorResponse(request.id, 'conversation_identity_changed'))
        return
      }
      respondIfConnected(socket, submissionAcceptedResponse(request.id, durable.receipt))
      return
    }

    if (durable?.status === 'failed') {
      respondIfConnected(
        socket,
        errorResponse(
          request.id,
          /^[a-z0-9_]{1,64}$/u.test(durable.errorCode) ? durable.errorCode : 'submission_failed',
        ),
      )
      return
    }

    // 照会を待つ間に停止が始まっていれば、新しい依頼は受け付けない
    if (!accepting) {
      respondIfConnected(socket, errorResponse(request.id, 'bridge_stopping'))
      return
    }

    const submission = reserveSubmission(request.requestId, contentDigest)

    if (submission === undefined) {
      respondIfConnected(socket, errorResponse(request.id, 'bridge_busy'))
      return
    }

    registerAcceptanceResponder(submission, socket, request.id)

    if (deps.submit === undefined) {
      submission.status = 'failed'
      submission.errorCode = 'submit_unavailable'
      respondSubmissionFailure(submission, submission.errorCode)
      notifySubmission(submission)
      submissions.delete(request.requestId)
      return
    }

    let accepted = false
    let operation: Promise<string>

    try {
      operation = deps.submit(
        {
          content: request.content,
          requestId: request.requestId,
          ...(request.conversationId === undefined
            ? {}
            : { conversationId: request.conversationId }),
        },
        (receipt) => {
          if (
            accepted ||
            receipt.requestId !== request.requestId ||
            (request.conversationId !== undefined &&
              receipt.conversationId !== request.conversationId) ||
            !Number.isSafeInteger(receipt.submissionId) ||
            !Number.isSafeInteger(receipt.conversationId)
          ) {
            return
          }

          accepted = true
          submission.status = 'accepted'
          submission.receipt = receipt
          respondAcceptance(submission, receipt)
          notifySubmission(submission)
        },
        (projection) => {
          if (
            !TRANSCRIPT_CURSOR_PATTERN.test(projection.userItemId) ||
            !TRANSCRIPT_CURSOR_PATTERN.test(projection.assistantItemId) ||
            typeof projection.userText !== 'string' ||
            typeof projection.assistantText !== 'string'
          ) {
            return
          }

          submission.userItemId = projection.userItemId
          submission.userText = projection.userText
          submission.assistantText = projection.assistantText
          submission.resultItemId = projection.assistantItemId
        },
      )
    } catch {
      operation = Promise.reject(new Error('submission_failed'))
    }

    void operation.then(
      (answer) => {
        if (!accepted) {
          submission.status = 'failed'
          submission.errorCode = 'submission_receipt_missing'
          respondSubmissionFailure(submission, submission.errorCode)
          submissions.delete(request.requestId)
        } else {
          submission.result = answer
          submission.status = 'done'
          notifySubmission(submission)
        }
      },
      (error: unknown) => {
        submission.status = 'failed'
        submission.errorCode =
          error instanceof Error && error.message === 'conversation_identity_changed'
            ? 'conversation_identity_changed'
            : accepted
              ? 'submission_failed'
              : 'submission_rejected'
        respondSubmissionFailure(submission, submission.errorCode)

        if (!accepted) {
          submissions.delete(request.requestId)
        }

        notifySubmission(submission)
      },
    )
  }

  function waitForSubmission(submission: BridgeSubmissionState, waitMs: number, socket: Socket) {
    if (
      waitMs === 0 ||
      submission.status === 'done' ||
      submission.status === 'failed' ||
      socket.destroyed
    ) {
      return Promise.resolve()
    }

    return new Promise<void>((resolve) => {
      const timer = setTimeout(finish, waitMs)

      function finish() {
        clearTimeout(timer)
        submission.waiters.delete(finish)
        socket.removeListener('close', finish)
        resolve()
      }

      submission.waiters.add(finish)
      socket.once('close', finish)
    })
  }

  async function sendHistory(
    socket: Socket,
    request: Extract<BridgeRequest, { op: 'conversation.history' }>,
  ) {
    socket.setTimeout(0)

    if (deps.session.history === undefined) {
      respondIfConnected(socket, errorResponse(request.id, 'history_unavailable'))
      return
    }

    try {
      const conversationId = deps.session.describe().conversationId
      if (conversationId === null) {
        respondIfConnected(socket, errorResponse(request.id, 'session_unavailable'))
        return
      }
      const history: ArayaAgentHistory = await deps.session.history({
        cursor: request.cursor,
        limit: request.limit,
        includeTools: request.includeTools,
        chunkLargeItems: request.chunkLargeItems,
      })
      if (deps.session.describe().conversationId !== conversationId) {
        respondIfConnected(socket, errorResponse(request.id, 'session_changed'))
        return
      }
      // 画面へ出す前に対象の秘密だけを伏せる。cursor と hasMore は識別子・状態なのでそのまま返す
      const redactedItems: ArayaAgentHistory['items'] = redactSecretValue(history.items)
      respondIfConnected(
        socket,
        successResponse(request.id, {
          items: redactedItems,
          cursor: history.cursor,
          hasMore: history.hasMore,
          conversationId,
        }),
      )
    } catch {
      respondIfConnected(socket, errorResponse(request.id, 'history_unavailable'))
    }
  }

  // 会話が今使う model と、選べる model の全件。/araya model の一覧は表示用に件数を絞るので、選択欄には使えない
  async function sendModel(
    socket: Socket,
    request: Extract<BridgeRequest, { op: 'conversation.model' }>,
  ) {
    socket.setTimeout(0)

    if (deps.session.currentModel === undefined || deps.session.listModels === undefined) {
      respondIfConnected(socket, errorResponse(request.id, 'model_unavailable'))
      return
    }

    try {
      respondIfConnected(
        socket,
        successResponse(request.id, {
          conversationId: deps.session.describe().conversationId,
          current: await deps.session.currentModel(),
          ...(request.includeAvailable ? { available: await deps.session.listModels() } : {}),
        }),
      )
    } catch {
      respondIfConnected(socket, errorResponse(request.id, 'model_unavailable'))
    }
  }

  async function sendHistoryWatch(
    socket: Socket,
    request: Extract<BridgeRequest, { op: 'conversation.watch' }>,
  ) {
    socket.setTimeout(0)
    const subscribe = deps.session.subscribeHistory
    if (subscribe === undefined) {
      respondIfConnected(socket, errorResponse(request.id, 'history_watch_unavailable'))
      return
    }

    let conversationId: number | null
    try {
      conversationId = deps.session.describe().conversationId
    } catch {
      respondIfConnected(socket, errorResponse(request.id, 'session_unavailable'))
      return
    }
    if (
      conversationId === null ||
      (request.conversationId !== undefined && request.conversationId !== conversationId)
    ) {
      respondIfConnected(
        socket,
        errorResponse(
          request.id,
          conversationId === null ? 'session_unavailable' : 'conversation_identity_changed',
        ),
      )
      return
    }

    let unsubscribe: (() => void) | undefined
    let closed = false
    let ready = false
    let pendingChange = false
    let waitingForDrain = false

    function stop() {
      if (closed) return
      closed = true
      try {
        unsubscribe?.()
      } catch {
        // disconnect cleanup must not affect the session
      }
      unsubscribe = undefined
    }

    function endWithError(code: string) {
      if (closed) return
      if (!socket.destroyed && !socket.writableEnded) {
        socket.end(encodeResponse(errorResponse(request.id, code)))
      }
      stop()
    }

    function isCurrentConversation() {
      try {
        return deps.session.describe().conversationId === conversationId
      } catch {
        return false
      }
    }

    function flushChange() {
      if (closed || !ready || !pendingChange || waitingForDrain) return
      if (!isCurrentConversation()) {
        endWithError('conversation_identity_changed')
        return
      }
      pendingChange = false
      if (
        !writeIfConnected(socket, successResponse(request.id, { changed: true, conversationId }))
      ) {
        waitingForDrain = true
        socket.once('drain', () => {
          waitingForDrain = false
          flushChange()
        })
      }
    }

    function onChange() {
      pendingChange = true
      flushChange()
    }

    // 引数で受けてから unsubscribe を外すので、cleanup が再入しても二重に呼ばれない
    function releaseSubscription(cleanup: () => void) {
      unsubscribe = undefined
      try {
        cleanup()
      } catch {
        // disconnect cleanup must not affect the session
      }
    }

    socket.once('close', stop)

    try {
      unsubscribe = await subscribe(onChange)
      if (closed) {
        releaseSubscription(unsubscribe)
        return
      }
      if (!isCurrentConversation()) {
        endWithError('conversation_identity_changed')
        return
      }
      if (!writeIfConnected(socket, successResponse(request.id, { ready: true, conversationId }))) {
        stop()
        return
      }
      ready = true
      flushChange()
    } catch {
      respondIfConnected(socket, errorResponse(request.id, 'history_watch_unavailable'))
      stop()
    }
  }

  function durableSubmissionStatusResponse(
    id: string,
    requestId: string,
    status: ArayaAgentSubmissionStatus,
    includeResult = true,
  ) {
    if (status.status === 'unknown') {
      return successResponse(id, {
        requestId,
        status: 'unknown',
        receipt: null,
        errorCode: null,
        result: null,
        userItemId: null,
        userText: null,
        assistantText: null,
        resultItemId: null,
      })
    }

    const receipt = status.receipt
    if (
      receipt.requestId !== requestId ||
      !Number.isSafeInteger(receipt.submissionId) ||
      !Number.isSafeInteger(receipt.conversationId)
    ) {
      return errorResponse(id, 'submission_status_invalid')
    }

    if (status.status === 'accepted') {
      return successResponse(id, {
        requestId,
        status: 'accepted',
        receipt,
        errorCode: null,
        result: null,
        userItemId: null,
        userText: null,
        assistantText: null,
        resultItemId: null,
      })
    }

    if (status.status === 'failed') {
      return successResponse(id, {
        requestId,
        status: 'failed',
        receipt,
        errorCode: /^[a-z0-9_]{1,64}$/u.test(status.errorCode)
          ? status.errorCode
          : 'submission_failed',
        result: null,
        userItemId: null,
        userText: null,
        assistantText: null,
        resultItemId: null,
      })
    }

    const { projection } = status
    if (
      typeof status.result !== 'string' ||
      !TRANSCRIPT_CURSOR_PATTERN.test(projection.userItemId) ||
      !TRANSCRIPT_CURSOR_PATTERN.test(projection.assistantItemId) ||
      typeof projection.userText !== 'string' ||
      typeof projection.assistantText !== 'string'
    ) {
      return errorResponse(id, 'submission_status_invalid')
    }

    return successResponse(id, {
      requestId,
      status: 'done',
      receipt,
      errorCode: null,
      result: includeResult ? redactSecrets(status.result) : null,
      userItemId: projection.userItemId,
      userText: includeResult ? redactSecrets(projection.userText) : null,
      assistantText: includeResult ? redactSecrets(projection.assistantText) : null,
      resultItemId: projection.assistantItemId,
    })
  }

  function waitForDurableStatusPoll(socket: Socket, delayMs: number) {
    return new Promise<void>((resolve) => {
      if (socket.destroyed) {
        resolve()
        return
      }

      const timer = setTimeout(finish, delayMs)

      function finish() {
        clearTimeout(timer)
        socket.removeListener('close', finish)
        resolve()
      }

      socket.once('close', finish)
    })
  }

  async function sendDurableSubmissionStatus(
    socket: Socket,
    request: Extract<BridgeRequest, { op: 'conversation.wait' }>,
  ) {
    if (
      request.conversationId !== undefined &&
      deps.session.describe().conversationId !== request.conversationId
    ) {
      respondIfConnected(socket, errorResponse(request.id, 'conversation_identity_changed'))
      return
    }
    const readStatus = deps.session.submissionStatus

    if (readStatus === undefined) {
      respondIfConnected(
        socket,
        durableSubmissionStatusResponse(request.id, request.requestId, { status: 'unknown' }),
      )
      return
    }

    try {
      const deadline = Date.now() + request.waitMs
      let status = await readStatus(request.requestId)

      while (status.status === 'accepted' && request.waitMs > 0 && !socket.destroyed) {
        const remainingMs = deadline - Date.now()
        if (remainingMs <= 0) {
          break
        }

        await waitForDurableStatusPoll(
          socket,
          Math.min(DURABLE_STATUS_POLL_INTERVAL_MS, remainingMs),
        )
        if (socket.destroyed) {
          return
        }

        status = await readStatus(request.requestId)
      }

      if (
        request.conversationId !== undefined &&
        (deps.session.describe().conversationId !== request.conversationId ||
          (status.status !== 'unknown' && status.receipt.conversationId !== request.conversationId))
      ) {
        respondIfConnected(socket, errorResponse(request.id, 'conversation_identity_changed'))
        return
      }

      respondIfConnected(
        socket,
        durableSubmissionStatusResponse(
          request.id,
          request.requestId,
          status,
          request.includeResult !== false,
        ),
      )
    } catch {
      respondIfConnected(socket, errorResponse(request.id, 'submission_status_unavailable'))
    }
  }

  async function sendSubmissionStatus(
    socket: Socket,
    request: Extract<BridgeRequest, { op: 'conversation.wait' }>,
  ) {
    socket.setTimeout(0)
    if (
      request.conversationId !== undefined &&
      deps.session.describe().conversationId !== request.conversationId
    ) {
      respondIfConnected(socket, errorResponse(request.id, 'conversation_identity_changed'))
      return
    }
    const submission = submissions.get(request.requestId)

    if (submission === undefined) {
      await sendDurableSubmissionStatus(socket, request)
      return
    }

    await waitForSubmission(submission, request.waitMs, socket)
    if (
      request.conversationId !== undefined &&
      (deps.session.describe().conversationId !== request.conversationId ||
        (submission.receipt !== undefined &&
          submission.receipt.conversationId !== request.conversationId))
    ) {
      respondIfConnected(socket, errorResponse(request.id, 'conversation_identity_changed'))
      return
    }
    respondIfConnected(
      socket,
      successResponse(request.id, {
        requestId: submission.requestId,
        status: submission.status,
        receipt: submission.receipt ?? null,
        errorCode: submission.errorCode ?? null,
        // submit の戻り値は Discord でも使うので保存時はそのままにし、画面へ返すこの応答だけ伏せる
        result:
          request.includeResult === false || submission.result === undefined
            ? null
            : redactSecrets(submission.result),
        userItemId: submission.userItemId ?? null,
        userText:
          request.includeResult === false || submission.userText === undefined
            ? null
            : redactSecrets(submission.userText),
        assistantText:
          request.includeResult === false || submission.assistantText === undefined
            ? null
            : redactSecrets(submission.assistantText),
        resultItemId: submission.resultItemId ?? null,
      }),
    )
  }

  function removeClient(socket: Socket) {
    clients.delete(socket)
  }

  function sendFrame(socket: Socket, frame: Buffer) {
    if (frame.byteLength > MAX_LOOP_STATE_JSON_FRAME_BYTES) {
      respond(socket, errorResponse(null, 'frame_too_large'))
      return
    }

    const newline = frame.indexOf(0x0a)

    if (newline < 0) {
      respond(socket, errorResponse(null, 'invalid_frame'))
      return
    }

    if (frame.indexOf(0x0a, newline + 1) !== -1 || newline !== frame.byteLength - 1) {
      respond(socket, errorResponse(null, 'invalid_frame'))
      return
    }

    let value: unknown

    try {
      value = JSON.parse(frame.subarray(0, newline).toString('utf8'))
    } catch {
      respond(socket, errorResponse(null, 'invalid_json'))
      return
    }

    const validated = validateRequest(value)

    if (!validated.ok) {
      respond(socket, validated.response)
      return
    }

    if (
      frame.byteLength > FRONTEND_BRIDGE_MAX_REQUEST_BYTES &&
      validated.request.op !== 'loop.state-json.read' &&
      validated.request.op !== 'loop.state-json.write'
    ) {
      respond(socket, errorResponse(validated.request.id, 'frame_too_large'))
      return
    }

    const request = validated.request

    if (!accepting) {
      respondIfConnected(socket, errorResponse(request.id, 'bridge_stopping'))
      return
    }

    if (request.op === 'conversation.watch') {
      if (
        !classifyBridgeClient(
          socket,
          'history-watch',
          clients,
          historyWatchClients,
          unclassifiedClients,
        )
      ) {
        respondIfConnected(socket, errorResponse(request.id, 'bridge_busy'))
        return
      }
      socket.once('close', () => {
        historyWatchClients.delete(socket)
      })
      void sendHistoryWatch(socket, request)
      return
    }

    if (!classifyBridgeClient(socket, 'rpc', clients, historyWatchClients, unclassifiedClients)) {
      respondIfConnected(socket, errorResponse(request.id, 'bridge_busy'))
      return
    }

    if (request.op === 'conversation.history') {
      void sendHistory(socket, request)
      return
    }

    if (request.op === 'conversation.model') {
      void sendModel(socket, request)
      return
    }

    if (request.op === 'conversation.stop-child') {
      if (deps.session.describe().conversationId !== request.ownerConversationId) {
        respondIfConnected(socket, errorResponse(request.id, 'conversation_identity_changed'))
        return
      }
      if (deps.session.stopChildConversation === undefined) {
        respondIfConnected(socket, errorResponse(request.id, 'child_session_stop_unavailable'))
        return
      }

      socket.setTimeout(0)
      void deps.session
        .stopChildConversation(request.conversationId)
        .then(() => {
          respondIfConnected(socket, successResponse(request.id, { stopped: true }))
        })
        .catch((error: unknown) => {
          respondIfConnected(
            socket,
            errorResponse(
              request.id,
              'child_session_stop_failed',
              error instanceof Error ? error.message : undefined,
            ),
          )
        })
      return
    }

    if (request.op === 'conversation.steer-worker') {
      if (deps.session.describe().conversationId !== request.ownerConversationId) {
        respondIfConnected(socket, errorResponse(request.id, 'conversation_identity_changed'))
        return
      }
      if (deps.session.steerWorker === undefined) {
        respondIfConnected(socket, errorResponse(request.id, 'worker_steer_unavailable'))
        return
      }

      socket.setTimeout(0)
      void deps.session
        .steerWorker({ requestId: request.requestId, content: request.content })
        .then((status) => {
          respondIfConnected(socket, successResponse(request.id, { status }))
        })
        .catch(() => {
          // 指示の本文が混ざり得るので、error の message は返さない
          respondIfConnected(socket, errorResponse(request.id, 'worker_steer_failed'))
        })
      return
    }

    if (request.op === 'conversation.submit') {
      void startSubmission(socket, request)
      return
    }

    if (request.op === 'conversation.wait') {
      void sendSubmissionStatus(socket, request)
      return
    }

    if (request.op === 'control.execute') {
      const executeControl = deps.control

      if (executeControl === undefined) {
        respondIfConnected(socket, errorResponse(request.id, 'control_unavailable'))
        return
      }

      socket.setTimeout(0)
      void (async () => {
        try {
          if (
            request.conversationId !== undefined &&
            deps.session.describe().conversationId !== request.conversationId
          ) {
            respondIfConnected(socket, errorResponse(request.id, 'conversation_identity_changed'))
            return
          }
          const result = await executeControl({
            requestId: request.requestId,
            commandName: request.commandName,
            ...(request.conversationId === undefined
              ? {}
              : { conversationId: request.conversationId }),
            subcommandGroup: request.subcommandGroup,
            subcommand: request.subcommand,
            options: request.options,
          })
          const controlResult: Record<string, unknown> = { text: result.text }
          if (result.card !== undefined) {
            controlResult.card = result.card
          }
          if (
            request.commandName === 'loop' &&
            request.subcommandGroup === 'goal' &&
            request.subcommand === 'update'
          ) {
            // 保存処理が成功した場合にだけ、現行 Bridge が構造化確認を付ける
            controlResult.goalUpdatePersisted = true
          }
          // card は追加 payload: 無いときは従来どおり { text } のみ（text 契約は不変）
          respondIfConnected(socket, successResponse(request.id, controlResult))
        } catch (error) {
          // command handler の validation error（loop_invalid_argument など）は message を
          // そのまま運ぶ。Discord 側と同じ原因を client にも見せる（code だけだと原因が
          // 追えない）。conversation_identity_changed は内部状態の合図なので message を載せない
          const identityChanged =
            error instanceof Error && error.message === 'conversation_identity_changed'
          respondIfConnected(
            socket,
            errorResponse(
              request.id,
              identityChanged ? 'conversation_identity_changed' : 'control_failed',
              identityChanged || !(error instanceof Error) ? undefined : error.message,
            ),
          )
        }
      })()
      return
    }

    if (
      request.op === 'loop.goal.pause' ||
      request.op === 'loop.goal.resume' ||
      request.op === 'loop.goal.delete.prepare' ||
      request.op === 'loop.goal.delete.retire' ||
      request.op === 'loop.goal.delete.purge'
    ) {
      socket.setTimeout(0)
      void (async () => {
        try {
          if (request.op === 'loop.goal.pause' || request.op === 'loop.goal.resume') {
            const pausing = request.op === 'loop.goal.pause'
            // CLI の goal pause / resume と同じ処理。古い画面からの操作で、退役した goal を戻さない
            const goal = await setGoalStatus(
              deps.dataDir,
              request.key,
              pausing ? 'paused' : 'active',
              { status: pausing ? 'active' : 'paused' },
            )
            respondIfConnected(
              socket,
              successResponse(request.id, {
                goalStatusPersisted: true,
                key: goal.key,
                status: goal.status,
              }),
            )
            return
          }

          if (request.op === 'loop.goal.delete.prepare') {
            respondIfConnected(
              socket,
              successResponse(request.id, await prepareGoalDeletion(deps.dataDir, request.key)),
            )
            return
          }

          const expected: LoopGoalDeletionExpectation = {
            identity: request.identity,
            revision: request.revision,
          }
          if (request.op === 'loop.goal.delete.retire') {
            const goal = await setGoalStatus(deps.dataDir, request.key, 'retired', expected)
            respondIfConnected(
              socket,
              successResponse(request.id, {
                goalRetiredPersisted: true,
                key: goal.key,
                identity: goal.identity,
              }),
            )
            return
          }

          const purge = await purgeGoal(deps.dataDir, request.key, expected)
          respondIfConnected(
            socket,
            successResponse(request.id, {
              goalPurgedPersisted: true,
              key: purge.key,
              identity: expected.identity,
              purge,
            }),
          )
        } catch (error) {
          respondIfConnected(
            socket,
            errorResponse(
              request.id,
              'loop_goal_action_failed',
              error instanceof Error ? error.message : undefined,
            ),
          )
        }
      })()
      return
    }

    if (request.op === 'loop.state-json.read' || request.op === 'loop.state-json.write') {
      const loopStateJson = deps.loopStateJson
      if (loopStateJson === undefined) {
        respondIfConnected(socket, errorResponse(request.id, 'loop_state_json_unavailable'))
        return
      }
      if (path.resolve(request.statePath) !== path.resolve(loopStateJson.statePath)) {
        respondIfConnected(
          socket,
          errorResponse(
            request.id,
            'loop_state_path_mismatch',
            '表示中の Loop state と Bridge の更新対象が一致しません',
          ),
        )
        return
      }
      socket.setTimeout(0)
      void (async () => {
        try {
          if (request.op === 'loop.state-json.read') {
            respondIfConnected(socket, successResponse(request.id, await loopStateJson.read()))
            return
          }
          respondIfConnected(
            socket,
            successResponse(request.id, {
              revision: (
                await loopStateJson.write({
                  json: request.json,
                  expectedRevision: request.expectedRevision,
                })
              ).revision,
            }),
          )
        } catch (error) {
          respondIfConnected(
            socket,
            errorResponse(
              request.id,
              'loop_state_json_failed',
              error instanceof Error ? error.message : undefined,
            ),
          )
        }
      })()
      return
    }

    if (request.op === 'notifications.history') {
      if (deps.notificationHistory === undefined) {
        respondIfConnected(socket, errorResponse(request.id, 'notifications_history_unavailable'))
        return
      }

      socket.setTimeout(0)
      void (async () => {
        try {
          const history = await deps.notificationHistory?.(request.cursor, request.limit)
          if (history === undefined) {
            respondIfConnected(
              socket,
              errorResponse(request.id, 'notifications_history_unavailable'),
            )
            return
          }
          // 取り込み側が接続先を確認できるよう、cursor の基準になる conversation と instance の identity を添える
          // （自動再接続で別の Araya main へ繋がっても、その通知を旧 session へ取り込まない）
          const conversationId = deps.session.describe().conversationId
          if (conversationId === null || instanceId === undefined) {
            respondIfConnected(
              socket,
              errorResponse(request.id, 'notifications_history_unavailable'),
            )
            return
          }
          respondIfConnected(
            socket,
            successResponse(request.id, { ...history, conversationId, instanceId }),
          )
        } catch {
          respondIfConnected(socket, errorResponse(request.id, 'notifications_history_unavailable'))
        }
      })()
      return
    }

    if (request.op === 'loop.history') {
      if (deps.loopHistory === undefined) {
        respondIfConnected(socket, errorResponse(request.id, 'loop_history_unavailable'))
        return
      }

      socket.setTimeout(0)
      void (async () => {
        try {
          const runs = await deps.loopHistory?.()

          if (runs === undefined) {
            respondIfConnected(socket, errorResponse(request.id, 'loop_history_unavailable'))
            return
          }

          respondIfConnected(
            socket,
            successResponse(request.id, loopHistoryResult(runs, request.cursor, request.limit)),
          )
        } catch {
          respondIfConnected(socket, errorResponse(request.id, 'loop_history_unavailable'))
        }
      })()
      return
    }

    if (request.op === 'decision.inbox.archive') {
      if (deps.decisionInboxArchive === undefined) {
        respondIfConnected(socket, errorResponse(request.id, 'decision_inbox_archive_unavailable'))
        return
      }
      socket.setTimeout(0)
      void (async () => {
        try {
          await deps.decisionInboxArchive?.({ itemId: request.itemId })
          respondIfConnected(socket, successResponse(request.id, { archived: true }))
        } catch {
          respondIfConnected(socket, errorResponse(request.id, 'decision_inbox_archive_failed'))
        }
      })()
      return
    }

    if (request.op === 'decision.inbox.answer') {
      if (deps.decisionInboxAnswer === undefined) {
        respondIfConnected(socket, errorResponse(request.id, 'decision_inbox_answer_unavailable'))
        return
      }
      socket.setTimeout(0)
      void (async () => {
        try {
          const result = await deps.decisionInboxAnswer?.({
            itemId: request.itemId,
            questionId: request.questionId,
            choiceId: request.choiceId,
            text: request.text,
            requestId: request.requestId,
            correctsAnswerId: request.correctsAnswerId,
          })
          if (result === undefined) {
            respondIfConnected(
              socket,
              errorResponse(request.id, 'decision_inbox_answer_unavailable'),
            )
            return
          }
          respondIfConnected(
            socket,
            successResponse(request.id, {
              answerId: result.answer.id,
              deliveryStatus: result.answer.delivery.status,
            } satisfies DecisionInboxAnswerResult),
          )
        } catch (error) {
          // 回答の検証・競合は理由を返す（UI が読み直しや入力の修正を案内する）。state の破損などは詳細を返さない
          const code = decisionInboxAnswerErrorCodeOf(error)
          respondIfConnected(
            socket,
            code === null
              ? errorResponse(request.id, 'decision_inbox_answer_failed')
              : errorResponse(
                  request.id,
                  code,
                  error instanceof Error ? error.message.slice(0, 300) : undefined,
                ),
          )
        }
      })()
      return
    }

    if (request.op === 'decision.work-groups.list') {
      if (deps.workGroupDecisionList === undefined) {
        respondIfConnected(
          socket,
          errorResponse(request.id, 'work_group_decision_list_unavailable'),
        )
        return
      }
      socket.setTimeout(0)
      void (async () => {
        try {
          const groups = await deps.workGroupDecisionList?.()
          if (groups === undefined) {
            respondIfConnected(
              socket,
              errorResponse(request.id, 'work_group_decision_list_unavailable'),
            )
            return
          }
          respondIfConnected(socket, successResponse(request.id, { groups }))
        } catch {
          respondIfConnected(
            socket,
            errorResponse(request.id, 'work_group_decision_list_unavailable'),
          )
        }
      })()
      return
    }

    if (request.op === 'decision.work-groups.answer') {
      if (deps.workGroupDecisionAnswer === undefined) {
        respondIfConnected(
          socket,
          errorResponse(request.id, 'work_group_decision_answer_unavailable'),
        )
        return
      }
      socket.setTimeout(0)
      void (async () => {
        try {
          const result = await deps.workGroupDecisionAnswer?.({
            workGroupId: request.workGroupId,
            expectedRevision: request.expectedRevision,
            answerRequestId: request.answerRequestId,
            answers: request.answers,
          })
          if (result === undefined) {
            respondIfConnected(
              socket,
              errorResponse(request.id, 'work_group_decision_answer_unavailable'),
            )
            return
          }
          respondIfConnected(socket, successResponse(request.id, { answered: true, ...result }))
        } catch (error) {
          respondIfConnected(
            socket,
            errorResponse(
              request.id,
              error instanceof Error && /^work_group_[a-z0-9_]+$/u.test(error.message)
                ? error.message
                : 'work_group_decision_answer_failed',
            ),
          )
        }
      })()
      return
    }

    if (request.op === 'decision.inbox.archive.list') {
      if (deps.decisionInboxArchiveList === undefined) {
        respondIfConnected(socket, errorResponse(request.id, 'decision_inbox_archive_unavailable'))
        return
      }
      socket.setTimeout(0)
      void (async () => {
        try {
          const snapshot = await deps.decisionInboxArchiveList?.({
            cursor: request.cursor,
            limit: request.limit,
          })
          if (snapshot === undefined) {
            respondIfConnected(
              socket,
              errorResponse(request.id, 'decision_inbox_archive_unavailable'),
            )
            return
          }
          respondIfConnected(socket, successResponse(request.id, snapshot))
        } catch {
          respondIfConnected(
            socket,
            errorResponse(request.id, 'decision_inbox_archive_unavailable'),
          )
        }
      })()
      return
    }

    if (request.op === 'decision.inbox') {
      if (deps.decisionInbox === undefined) {
        respondIfConnected(socket, errorResponse(request.id, 'decision_inbox_unavailable'))
        return
      }
      socket.setTimeout(0)
      void (async () => {
        try {
          const snapshot = await deps.decisionInbox?.({
            cursor: request.cursor,
            limit: request.limit,
          })
          if (snapshot === undefined) {
            respondIfConnected(socket, errorResponse(request.id, 'decision_inbox_unavailable'))
            return
          }
          respondIfConnected(socket, successResponse(request.id, snapshot))
        } catch {
          respondIfConnected(socket, errorResponse(request.id, 'decision_inbox_unavailable'))
        }
      })()
      return
    }

    let description: FrontendBridgeSessionDescription

    try {
      description = deps.session.describe()
    } catch {
      respondIfConnected(socket, errorResponse(request.id, 'session_unavailable'))
      return
    }

    if (request.op === 'bridge.status') {
      respondIfConnected(socket, successResponse(request.id, statusResult(description)))
      return
    }

    if (instanceId === undefined) {
      respondIfConnected(socket, errorResponse(request.id, 'bridge_instance_unavailable'))
      return
    }

    respondIfConnected(
      socket,
      successResponse(request.id, {
        sessionId: 'araya:main',
        conversationId: description.conversationId,
        instanceId,
      }),
    )
  }

  function handleConnection(socket: Socket) {
    if (state !== 'listening') {
      socket.destroy()
      return
    }

    if (clients.size >= MAX_BRIDGE_CONNECTIONS) {
      respond(socket, errorResponse(null, 'bridge_busy'))
      return
    }

    clients.add(socket)
    unclassifiedClients.add(socket)
    socket.once('close', () => {
      removeClient(socket)
      unclassifiedClients.delete(socket)
    })
    let frame = Buffer.alloc(0)
    let handled = false
    socket.setTimeout(SOCKET_IDLE_TIMEOUT_MS, () => {
      if (handled) {
        return
      }

      handled = true
      respond(socket, errorResponse(null, 'request_timeout'))
    })

    socket.on('data', (chunk: Buffer) => {
      if (handled) {
        return
      }

      const candidate = Buffer.concat([frame, chunk])
      if (
        candidate.byteLength > FRONTEND_BRIDGE_MAX_REQUEST_BYTES &&
        !candidate
          .toString('utf8', 0, Math.min(candidate.byteLength, 1024))
          .trimStart()
          .startsWith('{')
      ) {
        handled = true
        respond(socket, errorResponse(null, 'frame_too_large'))
        return
      }

      if (candidate.byteLength > MAX_LOOP_STATE_JSON_FRAME_BYTES) {
        handled = true
        respond(socket, errorResponse(null, 'frame_too_large'))
        return
      }

      frame = candidate

      if (frame.includes(0x0a)) {
        handled = true
        sendFrame(socket, frame)
      }
    })
    socket.once('end', () => {
      if (handled) {
        return
      }

      handled = true
      sendFrame(socket, frame)
    })
    socket.once('error', () => {
      socket.destroy()
    })
  }

  async function unlinkOwnedSocket() {
    if (socketIdentity === undefined) {
      return
    }

    const stat = await lstatOrMissing(socketPath)

    if (
      stat === undefined ||
      !stat.isSocket() ||
      stat.dev !== socketIdentity.dev ||
      stat.ino !== socketIdentity.ino
    ) {
      return
    }

    try {
      await fs.unlink(socketPath)
    } catch (error) {
      if (!isErrno(error, 'ENOENT')) {
        throw error
      }
    }
  }

  function ensureStartActive(signal: AbortSignal) {
    if (signal.aborted) throw bridgeError('FRONTEND_BRIDGE_START_STOPPED')
  }

  // 値を待っている間に停止された場合は、その値を使う前にここで打ち切る
  function ensureStartActiveFor<T>(signal: AbortSignal, value: T) {
    ensureStartActive(signal)
    return value
  }

  async function startInternal(signal: AbortSignal) {
    ensureStartActive(signal)
    if (Buffer.byteLength(socketPath, 'utf8') > SOCKET_PATH_MAX_BYTES) {
      throw bridgeError('frontend_bridge_socket_path_too_long')
    }

    await secureBridgeDirectory(path.dirname(socketPath))
    ensureStartActive(signal)
    instanceId = createHash('sha256')
      .update(ensureStartActiveFor(signal, await fs.realpath(deps.dataDir)), 'utf8')
      .digest('hex')
    await removeStaleSocket(socketPath)
    ensureStartActive(signal)

    const activeServer = createServer(handleConnection)
    server = activeServer
    activeServer.on('error', (error) => {
      if (state === 'listening') {
        deps.onError?.(frontendBridgeErrorCode(error))
      }
    })

    try {
      await listen(activeServer, socketPath)
      const socketStat = await fs.lstat(socketPath)

      if (!socketStat.isSocket() || socketStat.uid !== process.getuid?.()) {
        throw bridgeError('frontend_bridge_socket_untrusted')
      }

      socketIdentity = { dev: socketStat.dev, ino: socketStat.ino }
      ensureStartActive(signal)
      await fs.chmod(socketPath, BRIDGE_SOCKET_MODE)
      ensureStartActive(signal)
      const securedSocketStat = await fs.lstat(socketPath)
      ensureStartActive(signal)

      if (
        !securedSocketStat.isSocket() ||
        securedSocketStat.uid !== process.getuid?.() ||
        securedSocketStat.dev !== socketIdentity.dev ||
        securedSocketStat.ino !== socketIdentity.ino ||
        (securedSocketStat.mode & 0o777) !== BRIDGE_SOCKET_MODE
      ) {
        throw bridgeError('frontend_bridge_socket_permissions')
      }

      state = 'listening'
    } catch (error) {
      await closeInternal().catch(() => {})
      throw error
    }
  }

  async function closeInternal() {
    if (closePromise !== undefined) {
      await closePromise
      if (server === undefined && socketIdentity === undefined && clients.size === 0) return
    }
    const closing = (async () => {
      for (const client of clients) {
        client.destroy()
      }
      clients.clear()

      if (server !== undefined) {
        const activeServer = server
        await closeServer(activeServer)
        if (server === activeServer) server = undefined
      }

      await unlinkOwnedSocket()
      socketIdentity = undefined
    })()
    closePromise = closing
    try {
      await closing
    } finally {
      if (closePromise === closing) closePromise = undefined
    }
  }

  return {
    socketPath,
    async start(signal?: AbortSignal) {
      if (state !== 'new') {
        throw bridgeError('frontend_bridge_already_started')
      }

      state = 'starting'
      const controller = new AbortController()
      startAbortController = controller
      let abortListener: (() => void) | undefined
      // 停止の監視は startInternal より先に始める（中止済みなら中止済みの signal を渡す）
      function startUnlessStopped(stopped: Promise<never>) {
        startPromise = startInternal(controller.signal)
        return Promise.race([startPromise, stopped])
      }

      try {
        await startUnlessStopped(
          new Promise<never>((_resolve, reject) => {
            abortListener = () => {
              const error = bridgeError('FRONTEND_BRIDGE_START_STOPPED')
              controller.abort(error)
              reject(error)
            }
            if (signal?.aborted) {
              abortListener()
            } else {
              signal?.addEventListener('abort', abortListener, { once: true })
            }
          }),
        )
        ensureStartActive(controller.signal)
        state = 'listening'
      } catch (error) {
        controller.abort(error)
        state = 'closed'

        try {
          await closeInternal()
        } catch {
          // 起動失敗時は元の安全拒否理由を呼び出し側へ返す
        }

        throw error
      } finally {
        if (abortListener !== undefined) signal?.removeEventListener('abort', abortListener)
        if (startAbortController === controller) startAbortController = undefined
      }
    },
    stopAccepting() {
      accepting = false
    },
    async close() {
      if (state === 'closed') {
        return
      }

      accepting = false

      if (state === 'starting') {
        state = 'closed'
        startAbortController?.abort(bridgeError('FRONTEND_BRIDGE_START_STOPPED'))
        await closeInternal()
        return
      }

      state = 'closed'
      await closeInternal()
    },
  } satisfies FrontendBridge
}
