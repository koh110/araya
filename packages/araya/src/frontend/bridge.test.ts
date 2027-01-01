import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import { createConnection } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { test } from 'vite-plus/test'

import type { DecisionInboxArchiveSnapshot } from '../decision-inbox.ts'
import {
  createFrontendBridge,
  FRONTEND_BRIDGE_MAX_REQUEST_BYTES,
  frontendBridgeSocketPath,
} from './bridge.ts'

const session = {
  describe: () => {
    return { conversationId: 741 }
  },
}

// pending を開始してから act を実行し、pending の結果を返す
async function pendingAfter<T>(pending: Promise<T>, act: () => unknown) {
  await act()
  return await pending
}

async function makeDataDir(name: string) {
  return await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), `araya-frontend-bridge-${name}-`)),
  )
}

test('frontend bridge: close cancels an in-flight start without waiting for it', async () => {
  const dataDir = await makeDataDir('cancel-start')
  const bridge = createFrontendBridge({ dataDir, session })

  try {
    await assert.rejects(
      pendingAfter(bridge.start(), () => {
        return bridge.close()
      }),
      /FRONTEND_BRIDGE_START_STOPPED/u,
    )
    await assert.rejects(fs.lstat(frontendBridgeSocketPath(dataDir)), { code: 'ENOENT' })
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('frontend bridge: stopAccepting rejects new requests without dispatching them', async () => {
  const dataDir = await makeDataDir('stop-accepting')
  const socketPath = frontendBridgeSocketPath(dataDir)
  let submitCalls = 0
  const bridge = createFrontendBridge({
    dataDir,
    session,
    submit: async ({ requestId }, onAccepted) => {
      submitCalls += 1
      onAccepted({ requestId, submissionId: submitCalls, conversationId: 741 })
      return 'accepted response'
    },
  })

  try {
    await bridge.start()
    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({
          version: 1,
          id: 'before-stop',
          op: 'conversation.submit',
          requestId: 'before-stop',
          content: 'accepted before shutdown',
        })}\n`,
      ),
      {
        version: 1,
        id: 'before-stop',
        ok: true,
        result: {
          status: 'accepted',
          requestId: 'before-stop',
          submissionId: 1,
          conversationId: 741,
        },
      },
    )
    assert.equal(submitCalls, 1)

    bridge.stopAccepting()
    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({
          version: 1,
          id: 'after-stop',
          op: 'conversation.submit',
          requestId: 'after-stop',
          content: 'must not be accepted during shutdown',
        })}\n`,
      ),
      {
        version: 1,
        id: 'after-stop',
        ok: false,
        error: { code: 'bridge_stopping' },
      },
    )
    assert.equal(submitCalls, 1)
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('frontend bridge: child stop is fenced by its owner conversation and dispatches only the target id', async () => {
  const dataDir = await makeDataDir('stop-child')
  const socketPath = frontendBridgeSocketPath(dataDir)
  const stoppedConversationIds: number[] = []
  const bridge = createFrontendBridge({
    dataDir,
    session: {
      describe: () => {
        return { conversationId: 741 }
      },
      stopChildConversation: async (conversationId) => {
        stoppedConversationIds.push(conversationId)
      },
    },
  })

  try {
    await bridge.start()
    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({
          version: 1,
          id: 'stop-child-1',
          op: 'conversation.stop-child',
          conversationId: 902,
          ownerConversationId: 741,
        })}\n`,
      ),
      { version: 1, id: 'stop-child-1', ok: true, result: { stopped: true } },
    )
    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({
          version: 1,
          id: 'stop-child-stale-owner',
          op: 'conversation.stop-child',
          conversationId: 903,
          ownerConversationId: 742,
        })}\n`,
      ),
      {
        version: 1,
        id: 'stop-child-stale-owner',
        ok: false,
        error: { code: 'conversation_identity_changed' },
      },
    )
    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({
          version: 1,
          id: 'stop-child-invalid-id',
          op: 'conversation.stop-child',
          conversationId: -1,
          ownerConversationId: 741,
        })}\n`,
      ),
      { version: 1, id: 'stop-child-invalid-id', ok: false, error: { code: 'invalid_request' } },
    )
    assert.deepEqual(stoppedConversationIds, [902])
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('frontend bridge: 作業 session への追加の指示は、今の main の作業にだけ渡し、受け付けた結果を返す', async () => {
  const dataDir = await makeDataDir('steer-worker')
  const socketPath = frontendBridgeSocketPath(dataDir)
  const steers: unknown[] = []
  const bridge = createFrontendBridge({
    dataDir,
    session: {
      ...session,
      steerWorker: async (input) => {
        steers.push(input)

        if (input.content === '失敗する指示') {
          throw new Error(`受け付けられない指示: ${input.content}`)
        }

        return input.requestId === 'loop-answer:finished' ? 'finished' : 'accepted'
      },
    },
  })
  const request = {
    version: 1,
    id: 'steer-1',
    op: 'conversation.steer-worker',
    ownerConversationId: 741,
    requestId: 'loop-patrol:goal-1:1',
    content: '先に test を直してください',
  }

  async function steer(changes: Record<string, unknown>) {
    return await requestFrame(socketPath, `${JSON.stringify({ ...request, ...changes })}\n`)
  }

  try {
    await bridge.start()
    assert.deepEqual(
      [await steer({}), await steer({ requestId: 'loop-answer:finished' })],
      ['accepted', 'finished'].map((status) => {
        return { version: 1, id: 'steer-1', ok: true, result: { status } }
      }),
    )
    // 指示の本文は、失敗の応答にも載せない
    assert.deepEqual(await steer({ content: '失敗する指示' }), {
      version: 1,
      id: 'steer-1',
      ok: false,
      error: { code: 'worker_steer_failed' },
    })
    assert.equal(steers.length, 3)
    assert.deepEqual(steers[0], { requestId: request.requestId, content: request.content })

    for (const { changes, code } of [
      { changes: { ownerConversationId: 742 }, code: 'conversation_identity_changed' },
      { changes: { ownerConversationId: -1 }, code: 'invalid_request' },
      { changes: { requestId: 'loop patrol' }, code: 'invalid_request' },
      { changes: { content: ' \n' }, code: 'invalid_request' },
      { changes: { content: 'あ'.repeat(2_049) }, code: 'invalid_request' },
      { changes: { conversationId: 902 }, code: 'invalid_request' },
    ]) {
      assert.deepEqual(await steer(changes), {
        version: 1,
        id: 'steer-1',
        ok: false,
        error: { code },
      })
    }
    assert.equal(steers.length, 3)
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('frontend bridge: 追加の指示に対応していない session では、受け付けられないことを返す', async () => {
  const dataDir = await makeDataDir('steer-none')
  const bridge = createFrontendBridge({ dataDir, session })

  try {
    await bridge.start()
    assert.deepEqual(
      await requestFrame(
        frontendBridgeSocketPath(dataDir),
        `${JSON.stringify({
          version: 1,
          id: 'steer-1',
          op: 'conversation.steer-worker',
          ownerConversationId: 741,
          requestId: 'loop-patrol:goal-1:1',
          content: '先に test を直してください',
        })}\n`,
      ),
      { version: 1, id: 'steer-1', ok: false, error: { code: 'worker_steer_unavailable' } },
    )
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

function requestFrame(socketPath: string, frame: string | Buffer) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath)
    const chunks: Buffer[] = []

    socket.setTimeout(5_000, () => {
      socket.destroy(new Error('frontend bridge response timed out'))
    })
    socket.on('connect', () => {
      socket.write(frame)
    })
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
    })
    socket.once('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch (error) {
        reject(error)
      }
    })
    socket.once('error', reject)
  })
}

test('frontend bridge: restart replays a durable submission without calling submit again (#83)', async () => {
  const dataDir = await makeDataDir('durable')
  const socketPath = frontendBridgeSocketPath(dataDir)
  let submitCalls = 0
  const durable = new Map<string, number>()
  const sessionWithDurable = {
    describe: () => {
      return { conversationId: 741 }
    },
    submissionStatus: async (requestId: string) => {
      const submissionId = durable.get(requestId)
      if (submissionId === undefined) return { status: 'unknown' as const }
      return {
        status: 'accepted' as const,
        receipt: { requestId, submissionId, conversationId: 741 },
      }
    },
  }
  const submit = async (
    input: { requestId: string },
    onAccepted: (receipt: {
      requestId: string
      submissionId: number
      conversationId: number
    }) => void,
  ) => {
    submitCalls += 1
    durable.set(input.requestId, submitCalls)
    onAccepted({ requestId: input.requestId, submissionId: submitCalls, conversationId: 741 })
    return 'accepted response'
  }
  const first = createFrontendBridge({ dataDir, session: sessionWithDurable, submit })
  try {
    await first.start()
    assert.deepEqual(
      await requestFrame(
        socketPath,
        JSON.stringify({
          version: 1,
          id: 'before-restart',
          op: 'conversation.submit',
          requestId: 'restart-req-1',
          content: 'first input',
        }) + '\n',
      ),
      {
        version: 1,
        id: 'before-restart',
        ok: true,
        result: {
          status: 'accepted',
          requestId: 'restart-req-1',
          submissionId: 1,
          conversationId: 741,
        },
      },
    )
    assert.equal(submitCalls, 1)
  } finally {
    await first.close()
  }
  const second = createFrontendBridge({ dataDir, session: sessionWithDurable, submit })
  try {
    await second.start()
    // 再起動後の再送は durable 照会で既存 receipt を返し、submit を呼ばない
    assert.deepEqual(
      await requestFrame(
        socketPath,
        JSON.stringify({
          version: 1,
          id: 'after-restart',
          op: 'conversation.submit',
          requestId: 'restart-req-1',
          content: 'first input',
        }) + '\n',
      ),
      {
        version: 1,
        id: 'after-restart',
        ok: true,
        result: {
          status: 'accepted',
          requestId: 'restart-req-1',
          submissionId: 1,
          conversationId: 741,
        },
      },
    )
    assert.equal(submitCalls, 1)
  } finally {
    await second.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

type BridgeSubmit = NonNullable<Parameters<typeof createFrontendBridge>[0]['submit']>

// durable の照会を test から 1 件ずつ終わらせる。received と lookups の番号は submit が届いた順に対応する
function createHeldLookup() {
  const received = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const
  const lookups = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const
  const submitted: string[] = []
  let count = 0

  async function submit(
    { requestId, content }: Parameters<BridgeSubmit>[0],
    onAccepted: Parameters<BridgeSubmit>[1],
  ) {
    submitted.push(content)
    onAccepted({ requestId, submissionId: submitted.length, conversationId: 741 })
    return 'accepted response'
  }

  return {
    received,
    lookups,
    submitted,
    submit,
    session: {
      // conversationId を付けた submit が届くたびに 1 回呼ばれる
      describe: () => {
        received[count]?.resolve()
        count += 1
        return { conversationId: 741 }
      },
      submissionStatus: async (requestId: string) => {
        await lookups[count - 1]?.promise
        return submitted.length === 0
          ? { status: 'unknown' as const }
          : {
              status: 'accepted' as const,
              receipt: { requestId, submissionId: 1, conversationId: 741 },
            }
      },
    },
  }
}

function submitFrame(id: string, content: string) {
  return `${JSON.stringify({
    version: 1,
    id,
    op: 'conversation.submit',
    requestId: 'overlap-1',
    conversationId: 741,
    content,
  })}\n`
}

function acceptedFrame(id: string) {
  return {
    version: 1,
    id,
    ok: true,
    result: {
      status: 'accepted',
      requestId: 'overlap-1',
      submissionId: 1,
      conversationId: 741,
    },
  }
}

test('frontend bridge: durable の照会中に同じ依頼が重なっても submit は 1 回だけ呼ぶ (#83)', async () => {
  const dataDir = await makeDataDir('overlap')
  const socketPath = frontendBridgeSocketPath(dataDir)
  const held = createHeldLookup()
  const bridge = createFrontendBridge({ dataDir, session: held.session, submit: held.submit })

  try {
    await bridge.start()
    const first = requestFrame(socketPath, submitFrame('first', 'same input'))
    await held.received[0].promise
    const second = requestFrame(socketPath, submitFrame('second', 'same input'))
    await held.received[1].promise
    // どちらの照会も、まだ受付がない時点の結果（unknown）を返す
    held.lookups[0].resolve()
    held.lookups[1].resolve()

    assert.deepEqual(await Promise.all([first, second]), [
      acceptedFrame('first'),
      acceptedFrame('second'),
    ])
    assert.deepEqual(held.submitted, ['same input'])
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('frontend bridge: durable の照会中に同じ requestId で別の内容が受け付けられたら拒否する (#83)', async () => {
  const dataDir = await makeDataDir('conflict')
  const socketPath = frontendBridgeSocketPath(dataDir)
  const held = createHeldLookup()
  const bridge = createFrontendBridge({ dataDir, session: held.session, submit: held.submit })

  try {
    await bridge.start()
    const first = requestFrame(socketPath, submitFrame('first', 'first input'))
    await held.received[0].promise
    const second = requestFrame(socketPath, submitFrame('second', 'second input'))
    await held.received[1].promise
    held.lookups[0].resolve()
    assert.deepEqual(await first, acceptedFrame('first'))
    // 2 件目の照会は、1 件目が受け付けられたあとの結果（accepted）を返す
    held.lookups[1].resolve()

    assert.deepEqual(await second, {
      version: 1,
      id: 'second',
      ok: false,
      error: { code: 'request_id_conflict' },
    })
    assert.deepEqual(held.submitted, ['first input'])
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('frontend bridge: durable の照会中に受付を止めたら submit を呼ばない (#83)', async () => {
  const dataDir = await makeDataDir('stop-lookup')
  const held = createHeldLookup()
  const bridge = createFrontendBridge({ dataDir, session: held.session, submit: held.submit })

  try {
    await bridge.start()
    const response = requestFrame(
      frontendBridgeSocketPath(dataDir),
      submitFrame('stopping', 'input'),
    )
    await held.received[0].promise
    bridge.stopAccepting()
    held.lookups[0].resolve()

    assert.deepEqual(await response, {
      version: 1,
      id: 'stopping',
      ok: false,
      error: { code: 'bridge_stopping' },
    })
    assert.deepEqual(held.submitted, [])
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('frontend bridge: durable の照会に失敗しても新しい依頼を受け付ける (#83)', async () => {
  const dataDir = await makeDataDir('no-lookup')
  const held = createHeldLookup()
  const bridge = createFrontendBridge({
    dataDir,
    session: {
      ...held.session,
      submissionStatus: async () => {
        throw new Error('lookup failed')
      },
    },
    submit: held.submit,
  })

  try {
    await bridge.start()
    assert.deepEqual(
      await requestFrame(frontendBridgeSocketPath(dataDir), submitFrame('first', 'input')),
      acceptedFrame('first'),
    )
    assert.deepEqual(held.submitted, ['input'])
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('frontend bridge: durable で失敗が確定した依頼は submit せずに失敗の code を返す (#83)', async () => {
  const dataDir = await makeDataDir('failed')
  const held = createHeldLookup()
  const bridge = createFrontendBridge({
    dataDir,
    session: {
      ...held.session,
      submissionStatus: async (requestId: string) => {
        return {
          status: 'failed' as const,
          receipt: { requestId, submissionId: 1, conversationId: 741 },
          errorCode: 'araya_turn_failed',
        }
      },
    },
    submit: held.submit,
  })

  try {
    await bridge.start()
    assert.deepEqual(
      await requestFrame(frontendBridgeSocketPath(dataDir), submitFrame('resent', 'input')),
      { version: 1, id: 'resent', ok: false, error: { code: 'araya_turn_failed' } },
    )
    assert.deepEqual(held.submitted, [])
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('frontend bridge: submission queue identity change is returned as a hard rejection', async () => {
  const dataDir = await makeDataDir('submit-identity')
  const bridge = createFrontendBridge({
    dataDir,
    session,
    submit: async ({ conversationId }) => {
      assert.equal(conversationId, 741)
      throw new Error('conversation_identity_changed')
    },
  })

  try {
    await bridge.start()
    assert.deepEqual(
      await requestFrame(
        frontendBridgeSocketPath(dataDir),
        `${JSON.stringify({
          version: 1,
          id: 'submit-identity-change',
          op: 'conversation.submit',
          requestId: 'submit-identity-change',
          content: 'must not reach another conversation',
          conversationId: 741,
        })}\n`,
      ),
      {
        version: 1,
        id: 'submit-identity-change',
        ok: false,
        error: { code: 'conversation_identity_changed' },
      },
    )
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

function hasErrorCode(code: string) {
  return (error: unknown) => {
    return error instanceof Error && 'code' in error && error.code === code
  }
}

async function waitForLine(child: ChildProcess) {
  assert.ok(child.stdout)
  const [line] = await once(createInterface({ input: child.stdout }), 'line', {
    signal: AbortSignal.timeout(5_000),
  })

  return line
}

test('frontend bridge: unsupported protocol と oversized frame は bounded error で拒否する', async () => {
  const dataDir = await makeDataDir('protocol')
  const socketPath = frontendBridgeSocketPath(dataDir)
  const bridge = createFrontendBridge({ dataDir, session })

  try {
    await bridge.start()

    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({ version: 2, id: 'unsupported-1', op: 'bridge.status' })}\n`,
      ),
      {
        version: 1,
        id: 'unsupported-1',
        ok: false,
        error: { code: 'unsupported_version' },
      },
    )
    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({ version: 1, id: 'invalid-1', op: 'conversation.submit', requestId: 'x', content: '  ' })}\n`,
      ),
      {
        version: 1,
        id: 'invalid-1',
        ok: false,
        error: { code: 'invalid_request' },
      },
    )
    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({ version: 1, id: 'unknown-op', op: 'conversation.reset' })}\n`,
      ),
      {
        version: 1,
        id: 'unknown-op',
        ok: false,
        error: { code: 'unsupported_operation' },
      },
    )
    assert.deepEqual(
      await requestFrame(socketPath, Buffer.alloc(FRONTEND_BRIDGE_MAX_REQUEST_BYTES + 1, 0x78)),
      {
        version: 1,
        id: null,
        ok: false,
        error: { code: 'frame_too_large' },
      },
    )
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('frontend bridge: duplicate start と別 instance の active socket は拒否し、既存 socket を残す', async () => {
  const dataDir = await makeDataDir('single-instance')
  const socketPath = frontendBridgeSocketPath(dataDir)
  const first = createFrontendBridge({ dataDir, session })
  const second = createFrontendBridge({ dataDir, session })

  try {
    await first.start()
    await assert.rejects(first.start(), hasErrorCode('frontend_bridge_already_started'))
    await assert.rejects(second.start(), hasErrorCode('frontend_bridge_already_running'))
    assert.equal((await fs.lstat(socketPath)).isSocket(), true)
    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({ version: 1, id: 'still-live', op: 'bridge.status' })}\n`,
      ),
      {
        version: 1,
        id: 'still-live',
        ok: true,
        result: { available: true, conversationId: 741, progress: null },
      },
    )
  } finally {
    await first.close()
    await second.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('frontend bridge: duplicate request ID を再利用し、長文回答を transcript replay に保持する', async () => {
  const dataDir = await makeDataDir('submission')
  const socketPath = frontendBridgeSocketPath(dataDir)
  const answer = '返'.repeat(50_000)
  const transcript = {
    items: [
      { id: '2:0', entryId: 2, role: 'user' as const, text: 'Paseo user said: safe input' },
      { id: '3:0', entryId: 3, role: 'assistant' as const, text: answer },
    ],
    cursor: '3:0',
    hasMore: false,
  }
  let releaseSubmission!: () => void
  const submissionGate = new Promise<void>((resolve) => {
    releaseSubmission = resolve
  })
  let submitCount = 0
  let historyIncludedTools = false
  let historyChunkLargeItems = false
  let bridgeConversationId = 741
  const bridge = createFrontendBridge({
    dataDir,
    session: {
      describe: () => {
        return { conversationId: bridgeConversationId }
      },
      history: async ({ cursor, limit, includeTools, chunkLargeItems }) => {
        assert.ok(cursor === null || cursor === 'latest' || cursor === '3:0:100:t:16')
        assert.equal(limit, 3)
        historyIncludedTools = includeTools === true
        historyChunkLargeItems = chunkLargeItems === true

        return transcript
      },
    },
    submit: async ({ requestId }, onAccepted, onCompleted) => {
      submitCount += 1
      onAccepted({ requestId, submissionId: 18, conversationId: 741 })
      await submissionGate
      onCompleted?.({
        userItemId: '2:0',
        userText: 'Paseo user said: safe input',
        assistantItemId: '3:0',
        assistantText: answer,
      })

      return answer
    },
  })

  try {
    await bridge.start()

    const request = {
      version: 1,
      id: 'paseo-submit-1',
      op: 'conversation.submit',
      requestId: 'paseo-client-message-1',
      content: 'safe input',
    }
    assert.deepEqual(await requestFrame(socketPath, `${JSON.stringify(request)}\n`), {
      version: 1,
      id: 'paseo-submit-1',
      ok: true,
      result: {
        status: 'accepted',
        requestId: 'paseo-client-message-1',
        submissionId: 18,
        conversationId: 741,
      },
    })

    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({ ...request, id: 'paseo-submit-retry' })}\n`,
      ),
      {
        version: 1,
        id: 'paseo-submit-retry',
        ok: true,
        result: {
          status: 'accepted',
          requestId: 'paseo-client-message-1',
          submissionId: 18,
          conversationId: 741,
        },
      },
    )
    assert.equal(submitCount, 1, 'same request ID does not call the shared queue twice')

    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({ ...request, id: 'paseo-conflict', content: 'different input' })}\n`,
      ),
      {
        version: 1,
        id: 'paseo-conflict',
        ok: false,
        error: { code: 'request_id_conflict' },
      },
    )

    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({ version: 1, id: 'history-1', op: 'conversation.history', cursor: 'latest' })}\n`,
      ),
      {
        version: 1,
        id: 'history-1',
        ok: true,
        result: { ...transcript, conversationId: 741 },
      },
    )
    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({
          version: 1,
          id: 'history-tools',
          op: 'conversation.history',
          cursor: null,
          limit: 3,
          includeTools: true,
          chunkLargeItems: true,
        })}\n`,
      ),
      {
        version: 1,
        id: 'history-tools',
        ok: true,
        result: {
          items: transcript.items,
          cursor: transcript.cursor,
          hasMore: transcript.hasMore,
          conversationId: 741,
        },
      },
    )
    assert.equal(historyIncludedTools, true)
    assert.equal(historyChunkLargeItems, true)
    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({
          version: 1,
          id: 'history-continued-tools',
          op: 'conversation.history',
          cursor: '3:0:100:t:16',
          limit: 3,
          includeTools: true,
          chunkLargeItems: true,
        })}\n`,
      ),
      {
        version: 1,
        id: 'history-continued-tools',
        ok: true,
        result: { ...transcript, conversationId: 741 },
      },
    )
    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({
          version: 1,
          id: 'history-continued-tools-missing-option',
          op: 'conversation.history',
          cursor: '3:0:100:t:16',
          limit: 3,
          chunkLargeItems: true,
        })}\n`,
      ),
      {
        version: 1,
        id: 'history-continued-tools-missing-option',
        ok: false,
        error: { code: 'invalid_request' },
      },
    )
    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({
          version: 1,
          id: 'history-latest-tools-unsupported',
          op: 'conversation.history',
          cursor: 'latest',
          limit: 3,
          includeTools: true,
        })}\n`,
      ),
      {
        version: 1,
        id: 'history-latest-tools-unsupported',
        ok: false,
        error: { code: 'invalid_request' },
      },
    )
    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({
          version: 1,
          id: 'wait-running',
          op: 'conversation.wait',
          requestId: 'paseo-client-message-1',
        })}\n`,
      ),
      {
        version: 1,
        id: 'wait-running',
        ok: true,
        result: {
          requestId: 'paseo-client-message-1',
          status: 'accepted',
          receipt: { requestId: 'paseo-client-message-1', submissionId: 18, conversationId: 741 },
          errorCode: null,
          result: null,
          userItemId: null,
          userText: null,
          assistantText: null,
          resultItemId: null,
        },
      },
    )

    assert.deepEqual(
      await pendingAfter(
        requestFrame(
          socketPath,
          `${JSON.stringify({
            version: 1,
            id: 'wait-complete',
            op: 'conversation.wait',
            requestId: 'paseo-client-message-1',
            waitMs: 5_000,
          })}\n`,
        ),
        async () => {
          await new Promise((resolve) => {
            return setTimeout(resolve, 10)
          })
          releaseSubmission()
        },
      ),
      {
        version: 1,
        id: 'wait-complete',
        ok: true,
        result: {
          requestId: 'paseo-client-message-1',
          status: 'done',
          receipt: { requestId: 'paseo-client-message-1', submissionId: 18, conversationId: 741 },
          errorCode: null,
          result: answer,
          userItemId: '2:0',
          userText: 'Paseo user said: safe input',
          assistantText: answer,
          resultItemId: '3:0',
        },
      },
    )

    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({
          version: 1,
          id: 'wait-without-result',
          op: 'conversation.wait',
          requestId: 'paseo-client-message-1',
          waitMs: 0,
          conversationId: 741,
          includeResult: false,
        })}\n`,
      ),
      {
        version: 1,
        id: 'wait-without-result',
        ok: true,
        result: {
          requestId: 'paseo-client-message-1',
          status: 'done',
          receipt: { requestId: 'paseo-client-message-1', submissionId: 18, conversationId: 741 },
          errorCode: null,
          result: null,
          userItemId: '2:0',
          userText: null,
          assistantText: null,
          resultItemId: '3:0',
        },
      },
    )

    bridgeConversationId = 742
    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({ ...request, id: 'stale-submit', conversationId: 741 })}\n`,
      ),
      {
        version: 1,
        id: 'stale-submit',
        ok: false,
        error: { code: 'conversation_identity_changed' },
      },
    )
    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({
          version: 1,
          id: 'stale-wait',
          op: 'conversation.wait',
          requestId: 'paseo-client-message-1',
          waitMs: 0,
          conversationId: 741,
        })}\n`,
      ),
      {
        version: 1,
        id: 'stale-wait',
        ok: false,
        error: { code: 'conversation_identity_changed' },
      },
    )
    assert.equal(submitCount, 1)
  } finally {
    releaseSubmission()
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('frontend bridge: untrusted symlink directory では listen せず、symlink target に触れない', async () => {
  const dataDir = await makeDataDir('symlink')
  const outsideDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-frontend-bridge-outside-')),
  )
  const bridgeDirectory = path.join(dataDir, 'frontend')
  const bridge = createFrontendBridge({ dataDir, session })

  try {
    await fs.symlink(outsideDir, bridgeDirectory)
    await assert.rejects(bridge.start(), hasErrorCode('frontend_bridge_directory_untrusted'))
    assert.equal((await fs.lstat(bridgeDirectory)).isSymbolicLink(), true)
    await assert.rejects(fs.lstat(frontendBridgeSocketPath(dataDir)), { code: 'ENOENT' })
    await assert.rejects(fs.lstat(path.join(outsideDir, 'bridge.sock')), { code: 'ENOENT' })
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
    await fs.rm(outsideDir, { recursive: true, force: true })
  }
})

test('frontend bridge: crash 後の stale socket を回収し、同じ session ID で再起動する', async () => {
  const dataDir = await makeDataDir('crash-restart')
  const socketPath = frontendBridgeSocketPath(dataDir)
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(
        new URL('../../test/support/frontend-bridge-socket-process.mjs', import.meta.url),
      ),
      dataDir,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  const restartedBridge = createFrontendBridge({ dataDir, session })

  try {
    assert.equal(await waitForLine(child), 'ready')
    child.kill('SIGKILL')
    await once(child, 'exit', { signal: AbortSignal.timeout(5_000) })
    assert.equal((await fs.lstat(socketPath)).isSocket(), true, 'crash 後の socket path が残る')

    await restartedBridge.start()
    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({ version: 1, id: 'after-restart', op: 'conversation.attach' })}\n`,
      ),
      {
        version: 1,
        id: 'after-restart',
        ok: true,
        result: {
          sessionId: 'araya:main',
          conversationId: 741,
          instanceId: createHash('sha256').update(dataDir, 'utf8').digest('hex'),
        },
      },
    )
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await once(child, 'exit', { signal: AbortSignal.timeout(5_000) })
    }

    await restartedBridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('frontend bridge: loop history が未接続なら明示的な unavailable を返す', async () => {
  const dataDir = await makeDataDir('loop')
  const bridge = createFrontendBridge({ dataDir, session })

  try {
    await bridge.start()
    assert.deepEqual(
      await requestFrame(
        frontendBridgeSocketPath(dataDir),
        `${JSON.stringify({ version: 1, id: 'loop-history-unavailable', op: 'loop.history' })}\n`,
      ),
      {
        version: 1,
        id: 'loop-history-unavailable',
        ok: false,
        error: { code: 'loop_history_unavailable' },
      },
    )
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('frontend bridge: decision inbox は安全に検証した要求だけを一覧依存へ渡す', async () => {
  const dataDir = await makeDataDir('decision-inbox')
  const socketPath = frontendBridgeSocketPath(dataDir)
  const snapshot = {
    items: [],
    answered: [],
    totalUnresolved: 0,
    nextCursor: null,
    checkedAt: '2026-12-13T00:00:00.000Z',
    complete: true,
    sources: [],
  }
  const calls: Array<{ cursor: string | null; limit: number }> = []
  const bridge = createFrontendBridge({
    dataDir,
    session,
    decisionInbox: async (input) => {
      calls.push(input)
      return snapshot
    },
  })

  try {
    await bridge.start()
    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({ version: 1, id: 'decision-inbox', op: 'decision.inbox', limit: 10 })}\n`,
      ),
      { version: 1, id: 'decision-inbox', ok: true, result: snapshot },
    )
    assert.deepEqual(calls, [{ cursor: null, limit: 10 }])
    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({ version: 1, id: 'decision-inbox-bad-limit', op: 'decision.inbox', limit: 101 })}\n`,
      ),
      {
        version: 1,
        id: 'decision-inbox-bad-limit',
        ok: false,
        error: { code: 'invalid_request' },
      },
    )
    assert.equal(calls.length, 1)
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('frontend bridge: work-group判断を一覧し、一括回答を永続ownerへ渡す', async () => {
  const dataDir = await makeDataDir('wg')
  const socketPath = frontendBridgeSocketPath(dataDir)
  const groups = [
    {
      workGroupId: 'group-1',
      revision: 2,
      target: {
        repositoryId: '123456',
        repository: 'koh110/araya',
        branch: 'refs/heads/feature/work-groups',
        headSha: '0123456789abcdef0123456789abcdef01234567',
        pullRequestUrl: 'https://github.com/koh110/araya/pull/123',
      },
      questions: [
        {
          questionId: 'question-1',
          question: '変更を含めますか？',
          context: '確認待ちの例です。',
          allowFreeText: false,
          choices: [{ id: 'include', label: '含める', meaning: 'この変更を許可する' }],
        },
      ],
      createdAt: 1_700_000_000_000,
    },
  ]
  const answerInput = {
    workGroupId: 'group-1',
    expectedRevision: 2,
    answerRequestId: 'confirmation-center-answer-1',
    answers: [{ questionId: 'question-1', choiceId: 'include', text: null }],
  }
  const answerCalls: unknown[] = []
  const bridge = createFrontendBridge({
    dataDir,
    session,
    workGroupDecisionList: async () => {
      return groups
    },
    workGroupDecisionAnswer: async (input) => {
      answerCalls.push(input)
      return { answerSetId: 'answer-set-1', created: true }
    },
  })
  try {
    await bridge.start()
    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({ version: 1, id: 'work-groups-list', op: 'decision.work-groups.list' })}\n`,
      ),
      { version: 1, id: 'work-groups-list', ok: true, result: { groups } },
    )
    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({ version: 1, id: 'work-groups-answer', op: 'decision.work-groups.answer', ...answerInput })}\n`,
      ),
      {
        version: 1,
        id: 'work-groups-answer',
        ok: true,
        result: { answered: true, answerSetId: 'answer-set-1', created: true },
      },
    )
    assert.deepEqual(answerCalls, [answerInput])
    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({ version: 1, id: 'work-groups-answer-invalid', op: 'decision.work-groups.answer', ...answerInput, answers: [] })}\n`,
      ),
      {
        version: 1,
        id: 'work-groups-answer-invalid',
        ok: false,
        error: { code: 'invalid_request' },
      },
    )
    assert.equal(answerCalls.length, 1)
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('frontend bridge: decision inbox のアーカイブ要求を検証して owner に渡す', async () => {
  const dataDir = await makeDataDir('archive')
  const itemId = 'agent-decision:a0b59013-21e5-4b26-9aa6-a2d68846cf3a'
  const calls: string[] = []
  const bridge = createFrontendBridge({
    dataDir,
    session,
    decisionInboxArchive: async ({ itemId: received }: { itemId: string }) => {
      calls.push(received)
    },
  })

  try {
    await bridge.start()
    assert.deepEqual(
      await requestFrame(
        frontendBridgeSocketPath(dataDir),
        `${JSON.stringify({ version: 1, id: 'decision-inbox-archive', op: 'decision.inbox.archive', itemId })}\n`,
      ),
      {
        version: 1,
        id: 'decision-inbox-archive',
        ok: true,
        result: { archived: true },
      },
    )
    assert.deepEqual(calls, [itemId])
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('frontend bridge: decision inbox answer は訂正元を含め owner に渡す', async () => {
  const dataDir = await makeDataDir('decision-answer')
  const calls: unknown[] = []
  const bridge = createFrontendBridge({
    dataDir,
    session,
    decisionInboxAnswer: async (input) => {
      calls.push(input)
      return {
        created: true,
        answer: {
          id: 'answer-new',
          choiceId: 'a',
          text: '',
          answeredAt: '2026-12-20T00:00:00.000Z',
          supersedes: 'answer-old',
          delivery: {
            status: 'pending',
            attempts: 0,
            deliveredAt: null,
            lastError: null,
            responseItemId: null,
          },
        },
      }
    },
  })
  try {
    await bridge.start()
    const request = {
      version: 1,
      id: 'answer-op',
      op: 'decision.inbox.answer',
      itemId: 'loop-proposal:key',
      questionId: 'q1',
      choiceId: 'a',
      text: '',
      requestId: 'paseo-answer:answer-new',
      correctsAnswerId: 'answer-old',
    }
    assert.deepEqual(
      await requestFrame(frontendBridgeSocketPath(dataDir), `${JSON.stringify(request)}\n`),
      {
        version: 1,
        id: 'answer-op',
        ok: true,
        result: { answerId: 'answer-new', deliveryStatus: 'pending' },
      },
    )
    assert.deepEqual(calls, [
      {
        itemId: request.itemId,
        questionId: request.questionId,
        choiceId: 'a',
        text: '',
        requestId: request.requestId,
        correctsAnswerId: 'answer-old',
      },
    ])
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('frontend bridge: decision inbox archive list is paginated through the owner', async () => {
  const dataDir = await makeDataDir('archive-list')
  const calls: Array<{ cursor: string | null; limit: number }> = []
  const snapshot = {
    items: [
      {
        archivedAt: '2026-12-13T12:00:00.000Z',
        item: {
          id: 'agent-decision:a0b59013-21e5-4b26-9aa6-a2d68846cf3a',
          source: 'agent-decision',
          sourceKey: 'a0b59013-21e5-4b26-9aa6-a2d68846cf3a',
          owner: 'Hermes agent',
          status: 'stale',
          title: '期限切れ依頼',
          question: '進めてよいですか？',
          context: '',
          choices: [],
          createdAt: '2026-12-11T00:00:00.000Z',
          updatedAt: '2026-12-12T00:00:00.000Z',
          dueAt: null,
          goalKeys: [],
          evidenceOccurrenceKeys: [],
        },
      },
    ],
    totalArchived: 1,
    nextCursor: null,
    checkedAt: '2026-12-13T12:00:00.000Z',
  } satisfies DecisionInboxArchiveSnapshot
  const bridge = createFrontendBridge({
    dataDir,
    session,
    decisionInboxArchiveList: async (input: { cursor: string | null; limit: number }) => {
      calls.push(input)
      return snapshot
    },
  })

  try {
    await bridge.start()
    assert.deepEqual(
      await requestFrame(
        frontendBridgeSocketPath(dataDir),
        `${JSON.stringify({ version: 1, id: 'decision-inbox-archive-list', op: 'decision.inbox.archive.list', cursor: null, limit: 20 })}\n`,
      ),
      {
        version: 1,
        id: 'decision-inbox-archive-list',
        ok: true,
        result: snapshot,
      },
    )
    assert.deepEqual(calls, [{ cursor: null, limit: 20 }])
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('frontend bridge: 画面へ返す history と送信結果から秘密を伏せる', async () => {
  const dataDir = await makeDataDir('redact')
  const socketPath = frontendBridgeSocketPath(dataDir)
  const token = `ghp_${'A'.repeat(24)}`
  const bridge = createFrontendBridge({
    dataDir,
    session: {
      describe: () => {
        return { conversationId: 741 }
      },
      history: async () => {
        return {
          items: [
            {
              id: '1:0',
              entryId: 1,
              role: 'assistant' as const,
              text: `token は ${token} です`,
              toolCalls: [
                {
                  id: 'tool-1',
                  name: 'bash',
                  input: {
                    command: `curl -H 'Authorization: Bearer ${token}' https://example.com`,
                  },
                  output: `token=${'secret-value-12345'}`,
                  isError: false,
                },
              ],
            },
          ],
          cursor: '1:0',
          hasMore: false,
        }
      },
      submissionStatus: async (requestId: string) => {
        return {
          status: 'done' as const,
          receipt: { requestId, submissionId: 9, conversationId: 741 },
          result: `完了しました ${token}`,
          projection: {
            userItemId: '1:0',
            userText: `送信内容 ${token}`,
            assistantItemId: '2:0',
            assistantText: `回答 ${token}`,
          },
        }
      },
    },
    submit: async ({ requestId }, onAccepted, onCompleted) => {
      onAccepted({ requestId, submissionId: 9, conversationId: 741 })
      onCompleted?.({
        userItemId: '1:0',
        userText: `送信内容 ${token}`,
        assistantItemId: '2:0',
        assistantText: `回答 ${token}`,
      })
      return `完了しました ${token}`
    },
  })

  try {
    await bridge.start()
    const history = await requestFrame(
      socketPath,
      `${JSON.stringify({ version: 1, id: 'history-redacted', op: 'conversation.history', cursor: 'latest' })}\n`,
    )
    const historyText = JSON.stringify(history)
    assert.equal(historyText.includes(token), false)
    assert.equal(historyText.includes('secret-value-12345'), false)
    assert.match(historyText, /\[REDACTED\]/u)

    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({ version: 1, id: 'submit-redacted', op: 'conversation.submit', requestId: 'redacted-req-1', content: '確認' })}\n`,
      ),
      {
        version: 1,
        id: 'submit-redacted',
        ok: true,
        result: {
          status: 'accepted',
          requestId: 'redacted-req-1',
          submissionId: 9,
          conversationId: 741,
        },
      },
    )
    const waited = await requestFrame(
      socketPath,
      `${JSON.stringify({ version: 1, id: 'wait-redacted', op: 'conversation.wait', requestId: 'redacted-req-1', waitMs: 0 })}\n`,
    )
    const waitedText = JSON.stringify(waited)
    assert.equal(waitedText.includes(token), false)
    assert.match(waitedText, /\[REDACTED\]/u)

    const durable = await requestFrame(
      socketPath,
      `${JSON.stringify({ version: 1, id: 'wait-durable-redacted', op: 'conversation.wait', requestId: 'durable-redacted-req-1', waitMs: 0 })}\n`,
    )
    const durableText = JSON.stringify(durable)
    assert.equal(durableText.includes(token), false)
    assert.match(durableText, /\[REDACTED\]/u)
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
