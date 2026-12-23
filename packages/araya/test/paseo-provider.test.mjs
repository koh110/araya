import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createServer } from 'node:net'
import { test } from 'vite-plus/test'

import { readProcessEnvironment } from './config.ts'
import {
  readBridgeSocketPath,
  defaultBridgeSocketPath,
} from '../../../packages/araya-main-paseo-provider/server/config.ts'
import { createProvider } from '../../../packages/araya-main-paseo-provider/server/provider.ts'
import { createFrontendBridge } from '../src/frontend/bridge.ts'

const sessionId = 'paseo-session-test'
const capabilities = [
  'prompt.message',
  'session.list',
  'session.persistence',
  'session.can_stop_runtime',
]

test('Paseo provider config validates explicit and environment socket paths', () => {
  const configuredPath = path.join(os.tmpdir(), 'araya-configured', 'frontend', 'bridge.sock')
  const environmentPath = path.join(os.tmpdir(), 'araya-environment', 'frontend', 'bridge.sock')
  const dataDir = path.join(os.tmpdir(), 'araya-data')

  assert.equal(
    readBridgeSocketPath(
      { socketPath: configuredPath },
      { ARAYA_FRONTEND_BRIDGE_SOCKET: environmentPath },
    ),
    configuredPath,
  )
  assert.equal(
    readBridgeSocketPath(undefined, { ARAYA_FRONTEND_BRIDGE_SOCKET: environmentPath }),
    environmentPath,
  )
  assert.equal(
    readBridgeSocketPath(undefined, { ARAYA_DATA_DIR: dataDir }),
    path.join(dataDir, 'frontend', 'bridge.sock'),
  )
  assert.equal(
    readBridgeSocketPath(undefined, { ARAYA_FRONTEND_BRIDGE_SOCKET: 'relative' }),
    undefined,
  )
  assert.equal(readBridgeSocketPath(undefined, {}), undefined)
  assert.equal(
    readBridgeSocketPath(undefined, { ARAYA_FRONTEND_BRIDGE_SOCKET: `/${'x'.repeat(100)}` }),
    undefined,
  )
  assert.equal(
    defaultBridgeSocketPath({ HOME: '/home/tester' }),
    path.join('/home/tester', '.araya', 'frontend', 'bridge.sock'),
  )
  assert.equal(
    defaultBridgeSocketPath({ ARAYA_DATA_DIR: '/araya-data' }),
    path.join('/araya-data', 'frontend', 'bridge.sock'),
  )
  assert.equal(defaultBridgeSocketPath({}), undefined)
})

async function createMockBridge(handler) {
  const directory = await fs.mkdtemp(
    path.join(readProcessEnvironment('TMPDIR') || os.tmpdir(), 'araya-paseo-provider-'),
  )
  const socketPath = path.join(directory, 'bridge.sock')
  const requests = []
  const waiters = new Set()
  const sockets = new Set()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.once('close', () => {
      return sockets.delete(socket)
    })
    let buffer = Buffer.alloc(0)
    let handled = false
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      const end = buffer.indexOf(0x0a)
      if (end < 0 || handled) return
      handled = true
      const request = JSON.parse(buffer.subarray(0, end).toString('utf8'))
      requests.push(request)
      for (const waiter of waiters) waiter(request)
      Promise.resolve(handler(request)).then((result) => {
        const bridgeResult =
          request.op === 'conversation.attach' &&
          result !== null &&
          typeof result === 'object' &&
          !Array.isArray(result) &&
          (typeof result.instanceId !== 'string' || !/^[a-f0-9]{64}$/u.test(result.instanceId))
            ? { ...result, instanceId: 'c'.repeat(64) }
            : result
        if (socket.destroyed) return
        if (bridgeResult?.bridgeError) {
          socket.end(
            JSON.stringify({
              version: 1,
              id: request.id,
              ok: false,
              error: {
                code: bridgeResult.bridgeError,
                ...(typeof bridgeResult.bridgeErrorMessage === 'string'
                  ? { message: bridgeResult.bridgeErrorMessage }
                  : {}),
              },
            }) + '\n',
          )
          return
        }
        socket.end(
          JSON.stringify({ version: 1, id: request.id, ok: true, result: bridgeResult }) + '\n',
        )
      })
    })
  })
  server.listen(socketPath)
  await once(server, 'listening')

  return {
    socketPath,
    requests,
    waitForOperation(operation, timeoutMs = 2_000) {
      const existing = requests.find((request) => {
        return request.op === operation
      })
      if (existing) return Promise.resolve(existing)
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(check)
          reject(new Error(`Timed out waiting for Bridge operation ${operation}`))
        }, timeoutMs)
        const check = (request) => {
          if (request.op !== operation) return
          clearTimeout(timer)
          waiters.delete(check)
          resolve(request)
        }
        waiters.add(check)
      })
    },
    async close() {
      for (const socket of sockets) socket.destroy()
      await new Promise((resolve, reject) => {
        return server.close((error) => {
          return error ? reject(error) : resolve()
        })
      })
      await fs.rm(directory, { recursive: true, force: true })
    },
  }
}

function makeBridgeHandler() {
  const submissions = new Map()
  let submissionId = 0
  return (request) => {
    if (request.op === 'conversation.attach')
      return { sessionId: 'araya:main', conversationId: 741 }
    if (request.op === 'conversation.history') {
      return {
        items: [{ id: 'history-1', role: 'assistant', text: 'prior Araya answer' }],
        cursor: 'history-1',
        hasMore: false,
      }
    }
    if (request.op === 'conversation.submit') {
      const existing = submissions.get(request.requestId)
      if (existing) {
        return existing.content === request.content
          ? existing.receipt
          : { bridgeError: 'request_id_conflict' }
      }
      const currentSubmissionId = ++submissionId
      const receipt = {
        status: 'accepted',
        requestId: request.requestId,
        submissionId: currentSubmissionId,
        conversationId: 741,
      }
      submissions.set(request.requestId, {
        content: request.content,
        receipt,
        userItemId: `${currentSubmissionId * 2}:0`,
        userText: `Paseo user said:\n${request.content.replaceAll('secret-value', '[REDACTED]')}`,
        resultItemId: `${currentSubmissionId * 2 + 1}:0`,
      })
      return receipt
    }
    if (request.op === 'conversation.wait') {
      const submission = submissions.get(request.requestId)
      return submission
        ? {
            requestId: request.requestId,
            status: 'done',
            receipt: submission.receipt,
            errorCode: null,
            result: 'mock Araya reply',
            userItemId: submission.userItemId,
            userText: submission.userText,
            assistantText: 'mock Araya reply',
            resultItemId: submission.resultItemId,
          }
        : {
            requestId: request.requestId,
            status: 'unknown',
            receipt: null,
            errorCode: null,
            result: null,
          }
    }
    return { bridgeError: 'unsupported_operation' }
  }
}

function collectEvents(connection) {
  const events = []
  const waiters = new Set()
  connection.onEvent((event) => {
    events.push(event)
    for (const waiter of waiters) waiter(event)
  })
  return {
    events,
    waitFor(predicate, timeoutMs = 2_000) {
      const existing = events.find(predicate)
      if (existing) return Promise.resolve(existing)
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(check)
          reject(new Error('Timed out waiting for provider event'))
        }, timeoutMs)
        const check = (event) => {
          if (!predicate(event)) return
          clearTimeout(timer)
          waiters.delete(check)
          resolve(event)
        }
        waiters.add(check)
      })
    },
  }
}

async function connectProvider(options = {}) {
  const launchEnv = options.launchEnv

  return await createProvider().connect({
    versions: [1],
    capabilities,
    ...(launchEnv === undefined
      ? {}
      : { launch: { command: 'paseo-daemon', args: [], env: launchEnv } }),
  })
}

function openSession(socketPath) {
  return {
    type: 'session.open',
    requestId: 'open-request-1',
    sessionId,
    config: {
      cwd: readProcessEnvironment('TMPDIR') || os.tmpdir(),
      env: {},
      mcpServers: {},
      settings: {},
      providerOptions: { socketPath },
      persist: true,
    },
    history: 'replay',
  }
}

function prompt(clientMessageId, text) {
  return {
    type: 'session.prompt',
    sessionId,
    prompt: {
      clientMessageId,
      delivery: 'auto',
      input: { type: 'message', content: [{ type: 'text', text }] },
    },
  }
}

test('Paseo Provider rejects a persisted binding to a different Araya instance before replay', async () => {
  const currentInstanceId = 'a'.repeat(64)
  const operations = []
  const bridge = await createMockBridge((request) => {
    operations.push(request.op)
    if (request.op === 'conversation.attach')
      return { sessionId: 'araya:main', conversationId: 741, instanceId: currentInstanceId }
    if (request.op === 'conversation.history') return { items: [], cursor: null, hasMore: false }
    return { bridgeError: 'unsupported_operation' }
  })
  const connection = await connectProvider()
  const stream = collectEvents(connection)
  const savedBinding = {
    version: 2,
    data: {
      sessionId: 'araya:main',
      conversationId: 741,
      instanceId: 'b'.repeat(64),
      pendingTurns: [],
      userMessages: [],
    },
  }

  try {
    await connection.send({
      ...openSession(bridge.socketPath),
      requestId: 'open-legacy-binding',
      persistence: { ...savedBinding, version: 1 },
    })
    const legacyRejected = await stream.waitFor((event) => {
      return event.type === 'request.failed' && event.requestId === 'open-legacy-binding'
    })
    assert.equal(legacyRejected.error.code, 'session_persistence_invalid')
    assert.deepEqual(
      operations,
      [],
      'unsupported persistence must be rejected before Bridge access',
    )

    await connection.send({
      ...openSession(bridge.socketPath),
      requestId: 'open-instance-mismatch',
      persistence: savedBinding,
    })
    const rejected = await stream.waitFor((event) => {
      return event.type === 'request.failed' && event.requestId === 'open-instance-mismatch'
    })

    assert.equal(rejected.error.code, 'session_persistence_mismatch')
    assert.deepEqual(operations, ['conversation.attach'])

    await connection.send({
      ...openSession(bridge.socketPath),
      requestId: 'open-conversation-mismatch',
      persistence: {
        version: 2,
        data: {
          sessionId: 'araya:main',
          conversationId: 999,
          instanceId: currentInstanceId,
          pendingTurns: [],
          userMessages: [],
        },
      },
    })
    const conversationRejected = await stream.waitFor((event) => {
      return event.type === 'request.failed' && event.requestId === 'open-conversation-mismatch'
    })
    assert.equal(conversationRejected.error.code, 'session_persistence_mismatch')
    assert.deepEqual(operations, ['conversation.attach', 'conversation.attach'])

    await connection.send({
      ...openSession(bridge.socketPath),
      requestId: 'open-matching-binding',
      persistence: {
        version: 2,
        data: {
          sessionId: 'araya:main',
          conversationId: 741,
          instanceId: currentInstanceId,
          pendingTurns: [],
          userMessages: [],
        },
      },
    })
    await stream.waitFor((event) => {
      return event.type === 'session.ready' && event.requestId === 'open-matching-binding'
    })
    assert.deepEqual(operations, [
      'conversation.attach',
      'conversation.attach',
      'conversation.attach',
      'conversation.history',
    ])
  } finally {
    await connection.close()
    await bridge.close()
  }
})

test('Paseo Provider persists and resumes an accepted Araya turn after reconnect without resubmitting', async () => {
  let releaseProcessing
  const processing = new Promise((resolve) => {
    releaseProcessing = resolve
  })
  const submissions = new Map()
  const transcript = []
  const bridge = await createMockBridge(async (request) => {
    if (request.op === 'conversation.attach')
      return { sessionId: 'araya:main', conversationId: 741, instanceId: 'd'.repeat(64) }
    if (request.op === 'conversation.history')
      return { items: transcript, cursor: transcript.at(-1)?.id ?? null, hasMore: false }
    if (request.op === 'conversation.submit') {
      const receipt = {
        status: 'accepted',
        requestId: request.requestId,
        submissionId: 12,
        conversationId: 741,
      }
      submissions.set(request.requestId, { content: request.content, receipt })
      return receipt
    }
    if (request.op === 'conversation.wait') {
      await processing
      const userItem = {
        id: '61:0',
        role: 'user',
        text: 'Paseo user said:\ncontinue after reconnect',
      }
      const assistantItem = { id: '62:0', role: 'assistant', text: 'finished after reconnect' }
      transcript.splice(0, transcript.length, userItem, assistantItem)
      return {
        requestId: request.requestId,
        status: 'done',
        receipt: submissions.get(request.requestId)?.receipt,
        errorCode: null,
        result: assistantItem.text,
        userItemId: userItem.id,
        userText: userItem.text,
        assistantText: assistantItem.text,
        resultItemId: assistantItem.id,
      }
    }
    return { bridgeError: 'unsupported_operation' }
  })
  const firstConnection = await connectProvider()
  const firstStream = collectEvents(firstConnection)
  let secondConnection

  try {
    await firstConnection.send({ ...openSession(bridge.socketPath), history: 'skip' })
    await firstConnection.send(prompt('resume-message', 'continue after reconnect'))
    const accepted = await firstStream.waitFor((event) => {
      return event.type === 'session.prompt_result' && event.clientMessageId === 'resume-message'
    })
    assert.equal(accepted.result.type, 'turn')
    const persistenceEvent = await firstStream.waitFor((event) => {
      return event.type === 'session.persistence' && event.sessionId === sessionId
    })
    await bridge.waitForOperation('conversation.wait')
    await firstConnection.close()

    secondConnection = await connectProvider()
    const secondStream = collectEvents(secondConnection)
    await secondConnection.send({
      ...openSession(bridge.socketPath),
      requestId: 'open-resumed-session',
      persistence: persistenceEvent.persistence,
    })
    await secondStream.waitFor((event) => {
      return event.type === 'session.ready' && event.requestId === 'open-resumed-session'
    })

    releaseProcessing()
    await secondStream.waitFor((event) => {
      return (
        event.type === 'session.turn' &&
        event.turnId === accepted.result.turnId &&
        event.state === 'completed'
      )
    })

    assert.equal(persistenceEvent.persistence.data.pendingTurns.length, 1)
    assert.equal(
      persistenceEvent.persistence.data.pendingTurns[0].clientMessageId,
      'resume-message',
    )
    assert.equal(
      bridge.requests.filter((request) => {
        return request.op === 'conversation.submit'
      }).length,
      1,
      'restoration must observe the original Bridge request instead of resubmitting',
    )
    assert.equal(
      bridge.requests.filter((request) => {
        return request.op === 'conversation.wait'
      }).length,
      2,
    )
  } finally {
    releaseProcessing()
    await firstConnection.close()
    await secondConnection?.close()
    await bridge.close()
  }
})

test('Paseo Provider replays Araya history and streams a completed main-conversation turn', async () => {
  const bridge = await createMockBridge(makeBridgeHandler())
  const connection = await connectProvider()
  const stream = collectEvents(connection)

  try {
    await connection.send(openSession(bridge.socketPath))
    assert.deepEqual(
      bridge.requests.map(({ op }) => {
        return op
      }),
      ['conversation.attach', 'conversation.history'],
    )
    assert.ok(
      stream.events.some((event) => {
        return event.type === 'session.opened'
      }),
    )
    const opened = stream.events.find((event) => {
      return event.type === 'session.opened'
    })
    assert.equal(opened.persistence.version, 3)
    assert.deepEqual(opened.persistence.data, {
      sessionId: 'araya:main',
      conversationId: 741,
      instanceId: 'c'.repeat(64),
      pendingTurns: [],
      userMessages: [],
      notificationCursor: 0,
    })
    assert.ok(
      stream.events.some((event) => {
        return event.type === 'session.ready'
      }),
    )
    assert.ok(
      stream.events.some((event) => {
        return event.type === 'timeline.item' && event.item.text === 'prior Araya answer'
      }),
    )

    const completed = stream.waitFor((event) => {
      return event.type === 'session.turn' && event.state === 'completed'
    })
    await connection.send(prompt('client-message-1', 'hello from Paseo'))
    await completed

    assert.deepEqual(
      bridge.requests.map(({ op }) => {
        return op
      }),
      ['conversation.attach', 'conversation.history', 'conversation.submit', 'conversation.wait'],
    )
    assert.ok(
      stream.events.some((event) => {
        return (
          event.type === 'timeline.item' &&
          event.item.type === 'user_message' &&
          event.item.text === 'Paseo user said:\nhello from Paseo'
        )
      }),
    )
    assert.ok(
      stream.events.some((event) => {
        return (
          event.type === 'timeline.item' &&
          event.item.type === 'assistant_message' &&
          event.item.text === 'mock Araya reply'
        )
      }),
    )
    assert.ok(
      stream.events.some((event) => {
        return event.type === 'session.prompt_result' && event.result.type === 'turn'
      }),
    )
  } finally {
    await connection.close()
    await bridge.close()
  }
})

test('Paseo Provider reserves a client message ID before awaiting durable acceptance', async () => {
  let releaseSubmission
  const submissionGate = new Promise((resolve) => {
    releaseSubmission = resolve
  })
  const submissions = new Map()
  const bridge = await createMockBridge(async (request) => {
    if (request.op === 'conversation.attach')
      return { sessionId: 'araya:main', conversationId: 741, instanceId: 'instance-test-1' }
    if (request.op === 'conversation.history') return { items: [], cursor: null, hasMore: false }
    if (request.op === 'conversation.submit') {
      let submission = submissions.get(request.requestId)
      if (!submission) {
        submission = {
          content: request.content,
          receipt: {
            status: 'accepted',
            requestId: request.requestId,
            submissionId: 8,
            conversationId: 741,
          },
        }
        submissions.set(request.requestId, submission)
        await submissionGate
      }
      return submission.content === request.content
        ? submission.receipt
        : { bridgeError: 'request_id_conflict' }
    }
    if (request.op === 'conversation.wait') {
      const submission = submissions.get(request.requestId)
      return submission
        ? {
            requestId: request.requestId,
            status: 'done',
            receipt: submission.receipt,
            errorCode: null,
            result: 'mock Araya reply',
            userItemId: '16:0',
            userText: 'Paseo user said:\none message',
            assistantText: 'mock Araya reply',
            resultItemId: '17:0',
          }
        : { requestId: request.requestId, status: 'unknown' }
    }
    return { bridgeError: 'unsupported_operation' }
  })
  const connection = await connectProvider()
  const stream = collectEvents(connection)

  try {
    await connection.send(openSession(bridge.socketPath))
    const firstPrompt = connection.send(prompt('same-client-message', 'one message'))
    await bridge.waitForOperation('conversation.submit')
    await connection.send(prompt('same-client-message', 'one message'))
    releaseSubmission()
    await firstPrompt

    await stream.waitFor((event) => {
      return (
        event.type === 'session.turn' &&
        event.turnId === 'araya:741:8' &&
        event.state === 'completed'
      )
    })

    assert.equal(
      bridge.requests.filter((request) => {
        return request.op === 'conversation.submit'
      }).length,
      1,
      'the same clientMessageId must reserve one submit before either request awaits',
    )
    assert.equal(
      stream.events.filter((event) => {
        return (
          event.type === 'session.prompt_result' && event.clientMessageId === 'same-client-message'
        )
      }).length,
      1,
    )
  } finally {
    releaseSubmission()
    await connection.close()
    await bridge.close()
  }
})

test('Paseo Provider reconciles a submit timeout through the original Bridge request ID', async () => {
  let releaseSubmission
  const submissionGate = new Promise((resolve) => {
    releaseSubmission = resolve
  })
  const submissions = new Map()
  const bridge = await createMockBridge(async (request) => {
    if (request.op === 'conversation.attach')
      return { sessionId: 'araya:main', conversationId: 741, instanceId: 'instance-test-1' }
    if (request.op === 'conversation.history') return { items: [], cursor: null, hasMore: false }
    if (request.op === 'conversation.submit') {
      let submission = submissions.get(request.requestId)
      if (!submission) {
        submission = {
          status: 'queued',
          receipt: {
            status: 'accepted',
            requestId: request.requestId,
            submissionId: 9,
            conversationId: 741,
          },
        }
        submissions.set(request.requestId, submission)
      }
      await submissionGate
      submission.status = 'accepted'
      return submission.receipt
    }
    if (request.op === 'conversation.wait') {
      const submission = submissions.get(request.requestId)
      if (!submission) return { requestId: request.requestId, status: 'unknown' }
      await submissionGate
      submission.status = 'accepted'
      return {
        requestId: request.requestId,
        status: 'accepted',
        receipt: submission.receipt,
        errorCode: null,
      }
    }
    return { bridgeError: 'unsupported_operation' }
  })
  const connection = await connectProvider()
  const stream = collectEvents(connection)
  let pendingPrompt

  try {
    await connection.send(openSession(bridge.socketPath))
    pendingPrompt = connection.send(prompt('timeout-message', 'queued while Araya is busy'))
    await bridge.waitForOperation('conversation.submit')
    const observed = await Promise.race([
      bridge.waitForOperation('conversation.wait', 7_000).then(() => {
        return 'wait'
      }),
      stream
        .waitFor((event) => {
          return (
            event.type === 'session.prompt_result' && event.clientMessageId === 'timeout-message'
          )
        }, 7_000)
        .then(() => {
          return 'prompt_result'
        }),
    ])

    assert.equal(
      observed,
      'wait',
      'a local submit timeout is uncertain; reconcile status instead of reporting rejection',
    )
    releaseSubmission()
    const result = await stream.waitFor((event) => {
      return event.type === 'session.prompt_result' && event.clientMessageId === 'timeout-message'
    })
    await pendingPrompt

    assert.equal(result.result.type, 'turn')
    const submitRequest = bridge.requests.find((request) => {
      return request.op === 'conversation.submit'
    })
    const waitRequest = bridge.requests.find((request) => {
      return request.op === 'conversation.wait'
    })
    assert.ok(submitRequest)
    assert.ok(waitRequest)
    assert.equal(waitRequest.requestId, submitRequest.requestId)
    assert.equal(
      bridge.requests.filter((request) => {
        return request.op === 'conversation.submit'
      }).length,
      1,
    )
  } finally {
    releaseSubmission()
    await pendingPrompt?.catch(() => {})
    await connection.close()
    await bridge.close()
  }
})

test('Paseo Provider emits redacted transcript items with the IDs used by history replay', async () => {
  const transcript = []
  const bridge = await createMockBridge(async (request) => {
    if (request.op === 'conversation.attach')
      return { sessionId: 'araya:main', conversationId: 741, instanceId: 'instance-test-1' }
    if (request.op === 'conversation.history')
      return { items: transcript, cursor: transcript.at(-1)?.id ?? null, hasMore: false }
    if (request.op === 'conversation.submit')
      return {
        status: 'accepted',
        requestId: request.requestId,
        submissionId: 10,
        conversationId: 741,
      }
    if (request.op === 'conversation.wait') {
      const userItem = {
        id: '41:0',
        role: 'user',
        text: 'Paseo user said:\n[REDACTED]',
      }
      const assistantItem = {
        id: '42:0',
        role: 'assistant',
        text: 'safe Araya answer',
      }
      transcript.splice(0, transcript.length, userItem, assistantItem)
      return {
        requestId: request.requestId,
        status: 'done',
        receipt: {
          requestId: request.requestId,
          submissionId: 10,
          conversationId: 741,
        },
        errorCode: null,
        result: assistantItem.text,
        userItemId: userItem.id,
        userText: userItem.text,
        assistantText: assistantItem.text,
        resultItemId: assistantItem.id,
      }
    }
    return { bridgeError: 'unsupported_operation' }
  })
  const connection = await connectProvider()
  const stream = collectEvents(connection)

  try {
    await connection.send({ ...openSession(bridge.socketPath), history: 'skip' })
    await connection.send(prompt('redaction-message', 'secret-value'))
    const promptResult = await stream.waitFor((event) => {
      return event.type === 'session.prompt_result' && event.clientMessageId === 'redaction-message'
    })
    assert.equal(promptResult.result.type, 'turn')
    await stream.waitFor((event) => {
      return (
        event.type === 'session.turn' &&
        event.turnId === promptResult.result.turnId &&
        event.state === 'completed'
      )
    })

    const liveUser = stream.events.find((event) => {
      return event.type === 'timeline.item' && event.item.type === 'user_message'
    })
    const liveAssistant = stream.events.find((event) => {
      return event.type === 'timeline.item' && event.item.type === 'assistant_message'
    })
    assert.equal(liveUser?.item.id, '41:0')
    assert.equal(liveUser?.item.text, 'Paseo user said:\n[REDACTED]')
    assert.equal(liveAssistant?.item.id, '42:0')
    assert.equal(liveAssistant?.item.text, 'safe Araya answer')
    assert.equal(JSON.stringify(stream.events).includes('secret-value'), false)

    const beforeReplay = stream.events.length
    const savedPersistence = stream.events
      .filter((event) => {
        return event.type === 'session.persistence'
      })
      .at(-1)?.persistence
    assert.ok(savedPersistence)
    await connection.send({ type: 'session.close', requestId: 'close-redaction', sessionId })
    await connection.send({
      ...openSession(bridge.socketPath),
      requestId: 'open-replayed-session',
      history: 'replay',
      persistence: savedPersistence,
    })
    await stream.waitFor((event) => {
      return event.type === 'session.ready' && event.requestId === 'open-replayed-session'
    })
    const replayed = stream.events.slice(beforeReplay).filter((event) => {
      return event.type === 'timeline.item' && ['41:0', '42:0'].includes(event.item.id)
    })
    assert.deepEqual(
      replayed.map(({ item }) => {
        return [
          item.id,
          item.type === 'user_message' || item.type === 'assistant_message' ? item.text : '',
          item.type === 'user_message' ? (item.clientMessageId ?? null) : null,
        ]
      }),
      [
        ['41:0', 'Paseo user said:\n[REDACTED]', 'redaction-message'],
        ['42:0', 'safe Araya answer', null],
      ],
    )
  } finally {
    await connection.close()
    await bridge.close()
  }
})

test('Paseo Provider bounds retained turn receipts without bypassing Bridge idempotency', async () => {
  const bridge = await createMockBridge(makeBridgeHandler())
  const connection = await connectProvider()
  const stream = collectEvents(connection)

  try {
    await connection.send(openSession(bridge.socketPath))

    for (let index = 0; index < 129; index += 1) {
      const clientMessageId = `bounded-message-${index}`
      const accepted = stream.waitFor((event) => {
        return event.type === 'session.prompt_result' && event.clientMessageId === clientMessageId
      })
      await connection.send(prompt(clientMessageId, `message ${index}`))
      const result = await accepted
      assert.equal(result.result.type, 'turn')
      await stream.waitFor((event) => {
        return (
          event.type === 'session.turn' &&
          event.turnId === result.result.turnId &&
          event.state === 'completed'
        )
      })
    }

    const conflict = stream.waitFor((event) => {
      return (
        event.type === 'session.prompt_result' &&
        event.clientMessageId === 'bounded-message-0' &&
        event.result.type === 'failed'
      )
    })
    await connection.send(prompt('bounded-message-0', 'changed old message'))
    assert.equal((await conflict).result.error.code, 'request_id_conflict')
    assert.equal(
      bridge.requests.filter(({ op }) => {
        return op === 'conversation.submit'
      }).length,
      130,
    )
  } finally {
    await connection.close()
    await bridge.close()
  }
})

test('Paseo session close detaches without canceling accepted Araya processing', async () => {
  let releaseProcessing
  let processingFinished = false
  const processing = new Promise((resolve) => {
    releaseProcessing = resolve
  })
  const submissions = new Map()
  const bridge = await createMockBridge(async (request) => {
    if (request.op === 'conversation.attach')
      return { sessionId: 'araya:main', conversationId: 741 }
    if (request.op === 'conversation.submit') {
      const receipt = {
        status: 'accepted',
        requestId: request.requestId,
        submissionId: 1,
        conversationId: 741,
      }
      submissions.set(request.requestId, receipt)
      return receipt
    }
    if (request.op === 'conversation.wait') {
      await processing
      return {
        requestId: request.requestId,
        status: 'done',
        receipt: submissions.get(request.requestId),
        errorCode: null,
        result: 'completed after detach',
        userItemId: '2:0',
        userText: 'Paseo user said:\nkeep processing',
        assistantText: 'completed after detach',
        resultItemId: '3:0',
      }
    }
    return { bridgeError: 'unsupported_operation' }
  })
  const connection = await connectProvider()

  try {
    await connection.send({ ...openSession(bridge.socketPath), history: 'skip' })
    await connection.send(prompt('detach-message-1', 'keep processing'))
    await bridge.waitForOperation('conversation.wait')
    assert.equal(processingFinished, false)

    await connection.send({ type: 'session.close', requestId: 'close-request', sessionId })
    releaseProcessing()
    await processing.then(() => {
      processingFinished = true
    })

    assert.equal(processingFinished, true)
    assert.deepEqual(
      bridge.requests.map(({ op }) => {
        return op
      }),
      ['conversation.attach', 'conversation.submit', 'conversation.wait'],
    )
  } finally {
    releaseProcessing()
    await connection.close()
    await bridge.close()
  }
})

test('Paseo Provider resumes an accepted turn across a Unix Bridge restart without resubmitting', async () => {
  const dataDir = await fs.mkdtemp(
    path.join(
      readProcessEnvironment('TMPDIR') || os.tmpdir(),
      'araya-paseo-provider-bridge-restart-',
    ),
  )
  const result = '長'.repeat(50_000)
  const projection = {
    userItemId: '101:0',
    userText: 'Paseo user said:\nkeep processing',
    assistantItemId: '102:0',
    assistantText: result,
  }
  let durableSubmission
  let submitCalls = 0
  let statusReads = 0
  let releaseProcessing
  let resolveStatusRead
  let firstBridge
  let secondBridge
  let firstConnection
  let secondConnection
  const processing = new Promise((resolve) => {
    releaseProcessing = resolve
  })
  const statusRead = new Promise((resolve) => {
    resolveStatusRead = resolve
  })
  const session = {
    describe: () => {
      return { conversationId: 741 }
    },
    history: async () => {
      return durableSubmission?.status === 'done'
        ? {
            items: [
              { id: projection.userItemId, entryId: 101, role: 'user', text: projection.userText },
              {
                id: projection.assistantItemId,
                entryId: 102,
                role: 'assistant',
                text: projection.assistantText,
              },
            ],
            cursor: projection.assistantItemId,
            hasMore: false,
          }
        : { items: [], cursor: null, hasMore: false }
    },
    submissionStatus: async (requestId) => {
      statusReads += 1
      resolveStatusRead()

      if (durableSubmission?.receipt.requestId !== requestId) return { status: 'unknown' }
      if (durableSubmission.status === 'done') {
        return {
          status: 'done',
          receipt: durableSubmission.receipt,
          projection,
          result,
        }
      }
      return { status: 'accepted', receipt: durableSubmission.receipt }
    },
  }
  const submit = async ({ content, requestId }, onAccepted, onCompleted) => {
    submitCalls += 1

    if (durableSubmission === undefined) {
      const receipt = { requestId, submissionId: 12, conversationId: 741 }
      durableSubmission = { content, receipt, status: 'accepted' }
    } else if (durableSubmission.content !== content) {
      throw new Error('request_id_conflict')
    }

    onAccepted(durableSubmission.receipt)

    if (durableSubmission.status === 'done') {
      onCompleted(projection)
      return result
    }

    return await processing.then((answer) => {
      onCompleted(projection)
      return answer
    })
  }

  try {
    firstBridge = createFrontendBridge({ dataDir, session, submit })
    await firstBridge.start()
    firstConnection = await connectProvider()
    const firstStream = collectEvents(firstConnection)
    await firstConnection.send({ ...openSession(firstBridge.socketPath), history: 'skip' })
    await firstConnection.send(prompt('bridge-restart-message', 'keep processing'))
    const accepted = await firstStream.waitFor((event) => {
      return (
        event.type === 'session.prompt_result' &&
        event.clientMessageId === 'bridge-restart-message' &&
        event.result.type === 'turn'
      )
    })
    const persistence = await firstStream.waitFor((event) => {
      return event.type === 'session.persistence' && event.sessionId === sessionId
    })

    await firstConnection.close()
    firstConnection = undefined
    await firstBridge.close()
    firstBridge = undefined

    secondBridge = createFrontendBridge({ dataDir, session, submit })
    await secondBridge.start()
    secondConnection = await connectProvider()
    const secondStream = collectEvents(secondConnection)
    await secondConnection.send({
      ...openSession(secondBridge.socketPath),
      requestId: 'open-after-bridge-restart',
      persistence: persistence.persistence,
    })
    await secondStream.waitFor((event) => {
      return event.type === 'session.ready' && event.requestId === 'open-after-bridge-restart'
    })

    let statusReadTimeout
    try {
      await Promise.race([
        statusRead,
        new Promise((_, reject) => {
          statusReadTimeout = setTimeout(() => {
            reject(new Error('restarted Bridge did not query durable submission status'))
          }, 1_500)
        }),
      ])
    } finally {
      clearTimeout(statusReadTimeout)
    }

    durableSubmission.status = 'done'
    releaseProcessing(result)

    const completed = await secondStream.waitFor((event) => {
      return (
        event.type === 'session.turn' &&
        event.turnId === accepted.result.turnId &&
        event.state === 'completed'
      )
    })
    assert.equal(completed.turnId, accepted.result.turnId)
    assert.equal(statusReads >= 1, true)
    assert.equal(submitCalls, 1, 'Bridge restart must not create a second durable submission')

    const userItem = secondStream.events.find((event) => {
      return event.type === 'timeline.item' && event.item.id === projection.userItemId
    })
    const assistantItem = secondStream.events.find((event) => {
      return event.type === 'timeline.item' && event.item.id === projection.assistantItemId
    })
    assert.equal(userItem?.item.text, projection.userText)
    assert.equal(userItem?.item.clientMessageId, 'bridge-restart-message')
    assert.equal(typeof assistantItem?.item.text, 'string')
    assert.equal(assistantItem.item.text, result)
  } finally {
    releaseProcessing(result)
    await firstConnection?.close()
    await secondConnection?.close()
    await firstBridge?.close()
    await secondBridge?.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('Paseo Provider lists the live Araya main conversation for Paseo import', async () => {
  const bridge = await createMockBridge(makeBridgeHandler())
  const connection = await connectProvider({
    launchEnv: { ARAYA_FRONTEND_BRIDGE_SOCKET: bridge.socketPath },
  })
  const stream = collectEvents(connection)

  try {
    await connection.send({ type: 'sessions', requestId: 'list-request-1', limit: 10 })
    const listed = await stream.waitFor((event) => {
      return event.type === 'sessions' && event.requestId === 'list-request-1'
    })

    assert.equal(listed.sessions.length, 1)
    const [summary] = listed.sessions
    assert.equal(summary.title, 'Araya main conversation')
    assert.equal(summary.persistence.version, 2)
    assert.equal(summary.persistence.data.sessionId, 'araya:main')
    assert.equal(summary.persistence.data.conversationId, 741)
    assert.match(summary.persistence.data.instanceId, /^[a-f0-9]{64}$/u)
    assert.deepEqual(summary.persistence.data.pendingTurns, [])
    assert.deepEqual(summary.persistence.data.userMessages, [])
    assert.equal(typeof summary.description, 'string')
    assert.equal(summary.cwd, process.cwd())

    const serialized = JSON.stringify(summary)
    assert.equal(
      serialized.includes(bridge.socketPath),
      false,
      'the import list must not expose the Bridge socket path',
    )
    assert.deepEqual(
      bridge.requests.map(({ op }) => {
        return op
      }),
      ['conversation.attach'],
      'listing sessions must not read transcript or submit to Araya',
    )
  } finally {
    await connection.close()
    await bridge.close()
  }
})

test('Paseo Provider filters and bounds the Araya main session import list', async () => {
  const bridge = await createMockBridge(makeBridgeHandler())
  const connection = await connectProvider({
    launchEnv: { ARAYA_FRONTEND_BRIDGE_SOCKET: bridge.socketPath },
  })
  const stream = collectEvents(connection)

  try {
    await connection.send({ type: 'sessions', requestId: 'list-query-hit', query: 'araya main' })
    const hit = await stream.waitFor((event) => {
      return event.type === 'sessions' && event.requestId === 'list-query-hit'
    })
    assert.equal(hit.sessions.length, 1)

    await connection.send({ type: 'sessions', requestId: 'list-query-conversation', query: '741' })
    const conversationHit = await stream.waitFor((event) => {
      return event.type === 'sessions' && event.requestId === 'list-query-conversation'
    })
    assert.equal(conversationHit.sessions.length, 1)

    await connection.send({
      type: 'sessions',
      requestId: 'list-query-miss',
      query: 'child loop conversation',
    })
    const miss = await stream.waitFor((event) => {
      return event.type === 'sessions' && event.requestId === 'list-query-miss'
    })
    assert.deepEqual(miss.sessions, [])

    await connection.send({ type: 'sessions', requestId: 'list-limit-zero', limit: 0 })
    const limited = await stream.waitFor((event) => {
      return event.type === 'sessions' && event.requestId === 'list-limit-zero'
    })
    assert.deepEqual(limited.sessions, [])

    assert.deepEqual(
      bridge.requests.map(({ op }) => {
        return op
      }),
      ['conversation.attach', 'conversation.attach', 'conversation.attach', 'conversation.attach'],
    )
  } finally {
    await connection.close()
    await bridge.close()
  }
})

test('Paseo Provider imports the listed Araya main session without a second conversation', async () => {
  const bridge = await createMockBridge(makeBridgeHandler())
  const connection = await connectProvider({
    launchEnv: { ARAYA_FRONTEND_BRIDGE_SOCKET: bridge.socketPath },
  })
  const stream = collectEvents(connection)

  try {
    await connection.send({ type: 'sessions', requestId: 'list-for-import' })
    const listed = await stream.waitFor((event) => {
      return event.type === 'sessions' && event.requestId === 'list-for-import'
    })
    const [summary] = listed.sessions

    await connection.send({
      ...openSession(bridge.socketPath),
      requestId: 'open-imported-session',
      persistence: summary.persistence,
      history: 'skip',
    })
    const opened = await stream.waitFor((event) => {
      return event.type === 'session.opened' && event.requestId === 'open-imported-session'
    })
    assert.equal(opened.persistence.data.conversationId, 741)
    assert.equal(
      opened.persistence.data.instanceId,
      summary.persistence.data.instanceId,
      'the imported persistence must resolve to the same live Araya instance',
    )
    await stream.waitFor((event) => {
      return event.type === 'session.ready' && event.requestId === 'open-imported-session'
    })

    await connection.send(prompt('imported-message', 'continue this conversation'))
    const result = await stream.waitFor((event) => {
      return event.type === 'session.prompt_result' && event.clientMessageId === 'imported-message'
    })
    assert.equal(result.result.type, 'turn')
    await stream.waitFor((event) => {
      return (
        event.type === 'session.turn' &&
        event.turnId === result.result.turnId &&
        event.state === 'completed'
      )
    })

    assert.equal(
      bridge.requests.filter((request) => {
        return request.op === 'conversation.submit'
      }).length,
      1,
      'import must not create a second Araya input path',
    )
    assert.deepEqual(
      bridge.requests.map(({ op }) => {
        return op
      }),
      ['conversation.attach', 'conversation.attach', 'conversation.submit', 'conversation.wait'],
    )
  } finally {
    await connection.close()
    await bridge.close()
  }
})

test('Paseo Provider fails closed when the import list cannot reach the Bridge', async () => {
  const directory = await fs.mkdtemp(
    path.join(readProcessEnvironment('TMPDIR') || os.tmpdir(), 'araya-paseo-provider-nobridge-'),
  )
  const connection = await connectProvider({
    launchEnv: { ARAYA_FRONTEND_BRIDGE_SOCKET: path.join(directory, 'missing-bridge.sock') },
  })
  const stream = collectEvents(connection)

  try {
    await connection.send({ type: 'sessions', requestId: 'list-no-bridge' })
    const failed = await stream.waitFor((event) => {
      return event.type === 'request.failed' && event.requestId === 'list-no-bridge'
    })
    assert.equal(failed.error.code, 'araya_bridge_unavailable')

    await connection.send(prompt('no-bridge-message', 'should not reach Araya'))
    const rejected = await stream.waitFor((event) => {
      return event.type === 'session.prompt_result' && event.clientMessageId === 'no-bridge-message'
    })
    assert.equal(rejected.result.type, 'failed')
    assert.equal(rejected.result.error.code, 'araya_session_not_open')
  } finally {
    await connection.close()
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test('Paseo Provider replays the Araya main history from the oldest item', async () => {
  const transcript = Array.from({ length: 10 }, (_unused, index) => {
    return {
      id: `${700 + index}:0`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      text: `replayed item ${index}`,
    }
  })
  const bridge = await createMockBridge((request) => {
    if (request.op === 'conversation.attach')
      return { sessionId: 'araya:main', conversationId: 741, instanceId: 'c'.repeat(64) }
    if (request.op === 'conversation.history')
      return { items: transcript, cursor: transcript.at(-1).id, hasMore: false }
    return { bridgeError: 'unsupported_operation' }
  })
  const connection = await connectProvider()
  const stream = collectEvents(connection)

  try {
    await connection.send(openSession(bridge.socketPath))
    await stream.waitFor((event) => {
      return event.type === 'session.ready' && event.requestId === 'open-request-1'
    })

    const historyRequest = bridge.requests.find((request) => {
      return request.op === 'conversation.history'
    })
    assert.ok(historyRequest)
    assert.equal(historyRequest.limit, 10)
    assert.equal(historyRequest.cursor, null)
    assert.equal(historyRequest.includeTools, false)
    assert.equal(historyRequest.chunkLargeItems, false)

    const replayed = stream.events.filter((event) => {
      return event.type === 'timeline.item'
    })
    assert.equal(replayed.length, 10)
    assert.equal(replayed[0].item.id, '700:0')
    assert.equal(replayed[9].item.id, '709:0')
  } finally {
    await connection.close()
    await bridge.close()
  }
})

test('Paseo Provider pages through the full Araya main history while replaying', async () => {
  const pages = new Map([
    [
      'null',
      {
        items: [
          { id: 'hist-a', role: 'user', text: 'oldest question' },
          { id: 'hist-b', role: 'assistant', text: 'oldest answer' },
        ],
        cursor: 'cursor-1',
        hasMore: true,
      },
    ],
    [
      'cursor-1',
      {
        items: [{ id: 'hist-c', role: 'user', text: 'middle question' }],
        cursor: 'cursor-2',
        hasMore: true,
      },
    ],
    [
      'cursor-2',
      {
        items: [{ id: 'hist-d', role: 'assistant', text: 'newest answer' }],
        cursor: 'cursor-3',
        hasMore: false,
      },
    ],
  ])
  const bridge = await createMockBridge((request) => {
    if (request.op === 'conversation.attach')
      return { sessionId: 'araya:main', conversationId: 741, instanceId: 'c'.repeat(64) }
    if (request.op === 'conversation.history') {
      const page = pages.get(String(request.cursor))
      return page ?? { bridgeError: 'unexpected_history_cursor' }
    }
    return { bridgeError: 'unsupported_operation' }
  })
  const connection = await connectProvider()
  const stream = collectEvents(connection)

  try {
    await connection.send(openSession(bridge.socketPath))
    await stream.waitFor((event) => {
      return event.type === 'session.ready' && event.requestId === 'open-request-1'
    })

    const historyRequests = bridge.requests.filter((request) => {
      return request.op === 'conversation.history'
    })
    assert.deepEqual(
      historyRequests.map((request) => {
        return request.cursor
      }),
      [null, 'cursor-1', 'cursor-2'],
    )
    assert.equal(historyRequests[0].limit, 10)

    const replayed = stream.events.filter((event) => {
      return event.type === 'timeline.item'
    })
    assert.deepEqual(
      replayed.map(({ item }) => {
        return item.id
      }),
      ['hist-a', 'hist-b', 'hist-c', 'hist-d'],
    )
  } finally {
    await connection.close()
    await bridge.close()
  }
})

test('Paseo Provider publishes commands and executes them outside the Araya model turn', async () => {
  const bridge = await createMockBridge((request) => {
    if (request.op === 'conversation.attach')
      return { sessionId: 'araya:main', conversationId: 741 }
    if (request.op === 'conversation.history') return { items: [], cursor: null, hasMore: false }
    if (request.op === 'loop.history') {
      return {
        runs: [
          {
            occurrenceKey: 'loop:2026-12-02T03:00:00.000Z',
            plannedAt: '2026-12-02T03:00:00.000Z',
            decidedAt: '2026-12-02T03:00:02.000Z',
            source: 'schedule',
            decision: 'noop',
            reason: 'No actionable changes',
            summary: 'Checked the configured goals',
            goalKeys: ['issue-watch'],
            missedOccurrences: 0,
            dispatched: false,
          },
        ],
        cursor: null,
        hasMore: false,
        cursorReset: false,
      }
    }
    if (request.op === 'control.execute') {
      // /loop list のような未知の subcommand は bridge（CLI 側）が reject する。
      // validation message を載せた control_failed 応答をシミュレートする
      if (
        request.commandName === 'loop' &&
        request.subcommandGroup === null &&
        request.subcommand === 'list'
      ) {
        return {
          bridgeError: 'control_failed',
          bridgeErrorMessage:
            'loop_invalid_argument: /loop list は知りません（/araya help で一覧）',
        }
      }
      return { text: 'Araya is idle', truncated: false }
    }
    return { bridgeError: 'unsupported_operation' }
  })
  const connection = await createProvider().connect({
    versions: [1],
    capabilities: [...capabilities, 'prompt.command', 'timeline.plugin'],
  })
  const stream = collectEvents(connection)

  try {
    await connection.send({ ...openSession(bridge.socketPath), requestId: 'open-control-session' })
    await stream.waitFor((event) => {
      return event.type === 'session.ready' && event.requestId === 'open-control-session'
    })
    const loopRun = await stream.waitFor((event) => {
      return (
        event.type === 'timeline.item' &&
        event.item.type === 'plugin' &&
        event.item.kind === 'loop-run'
      )
    })
    assert.equal(loopRun.item.type, 'plugin')
    assert.equal(loopRun.item.pluginId, 'araya-main')
    assert.equal(loopRun.item.id, 'loop:2026-12-02T03:00:00.000Z')
    const commandList = await stream.waitFor((event) => {
      return event.type === 'session.commands' && event.sessionId === sessionId
    })
    assert.ok(
      commandList.commands.some((command) => {
        return command.name === 'araya'
      }),
    )
    await connection.send({
      type: 'session.prompt',
      sessionId,
      prompt: {
        clientMessageId: 'paseo-control-message-1',
        delivery: 'auto',
        input: { type: 'command', name: 'araya', arguments: 'status' },
      },
    })

    const executed = await bridge.waitForOperation('control.execute')
    assert.equal(executed.commandName, 'araya')
    assert.equal(executed.subcommand, 'status')
    const result = await stream.waitFor((event) => {
      return (
        event.type === 'session.prompt_result' &&
        event.clientMessageId === 'paseo-control-message-1' &&
        event.result.type === 'completed'
      )
    })
    assert.equal(result.result.type, 'completed')
    assert.ok(
      stream.events.some((event) => {
        return (
          event.type === 'timeline.item' &&
          event.item.type === 'assistant_message' &&
          event.item.text === 'Araya is idle'
        )
      }),
    )

    await connection.send({
      type: 'session.prompt',
      sessionId,
      prompt: {
        clientMessageId: 'paseo-loop-control-message-1',
        delivery: 'auto',
        input: {
          type: 'command',
          name: 'loop',
          arguments: 'goal add --key issue-watch --objective "Review open issues weekly"',
        },
      },
    })
    await stream.waitFor((event) => {
      return (
        event.type === 'session.prompt_result' &&
        event.clientMessageId === 'paseo-loop-control-message-1' &&
        event.result.type === 'completed'
      )
    })
    const loopControl = bridge.requests.findLast((request) => {
      return request.op === 'control.execute'
    })
    assert.equal(loopControl.commandName, 'loop')
    assert.equal(loopControl.subcommandGroup, 'goal')
    assert.equal(loopControl.subcommand, 'add')
    assert.deepEqual(loopControl.options, {
      key: 'issue-watch',
      objective: 'Review open issues weekly',
    })

    await connection.send({
      type: 'session.prompt',
      sessionId,
      prompt: {
        clientMessageId: 'paseo-model-control-message-1',
        delivery: 'auto',
        input: {
          type: 'command',
          name: 'araya',
          arguments: 'model --model anthropic/claude-sonnet-5 --thinking high',
        },
      },
    })
    await stream.waitFor((event) => {
      return (
        event.type === 'session.prompt_result' &&
        event.clientMessageId === 'paseo-model-control-message-1' &&
        event.result.type === 'completed'
      )
    })
    const modelControl = bridge.requests.findLast((request) => {
      return request.op === 'control.execute'
    })
    assert.equal(modelControl.commandName, 'araya')
    assert.equal(modelControl.subcommandGroup, null)
    assert.equal(modelControl.subcommand, 'model')
    assert.deepEqual(modelControl.options, {
      model: 'anthropic/claude-sonnet-5',
      thinking: 'high',
    })

    // positional <provider>/<model id> も受理する（--model と同じ options.model に変換）
    await connection.send({
      type: 'session.prompt',
      sessionId,
      prompt: {
        clientMessageId: 'paseo-model-control-positional',
        delivery: 'auto',
        input: {
          type: 'command',
          name: 'araya',
          arguments: 'model anthropic/claude-sonnet-5',
        },
      },
    })
    await stream.waitFor((event) => {
      return (
        event.type === 'session.prompt_result' &&
        event.clientMessageId === 'paseo-model-control-positional' &&
        event.result.type === 'completed'
      )
    })
    const positionalModelControl = bridge.requests.findLast((request) => {
      return request.op === 'control.execute'
    })
    assert.equal(positionalModelControl.commandName, 'araya')
    assert.equal(positionalModelControl.subcommandGroup, null)
    assert.equal(positionalModelControl.subcommand, 'model')
    assert.deepEqual(positionalModelControl.options, {
      model: 'anthropic/claude-sonnet-5',
    })

    await connection.send({
      type: 'session.prompt',
      sessionId,
      prompt: {
        clientMessageId: 'paseo-model-control-message-2',
        delivery: 'auto',
        input: { type: 'command', name: 'araya', arguments: 'model --model' },
      },
    })
    // parser reject（引数形式不正）は [System Error] ではなく通常メッセージで使い方を案内する
    await stream.waitFor((event) => {
      return (
        event.type === 'session.prompt_result' &&
        event.clientMessageId === 'paseo-model-control-message-2' &&
        event.result.type === 'completed'
      )
    })
    const modelArgGuidance = stream.events.find((event) => {
      return (
        event.type === 'timeline.item' &&
        event.item.id === 'paseo:control:paseo-model-control-message-2:guidance'
      )
    })
    assert.ok(modelArgGuidance, 'parser reject renders usage as a normal assistant message')
    assert.equal(modelArgGuidance.item.type, 'assistant_message')
    assert.match(modelArgGuidance.item.text, /model の指定が不正/u)

    // bare id（provider 無し）は parser で拒否され、使い方の message を添える。Bridge には届かない
    const controlCallsBeforeBareId = bridge.requests.filter((request) => {
      return request.op === 'control.execute'
    }).length
    await connection.send({
      type: 'session.prompt',
      sessionId,
      prompt: {
        clientMessageId: 'paseo-model-control-bare-id',
        delivery: 'auto',
        input: { type: 'command', name: 'araya', arguments: 'model bare-model' },
      },
    })
    await stream.waitFor((event) => {
      return (
        event.type === 'session.prompt_result' &&
        event.clientMessageId === 'paseo-model-control-bare-id' &&
        event.result.type === 'completed'
      )
    })
    const bareIdGuidance = stream.events.find((event) => {
      return (
        event.type === 'timeline.item' &&
        event.item.id === 'paseo:control:paseo-model-control-bare-id:guidance'
      )
    })
    assert.ok(bareIdGuidance, 'bare model id renders usage as a normal assistant message')
    assert.equal(bareIdGuidance.item.type, 'assistant_message')
    assert.match(bareIdGuidance.item.text, /\/araya model <provider>\/<model id>/u)
    assert.equal(
      bridge.requests.filter((request) => {
        return request.op === 'control.execute'
      }).length,
      controlCallsBeforeBareId,
    )
    const controlCallsBeforeInvalid = bridge.requests.filter((request) => {
      return request.op === 'control.execute'
    }).length
    await connection.send({
      type: 'session.prompt',
      sessionId,
      prompt: {
        clientMessageId: 'paseo-invalid-control-message',
        delivery: 'auto',
        input: { type: 'command', name: 'araya', arguments: 'totally-unknown' },
      },
    })
    await stream.waitFor((event) => {
      return (
        event.type === 'session.prompt_result' &&
        event.clientMessageId === 'paseo-invalid-control-message' &&
        event.result.type === 'completed'
      )
    })
    const invalidControlGuidance = stream.events.find((event) => {
      return (
        event.type === 'timeline.item' &&
        event.item.id === 'paseo:control:paseo-invalid-control-message:guidance'
      )
    })
    assert.ok(invalidControlGuidance, 'invalid command renders usage as a normal assistant message')
    assert.equal(invalidControlGuidance.item.type, 'assistant_message')
    // 使い方の message を通常メッセージとして表出する（host は [System Error] を付けない）
    assert.match(invalidControlGuidance.item.text, /araya の使い方/u)
    assert.equal(
      bridge.requests.filter((request) => {
        return request.op === 'control.execute'
      }).length,
      controlCallsBeforeInvalid,
    )

    // bare /loop と group だけの場合も [System Error] ではなく通常メッセージで使い方の
    // message を表出する。parser で reject するため bridge には届かない
    const controlCallsBeforeBareLoop = bridge.requests.filter((request) => {
      return request.op === 'control.execute'
    }).length
    await connection.send({
      type: 'session.prompt',
      sessionId,
      prompt: {
        clientMessageId: 'paseo-bare-loop-message',
        delivery: 'auto',
        input: { type: 'command', name: 'loop', arguments: '' },
      },
    })
    await stream.waitFor((event) => {
      return (
        event.type === 'session.prompt_result' &&
        event.clientMessageId === 'paseo-bare-loop-message' &&
        event.result.type === 'completed'
      )
    })
    const bareLoopGuidance = stream.events.find((event) => {
      return (
        event.type === 'timeline.item' &&
        event.item.id === 'paseo:control:paseo-bare-loop-message:guidance'
      )
    })
    assert.ok(bareLoopGuidance, 'bare /loop renders usage as a normal assistant message')
    assert.equal(bareLoopGuidance.item.type, 'assistant_message')
    assert.match(bareLoopGuidance.item.text, /loop の使い方: status/u)

    await connection.send({
      type: 'session.prompt',
      sessionId,
      prompt: {
        clientMessageId: 'paseo-loop-group-message',
        delivery: 'auto',
        input: { type: 'command', name: 'loop', arguments: 'goal' },
      },
    })
    await stream.waitFor((event) => {
      return (
        event.type === 'session.prompt_result' &&
        event.clientMessageId === 'paseo-loop-group-message' &&
        event.result.type === 'completed'
      )
    })
    const loopGroupGuidance = stream.events.find((event) => {
      return (
        event.type === 'timeline.item' &&
        event.item.id === 'paseo:control:paseo-loop-group-message:guidance'
      )
    })
    assert.ok(loopGroupGuidance, 'loop group-only renders usage as a normal assistant message')
    assert.equal(loopGroupGuidance.item.type, 'assistant_message')
    assert.match(loopGroupGuidance.item.text, /loop の使い方: status/u)
    assert.equal(
      bridge.requests.filter((request) => {
        return request.op === 'control.execute'
      }).length,
      controlCallsBeforeBareLoop,
      'parser rejects do not reach the bridge',
    )

    // bridge（CLI 側）の validation error は message を運ぶ。plugin は code ではなく
    // message を表出する（Discord 側の loop_invalid_argument と同じ原因を見せる）
    await connection.send({
      type: 'session.prompt',
      sessionId,
      prompt: {
        clientMessageId: 'paseo-loop-list-message',
        delivery: 'auto',
        input: { type: 'command', name: 'loop', arguments: 'list' },
      },
    })
    const loopListFailure = await stream.waitFor((event) => {
      return (
        event.type === 'session.prompt_result' &&
        event.clientMessageId === 'paseo-loop-list-message' &&
        event.result.type === 'failed'
      )
    })
    assert.equal(loopListFailure.result.error.code, 'control_failed')
    assert.match(
      loopListFailure.result.error.message,
      /loop_invalid_argument: \/loop list は知りません/u,
    )

    await new Promise((resolve) => {
      return setTimeout(resolve, 5_200)
    })
    assert.equal(
      stream.events.filter((event) => {
        return (
          event.type === 'timeline.item' &&
          event.item.type === 'plugin' &&
          event.item.kind === 'loop-run'
        )
      }).length,
      1,
      'polling the same loop run must not append a duplicate card',
    )
  } finally {
    await connection.close()
    await bridge.close()
  }
})
