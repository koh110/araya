import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createConnection, createServer, type Server, type Socket } from 'node:net'

import { TURN_RESULT_TEXT_MAX_BYTES } from '../agent/text-limits.ts'
import type {
  ArayaAgentHistory,
  ArayaAgentSession,
  ArayaAgentSubmissionProjection,
  ArayaAgentSubmissionReceipt,
  ArayaAgentSubmissionStatus,
  ArayaAgentTranscriptItem,
} from '../agent/host.ts'
import type { ProgressActivity } from '../agent/progress.ts'
import type { HootRun } from '../hoot/model.ts'

export const FRONTEND_BRIDGE_PROTOCOL_VERSION = 1
export const FRONTEND_BRIDGE_MAX_REQUEST_BYTES = 16 * 1024
export const FRONTEND_BRIDGE_MAX_RESPONSE_BYTES = 128 * 1024
export const FRONTEND_BRIDGE_MAX_CHILD_ACTIVITIES = 64
export const FRONTEND_BRIDGE_MAX_CONTENT_BYTES = 6 * 1024
const SOCKET_PATH_MAX_BYTES = 100
const SOCKET_IDLE_TIMEOUT_MS = 5_000
const SOCKET_PROBE_TIMEOUT_MS = 500
const MAX_HISTORY_ITEMS = 10
const DEFAULT_HISTORY_ITEMS = 3
const HISTORY_RESPONSE_MAX_BYTES = 110 * 1024
const MAX_HOOT_HISTORY_ITEMS = 5
const MAX_SUBMISSION_WAIT_MS = 10_000
const MAX_RETAINED_SUBMISSIONS = 128
const MAX_ACTIVE_SUBMISSIONS = 32
const MAX_BRIDGE_CLIENTS = 32
const MAX_SUBMISSION_RESULT_BYTES = TURN_RESULT_TEXT_MAX_BYTES
const MAX_HOOT_HISTORY_REASON_BYTES = 300
const MAX_HOOT_HISTORY_SUMMARY_BYTES = 700
const DURABLE_STATUS_POLL_INTERVAL_MS = 250
const BRIDGE_DIRECTORY_MODE = 0o700
const BRIDGE_SOCKET_MODE = 0o600
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u
const TRANSCRIPT_CURSOR_PATTERN = /^\d+:(?:-1|\d+)$/u
const HOOT_HISTORY_CURSOR_PATTERN = /^hoot:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u

type FrontendBridgeSession = Pick<ArayaAgentSession, 'describe' | 'history' | 'submissionStatus'>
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
      op: 'control.execute'
      requestId: string
      commandName: 'araya' | 'hoot'
      subcommandGroup: string | null
      subcommand: string
      options: Record<string, string | number | boolean>
    }
  | { version: 1; id: string; op: 'hoot.history'; cursor: string | null; limit: number }
  | { version: 1; id: string; op: 'conversation.history'; cursor: string | null; limit: number }
  | { version: 1; id: string; op: 'conversation.submit'; requestId: string; content: string }
  | { version: 1; id: string; op: 'conversation.wait'; requestId: string; waitMs: number }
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
      error: { code: string }
    }
type BridgeSubmissionState = {
  requestId: string
  contentDigest: string
  status: 'queued' | 'accepted' | 'done' | 'failed'
  receipt?: ArayaAgentSubmissionReceipt
  result?: string
  resultTruncated?: boolean
  userItemId?: string
  userText?: string
  assistantText?: string
  assistantTextTruncated?: boolean
  resultItemId?: string
  errorCode?: string
  acceptanceResponders: Map<Socket, string>
  waiters: Set<() => void>
}
type HootHistoryRun = Pick<
  HootRun,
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
  start(): Promise<void>
  close(): Promise<void>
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

function safeProgressActivity(activity: ProgressActivity): ProgressView {
  return {
    operation: activity.operation,
    phaseStartedAtMs: activity.phaseStartedAtMs,
    phaseStartedAtIsEstimated: activity.phaseStartedAtIsEstimated,
  }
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

function hootHistoryResult(runs: readonly HootRun[], cursor: string | null, limit: number) {
  const cursorIndex =
    cursor === null ? runs.length : runs.findIndex((run) => run.occurrenceKey === cursor)
  const cursorReset = cursor !== null && cursorIndex < 0
  const end = cursor === null || cursorReset ? runs.length : cursorIndex
  const start = Math.max(0, end - limit)
  const projectedRuns: HootHistoryRun[] = runs.slice(start, end).map((run) => {
    return {
      occurrenceKey: run.occurrenceKey,
      plannedAt: run.plannedAt,
      decidedAt: run.decidedAt,
      source: run.source,
      decision: run.decision,
      reason: clipText(run.reason, MAX_HOOT_HISTORY_REASON_BYTES),
      summary: clipText(run.summary, MAX_HOOT_HISTORY_SUMMARY_BYTES),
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

function clipSubmissionResult(value: string) {
  if (Buffer.byteLength(value, 'utf8') <= MAX_SUBMISSION_RESULT_BYTES) {
    return { text: value, truncated: false }
  }

  let text = ''
  let bytes = 0

  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, 'utf8')

    if (bytes + characterBytes > MAX_SUBMISSION_RESULT_BYTES - 3) {
      break
    }

    text += character
    bytes += characterBytes
  }

  return { text: `${text}…`, truncated: true }
}

function validateRequest(
  value: unknown,
): { ok: true; request: BridgeRequest } | { ok: false; response: BridgeResponse } {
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

  if (value.op === 'control.execute') {
    if (
      Object.keys(value).some((key) => {
        return ![
          'version',
          'id',
          'op',
          'requestId',
          'commandName',
          'subcommandGroup',
          'subcommand',
          'options',
        ].includes(key)
      }) ||
      typeof value.requestId !== 'string' ||
      !REQUEST_ID_PATTERN.test(value.requestId) ||
      (value.commandName !== 'araya' && value.commandName !== 'hoot') ||
      (value.subcommandGroup !== null &&
        (typeof value.subcommandGroup !== 'string' ||
          !/^[a-z][a-z0-9_-]{0,31}$/u.test(value.subcommandGroup))) ||
      typeof value.subcommand !== 'string' ||
      !/^[a-z][a-z0-9_-]{0,31}$/u.test(value.subcommand) ||
      !isRecord(value.options) ||
      Object.keys(value.options).length > 20 ||
      Object.entries(value.options).some(([key, option]) => {
        return (
          !/^[a-z][a-z0-9_-]{0,31}$/u.test(key) ||
          (typeof option !== 'string' &&
            typeof option !== 'number' &&
            typeof option !== 'boolean') ||
          (typeof option === 'string' && Buffer.byteLength(option, 'utf8') > 1_000) ||
          (typeof option === 'number' && !Number.isFinite(option))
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
        subcommandGroup: value.subcommandGroup,
        subcommand: value.subcommand,
        options: value.options as Record<string, string | number | boolean>,
      },
    }
  }

  if (value.op === 'hoot.history') {
    if (
      Object.keys(value).some((key) => {
        return !['version', 'id', 'op', 'cursor', 'limit'].includes(key)
      })
    ) {
      return { ok: false, response: errorResponse(id, 'invalid_request') }
    }

    const cursor = value.cursor === undefined ? null : value.cursor
    const limit = value.limit === undefined ? MAX_HOOT_HISTORY_ITEMS : value.limit

    if (
      (cursor !== null &&
        (typeof cursor !== 'string' || !HOOT_HISTORY_CURSOR_PATTERN.test(cursor))) ||
      typeof limit !== 'number' ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > MAX_HOOT_HISTORY_ITEMS
    ) {
      return { ok: false, response: errorResponse(id, 'invalid_request') }
    }

    return { ok: true, request: { version: 1, id, op: 'hoot.history', cursor, limit } }
  }

  if (value.op === 'conversation.history') {
    if (
      Object.keys(value).some((key) => {
        return !['version', 'id', 'op', 'cursor', 'limit'].includes(key)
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
          (cursor !== 'latest' && !TRANSCRIPT_CURSOR_PATTERN.test(cursor)))) ||
      typeof limit !== 'number' ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > MAX_HISTORY_ITEMS
    ) {
      return { ok: false, response: errorResponse(id, 'invalid_request') }
    }

    return {
      ok: true,
      request: { version: 1, id, op: 'conversation.history', cursor, limit },
    }
  }

  if (value.op === 'conversation.submit') {
    if (
      Object.keys(value).some((key) => {
        return !['version', 'id', 'op', 'requestId', 'content'].includes(key)
      })
    ) {
      return { ok: false, response: errorResponse(id, 'invalid_request') }
    }

    if (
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
        op: 'conversation.submit',
        requestId: value.requestId,
        content: value.content,
      },
    }
  }

  if (value.op === 'conversation.wait') {
    if (
      Object.keys(value).some((key) => {
        return !['version', 'id', 'op', 'requestId', 'waitMs'].includes(key)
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
      waitMs > MAX_SUBMISSION_WAIT_MS
    ) {
      return { ok: false, response: errorResponse(id, 'invalid_request') }
    }

    return {
      ok: true,
      request: { version: 1, id, op: 'conversation.wait', requestId: value.requestId, waitMs },
    }
  }

  return { ok: false, response: errorResponse(id, 'unsupported_operation') }
}

function errorResponse(id: string | null, code: string): BridgeResponse {
  return {
    version: FRONTEND_BRIDGE_PROTOCOL_VERSION,
    id,
    ok: false,
    error: { code },
  }
}

function successResponse(id: string, result: Record<string, unknown>): BridgeResponse {
  return {
    version: FRONTEND_BRIDGE_PROTOCOL_VERSION,
    id,
    ok: true,
    result,
  }
}

function encodeResponse(response: BridgeResponse) {
  const frame = Buffer.from(`${JSON.stringify(response)}\n`, 'utf8')

  if (frame.byteLength <= FRONTEND_BRIDGE_MAX_RESPONSE_BYTES) {
    return frame
  }

  return Buffer.from(
    `${JSON.stringify(errorResponse(response.id, 'response_too_large'))}\n`,
    'utf8',
  )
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

async function probeSocket(socketPath: string): Promise<'active' | 'stale' | 'missing'> {
  return await new Promise((resolve, reject) => {
    const socket = createConnection(socketPath)
    const timeout = setTimeout(() => {
      socket.destroy()
      reject(bridgeError('frontend_bridge_socket_probe_timeout'))
    }, SOCKET_PROBE_TIMEOUT_MS)
    timeout.unref?.()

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
    const onListening = () => {
      server.removeListener('error', onError)
      resolve()
    }
    const onError = (error: Error) => {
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
  hootHistory?: () => Promise<readonly HootRun[]>
  control?: (input: {
    requestId: string
    commandName: 'araya' | 'hoot'
    subcommandGroup: string | null
    subcommand: string
    options: Record<string, string | number | boolean>
  }) => Promise<string>
  submit?: (
    input: { content: string; requestId: string },
    onAccepted: (receipt: ArayaAgentSubmissionReceipt) => void,
    onCompleted: (projection: ArayaAgentSubmissionProjection) => void,
  ) => Promise<string>
  onError?: (code: string) => void
}): FrontendBridge {
  const socketPath = frontendBridgeSocketPath(deps.dataDir)
  let instanceId: string | undefined
  let state: BridgeState = 'new'
  let server: Server | undefined
  let startPromise: Promise<void> | undefined
  let socketIdentity: SocketIdentity | undefined
  const clients = new Set<Socket>()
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
    const activeCount = [...submissions.values()].filter((submission) => {
      return submission.status === 'queued' || submission.status === 'accepted'
    }).length

    if (activeCount >= MAX_ACTIVE_SUBMISSIONS || submissions.size >= MAX_RETAINED_SUBMISSIONS) {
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

  function startSubmission(
    socket: Socket,
    request: Extract<BridgeRequest, { op: 'conversation.submit' }>,
  ) {
    socket.setTimeout(0)
    const contentDigest = createHash('sha256').update(request.content).digest('hex')
    const existing = submissions.get(request.requestId)

    if (existing !== undefined) {
      if (existing.contentDigest !== contentDigest) {
        respondIfConnected(socket, errorResponse(request.id, 'request_id_conflict'))
      } else if (existing.receipt !== undefined) {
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
        { content: request.content, requestId: request.requestId },
        (receipt) => {
          if (
            accepted ||
            receipt.requestId !== request.requestId ||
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

          const userText = clipSubmissionResult(projection.userText)
          const assistantText = clipSubmissionResult(projection.assistantText)
          submission.userItemId = projection.userItemId
          submission.userText = userText.text
          submission.assistantText = assistantText.text
          submission.assistantTextTruncated =
            assistantText.truncated || projection.assistantTextTruncated === true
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
          const result = clipSubmissionResult(answer)
          submission.result = result.text
          submission.resultTruncated = result.truncated
          submission.status = 'done'
          notifySubmission(submission)
        }
      },
      () => {
        submission.status = 'failed'
        submission.errorCode = accepted ? 'submission_failed' : 'submission_rejected'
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
      const history: ArayaAgentHistory = await deps.session.history({
        cursor: request.cursor,
        limit: request.limit,
      })
      // host の history() は items を古い順（chronological）で返す。response frame 上限があるため
      // byte budget に収まらない場合は新しい item を優先して残し、省略した古い item については
      // hasMore: true を返す。
      const items: ArayaAgentTranscriptItem[] = []
      let historyBytes = 0
      let truncated = false

      for (let index = history.items.length - 1; index >= 0; index -= 1) {
        const item = history.items[index] as ArayaAgentTranscriptItem
        const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8')

        if (historyBytes + itemBytes > HISTORY_RESPONSE_MAX_BYTES) {
          truncated = true
          break
        }

        items.push(item)
        historyBytes += itemBytes
      }

      items.reverse()

      respondIfConnected(
        socket,
        successResponse(request.id, {
          items,
          cursor: history.cursor,
          hasMore: history.hasMore || truncated,
        }),
      )
    } catch {
      respondIfConnected(socket, errorResponse(request.id, 'history_unavailable'))
    }
  }

  function durableSubmissionStatusResponse(
    id: string,
    requestId: string,
    status: ArayaAgentSubmissionStatus,
  ): BridgeResponse {
    if (status.status === 'unknown') {
      return successResponse(id, {
        requestId,
        status: 'unknown',
        receipt: null,
        errorCode: null,
        result: null,
        resultTruncated: false,
        userItemId: null,
        userText: null,
        assistantText: null,
        assistantTextTruncated: false,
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
        resultTruncated: false,
        userItemId: null,
        userText: null,
        assistantText: null,
        assistantTextTruncated: false,
        resultItemId: null,
      })
    }

    if (status.status === 'failed') {
      const errorCode = /^[a-z0-9_]{1,64}$/u.test(status.errorCode)
        ? status.errorCode
        : 'submission_failed'

      return successResponse(id, {
        requestId,
        status: 'failed',
        receipt,
        errorCode,
        result: null,
        resultTruncated: false,
        userItemId: null,
        userText: null,
        assistantText: null,
        assistantTextTruncated: false,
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

    const result = clipSubmissionResult(status.result)
    const userText = clipSubmissionResult(projection.userText)
    const assistantText = clipSubmissionResult(projection.assistantText)
    return successResponse(id, {
      requestId,
      status: 'done',
      receipt,
      errorCode: null,
      result: result.text,
      resultTruncated: result.truncated,
      userItemId: projection.userItemId,
      userText: userText.text,
      assistantText: assistantText.text,
      assistantTextTruncated:
        assistantText.truncated || projection.assistantTextTruncated === true,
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

      respondIfConnected(
        socket,
        durableSubmissionStatusResponse(request.id, request.requestId, status),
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
    const submission = submissions.get(request.requestId)

    if (submission === undefined) {
      await sendDurableSubmissionStatus(socket, request)
      return
    }

    await waitForSubmission(submission, request.waitMs, socket)
    respondIfConnected(
      socket,
      successResponse(request.id, {
        requestId: submission.requestId,
        status: submission.status,
        receipt: submission.receipt ?? null,
        errorCode: submission.errorCode ?? null,
        result: submission.result ?? null,
        resultTruncated: submission.resultTruncated ?? false,
        userItemId: submission.userItemId ?? null,
        userText: submission.userText ?? null,
        assistantText: submission.assistantText ?? null,
        assistantTextTruncated: submission.assistantTextTruncated ?? false,
        resultItemId: submission.resultItemId ?? null,
      }),
    )
  }

  function removeClient(socket: Socket) {
    clients.delete(socket)
  }

  function sendFrame(socket: Socket, frame: Buffer) {
    if (frame.byteLength > FRONTEND_BRIDGE_MAX_REQUEST_BYTES) {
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
      value = JSON.parse(frame.subarray(0, newline).toString('utf8')) as unknown
    } catch {
      respond(socket, errorResponse(null, 'invalid_json'))
      return
    }

    const validated = validateRequest(value)

    if (!validated.ok) {
      respond(socket, validated.response)
      return
    }

    const request = validated.request

    if (request.op === 'conversation.history') {
      void sendHistory(socket, request)
      return
    }

    if (request.op === 'conversation.submit') {
      startSubmission(socket, request)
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
          const text = await executeControl({
            requestId: request.requestId,
            commandName: request.commandName,
            subcommandGroup: request.subcommandGroup,
            subcommand: request.subcommand,
            options: request.options,
          })
          const clipped = clipSubmissionResult(text)

          respondIfConnected(
            socket,
            successResponse(request.id, { text: clipped.text, truncated: clipped.truncated }),
          )
        } catch {
          respondIfConnected(socket, errorResponse(request.id, 'control_failed'))
        }
      })()
      return
    }

    if (request.op === 'hoot.history') {
      if (deps.hootHistory === undefined) {
        respondIfConnected(socket, errorResponse(request.id, 'hoot_history_unavailable'))
        return
      }

      socket.setTimeout(0)
      void (async () => {
        try {
          const runs = await deps.hootHistory?.()

          if (runs === undefined) {
            respondIfConnected(socket, errorResponse(request.id, 'hoot_history_unavailable'))
            return
          }

          respondIfConnected(
            socket,
            successResponse(request.id, hootHistoryResult(runs, request.cursor, request.limit)),
          )
        } catch {
          respondIfConnected(socket, errorResponse(request.id, 'hoot_history_unavailable'))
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

    if (clients.size >= MAX_BRIDGE_CLIENTS) {
      respond(socket, errorResponse(null, 'bridge_busy'))
      return
    }

    clients.add(socket)
    socket.once('close', () => {
      removeClient(socket)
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

      if (frame.byteLength + chunk.byteLength > FRONTEND_BRIDGE_MAX_REQUEST_BYTES) {
        handled = true
        respond(socket, errorResponse(null, 'frame_too_large'))
        return
      }

      frame = Buffer.concat([frame, chunk])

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

  async function startInternal() {
    if (Buffer.byteLength(socketPath, 'utf8') > SOCKET_PATH_MAX_BYTES) {
      throw bridgeError('frontend_bridge_socket_path_too_long')
    }

    await secureBridgeDirectory(path.dirname(socketPath))
    const canonicalDataDir = await fs.realpath(deps.dataDir)
    instanceId = createHash('sha256').update(canonicalDataDir, 'utf8').digest('hex')
    await removeStaleSocket(socketPath)

    const activeServer = createServer(handleConnection)
    server = activeServer
    activeServer.on('error', (error) => {
      if (state === 'listening') {
        deps.onError?.(frontendBridgeErrorCode(error))
      }
    })

    await listen(activeServer, socketPath)

    const socketStat = await fs.lstat(socketPath)

    if (!socketStat.isSocket() || socketStat.uid !== process.getuid?.()) {
      throw bridgeError('frontend_bridge_socket_untrusted')
    }

    socketIdentity = { dev: socketStat.dev, ino: socketStat.ino }
    await fs.chmod(socketPath, BRIDGE_SOCKET_MODE)
    const securedSocketStat = await fs.lstat(socketPath)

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
  }

  async function closeInternal() {
    for (const client of clients) {
      client.destroy()
    }
    clients.clear()

    if (server !== undefined) {
      await closeServer(server)
      server = undefined
    }

    await unlinkOwnedSocket()
    socketIdentity = undefined
  }

  return {
    socketPath,
    async start() {
      if (state !== 'new') {
        throw bridgeError('frontend_bridge_already_started')
      }

      state = 'starting'
      startPromise = startInternal()

      try {
        await startPromise
        state = 'listening'
      } catch (error) {
        state = 'closed'

        try {
          await closeInternal()
        } catch {
          // 起動失敗時は元の安全拒否理由を呼び出し側へ返す
        }

        throw error
      }
    },
    async close() {
      if (state === 'closed') {
        return
      }

      if (state === 'starting' && startPromise !== undefined) {
        try {
          await startPromise
        } catch {
          state = 'closed'
          return
        }
      }

      state = 'closed'
      await closeInternal()
    },
  }
}
