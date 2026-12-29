import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createServer, type Socket } from 'node:net'
import { test } from 'vite-plus/test'

import { client } from '@agentclientprotocol/sdk'
import { createAcpAgent } from './acp.ts'

function asRecord(value: unknown) {
  return isRecord(value) ? value : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireRecord(value: unknown) {
  const record = asRecord(value)
  if (record === undefined) throw new TypeError('Expected an object record')
  return record
}

function parseRecord(frame: string) {
  return requireRecord(JSON.parse(frame))
}

function requireUpdateEvent(value: unknown) {
  const event = requireRecord(value)
  requireRecord(event.update)
  return event
}

function getUpdateRecord(event: Record<string, unknown>) {
  return requireRecord(event.update)
}

function contentText(update: Record<string, unknown>) {
  const content = asRecord(update.content)
  return typeof content?.text === 'string' ? content.text : undefined
}

function makeHistoryHold(cursor: string | null) {
  let isHeld = false
  const held = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()

  return {
    cursor,
    held: held.promise,
    released: released.promise,
    release: () => {
      released.resolve()
    },
    markHeld: () => {
      isHeld = true
      held.resolve()
    },
    isHeld: () => {
      return isHeld
    },
  }
}

async function assertCancelledAfterRelease(
  early: { stopReason: string } | undefined,
  release: () => void,
  pending: Promise<{ stopReason: string }>,
) {
  release()
  assert.equal((early ?? (await pending)).stopReason, 'cancelled')
}

async function resolveAfter<T>(pending: Promise<T>, body: () => Promise<void>) {
  await body()
  return await pending
}

test('ACP agent attaches to Araya main and replays standard tool-call updates', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-acp-test-'))
  const socketPath = path.join(root, 'bridge.sock')
  const requests: Record<string, unknown>[] = []
  const delayedResponses = new Set<ReturnType<typeof setTimeout>>()
  const expectedDisconnects = new WeakSet<object>()
  const unexpectedSocketErrors: Error[] = []
  const historyItems: Record<string, unknown>[] = []
  const storedToolCall: Record<string, unknown> = {
    id: 'tool-1',
    name: 'bash',
    input: { command: 'printf hello' },
    output: null,
    isError: false,
  }
  let bridgeConversationId = 77
  historyItems.push(
    { id: '0:0', role: 'assistant', text: '', toolCalls: [storedToolCall] },
    ...Array.from({ length: 50 }, (_, index) => {
      return {
        id: `${index + 1}:0`,
        role: 'user',
        text: `prior user turn ${index} ${'x'.repeat(225_000)}`,
      }
    }),
  )
  let cancelRequestId: unknown
  let partialHistoryFailure = false
  let partialHistoryPageSent = false
  let omitWaitResult = false
  let failNullHistoryOnce = false
  let failedNullHistoryCount = 0
  let failAttachOnce = true
  let switchConversationAfterAttach = false
  let boundaryToolReplay = false
  let boundaryIdlePending = false
  let pagedToolReplay = false
  let pagedToolResultsComplete = false
  let chunkedAnswerToolReplay = false
  let identifiedAnswerReplay = false
  let resolveIncompleteHistoryReplay = false
  const chunkedAnswerText = 'a'.repeat(400 * 1024)
  const chunkedAnswerToolCall: Record<string, unknown> = {
    id: 'chunked-answer-tool',
    name: 'bash',
    input: { command: 'echo chunked answer' },
    output: null,
    isError: false,
  }
  const pagedToolCalls = Array.from({ length: 161 }, (_unused, index) => {
    return {
      id: `paged-tool-${index}`,
      name: 'bash',
      input: { command: `echo ${index}` },
      output: null,
      isError: false,
    }
  })
  const boundaryToolCall: Record<string, unknown> = {
    id: 'boundary-load-tool',
    name: 'bash',
    input: { command: 'echo boundary load' },
    output: null,
    isError: false,
  }
  let waitAnswer = 'current answer'
  let waitResultItemId: string | null = '9:0'
  const waitStarted = Promise.withResolvers<void>()
  let historyHold: ReturnType<typeof makeHistoryHold> | undefined
  const releaseHistoryHolds: (() => void)[] = []
  const historyWatchers = new Map<Socket, { id: string; conversationId: number }>()
  function notifyHistoryWatchers() {
    for (const [socket, watcher] of historyWatchers) {
      if (socket.destroyed) continue
      if (watcher.conversationId !== bridgeConversationId) {
        expectedDisconnects.add(socket)
        socket.end(
          `${JSON.stringify({
            version: 1,
            id: watcher.id,
            ok: false,
            error: { code: 'conversation_identity_changed' },
          })}\n`,
        )
        historyWatchers.delete(socket)
      } else {
        socket.write(
          `${JSON.stringify({
            version: 1,
            id: watcher.id,
            ok: true,
            result: { changed: true, conversationId: watcher.conversationId },
          })}\n`,
        )
      }
    }
  }
  const server = createServer((socket) => {
    socket.on('error', (error) => {
      const code = asRecord(error)?.code
      if (!expectedDisconnects.has(socket) || (code !== 'EPIPE' && code !== 'ECONNRESET')) {
        unexpectedSocketErrors.push(error)
      }
    })
    let frame = ''
    socket.on('data', (chunk) => {
      frame += chunk.toString('utf8')
      const newline = frame.indexOf('\n')
      if (newline < 0) return
      const request = parseRecord(frame.slice(0, newline))
      requests.push(request)
      if (request.op === 'conversation.watch') {
        const watcher = {
          id: String(request.id),
          conversationId: bridgeConversationId,
        }
        historyWatchers.set(socket, watcher)
        socket.once('close', () => {
          return historyWatchers.delete(socket)
        })
        socket.write(
          `${JSON.stringify({
            version: 1,
            id: watcher.id,
            ok: true,
            result: { ready: true, conversationId: watcher.conversationId },
          })}\n`,
        )
        return
      }
      if (request.op === 'conversation.model') {
        // model を読めない古い Bridge。本物と同じ形で拒否する
        expectedDisconnects.add(socket)
        socket.end(
          `${JSON.stringify({
            version: 1,
            id: request.id,
            ok: false,
            error: { code: 'unsupported_operation' },
          })}\n`,
        )
        return
      }
      if (request.op === 'conversation.history') expectedDisconnects.add(socket)
      if (request.op === 'conversation.submit' && request.content === 'cancel me') {
        cancelRequestId = request.requestId
      }
      if (request.op === 'conversation.submit' && request.content === 'history fail') {
        partialHistoryFailure = true
        partialHistoryPageSent = false
        omitWaitResult = true
        waitResultItemId = null
      }
      if (request.op === 'conversation.submit' && request.content === 'history unavailable') {
        omitWaitResult = true
        waitResultItemId = '70:0'
      }
      if (request.op === 'conversation.submit' && request.content === 'chunked answer tool') {
        chunkedAnswerToolReplay = true
        omitWaitResult = true
        waitResultItemId = null
      }
      if (
        request.op === 'conversation.submit' &&
        request.content === 'complete identified answer with unrelated incomplete item'
      ) {
        identifiedAnswerReplay = true
      }
      if (request.op === 'conversation.attach' && failAttachOnce) {
        failAttachOnce = false
        socket.end(
          `${JSON.stringify({
            version: 1,
            id: request.id,
            ok: false,
            error: { code: 'conversation_unavailable' },
          })}\n`,
        )
        return
      }
      const cursorParts = String(request.cursor).split(':')
      const start =
        (request.cursor === null
          ? -1
          : request.cursor === 'latest'
            ? historyItems.length - 11
            : Number(cursorParts[0])) + (request.cursor !== null && cursorParts[1] === '-1' ? 0 : 1)
      const pageLimit = typeof request.limit === 'number' ? request.limit : 10
      const pageItems = historyItems.slice(start, start + pageLimit)
      const replayPages = {
        pagedTool:
          pagedToolReplay && request.op === 'conversation.history'
            ? request.cursor === '70:0'
              ? {
                  items: [],
                  cursor: '70:0',
                  hasMore: false,
                  conversationId: bridgeConversationId,
                }
              : (() => {
                  const offset = Number(/:t:(\d+)$/u.exec(String(request.cursor))?.[1] ?? 0)
                  const pageCalls = pagedToolCalls.slice(offset, offset + pageLimit * 16)
                  const nextOffset = offset + pageCalls.length
                  const hasMore = nextOffset < pagedToolCalls.length
                  return {
                    items: Array.from(
                      { length: Math.ceil(pageCalls.length / 16) },
                      (_unused, groupIndex) => {
                        return {
                          id: '70:0',
                          role: 'assistant',
                          text: '',
                          toolCalls: pageCalls
                            .slice(groupIndex * 16, (groupIndex + 1) * 16)
                            .map((tool) => {
                              return {
                                ...tool,
                                output: pagedToolResultsComplete ? `result-${tool.id}` : null,
                              }
                            }),
                        }
                      },
                    ),
                    cursor: hasMore ? `70:0:0:t:${nextOffset}` : '70:0',
                    hasMore,
                    conversationId: bridgeConversationId,
                  }
                })()
            : undefined,
        chunkedAnswer:
          chunkedAnswerToolReplay && request.op === 'conversation.history'
            ? (() => {
                if (request.cursor === '67:-1') chunkedAnswerToolCall.output = 'chunked result'
                if (
                  request.cursor === '66:0' ||
                  request.cursor === '80:0' ||
                  request.cursor === '67:-1'
                ) {
                  return {
                    items: [
                      {
                        id: '67:0',
                        messageId: '67:0',
                        role: 'assistant',
                        text: chunkedAnswerText,
                        textOffset: 0,
                        textComplete: false,
                        toolCalls: [chunkedAnswerToolCall],
                      },
                    ],
                    cursor: `67:0:${chunkedAnswerText.length}`,
                    hasMore: true,
                    conversationId: bridgeConversationId,
                  }
                }
                if (request.cursor === `67:0:${chunkedAnswerText.length}`) {
                  return {
                    items: [
                      {
                        id: '67:0',
                        messageId: '67:0',
                        role: 'assistant',
                        text: ' completed answer',
                        textOffset: chunkedAnswerText.length,
                        textComplete: true,
                      },
                    ],
                    cursor: '67:0',
                    hasMore: false,
                    conversationId: bridgeConversationId,
                  }
                }
                return {
                  items: [],
                  cursor: request.cursor,
                  hasMore: false,
                  conversationId: bridgeConversationId,
                }
              })()
            : undefined,
        identifiedAnswer:
          identifiedAnswerReplay && request.op === 'conversation.history'
            ? {
                items: [
                  {
                    id: '80:0',
                    messageId: '80:0',
                    role: 'assistant',
                    text: 'unrelated unfinished answer',
                    textOffset: 0,
                    textComplete: false,
                  },
                  {
                    id: '81:0',
                    messageId: '81:0',
                    role: 'assistant',
                    text: 'identified successful answer',
                    textOffset: 0,
                    textComplete: true,
                  },
                ],
                cursor: '81:0',
                hasMore: false,
                conversationId: bridgeConversationId,
              }
            : undefined,
        resolvedIncomplete:
          resolveIncompleteHistoryReplay && request.op === 'conversation.history'
            ? {
                items: [
                  {
                    id: '80:0',
                    messageId: '80:0',
                    role: 'assistant',
                    text: ' resolved',
                    textOffset: 'unrelated unfinished answer'.length,
                    textComplete: true,
                  },
                ],
                cursor: '80:0',
                hasMore: false,
                conversationId: bridgeConversationId,
              }
            : undefined,
      }
      if (
        boundaryToolReplay &&
        request.op === 'conversation.history' &&
        request.cursor === '20:-1'
      ) {
        boundaryToolCall.output = 'boundary result'
      } else if (boundaryToolReplay && request.op === 'conversation.history') {
        boundaryToolCall.output = request.cursor === null ? null : 'boundary result'
      }
      function selectHistoryPage() {
        return (
          replayPages.pagedTool ??
          replayPages.resolvedIncomplete ??
          replayPages.identifiedAnswer ??
          replayPages.chunkedAnswer ??
          (boundaryToolReplay && request.op === 'conversation.history'
            ? request.cursor === null
              ? {
                  items: [
                    {
                      id: '20:0',
                      role: 'assistant',
                      text: '',
                      toolCalls: [boundaryToolCall],
                    },
                  ],
                  cursor: '50:0',
                  hasMore: false,
                  conversationId: bridgeConversationId,
                }
              : request.cursor === '20:-1'
                ? {
                    items: [
                      {
                        id: '20:0',
                        role: 'assistant',
                        text: '',
                        toolCalls: [boundaryToolCall],
                      },
                    ],
                    cursor: '20:0',
                    hasMore: false,
                    conversationId: bridgeConversationId,
                  }
                : boundaryIdlePending &&
                    request.cursor !== null &&
                    request.cursor !== '20:-1' &&
                    boundaryToolReplay
                  ? {
                      items: [
                        {
                          id: '20:0',
                          role: 'assistant',
                          text: '',
                          toolCalls: [boundaryToolCall],
                        },
                      ],
                      cursor: request.cursor,
                      hasMore: false,
                      conversationId: bridgeConversationId,
                    }
                  : {
                      items: [],
                      cursor: request.cursor,
                      hasMore: false,
                      conversationId: bridgeConversationId,
                    }
            : {
                items: pageItems,
                cursor: pageItems.at(-1)?.id ?? request.cursor,
                hasMore: start + pageItems.length < historyItems.length,
                conversationId: bridgeConversationId,
              })
        )
      }
      const result =
        request.op === 'conversation.attach'
          ? {
              sessionId: 'araya:main',
              conversationId: bridgeConversationId,
              instanceId: 'a'.repeat(64),
            }
          : request.op === 'conversation.history'
            ? selectHistoryPage()
            : request.op === 'conversation.submit'
              ? { status: 'accepted', requestId: request.requestId }
              : request.op === 'control.execute'
                ? { text: `${request.commandName}:${request.subcommand}` }
                : request.op === 'conversation.wait'
                  ? {
                      status: 'done',
                      requestId: request.requestId,
                      result: omitWaitResult ? null : waitAnswer,
                      assistantText: omitWaitResult ? null : waitAnswer,
                      resultItemId: waitResultItemId,
                    }
                  : { bridgeError: 'unsupported_operation' }
      if (request.op === 'conversation.wait' && request.requestId === cancelRequestId) {
        expectedDisconnects.add(socket)
        waitStarted.resolve()
        const delayedResponse = setTimeout(() => {
          delayedResponses.delete(delayedResponse)
          if (!socket.destroyed) {
            socket.end(`${JSON.stringify({ version: 1, id: request.id, ok: true, result })}\n`)
          }
        }, 5_000)
        delayedResponses.add(delayedResponse)
        return
      }
      if (request.op === 'conversation.history' && partialHistoryFailure) {
        if (!partialHistoryPageSent) {
          partialHistoryPageSent = true
          socket.end(
            `${JSON.stringify({
              version: 1,
              id: request.id,
              ok: true,
              result: {
                items: [
                  {
                    id: '80:0',
                    messageId: '80:0',
                    role: 'assistant',
                    text: 'partial answer',
                    textOffset: 0,
                    textComplete: false,
                  },
                ],
                cursor: '80:0',
                hasMore: true,
                conversationId: bridgeConversationId,
              },
            })}\n`,
          )
          return
        }
        if (request.cursor === '80:0') {
          socket.end(
            `${JSON.stringify({
              version: 1,
              id: request.id,
              ok: false,
              error: { code: 'history_unavailable' },
            })}\n`,
          )
          return
        }
      }
      const responseFrame = `${JSON.stringify({ version: 1, id: request.id, ok: true, result })}\n`
      if (request.op === 'conversation.history' && request.cursor === null && failNullHistoryOnce) {
        failNullHistoryOnce = false
        failedNullHistoryCount += 1
        socket.end(
          `${JSON.stringify({
            version: 1,
            id: request.id,
            ok: false,
            error: { code: 'history_unavailable' },
          })}\n`,
        )
        return
      }
      if (
        request.op === 'conversation.submit' &&
        typeof request.conversationId === 'number' &&
        request.conversationId !== bridgeConversationId
      ) {
        socket.end(
          `${JSON.stringify({
            version: 1,
            id: request.id,
            ok: false,
            error: { code: 'conversation_identity_changed' },
          })}\n`,
        )
        return
      }
      if (request.op === 'conversation.attach' && switchConversationAfterAttach) {
        switchConversationAfterAttach = false
        bridgeConversationId = 88
      }
      if (Buffer.byteLength(responseFrame) > 2 * 1024 * 1024) expectedDisconnects.add(socket)
      const pendingHistoryHold = historyHold
      if (
        request.op === 'conversation.history' &&
        pendingHistoryHold !== undefined &&
        request.cursor === pendingHistoryHold.cursor
      ) {
        historyHold = undefined
        expectedDisconnects.add(socket)
        pendingHistoryHold.markHeld()
        void pendingHistoryHold.released.then(() => {
          if (!socket.destroyed) socket.end(responseFrame)
        })
        return
      }
      socket.end(responseFrame)
    })
  })

  try {
    server.listen(socketPath)
    await once(server, 'listening')
    const updates: Record<string, unknown>[] = []
    const prematureUpdates: Record<string, unknown>[] = []
    let sessionRegistered = false
    const connection = client()
      .onNotification('session/update', ({ params }) => {
        if (!sessionRegistered) {
          prematureUpdates.push(requireUpdateEvent(params))
          return
        }
        updates.push(requireUpdateEvent(params))
      })
      .connect(createAcpAgent(socketPath))

    try {
      assert.equal(
        (
          await connection.agent.request('initialize', {
            protocolVersion: 2,
            clientInfo: { name: 'test-client', version: '1.0.0' },
            clientCapabilities: {},
          })
        ).protocolVersion,
        1,
      )
      await assert.rejects(connection.agent.request('session/new', { cwd: root, mcpServers: [] }))
      const initialReplayHold = makeHistoryHold(null)
      historyHold = initialReplayHold
      releaseHistoryHolds.push(initialReplayHold.release)
      const session = await connection.agent.request('session/new', { cwd: root, mcpServers: [] })
      assert.deepEqual(session, { sessionId: 'araya:main' })
      sessionRegistered = true
      assert.equal(prematureUpdates.length, 0)
      for (let attempt = 0; attempt < 100 && !initialReplayHold.isHeld(); attempt += 1) {
        await new Promise((resolve) => {
          return setTimeout(resolve, 5)
        })
      }
      assert.equal(initialReplayHold.isHeld(), true, 'initial replay page is held')
      const cancelledBeforeReplay = connection.agent.request('session/prompt', {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'cancel before replay' }],
      })
      await connection.agent.notify('session/cancel', { sessionId: session.sessionId })
      await assertCancelledAfterRelease(
        await Promise.race([
          cancelledBeforeReplay,
          new Promise<undefined>((resolve) => {
            return setTimeout(() => {
              return resolve(undefined)
            }, 50)
          }),
        ]),
        initialReplayHold.release,
        cancelledBeforeReplay,
      )
      assert.equal(
        requests.some((request) => {
          return request.op === 'conversation.submit' && request.content === 'cancel before replay'
        }),
        false,
      )
      for (let attempt = 0; attempt < 400; attempt += 1) {
        if (
          updates.filter((event) => {
            return getUpdateRecord(event).sessionUpdate === 'user_message_chunk'
          }).length === 50 &&
          updates.some((event) => {
            return getUpdateRecord(event).sessionUpdate === 'tool_call'
          }) &&
          updates.some((event) => {
            return getUpdateRecord(event).sessionUpdate === 'available_commands_update'
          })
        ) {
          break
        }
        await new Promise((resolve) => {
          return setTimeout(resolve, 5)
        })
      }
      assert.ok(
        updates.some((event) => {
          const update = getUpdateRecord(event)
          return (
            update.sessionUpdate === 'user_message_chunk' &&
            contentText(update)?.startsWith('prior user turn 0')
          )
        }),
      )
      assert.equal(
        updates.filter((event) => {
          return getUpdateRecord(event).sessionUpdate === 'user_message_chunk'
        }).length,
        50,
      )
      const replayRequests = requests.filter((request) => {
        return request.op === 'conversation.history' && request.cursor !== 'latest'
      })
      assert.ok(
        replayRequests.some((request, index) => {
          return (
            request.limit === 10 &&
            replayRequests[index + 1]?.cursor === request.cursor &&
            replayRequests[index + 1]?.limit === 5
          )
        }),
        'oversized history page is retried at the same cursor with a smaller item limit',
      )
      assert.ok(
        updates.some((event) => {
          const update = getUpdateRecord(event)
          return (
            update.sessionUpdate === 'tool_call' &&
            update.name === 'bash' &&
            update.status === 'in_progress' &&
            asRecord(update.rawInput)?.command === 'printf hello' &&
            update.rawOutput === undefined
          )
        }),
      )

      updates.length = 0
      await connection.agent.request('session/load', {
        sessionId: session.sessionId,
        cwd: root,
        mcpServers: [],
      })
      assert.equal(
        updates.some((event) => {
          const update = getUpdateRecord(event)
          return update.sessionUpdate === 'tool_call' && update.toolCallId === '0:0:tool-1'
        }),
        false,
        'session/load does not re-declare an already reported in-progress tool call',
      )
      assert.equal(
        updates.filter((event) => {
          return getUpdateRecord(event).sessionUpdate === 'user_message_chunk'
        }).length,
        50,
      )
      const watchDeadline = Date.now() + 3_000
      while (historyWatchers.size === 0 && Date.now() < watchDeadline) {
        await new Promise((resolve) => {
          return setTimeout(resolve, 5)
        })
      }
      assert.ok(historyWatchers.size > 0, 'session/load reconnects the history watch')
      updates.length = 0
      storedToolCall.output = 'hello'
      notifyHistoryWatchers()
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (
          updates.some((event) => {
            const update = getUpdateRecord(event)
            return update.sessionUpdate === 'tool_call_update' && update.status === 'completed'
          })
        ) {
          break
        }
        await new Promise((resolve) => {
          return setTimeout(resolve, 5)
        })
      }
      assert.ok(
        updates.some((event) => {
          const update = getUpdateRecord(event)
          return (
            update.sessionUpdate === 'tool_call_update' &&
            update.status === 'completed' &&
            update.rawOutput === 'hello'
          )
        }),
        'Pi Durable watch change updates a pending ACP command without another prompt',
      )
      const toolStatuses = updates.flatMap((event) => {
        const update = getUpdateRecord(event)
        return update.toolCallId === '0:0:tool-1' ? [update.status] : []
      })
      const completedIndex = toolStatuses.lastIndexOf('completed')
      assert.ok(completedIndex >= 0)
      assert.equal(toolStatuses.slice(completedIndex + 1).includes('in_progress'), false)

      const burstItems = Array.from({ length: 11 }, (_, index) => {
        return {
          id: `${51 + index}:0`,
          role: 'user',
          text: `idle burst ${index}`,
        }
      })
      historyItems.push(...burstItems)
      notifyHistoryWatchers()
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (
          updates.filter((event) => {
            const update = getUpdateRecord(event)
            return (
              update.sessionUpdate === 'user_message_chunk' &&
              contentText(update)?.startsWith('idle burst ')
            )
          }).length === burstItems.length
        ) {
          break
        }
        await new Promise((resolve) => {
          return setTimeout(resolve, 5)
        })
      }
      assert.deepEqual(
        updates
          .filter((event) => {
            const update = getUpdateRecord(event)
            return (
              update.sessionUpdate === 'user_message_chunk' &&
              contentText(update)?.startsWith('idle burst ')
            )
          })
          .map((event) => {
            return contentText(getUpdateRecord(event)) ?? ''
          }),
        burstItems.map((item) => {
          return item.text
        }),
      )

      const lateToolCall: Record<string, unknown> = {
        id: 'late-tool-1',
        name: 'bash',
        input: { command: 'echo late' },
        output: null,
        isError: false,
      }
      const loadRaceHold = makeHistoryHold('61:0')
      historyHold = loadRaceHold
      releaseHistoryHolds.push(loadRaceHold.release)
      historyItems.push(
        { id: '62:0', role: 'user', text: 'load race tail' },
        { id: '63:0', role: 'assistant', text: '', toolCalls: [lateToolCall] },
      )
      notifyHistoryWatchers()
      for (let attempt = 0; attempt < 100 && !loadRaceHold.isHeld(); attempt += 1) {
        await new Promise((resolve) => {
          return setTimeout(resolve, 5)
        })
      }
      assert.equal(loadRaceHold.isHeld(), true, 'idle history page is held for session/load')
      updates.length = 0
      await connection.agent.request('session/load', {
        sessionId: session.sessionId,
        cwd: root,
        mcpServers: [],
      })
      assert.equal(
        updates.some((event) => {
          const update = getUpdateRecord(event)
          return update.sessionUpdate === 'tool_call' && update.toolCallId === '0:0:tool-1'
        }),
        false,
        'session/load does not re-declare an already reported in-progress tool call',
      )
      const loadedUserMessages = updates.flatMap((event) => {
        const update = getUpdateRecord(event)
        return update.sessionUpdate === 'user_message_chunk' ? [contentText(update) ?? ''] : []
      })
      assert.equal(loadedUserMessages[0]?.startsWith('prior user turn 0'), true)
      assert.equal(loadedUserMessages.at(-1), 'load race tail')

      const reconnectedWatchDeadline = Date.now() + 3_000
      while (historyWatchers.size === 0 && Date.now() < reconnectedWatchDeadline) {
        await new Promise((resolve) => {
          return setTimeout(resolve, 5)
        })
      }
      assert.ok(historyWatchers.size > 0, 'watch reconnects after session/load')
      lateToolCall.output = 'late result'
      updates.length = 0
      notifyHistoryWatchers()
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (
          updates.some((event) => {
            const update = getUpdateRecord(event)
            return update.toolCallId === '63:0:late-tool-1' && update.status === 'completed'
          })
        ) {
          break
        }
        await new Promise((resolve) => {
          return setTimeout(resolve, 5)
        })
      }
      assert.deepEqual(
        updates.flatMap((event) => {
          const update = getUpdateRecord(event)
          return update.toolCallId === '63:0:late-tool-1' ? [update.status] : []
        }),
        ['completed'],
      )

      boundaryToolReplay = true
      boundaryIdlePending = true
      notifyHistoryWatchers()
      const boundaryIdleUpdateStart = updates.length
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (
          updates.slice(boundaryIdleUpdateStart).some((event) => {
            const update = getUpdateRecord(event)
            return update.toolCallId === '20:0:boundary-load-tool' && update.status === 'completed'
          })
        ) {
          break
        }
        await new Promise((resolve) => {
          return setTimeout(resolve, 5)
        })
      }
      assert.deepEqual(
        updates.slice(boundaryIdleUpdateStart).flatMap((event) => {
          const update = getUpdateRecord(event)
          return update.toolCallId === '20:0:boundary-load-tool' ? [update.status] : []
        }),
        ['completed'],
      )
      boundaryIdlePending = false
      const { length: boundaryReplayUpdateStart } = updates
      const { length: boundaryReplayRequestStart } = requests
      await connection.agent.request('session/load', {
        sessionId: session.sessionId,
        cwd: root,
        mcpServers: [],
      })
      assert.deepEqual(
        updates.slice(boundaryReplayUpdateStart).flatMap((event) => {
          const update = getUpdateRecord(event)
          return update.toolCallId === '20:0:boundary-load-tool'
            ? [{ status: update.status, rawOutput: update.rawOutput }]
            : []
        }),
        [],
      )
      assert.equal(
        requests.slice(boundaryReplayRequestStart).some((request) => {
          return request.op === 'conversation.history' && request.cursor === '20:-1'
        }),
        false,
      )
      boundaryToolReplay = false

      const largeAnswer = 'large assistant answer '.repeat(30_000)
      const firstAnswerChunkEnd = 400 * 1024
      const firstAnswerChunk = largeAnswer.slice(0, firstAnswerChunkEnd)
      const secondAnswerChunk = largeAnswer.slice(firstAnswerChunkEnd)
      historyItems.push(
        {
          id: '64:0',
          messageId: '64:0',
          role: 'assistant',
          text: firstAnswerChunk,
          textOffset: 0,
        },
        {
          id: '64:0',
          messageId: '64:0',
          role: 'assistant',
          text: secondAnswerChunk,
          textOffset: firstAnswerChunkEnd,
        },
      )
      waitAnswer = largeAnswer
      waitResultItemId = '64:0'
      const { length: largeAnswerUpdateStart } = updates
      assert.equal(
        (
          await connection.agent.request('session/prompt', {
            sessionId: session.sessionId,
            prompt: [{ type: 'text', text: 'large answer test' }],
          })
        ).stopReason,
        'end_turn',
      )
      const largeAnswerUpdates = updates.slice(largeAnswerUpdateStart).flatMap((event) => {
        const update = getUpdateRecord(event)
        return update.messageId === '64:0' && update.sessionUpdate === 'agent_message_chunk'
          ? [contentText(update) ?? '']
          : []
      })
      assert.deepEqual(largeAnswerUpdates, [firstAnswerChunk, secondAnswerChunk])
      assert.equal(largeAnswerUpdates.join(''), largeAnswer)
      waitAnswer = 'current answer'
      waitResultItemId = '9:0'

      waitAnswer = ''
      omitWaitResult = true
      waitResultItemId = null
      assert.equal(
        (
          await connection.agent.request('session/prompt', {
            sessionId: session.sessionId,
            prompt: [{ type: 'text', text: 'whitespace answer' }],
          })
        ).stopReason,
        'end_turn',
      )
      omitWaitResult = false
      waitAnswer = 'current answer'
      waitResultItemId = '9:0'

      assert.equal(
        (
          await connection.agent.request('session/prompt', {
            sessionId: session.sessionId,
            prompt: [
              { type: 'text', text: 'new request' },
              {
                type: 'resource_link',
                name: 'sample.txt',
                uri: 'file:///tmp/sample.txt',
                description: 'reference sample',
              },
            ],
          })
        ).stopReason,
        'end_turn',
      )
      assert.ok(
        updates.some((event) => {
          const update = getUpdateRecord(event)
          return (
            update.sessionUpdate === 'agent_message_chunk' &&
            contentText(update) === 'current answer'
          )
        }),
      )
      assert.ok(
        requests.some((request) => {
          return (
            request.op === 'conversation.submit' &&
            request.content ===
              'new request\n[ACP resource link]\nName: sample.txt\nURI: file:///tmp/sample.txt\nDescription: reference sample'
          )
        }),
      )
      assert.ok(
        requests.some((request) => {
          return request.op === 'conversation.wait' && request.includeResult === false
        }),
      )
      assert.equal(
        updates.filter((event) => {
          const update = getUpdateRecord(event)
          return update.sessionUpdate === 'tool_call' && update.toolCallId === '0:0:tool-1'
        }).length,
        0,
        'session/load does not replay an already completed tool call',
      )

      assert.equal(
        (
          await connection.agent.request('session/prompt', {
            sessionId: session.sessionId,
            prompt: [{ type: 'text', text: 'another request' }],
          })
        ).stopReason,
        'end_turn',
      )
      assert.equal(
        updates.filter((event) => {
          const update = getUpdateRecord(event)
          return update.sessionUpdate === 'tool_call' && update.toolCallId === '0:0:tool-1'
        }).length,
        0,
      )

      const incompleteAnswer = 'unfinished prior answer'
      historyItems.push({
        id: '65:0',
        messageId: '65:0',
        role: 'assistant',
        text: incompleteAnswer,
        textOffset: 0,
        textComplete: false,
      })
      updates.length = 0
      notifyHistoryWatchers()
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (
          updates.some((event) => {
            const update = getUpdateRecord(event)
            return (
              update.sessionUpdate === 'agent_message_chunk' &&
              contentText(update) === incompleteAnswer
            )
          })
        ) {
          break
        }
        await new Promise((resolve) => {
          return setTimeout(resolve, 5)
        })
      }
      assert.ok(
        updates.some((event) => {
          const update = getUpdateRecord(event)
          return (
            update.sessionUpdate === 'agent_message_chunk' &&
            contentText(update) === incompleteAnswer
          )
        }),
        'idle history sync emits the partial answer before the next prompt',
      )
      waitAnswer = ''
      omitWaitResult = true
      waitResultItemId = null
      await assert.rejects(
        connection.agent.request('session/prompt', {
          sessionId: 'araya:main',
          prompt: [{ type: 'text', text: 'empty answer after incomplete history' }],
        }),
      )
      waitAnswer = 'current answer'
      omitWaitResult = false
      waitResultItemId = '9:0'
      historyItems.push({
        id: '66:0',
        messageId: '65:0',
        role: 'assistant',
        text: ' continuation',
        textOffset: incompleteAnswer.length,
        textComplete: true,
      })
      await connection.agent.request('session/load', {
        sessionId: 'araya:main',
        cwd: root,
        mcpServers: [],
      })

      waitAnswer = ''
      omitWaitResult = true
      waitResultItemId = '81:0'
      updates.length = 0
      identifiedAnswerReplay = true
      assert.equal(
        (
          await connection.agent.request('session/prompt', {
            sessionId: 'araya:main',
            prompt: [
              { type: 'text', text: 'complete identified answer with unrelated incomplete item' },
            ],
          })
        ).stopReason,
        'end_turn',
      )
      assert.ok(
        updates.some((event) => {
          const update = getUpdateRecord(event)
          return (
            update.sessionUpdate === 'agent_message_chunk' &&
            update.messageId === '81:0' &&
            contentText(update) === 'identified successful answer'
          )
        }),
        'the completed resultItemId is delivered despite a different incomplete item',
      )
      identifiedAnswerReplay = false
      waitAnswer = 'current answer'
      omitWaitResult = false
      waitResultItemId = '9:0'
      resolveIncompleteHistoryReplay = true
      await connection.agent.request('session/load', {
        sessionId: 'araya:main',
        cwd: root,
        mcpServers: [],
      })
      resolveIncompleteHistoryReplay = false

      waitAnswer = ''
      omitWaitResult = true
      waitResultItemId = null
      chunkedAnswerToolCall.output = null
      updates.length = 0
      const { length: chunkedAnswerRequestStart } = requests
      let chunkedAnswerPromptError: unknown
      let chunkedAnswerPrompt: { stopReason: string } | undefined
      try {
        chunkedAnswerPrompt = await connection.agent.request('session/prompt', {
          sessionId: 'araya:main',
          prompt: [{ type: 'text', text: 'chunked answer tool' }],
        })
      } catch (error) {
        chunkedAnswerPromptError = error
      }
      assert.deepEqual(
        requests
          .slice(chunkedAnswerRequestStart)
          .filter((request) => {
            return request.op === 'conversation.history'
          })
          .map((request) => {
            return request.cursor
          }),
        ['80:0', '80:0', `67:0:${chunkedAnswerText.length}`, '67:-1'],
      )
      assert.deepEqual(
        updates.flatMap((event) => {
          const update = getUpdateRecord(event)
          return update.messageId === '67:0' && update.sessionUpdate === 'agent_message_chunk'
            ? [contentText(update) ?? '']
            : []
        }),
        [chunkedAnswerText, ' completed answer'],
      )
      assert.deepEqual(
        updates.flatMap((event) => {
          const update = getUpdateRecord(event)
          return update.toolCallId === '67:0:chunked-answer-tool'
            ? [{ update: update.sessionUpdate, status: update.status }]
            : []
        }),
        [
          { update: 'tool_call', status: 'in_progress' },
          { update: 'tool_call_update', status: 'completed' },
        ],
      )
      assert.equal(chunkedAnswerPromptError, undefined)
      assert.equal(chunkedAnswerPrompt?.stopReason, 'end_turn')
      chunkedAnswerToolReplay = false
      waitAnswer = 'current answer'
      omitWaitResult = false
      waitResultItemId = '9:0'

      await assert.rejects(
        connection.agent.request('session/prompt', {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'history fail' }],
        }),
      )
      assert.ok(
        updates.some((event) => {
          const update = getUpdateRecord(event)
          return (
            update.sessionUpdate === 'agent_message_chunk' &&
            contentText(update) === 'partial answer'
          )
        }),
        'partial answer is delivered before a history sync failure is reported',
      )
      partialHistoryFailure = false
      omitWaitResult = false
      waitResultItemId = '9:0'
      await assert.rejects(
        connection.agent.request('session/prompt', {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'history unavailable' }],
        }),
      )
      omitWaitResult = false
      waitResultItemId = '9:0'

      assert.equal(
        (
          await resolveAfter(
            connection.agent.request('session/prompt', {
              sessionId: session.sessionId,
              prompt: [{ type: 'text', text: 'cancel me' }],
            }),
            async () => {
              await waitStarted.promise
              await connection.agent.notify('session/cancel', { sessionId: session.sessionId })
            },
          )
        ).stopReason,
        'cancelled',
      )
      assert.equal(
        requests.some((request) => {
          return request.op === 'control.execute' && request.subcommand === 'stop'
        }),
        false,
      )

      assert.equal(
        (
          await connection.agent.request('session/prompt', {
            sessionId: session.sessionId,
            prompt: [{ type: 'text', text: '/araya status' }],
          })
        ).stopReason,
        'end_turn',
      )
      assert.ok(
        requests.some((request) => {
          return (
            request.op === 'control.execute' &&
            request.commandName === 'araya' &&
            request.subcommand === 'status' &&
            request.conversationId === 77
          )
        }),
      )
      assert.equal(
        requests.filter((request) => {
          return request.op === 'conversation.submit'
        }).length,
        10,
      )

      assert.equal(
        (
          await connection.agent.request('session/prompt', {
            sessionId: session.sessionId,
            prompt: [
              {
                type: 'text',
                text: '/araya model --model anthropic/claude-sonnet-5 --thinking high',
              },
            ],
          })
        ).stopReason,
        'end_turn',
      )
      assert.ok(
        requests.some((request) => {
          if (request.op !== 'control.execute' || request.subcommand !== 'model') return false
          const options = asRecord(request.options)
          return (
            request.commandName === 'araya' &&
            request.conversationId === 77 &&
            options?.model === 'anthropic/claude-sonnet-5' &&
            options?.thinking === 'high'
          )
        }),
      )

      const priorFailedReplayCount = failedNullHistoryCount
      failNullHistoryOnce = true
      await connection.agent.request('session/new', { cwd: root, mcpServers: [] })
      for (
        let attempt = 0;
        attempt < 100 && failedNullHistoryCount === priorFailedReplayCount;
        attempt += 1
      ) {
        await new Promise((resolve) => {
          return setTimeout(resolve, 5)
        })
      }
      assert.equal(failedNullHistoryCount, priorFailedReplayCount + 1)
      await connection.agent.request('session/load', {
        sessionId: session.sessionId,
        cwd: root,
        mcpServers: [],
      })
      updates.length = 0
      assert.equal(
        (
          await connection.agent.request('session/prompt', {
            sessionId: session.sessionId,
            prompt: [{ type: 'text', text: 'prompt after replay recovery' }],
          })
        ).stopReason,
        'end_turn',
      )
      assert.equal(
        updates.some((event) => {
          const update = getUpdateRecord(event)
          return (
            update.sessionUpdate === 'user_message_chunk' &&
            contentText(update)?.startsWith('prior user turn ')
          )
        }),
        false,
        'a prompt after successful session/load does not repeat the recovered history',
      )

      pagedToolReplay = true
      updates.length = 0
      notifyHistoryWatchers()
      for (let attempt = 0; attempt < 200; attempt += 1) {
        if (
          updates.filter((event) => {
            const update = getUpdateRecord(event)
            return update.sessionUpdate === 'tool_call' && update.status === 'in_progress'
          }).length === pagedToolCalls.length
        ) {
          break
        }
        await new Promise((resolve) => {
          return setTimeout(resolve, 5)
        })
      }
      assert.equal(
        updates.filter((event) => {
          const update = getUpdateRecord(event)
          return update.sessionUpdate === 'tool_call' && update.status === 'in_progress'
        }).length,
        pagedToolCalls.length,
      )
      updates.length = 0
      pagedToolResultsComplete = true
      notifyHistoryWatchers()
      for (let attempt = 0; attempt < 200; attempt += 1) {
        if (
          updates.filter((event) => {
            const update = getUpdateRecord(event)
            return update.sessionUpdate === 'tool_call_update' && update.status === 'completed'
          }).length === pagedToolCalls.length
        ) {
          break
        }
        await new Promise((resolve) => {
          return setTimeout(resolve, 5)
        })
      }
      assert.equal(
        updates.filter((event) => {
          const update = getUpdateRecord(event)
          return update.sessionUpdate === 'tool_call_update' && update.status === 'completed'
        }).length,
        pagedToolCalls.length,
        'idle history sync follows all tool-call continuation pages',
      )
      pagedToolReplay = false

      bridgeConversationId = 77
      switchConversationAfterAttach = true
      await assert.rejects(
        connection.agent.request('session/prompt', {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'conversation switched before submit' }],
        }),
      )
      const racedSubmission = requests.findLast((request) => {
        return (
          request.op === 'conversation.submit' &&
          request.content === 'conversation switched before submit'
        )
      })
      assert.equal(racedSubmission?.conversationId, 77)
      assert.equal(
        requests.some((request) => {
          return (
            request.op === 'conversation.wait' && request.requestId === racedSubmission?.requestId
          )
        }),
        false,
        'a stale conversation identity is rejected before waiting for a turn',
      )

      const { length: historyRequestCount } = requests.filter((request) => {
        return request.op === 'conversation.history'
      })
      assert.ok(historyWatchers.size > 0, 'watch remains attached to the original conversation')
      bridgeConversationId = 88
      historyItems.push({ id: '62:0', role: 'user', text: 'foreign main conversation' })
      notifyHistoryWatchers()
      for (let attempt = 0; attempt < 100 && historyWatchers.size > 0; attempt += 1) {
        await new Promise((resolve) => {
          return setTimeout(resolve, 5)
        })
      }
      assert.equal(historyWatchers.size, 0, 'identity change closes the old conversation watch')
      assert.equal(
        requests.filter((request) => {
          return request.op === 'conversation.history'
        }).length,
        historyRequestCount,
        'identity change does not read another conversation history',
      )
      assert.equal(
        updates.some((event) => {
          return contentText(getUpdateRecord(event)) === 'foreign main conversation'
        }),
        false,
      )
      await assert.rejects(
        connection.agent.request('session/prompt', {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: 'must not mix conversations' }],
        }),
      )
      assert.equal(
        requests.some((request) => {
          return (
            request.op === 'conversation.submit' && request.content === 'must not mix conversations'
          )
        }),
        false,
      )
    } finally {
      connection.close()
      for (const timer of delayedResponses) clearTimeout(timer)
      for (const release of releaseHistoryHolds) release()
      delayedResponses.clear()
    }
  } finally {
    server.close()
    await once(server, 'close')
    assert.deepEqual(unexpectedSocketErrors, [])
    await fs.rm(root, { recursive: true, force: true })
  }
})
