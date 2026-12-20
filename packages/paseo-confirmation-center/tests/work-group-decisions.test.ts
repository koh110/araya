import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:net'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { answerWorkGroupDecision, readWorkGroupDecisionItems } from '../server/work-group-decisions'

const group = {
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
      question: '対象の運用を変更しますか？',
      context: '変更は次回起動から適用されます。',
      allowFreeText: false,
      choices: [{ id: 'keep', label: '現状維持', meaning: '既存値を変えない' }],
    },
    {
      questionId: 'question-2',
      question: '範囲を追加しますか？',
      context: '別の設定にも影響します。',
      allowFreeText: true,
      choices: [],
    },
  ],
  createdAt: 1_700_000_000_000,
}

function listen(server: Server, socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => {
      return resolve()
    })
  })
}

test('Confirmation Center: Araya Bridge経由でgroupを読み、一括回答を同じrequest IDで再送する', async () => {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), 'cc-wg-'))
  const socketPath = path.join(root, 'bridge.sock')
  const previousSocket = process.env.ARAYA_FRONTEND_BRIDGE_SOCKET
  process.env.ARAYA_FRONTEND_BRIDGE_SOCKET = socketPath
  const requests: Array<Record<string, unknown>> = []
  const server = createServer((socket) => {
    let buffer = ''
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      const parsed: unknown = JSON.parse(buffer.slice(0, newline))
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        socket.destroy()
        return
      }
      const request = Object.fromEntries(Object.entries(parsed))
      requests.push(request)
      const result =
        request.op === 'decision.work-groups.list'
          ? { groups: [group] }
          : {
              answered: true,
              answerSetId: 'answer-set-1',
              created:
                requests.filter((item) => {
                  return item.op === 'decision.work-groups.answer'
                }).length === 1,
            }
      socket.end(`${JSON.stringify({ version: 1, id: request.id, ok: true, result })}\n`)
    })
  })

  try {
    await listen(server, socketPath)
    const listed = await readWorkGroupDecisionItems()
    assert.deepEqual(listed.warnings, [])
    assert.deepEqual(listed.items, [
      {
        id: 'work-group:group-1',
        kind: 'work-group-decision',
        workGroupId: 'group-1',
        revision: 2,
        target: {
          repository: 'koh110/araya',
          pullRequestUrl: 'https://github.com/koh110/araya/pull/123',
          branch: 'refs/heads/feature/work-groups',
          headSha: '0123456789abcdef0123456789abcdef01234567',
        },
        questions: group.questions,
        createdAt: new Date(group.createdAt).toISOString(),
      },
    ])

    const answerInput = {
      workGroupId: 'group-1',
      expectedRevision: 2,
      answerRequestId: 'confirmation-center-submit-1',
      answers: [
        { questionId: 'question-1', choiceId: 'keep', text: null },
        { questionId: 'question-2', choiceId: null, text: '追加しない' },
      ],
    }
    const answer = await answerWorkGroupDecision(answerInput)
    assert.deepEqual(answer, { answered: true, answerSetId: 'answer-set-1', created: true })
    const replay = await answerWorkGroupDecision(answerInput)
    assert.deepEqual(replay, { answered: true, answerSetId: 'answer-set-1', created: false })
    assert.deepEqual(
      requests.slice(1).map((request) => {
        return {
          op: request.op,
          workGroupId: request.workGroupId,
          expectedRevision: request.expectedRevision,
          answerRequestId: request.answerRequestId,
          answers: request.answers,
        }
      }),
      [
        { op: 'decision.work-groups.answer', ...answerInput },
        { op: 'decision.work-groups.answer', ...answerInput },
      ],
    )
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        return error ? reject(error) : resolve()
      })
    })
    if (previousSocket === undefined) delete process.env.ARAYA_FRONTEND_BRIDGE_SOCKET
    else process.env.ARAYA_FRONTEND_BRIDGE_SOCKET = previousSocket
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('Confirmation Center: unsupported work-group operation explains that Araya needs an update', async () => {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), 'cc-old-bridge-'))
  const socketPath = path.join(root, 'bridge.sock')
  const previousSocket = process.env.ARAYA_FRONTEND_BRIDGE_SOCKET
  process.env.ARAYA_FRONTEND_BRIDGE_SOCKET = socketPath
  const server = createServer((socket) => {
    let buffer = ''
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      const parsed: unknown = JSON.parse(buffer.slice(0, newline))
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        socket.destroy()
        return
      }
      const request = Object.fromEntries(Object.entries(parsed))
      socket.end(
        `${JSON.stringify({
          version: 1,
          id: request.id,
          ok: false,
          error: { code: 'unsupported_operation' },
        })}\n`,
      )
    })
  })

  try {
    await listen(server, socketPath)
    const result = await readWorkGroupDecisionItems()
    assert.deepEqual(result.items, [])
    assert.deepEqual(result.warnings, [
      'Araya Bridgeが作業グループ操作に未対応です。Araya側を更新してください。',
    ])
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        return error ? reject(error) : resolve()
      })
    })
    if (previousSocket === undefined) delete process.env.ARAYA_FRONTEND_BRIDGE_SOCKET
    else process.env.ARAYA_FRONTEND_BRIDGE_SOCKET = previousSocket
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('Confirmation Center: Bridge unavailable is a warning, not an empty successful inbox', async () => {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), 'cc-no-bridge-'))
  const previousSocket = process.env.ARAYA_FRONTEND_BRIDGE_SOCKET
  process.env.ARAYA_FRONTEND_BRIDGE_SOCKET = path.join(root, 'missing.sock')
  try {
    const result = await readWorkGroupDecisionItems()
    assert.deepEqual(result.items, [])
    assert.equal(result.warnings.length, 1)
    assert.match(result.warnings[0] ?? '', /Araya Bridge/u)
  } finally {
    if (previousSocket === undefined) delete process.env.ARAYA_FRONTEND_BRIDGE_SOCKET
    else process.env.ARAYA_FRONTEND_BRIDGE_SOCKET = previousSocket
    await fs.rm(root, { recursive: true, force: true })
  }
})
