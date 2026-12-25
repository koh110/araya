import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test, vi } from 'vite-plus/test'

import { createRedactor } from '../infrastructure/redaction.ts'
import type { ArayaAgentSession } from '../agent/host.ts'
import {
  createNotificationDispatcher,
  createNotificationPersistenceError,
  isNotificationDeliveryIncomplete,
} from '../notifications/delivery.ts'
import { createLoopHost } from './host.ts'
import { defaultState, defaultSettings, type LoopProposalAnswer } from './model.ts'
import { loopStateFilePath, readLoopState, writeLoopState } from './store.ts'

function fakeSession(overrides: Partial<ArayaAgentSession> = {}): ArayaAgentSession {
  return {
    submit: async () => {
      return ''
    },
    reset: async () => {},
    close: async () => {},
    describe: () => {
      return { conversationId: null }
    },
    ...overrides,
  }
}

function hostDependencies(overrides: Partial<Parameters<typeof createLoopHost>[0]> = {}) {
  const logs: Array<Record<string, unknown>> = []

  return {
    logs,
    deps: {
      dataDir: '',
      env: {},
      session: null,
      inject: async () => {
        return { answer: '' }
      },
      pushToViewer: async () => {},
      publishNotice: async () => {},
      redactor: createRedactor([]),
      log: (entry: Record<string, unknown>) => {
        logs.push(entry)
      },
      nowMs: () => {
        return Date.now()
      },
      ...overrides,
    } satisfies Parameters<typeof createLoopHost>[0],
  }
}

function proposalAnswerFixture(nowMs: number): LoopProposalAnswer {
  return {
    id: 'answer-00000000-0000-4000-8000-000000000001',
    requestId: 'answer-request-1',
    proposalKey: 'proposal-1',
    proposalCreatedAts: ['2026-11-19T08:00:00.000Z'],
    itemId: 'item-1',
    questionId: 'q-0123456789abcdef',
    questionNumber: 1,
    question: '対象の確認',
    ask: 'この判断が欲しい: issue を調査してよいか。',
    targets: [
      {
        label: 'Issue #206',
        url: 'https://github.com/koh110/araya/issues/206',
        currentState: 'OPEN',
        checkedAt: '2026-11-19T08:00:00.000Z',
      },
    ],
    choices: [
      { id: 'a', meaning: '調査を進める' },
      { id: 'b', meaning: '見送る' },
    ],
    choiceId: 'a',
    text: '',
    supersedes: null,
    unansweredQuestions: [],
    answeredAt: new Date(nowMs).toISOString(),
    delivery: {
      status: 'pending',
      attempts: 0,
      lastAttemptAt: null,
      nextAttemptAt: null,
      deliveredAt: null,
      lastError: null,
      responseItemId: null,
    },
  }
}

test('loop host: session が無ければ loop_disabled で loop を起動しない', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-loop-host-'))
  const { logs, deps } = hostDependencies({ dataDir })
  const host = createLoopHost(deps)

  await host.start()
  await host.stop()

  assert.equal(await host.settle(50), 'settled')
  const stateEntry = logs.find((entry) => {
    return entry.type === 'loop_state'
  })

  assert.ok(stateEntry)
  assert.equal(stateEntry?.enabled, false)
  assert.equal(stateEntry?.mode, 'active')
  assert.equal(stateEntry?.activeGoals, 0)
  assert.ok(
    logs.some((entry) => {
      return entry.type === 'loop_disabled' && entry.reason === 'no_agent_session'
    }),
  )
})

test('loop host: session があれば loop_disabled を出さず loop を組む', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-loop-host-'))
  const { logs, deps } = hostDependencies({ dataDir, session: fakeSession() })
  const host = createLoopHost(deps)

  await host.start()
  // pollMs を長くとって run を待たせ、settle が timeout を返すことを確認する
  const hostSlow = createLoopHost({ ...deps, dataDir, session: fakeSession(), pollMs: 60_000 })

  await hostSlow.start()

  try {
    assert.equal(await hostSlow.settle(20), 'timeout')
  } finally {
    hostSlow.stop()
    await hostSlow.settle(1_000)
  }

  await host.stop()
  assert.equal(await host.settle(1_000), 'settled')
  assert.ok(
    logs.some((entry) => {
      return entry.type === 'loop_state'
    }),
  )
  assert.ok(
    !logs.some((entry) => {
      return entry.type === 'loop_disabled'
    }),
  )
})

test('loop host: state 読み込みが失敗しても throw せず loop_state_failed を log する', async () => {
  const { logs, deps } = hostDependencies({
    // ディレクトリの代わりにファイルを指すと state 読み込みが失敗する
    dataDir: path.join(os.tmpdir(), 'araya-loop-host-file.txt'),
    session: fakeSession(),
  })
  await fs.writeFile(deps.dataDir, 'not-a-directory', 'utf8')

  try {
    const host = createLoopHost(deps)

    await host.start()
    assert.equal(await host.settle(20), 'settled')
    assert.ok(
      logs.some((entry) => {
        return entry.type === 'loop_state_failed'
      }),
    )
  } finally {
    await fs.rm(deps.dataDir, { force: true })
  }
})

test('loop host: enabled state で start すると loop_state に enabled:true が出る', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-loop-host-'))
  await writeLoopState(dataDir, {
    ...defaultState(),
    settings: { ...defaultSettings(), enabled: true, mode: 'dry_run' },
  })
  // state file が実在することを確認（読み込み経路の担保）
  await fs.access(loopStateFilePath(dataDir))

  const { logs, deps } = hostDependencies({ dataDir, session: fakeSession() })
  const host = createLoopHost(deps)

  await host.start()
  await host.stop()
  await host.settle(1_000)

  const stateEntry = logs.find((entry) => {
    return entry.type === 'loop_state'
  })

  assert.ok(stateEntry)
  assert.equal(stateEntry?.enabled, true)
  assert.ok(
    !logs.some((entry) => {
      return entry.type === 'loop_disabled'
    }),
  )
})

test('loop host: viewer noticeの配送完了前にmain conversation FIFOへ注入する', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-loop-host-notice-'))
  await writeLoopState(dataDir, {
    ...defaultState(),
    settings: { ...defaultSettings(), enabled: true, mode: 'dry_run' },
    goals: [
      {
        key: 'expired-goal',
        objective: '期限切れnoticeを確認する',
        scope: ['github:example/repo'],
        constraints: [],
        status: 'active',
        createdAt: '2025-01-01T00:00:00.000Z',
        updatedAt: '2025-01-01T00:00:00.000Z',
        reviewAt: '2025-01-02T00:00:00.000Z',
        lastPatrolAt: null,
      },
    ],
  })
  const notices: Array<{ text: string; eventId: string; sourceItemIds?: readonly string[] }> = []
  const injections: Array<{ content: string; requestId: string }> = []
  const replies: Array<{ text: string; eventId: string; sourceItemIds?: readonly string[] }> = []
  const delivered: Record<
    string,
    Array<{ id: string; body: string; sourceItemIds?: readonly string[] }>
  > = {
    discord: [],
    paseo: [],
    third: [],
  }
  let releaseNoticeDelivery: () => void = () => {}
  const noticeDeliveryGate = new Promise<void>((resolve) => {
    releaseNoticeDelivery = resolve
  })
  let noticeDeliveryCompleted = false
  let injectedBeforeNoticeDelivery = false
  const dispatcher = createNotificationDispatcher({
    sinks: Object.keys(delivered).map((id) => {
      return {
        id,
        delivery: id === 'paseo' ? ('durable-queue' as const) : ('immediate' as const),
        deliver: async (event) => {
          delivered[id]?.push({
            id: event.id,
            body: event.body,
            ...(event.sourceItemIds === undefined ? {} : { sourceItemIds: event.sourceItemIds }),
          })
          if (id === 'discord') throw new Error('discord unavailable')
        },
      }
    }),
  })
  const { deps } = hostDependencies({
    dataDir,
    session: fakeSession(),
    publishNotice: async (text, eventId, sourceItemIds) => {
      notices.push({ text, eventId, ...(sourceItemIds === undefined ? {} : { sourceItemIds }) })
      await noticeDeliveryGate
      try {
        await dispatcher.deliver(
          {
            id: eventId,
            kind: 'loop',
            createdAtMs: 1_700_000_000_000,
            title: null,
            body: text,
            ...(sourceItemIds === undefined ? {} : { sourceItemIds }),
          },
          { track: false },
        )
      } catch (error) {
        // port の契約: 永続受付できた通知は、sink 別の未配送が残っても成功として返す
        if (!isNotificationDeliveryIncomplete(error)) throw error
      } finally {
        noticeDeliveryCompleted = true
      }
    },
    inject: async (input, reply) => {
      injectedBeforeNoticeDelivery ||= !noticeDeliveryCompleted
      injections.push({ content: input.content, requestId: input.requestId })
      await reply('main-session answer', 'main-answer-event', ['42:2'])
      return {
        answer: 'main-session answer',
        noticeSourceItemId: '42:1',
        answerSourceItemId: '42:2',
      }
    },
    pushToViewer: async (text, eventId, sourceItemIds) => {
      replies.push({ text, eventId, ...(sourceItemIds === undefined ? {} : { sourceItemIds }) })
    },
  })
  const host = createLoopHost(deps)

  try {
    await host.start()
    for (let attempt = 0; attempt < 100 && notices.length === 0; attempt += 1) {
      await new Promise((resolve) => {
        return setTimeout(resolve, 10)
      })
    }
    assert.equal(notices.length, 1)
    releaseNoticeDelivery()
    for (let attempt = 0; attempt < 100 && injections.length === 0; attempt += 1) {
      await new Promise((resolve) => {
        return setTimeout(resolve, 10)
      })
    }
  } finally {
    releaseNoticeDelivery()
    host.stop()
    await host.settle(1_000)
    await fs.rm(dataDir, { recursive: true, force: true })
  }

  assert.equal(notices.length, 1)
  assert.equal(
    injectedBeforeNoticeDelivery,
    true,
    'main session FIFO must be enqueued before sink delivery',
  )
  assert.deepEqual(injections, [{ content: notices[0]?.text, requestId: notices[0]?.eventId }])
  assert.deepEqual(replies, [
    { text: 'main-session answer', eventId: 'main-answer-event', sourceItemIds: ['42:2'] },
  ])
  assert.deepEqual(notices[0]?.sourceItemIds, ['42:1'])
  const expected = [
    {
      id: notices[0]?.eventId ?? '',
      body: notices[0]?.text ?? '',
      sourceItemIds: ['42:1'],
    },
  ]
  assert.deepEqual(delivered.discord, expected)
  assert.deepEqual(delivered.paseo, expected)
  assert.deepEqual(delivered.third, expected)
})

test('loop host: viewer 通知を永続受付できなかった notice は失敗として loop へ返し、answer を出さない', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-loop-host-notice-failed-'))
  await writeLoopState(dataDir, {
    ...defaultState(),
    settings: { ...defaultSettings(), enabled: true, mode: 'dry_run' },
    goals: [
      {
        key: 'expired-goal',
        objective: '期限切れnoticeの失敗を返す',
        scope: ['github:example/repo'],
        constraints: [],
        status: 'active',
        createdAt: '2025-01-01T00:00:00.000Z',
        updatedAt: '2025-01-01T00:00:00.000Z',
        reviewAt: '2025-01-02T00:00:00.000Z',
        lastPatrolAt: null,
      },
    ],
  })
  const injections: Array<{ requestId: string }> = []
  const publishAttempts: string[] = []
  const pushed: string[] = []
  const { logs, deps } = hostDependencies({
    dataDir,
    session: fakeSession(),
    // 履歴にも journal にも受け付けられない（NotificationPersistenceError）
    publishNotice: async (_text, eventId) => {
      publishAttempts.push(eventId)
      throw createNotificationPersistenceError()
    },
    inject: async (input, reply) => {
      injections.push({ requestId: input.requestId })
      await reply('main-session answer', 'main-answer-event', ['42:2'])
      return {
        answer: 'main-session answer',
        noticeSourceItemId: '42:1',
        answerSourceItemId: '42:2',
      }
    },
    pushToViewer: async (_text, eventId) => {
      pushed.push(eventId)
    },
  })
  const host = createLoopHost(deps)

  try {
    await host.start()
    for (
      let attempt = 0;
      attempt < 200 &&
      !logs.some((entry) => {
        return entry.type === 'loop_notice_failed'
      });
      attempt += 1
    ) {
      await new Promise((resolve) => {
        return setTimeout(resolve, 10)
      })
    }
  } finally {
    host.stop()
    await host.settle(1_000)
    await fs.rm(dataDir, { recursive: true, force: true })
  }

  // 受付できなかった通知は握りつぶさず、loop へ失敗として返す（digest などを送信済みにさせない）。
  // 同じ requestId の再試行は main 会話の記録済みの回答を返すので、answer の配送は受付後に行う
  assert.ok(publishAttempts.length >= 1)
  assert.deepEqual(
    injections.map(({ requestId }) => {
      return requestId
    }),
    publishAttempts,
  )
  assert.deepEqual(pushed, [])
  assert.ok(
    logs.some((entry) => {
      return entry.type === 'loop_notice_publish_failed'
    }),
  )
  assert.ok(
    logs.some((entry) => {
      return entry.type === 'loop_notice_failed'
    }),
  )
  assert.equal(isNotificationDeliveryIncomplete(createNotificationPersistenceError()), false)
})

test('loop host: 判断待ちへの回答は作業 session で実行し、main 会話へ注入しない', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-loop-host-answer-'))
  const nowMs = Date.parse('2026-11-19T09:00:00.000Z')
  await writeLoopState(dataDir, {
    ...defaultState(),
    proposalAnswers: [proposalAnswerFixture(nowMs)],
  })
  const workers: Array<{ requestId: string; content: string }> = []
  const steers: Array<{ requestId: string; content: string }> = []
  let injected = 0
  const { deps, logs } = hostDependencies({
    dataDir,
    session: fakeSession({
      runWorker: async (input) => {
        workers.push(input)
        input.onStall?.({
          kind: 'long_tool',
          operation: 'bash',
          detail: 'npm run test',
          elapsedMs: 1_800_000,
        })

        return 'failed'
      },
      steerWorker: async (input) => {
        steers.push(input)

        return true
      },
    }),
    inject: async () => {
      injected += 1

      return { answer: '' }
    },
  })
  const host = createLoopHost(deps)

  try {
    await host.start()
    await vi.waitFor(async () => {
      const state = await readLoopState(dataDir)

      assert.equal(state.proposalAnswers?.[0]?.delivery.status, 'delivered')
      // 配送できたことと、作業が成功したことは別に残る
      assert.equal(state.proposalAnswers?.[0]?.delivery.workOutcome, 'failed')
    })
    await vi.waitFor(() => {
      assert.equal(
        logs.some((entry) => {
          return entry.type === 'loop_worker_steer_result'
        }),
        true,
      )
    })
  } finally {
    host.stop()
    await host.settle(1_000)
    await fs.rm(dataDir, { recursive: true, force: true })
  }

  assert.equal(injected, 0)
  assert.equal(workers.length, 1)
  assert.equal(steers.length, 1)
  assert.equal(steers[0]?.requestId, workers[0]?.requestId)
  assert.match(steers[0]?.content ?? '', /完了したか分からない操作をそのまま再実行しない/u)
  assert.match(steers[0]?.content ?? '', /元の承認範囲を広げず/u)
  assert.match(workers[0]?.requestId ?? '', /^loop-answer:/u)
  assert.match(workers[0]?.content ?? '', /この作業 session で最後まで/u)
})
