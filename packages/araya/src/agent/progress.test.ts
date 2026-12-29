import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'

import type { WatchEnd } from '@earendil-works/chord/watch'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import {
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type ConversationId,
  type ConversationView,
  type ConversationWatch,
  type EntryId,
  type EntryRecord,
  type JsonObject,
  type TaskGraph,
  type TaskGraphNode,
  type TaskGraphWatch,
  type TaskId,
} from '@earendil-works/pi-durable'
import { MemoryStorage } from '@earendil-works/pi-durable/storage/memory'

import { createRedactor } from '../infrastructure/redaction.ts'
import { createArayaProgressMonitor, PROGRESS_OPERATION_LABELS } from './progress.ts'
import { detectWorkerStall } from './stall.ts'

function liveView(live: JsonObject) {
  return {
    conversation: { id: ROOT_CONVERSATION_ID },
    entries: [],
    docs: { [LiveDoc.definition.kind]: live },
  } satisfies ConversationView
}

const testIdStorage = new MemoryStorage()
const CHILD_CONVERSATION_ID = await testIdStorage.mintId<ConversationId>()
const REPORT_TASK_ID = await testIdStorage.mintId<TaskId>()
const NEXT_REPORT_TASK_ID = await testIdStorage.mintId<TaskId>()
const stopped = { kind: 'stopped' } satisfies WatchEnd

function makeConversationWatch(value: ConversationView) {
  let listener: Parameters<ConversationWatch['start']>[0] | undefined

  return {
    watch: {
      value,
      start: (next) => {
        listener = next
      },
      stop: async () => {
        return stopped
      },
      closed: Promise.resolve(stopped),
    } satisfies ConversationWatch,
    update: async (next: ConversationView) => {
      if (listener === undefined) {
        throw new Error('Conversation watcher is not ready')
      }

      await listener({ kind: 'value', value: next, ops: [], retired: false }, BACKGROUND_CONTEXT)
    },
  }
}

function reportTaskGraph(taskId: TaskId, phase: string) {
  return {
    tasks: {
      [taskId.toString()]: {
        id: taskId,
        kind: 'araya-task-report',
        conversationId: ROOT_CONVERSATION_ID,
        background: true,
        abortRequested: false,
        state: { status: 'running', phase },
        conversations: [CHILD_CONVERSATION_ID],
      } satisfies TaskGraphNode,
    },
  } satisfies TaskGraph
}

const TEST_ENTRY_ID = await testIdStorage.mintId<EntryId>()

function assistantCallEntry(call: {
  id: string
  name: string
  arguments: Record<string, string | number | boolean | null>
}) {
  return {
    id: TEST_ENTRY_ID,
    conversationId: ROOT_CONVERSATION_ID,
    kind: 'pi.assistant',
    model: [
      {
        role: 'assistant',
        content: [{ type: 'toolCall', id: call.id, name: call.name, arguments: call.arguments }],
        api: 'openai-codex',
        provider: 'openai-codex',
        model: 'test-model',
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'toolUse',
        timestamp: 1,
      },
    ],
  } satisfies EntryRecord
}

function callView(
  live: JsonObject,
  call: { id: string; name: string; arguments: Record<string, string | number | boolean | null> },
) {
  return {
    conversation: { id: ROOT_CONVERSATION_ID },
    entries: [assistantCallEntry(call)],
    docs: { [LiveDoc.definition.kind]: live },
  } satisfies ConversationView
}

function toolResultEntry(
  call: { id: string; name: string },
  result: { text?: string; isError?: boolean },
) {
  return {
    id: TEST_ENTRY_ID,
    conversationId: ROOT_CONVERSATION_ID,
    kind: 'pi.toolResult',
    model: [
      {
        role: 'toolResult',
        toolCallId: call.id,
        toolName: call.name,
        content: result.text === undefined ? [] : [{ type: 'text', text: result.text }],
        isError: result.isError ?? false,
        timestamp: 1,
      },
    ],
  } satisfies EntryRecord
}

/** call を issue した assistant entry と tool 結果を同じ view window に並べた view（assistant entry は省略できる） */
function completedCallView(
  live: JsonObject,
  call: { id: string; name: string; arguments?: Record<string, string | number | boolean | null> },
  result: { text?: string; isError?: boolean },
) {
  return {
    conversation: { id: ROOT_CONVERSATION_ID },
    entries: [
      ...(call.arguments === undefined
        ? []
        : [assistantCallEntry({ id: call.id, name: call.name, arguments: call.arguments })]),
      toolResultEntry(call, result),
    ],
    docs: { [LiveDoc.definition.kind]: live },
  } satisfies ConversationView
}

function nextGenerationLiveDoc() {
  return { run: { inputs: ['main-run'] }, generation: { attempt: 2 } } satisfies JsonObject
}

/** fenced code block の本文だけを取り出す（label 行と fence 行を除く） */
function noticeBody(text: string) {
  return text.split('\n').slice(2, -1).join('\n')
}

async function closeAfter(monitor: { close: () => Promise<unknown> }, body: () => Promise<void>) {
  try {
    await body()
  } finally {
    await monitor.close()
  }
}

function makeProgressFixture(
  input: {
    graph?: TaskGraph
    rootView?: ConversationView
    childView?: ConversationView
    deliverProgress?: (text: string) => Promise<void>
    redactor?: ReturnType<typeof createRedactor>
    noticeMinIntervalMs?: number
    nowMs?: () => number
  } = {},
) {
  let graphListener: Parameters<TaskGraphWatch['start']>[0] | undefined
  let childWatchCount = 0
  const delivered: string[] = []
  const graphWatch: TaskGraphWatch = {
    value: input.graph ?? { tasks: {} },
    start: (listener) => {
      graphListener = listener
    },
    stop: async () => {
      return stopped
    },
    closed: Promise.resolve(stopped),
  }
  const rootWatch = makeConversationWatch(input.rootView ?? liveView({}))
  const logs: Record<string, unknown>[] = []

  function childView(index: number) {
    return liveView({
      run: { inputs: [`child-run-${index}`] },
      tools: [{ status: 'running', name: 'bash', callId: `child-bash-${index}` }],
    })
  }

  return {
    monitorPromise: createArayaProgressMonitor({
      harness: {
        conversation: async (id) => {
          childWatchCount += 1

          return {
            id,
            watch: async () => {
              return makeConversationWatch(input.childView ?? childView(childWatchCount)).watch
            },
          }
        },
        getTask: async <Result>(id: TaskId<Result>) => {
          return {
            id,
            conversationId: ROOT_CONVERSATION_ID,
            kind: 'araya-task-report',
            version: 1,
            input: { childConversationId: CHILD_CONVERSATION_ID },
            background: true,
            abortRequested: false,
            state: { status: 'running' as const, checkpoint: { phase: 'deliver' } },
          }
        },
        watchDoc: async () => {
          return undefined
        },
        watchTaskGraph: async () => {
          return graphWatch
        },
      },
      root: {
        id: ROOT_CONVERSATION_ID,
        watch: async () => {
          return rootWatch.watch
        },
      },
      context: BACKGROUND_CONTEXT,
      redactor: input.redactor,
      log: (entry) => {
        logs.push(entry)
      },
      deliverProgress: async (text) => {
        delivered.push(text)
        await input.deliverProgress?.(text)
      },
      // 既存 test は call 単位の通知を見るので、window throttle は既定で無効にする
      noticeMinIntervalMs: input.noticeMinIntervalMs ?? 0,
      nowMs: input.nowMs,
    }),
    delivered,
    logs,
    childWatchCount: () => {
      return childWatchCount
    },
    updateGraph: async (graph: TaskGraph) => {
      if (graphListener === undefined) {
        throw new Error('Task graph watcher is not ready')
      }

      await graphListener(
        { kind: 'value', value: graph, ops: [], retired: false },
        BACKGROUND_CONTEXT,
      )
    },
    updateRoot: async (view: ConversationView) => {
      await rootWatch.update(view)
    },
  }
}

test('progress monitor: watch 開始時点ですでに進行中なら経過時間を推定し、同じ状態を再通知しない', async () => {
  const stopped = { kind: 'stopped' } satisfies WatchEnd
  let rootListener: Parameters<ConversationWatch['start']>[0] | undefined
  const rootWatch: ConversationWatch = {
    value: liveView({
      run: { inputs: ['initial-input'] },
      tools: [{ status: 'running', name: 'bash', callId: 'restored-tool' }],
    }),
    start: (listener) => {
      rootListener = listener
    },
    stop: async () => {
      return stopped
    },
    closed: Promise.resolve(stopped),
  }
  const graphWatch: TaskGraphWatch = {
    value: { tasks: {} },
    start: () => {},
    stop: async () => {
      return stopped
    },
    closed: Promise.resolve(stopped),
  }
  const delivered: string[] = []
  const monitor = await createArayaProgressMonitor({
    harness: {
      conversation: async () => {
        return undefined
      },
      getTask: async () => {
        return undefined
      },
      watchDoc: async () => {
        return undefined
      },
      watchTaskGraph: async () => {
        return graphWatch
      },
    },
    root: {
      id: ROOT_CONVERSATION_ID,
      watch: async () => {
        return rootWatch
      },
    },
    context: BACKGROUND_CONTEXT,
    nowMs: () => {
      return 123_456
    },
    deliverProgress: async (text) => {
      delivered.push(text)
    },
  })

  try {
    assert.equal(monitor.snapshot().main?.operation, 'bash')
    assert.equal(monitor.snapshot().main?.phaseStartedAtMs, 123_456)
    assert.equal(monitor.snapshot().main?.phaseStartedAtIsEstimated, true)
    assert.deepEqual(delivered, [])
    assert.ok(rootListener)
    await rootListener(
      {
        kind: 'value',
        value: rootWatch.value,
        ops: [],
        retired: false,
      },
      BACKGROUND_CONTEXT,
    )
    await new Promise((resolve) => {
      setTimeout(resolve, 0)
    })
    assert.deepEqual(delivered, [])
  } finally {
    await monitor.close()
  }
})

test('progress monitor: 同じ child conversation への再依頼でも、新しい工程を通知する', async () => {
  const fixture = makeProgressFixture()
  const monitor = await fixture.monitorPromise

  try {
    monitor.registerChild('worker', CHILD_CONVERSATION_ID, 1_000)
    await fixture.updateGraph(reportTaskGraph(REPORT_TASK_ID, 'deliver'))
    await new Promise((resolve) => {
      setTimeout(resolve, 0)
    })
    assert.equal(fixture.delivered.length, 1)

    await fixture.updateGraph({ tasks: {} })
    monitor.registerChild('worker', CHILD_CONVERSATION_ID, 2_000)
    await fixture.updateGraph(reportTaskGraph(NEXT_REPORT_TASK_ID, 'deliver'))
    await new Promise((resolve) => {
      setTimeout(resolve, 0)
    })

    assert.equal(fixture.delivered.length, 2)
  } finally {
    await monitor.close()
  }
})

test('progress monitor: reporter が report phase に進んだ child を実行中 status から除外する', async () => {
  const fixture = makeProgressFixture({ graph: reportTaskGraph(REPORT_TASK_ID, 'report') })
  const monitor = await fixture.monitorPromise

  try {
    monitor.registerChild('worker', CHILD_CONVERSATION_ID, 1_000)
    await fixture.updateGraph(reportTaskGraph(REPORT_TASK_ID, 'report'))

    assert.deepEqual(monitor.snapshot().children, [])
    assert.equal(fixture.childWatchCount(), 0)
  } finally {
    await monitor.close()
  }
})

test('progress monitor: 処理観測前の child は汎用の準備中として表示する', async () => {
  const fixture = makeProgressFixture({
    graph: reportTaskGraph(REPORT_TASK_ID, 'deliver'),
    childView: liveView({}),
  })
  const monitor = await fixture.monitorPromise

  try {
    monitor.registerChild('worker', CHILD_CONVERSATION_ID, 1_000)
    await fixture.updateGraph(reportTaskGraph(REPORT_TASK_ID, 'deliver'))

    const child = monitor.snapshot().children[0]
    assert.ok(child)
    assert.equal(child.operation, 'preparing')
    assert.equal(PROGRESS_OPERATION_LABELS[child.operation], '次の処理を準備中')
  } finally {
    await monitor.close()
  }
})

test('progress monitor: 繰り返した provider retry を停滞判定へ渡す', async () => {
  const fixture = makeProgressFixture({
    graph: reportTaskGraph(REPORT_TASK_ID, 'deliver'),
    childView: liveView({
      run: { inputs: ['child-run'] },
      generation: { attempt: 3 },
    }),
    nowMs: () => {
      return 123_456
    },
  })
  const monitor = await fixture.monitorPromise

  try {
    monitor.registerChild('worker', CHILD_CONVERSATION_ID, 1_000)
    await fixture.updateGraph(reportTaskGraph(REPORT_TASK_ID, 'deliver'))

    const child = monitor.snapshot().children[0]
    assert.ok(child)
    assert.equal(child.operation, 'generation')
    assert.equal(child.attempt, 3)
    assert.equal(detectWorkerStall(child, 123_456)?.kind, 'provider_retry')
  } finally {
    await monitor.close()
  }
})

test('progress monitor: 汎用待機と明示的なtool待機を別ラベルにする', async () => {
  const preparingMonitor = await makeProgressFixture({
    rootView: liveView({ run: { inputs: ['main-run'] } }),
  }).monitorPromise

  try {
    const main = preparingMonitor.snapshot().main
    assert.ok(main)
    assert.equal(main.operation, 'preparing')
    assert.equal(PROGRESS_OPERATION_LABELS[main.operation], '次の処理を準備中')
  } finally {
    await preparingMonitor.close()
  }

  const waitingMonitor = await makeProgressFixture({
    rootView: liveView({
      run: { inputs: ['main-run'] },
      tools: [{ status: 'pending', name: 'bash', callId: 'pending-bash' }],
    }),
  }).monitorPromise

  try {
    const main = waitingMonitor.snapshot().main
    assert.ok(main)
    assert.equal(main.operation, 'waiting')
    assert.equal(PROGRESS_OPERATION_LABELS[main.operation], 'ツールの実行待ち')
  } finally {
    await waitingMonitor.close()
  }
})

test('progress monitor: 同じ conversation の工程通知を作業順に直列配送する', async () => {
  let deliveryCalls = 0
  const firstDelivery = Promise.withResolvers<void>()
  const fixture = makeProgressFixture({
    rootView: liveView({
      run: { inputs: ['main-run'] },
      tools: [{ status: 'running', name: 'read', callId: 'first-read' }],
    }),
    deliverProgress: async () => {
      deliveryCalls += 1

      if (deliveryCalls === 1) {
        await firstDelivery.promise
      }
    },
  })
  await fixture.monitorPromise

  try {
    await fixture.updateRoot(
      liveView({
        run: { inputs: ['main-run'] },
        tools: [{ status: 'running', name: 'bash', callId: 'second-bash' }],
      }),
    )
    await new Promise((resolve) => {
      setTimeout(resolve, 0)
    })
    assert.equal(deliveryCalls, 1)

    await fixture.updateRoot(
      liveView({
        run: { inputs: ['main-run'] },
        tools: [{ status: 'running', name: 'edit', callId: 'third-edit' }],
      }),
    )
    await new Promise((resolve) => {
      setTimeout(resolve, 0)
    })
    assert.equal(deliveryCalls, 1)

    firstDelivery.resolve()
    await new Promise((resolve) => {
      setTimeout(resolve, 0)
    })
    assert.equal(deliveryCalls, 2)
    assert.deepEqual(
      fixture.delivered.map((text) => {
        return text.match(/(?:コマンドを実行中|ファイルを編集中)/u)?.[0]
      }),
      ['コマンドを実行中', 'ファイルを編集中'],
    )
  } finally {
    firstDelivery.resolve()
    await fixture.monitorPromise.then((monitor) => {
      return monitor.close()
    })
  }
})

test('progress monitor: running tool の command は fenced code block、path は inline code で進捗に載せる', async () => {
  const fixture = makeProgressFixture({ rootView: liveView({ run: { inputs: ['main-run'] } }) })
  const monitor = await fixture.monitorPromise

  try {
    await fixture.updateRoot(
      callView(
        {
          run: { inputs: ['main-run'] },
          tools: [{ status: 'running', name: 'bash', callId: 'bash-1' }],
        },
        { id: 'bash-1', name: 'bash', arguments: { command: 'git status --short' } },
      ),
    )
    await new Promise((resolve) => {
      setTimeout(resolve, 0)
    })
    assert.equal(monitor.snapshot().main?.detail, 'git status --short')
    assert.deepEqual(fixture.delivered, ['コマンドを実行中\n```bash\ngit status --short\n```'])

    await fixture.updateRoot(
      callView(
        {
          run: { inputs: ['main-run'] },
          tools: [{ status: 'running', name: 'read', callId: 'read-1' }],
        },
        { id: 'read-1', name: 'read', arguments: { path: 'packages/araya/src/agent/progress.ts' } },
      ),
    )
    await new Promise((resolve) => {
      setTimeout(resolve, 0)
    })
    assert.equal(monitor.snapshot().main?.detail, 'packages/araya/src/agent/progress.ts')
    assert.equal(
      fixture.delivered[1],
      'ファイルを読み取り中: `packages/araya/src/agent/progress.ts`',
    )

    // task は child 名・依頼文を出さない
    await fixture.updateRoot(
      callView(
        {
          run: { inputs: ['main-run'] },
          tools: [{ status: 'running', name: 'task', callId: 'task-1' }],
        },
        {
          id: 'task-1',
          name: 'task',
          arguments: { action: 'spawn', name: 'worker', request: 'secret request' },
        },
      ),
    )
    await new Promise((resolve) => {
      setTimeout(resolve, 0)
    })
    assert.equal(monitor.snapshot().main?.detail, null)
    assert.equal(fixture.delivered[2], 'background task を操作中')
  } finally {
    await monitor.close()
  }
})

test('progress monitor: 実行中 notice の command は全文で credential の形だけ伏せ、1 行要約は連結より後を伏せる', async () => {
  const fixture = makeProgressFixture({ rootView: liveView({ run: { inputs: ['main-run'] } }) })
  const monitor = await fixture.monitorPromise

  try {
    const commands = [
      'git commit -m ok && git push origin main',
      'op read op://dev/araya/token',
      'echo Z4K9mV2pQ7sT1nB8xL0cR5yD6wA3fH4j',
      'cat notes.md | grep -n secret',
      'echo $(op read op://dev/araya/token)',
      'ls $HOME/tmp',
    ]
    const details: (string | null | undefined)[] = []

    for (const [index, command] of commands.entries()) {
      await fixture.updateRoot(
        callView(
          {
            run: { inputs: ['main-run'] },
            tools: [{ status: 'running', name: 'bash', callId: `bash-${index.toString()}` }],
          },
          { id: `bash-${index.toString()}`, name: 'bash', arguments: { command } },
        ),
      )
      await new Promise((resolve) => {
        setTimeout(resolve, 0)
      })
      details.push(monitor.snapshot().main?.detail)
    }

    // notice は command 全文を出す（pipe・連結より後も command の一部なので伏せない）
    assert.deepEqual(fixture.delivered, [
      'コマンドを実行中\n```bash\ngit commit -m ok && git push origin main\n```',
      'コマンドを実行中\n```bash\nop read [secret]\n```',
      'コマンドを実行中\n```bash\necho [secret]\n```',
      'コマンドを実行中\n```bash\ncat notes.md | grep -n secret\n```',
      'コマンドを実行中\n```bash\necho $(op read [secret]\n```',
      'コマンドを実行中\n```bash\nls $HOME/tmp\n```',
    ])
    // /araya status の 1 行要約は従来どおり（連結・pipe より後を出さない）
    assert.deepEqual(details, [
      'git commit -m ok',
      'op read [secret]',
      'echo [secret]',
      'cat notes.md',
      'echo',
      'ls $HOME/tmp',
    ])
  } finally {
    await monitor.close()
  }
})

test('progress monitor: command 要約は 120 字を超えたら … で切る', async () => {
  const fixture = makeProgressFixture({ rootView: liveView({ run: { inputs: ['main-run'] } }) })
  const monitor = await fixture.monitorPromise

  try {
    await fixture.updateRoot(
      callView(
        {
          run: { inputs: ['main-run'] },
          tools: [{ status: 'running', name: 'bash', callId: 'bash-long' }],
        },
        {
          id: 'bash-long',
          name: 'bash',
          arguments: {
            command: `echo ${Array.from({ length: 40 }, (_, index) => {
              return `arg${index.toString()}`
            }).join(' ')}`,
          },
        },
      ),
    )
    await new Promise((resolve) => {
      setTimeout(resolve, 0)
    })

    const detail = monitor.snapshot().main?.detail
    assert.ok(typeof detail === 'string')
    assert.ok(detail.length <= 120)
    assert.ok(detail.endsWith('…'))
  } finally {
    await monitor.close()
  }
})

test('progress monitor: 同一 run の通知は 8 通で打ち切り、log には数値だけ残す', async () => {
  const fixture = makeProgressFixture({ rootView: liveView({ run: { inputs: ['main-run'] } }) })
  await closeAfter(await fixture.monitorPromise, async () => {
    for (let index = 0; index < 30; index += 1) {
      await fixture.updateRoot(
        callView(
          {
            run: { inputs: ['main-run'] },
            tools: [{ status: 'running', name: 'bash', callId: `bash-${index.toString()}` }],
          },
          {
            id: `bash-${index.toString()}`,
            name: 'bash',
            arguments: { command: `echo ${index.toString()}` },
          },
        ),
      )
      await new Promise((resolve) => {
        setTimeout(resolve, 0)
      })
    }

    assert.equal(fixture.delivered.length, 8)
    assert.equal(fixture.delivered[0], 'コマンドを実行中\n```bash\necho 0\n```')

    const capped = fixture.logs.filter((entry) => {
      return entry['type'] === 'discord_progress_notice_capped'
    })
    assert.equal(capped.length, 1)
    assert.equal(capped[0]?.['cap'], 8)
    assert.deepEqual(Object.keys(capped[0] ?? {}).sort(), [
      'cap',
      'kind',
      'minIntervalMs',
      'operation',
      'skipped',
      'type',
    ])
  })
})

test('progress monitor: 自動進捗は 10 秒 window 内の複数の tool call を 1 通にまとめる', async () => {
  let nowMs = 1_000_000
  const fixture = makeProgressFixture({
    rootView: liveView({ run: { inputs: ['main-run'] } }),
    noticeMinIntervalMs: 10_000,
    nowMs: () => {
      return nowMs
    },
  })
  const monitor = await fixture.monitorPromise

  function bashView(callId: string, command: string) {
    return callView(
      {
        run: { inputs: ['main-run'] },
        tools: [{ status: 'running', name: 'bash', callId }],
      },
      { id: callId, name: 'bash', arguments: { command } },
    )
  }

  try {
    // window を開ける initial signal（t0）
    await fixture.updateRoot(bashView('bash-0', 'echo first'))
    nowMs += 3_000
    await fixture.updateRoot(bashView('bash-1', 'echo second'))
    nowMs += 3_000
    await fixture.updateRoot(bashView('bash-2', 'echo third'))
    nowMs += 5_000
    await fixture.updateRoot(bashView('bash-3', 'echo fourth'))
    nowMs += 1_000
    // window 経過後の update: 現在の activity（bash-3）だけを出す
    await fixture.updateRoot(bashView('bash-3', 'echo fourth'))
    await new Promise((resolve) => {
      setTimeout(resolve, 0)
    })

    assert.deepEqual(fixture.delivered, [
      'コマンドを実行中\n```bash\necho first\n```',
      'コマンドを実行中\n```bash\necho fourth\n```',
    ])

    const status = monitor.snapshot()
    assert.equal(status.main?.operation, 'bash')
    assert.equal(status.main?.detail, 'echo fourth')
  } finally {
    await monitor.close()
  }
})

test('progress monitor: bash 実行中 notice は command 全文を fenced code block に出し、複数行とインデントを保つ', async () => {
  const fixture = makeProgressFixture({ rootView: liveView({ run: { inputs: ['main-run'] } }) })
  const monitor = await fixture.monitorPromise

  try {
    await fixture.updateRoot(
      callView(
        {
          run: { inputs: ['main-run'] },
          tools: [{ status: 'running', name: 'bash', callId: 'bash-multiline' }],
        },
        {
          id: 'bash-multiline',
          name: 'bash',
          arguments: {
            command: 'git commit -m "first line\n  second line" && git push origin main',
          },
        },
      ),
    )
    await new Promise((resolve) => {
      setTimeout(resolve, 0)
    })

    assert.deepEqual(fixture.delivered, [
      'コマンドを実行中\n```bash\ngit commit -m "first line\n  second line" && git push origin main\n```',
    ])
    // /araya status 用の 1 行要約は従来どおり。改行を畳み、連結より後を出さない
    assert.equal(monitor.snapshot().main?.detail, 'git commit -m "first line second line"')

    // 本文に ``` が混ざると fence が壊れないよう、長い fence を使う
    await fixture.updateRoot(
      callView(
        {
          run: { inputs: ['main-run'] },
          tools: [{ status: 'running', name: 'bash', callId: 'bash-backtick' }],
        },
        { id: 'bash-backtick', name: 'bash', arguments: { command: 'printf ```bash```' } },
      ),
    )
    await new Promise((resolve) => {
      setTimeout(resolve, 0)
    })
    assert.equal(fixture.delivered[1], 'コマンドを実行中\n````bash\nprintf ```bash```\n````')
  } finally {
    await monitor.close()
  }
})

test('progress monitor: bash 実行中 notice の command は 600 字を超えたら … で切る', async () => {
  const fixture = makeProgressFixture({ rootView: liveView({ run: { inputs: ['main-run'] } }) })
  const monitor = await fixture.monitorPromise

  try {
    const command = `echo ${Array.from({ length: 150 }, (_, index) => {
      return `arg${index.toString().padStart(3, '0')}`
    }).join(' ')}`
    assert.ok(command.length > 600)
    await fixture.updateRoot(
      callView(
        {
          run: { inputs: ['main-run'] },
          tools: [{ status: 'running', name: 'bash', callId: 'bash-long' }],
        },
        { id: 'bash-long', name: 'bash', arguments: { command } },
      ),
    )
    await new Promise((resolve) => {
      setTimeout(resolve, 0)
    })

    const body = noticeBody(fixture.delivered[0] ?? '')
    assert.equal(body.length, 600)
    assert.ok(body.endsWith('…'))
    assert.ok(body.startsWith('echo arg000 arg001'))

    const detail = monitor.snapshot().main?.detail
    assert.ok(typeof detail === 'string')
    assert.ok(detail.length <= 120)
    assert.ok(detail.endsWith('…'))
  } finally {
    await monitor.close()
  }
})

test('progress monitor: secret mask は command 内の改行をまたいだ後も効き、インデントを残す', async () => {
  const fixture = makeProgressFixture({ rootView: liveView({ run: { inputs: ['main-run'] } }) })
  const monitor = await fixture.monitorPromise

  try {
    await fixture.updateRoot(
      callView(
        {
          run: { inputs: ['main-run'] },
          tools: [{ status: 'running', name: 'bash', callId: 'bash-secret-lines' }],
        },
        {
          id: 'bash-secret-lines',
          name: 'bash',
          arguments: { command: 'op read \\\n  op://dev/araya/token' },
        },
      ),
    )
    await new Promise((resolve) => {
      setTimeout(resolve, 0)
    })

    assert.deepEqual(fixture.delivered, ['コマンドを実行中\n```bash\nop read \\\n  [secret]\n```'])
    // 1 行要約側は \n を畳むので \ 区切りまで 1 行になる
    assert.equal(monitor.snapshot().main?.detail, 'op read \\ [secret]')
  } finally {
    await monitor.close()
  }
})

test('progress monitor: bash が完了しても tool 結果の本文はどの notice にも送らない', async () => {
  const fixture = makeProgressFixture({ rootView: liveView({ run: { inputs: ['main-run'] } }) })
  const monitor = await fixture.monitorPromise

  try {
    await fixture.updateRoot(
      callView(
        {
          run: { inputs: ['main-run'] },
          tools: [{ status: 'running', name: 'bash', callId: 'bash-done' }],
        },
        { id: 'bash-done', name: 'bash', arguments: { command: 'ls -1 out' } },
      ),
    )
    await new Promise((resolve) => {
      setTimeout(resolve, 0)
    })

    // 完了 update（assistant entry も tool 結果も window に残る）
    await fixture.updateRoot(
      completedCallView(
        nextGenerationLiveDoc(),
        { id: 'bash-done', name: 'bash', arguments: { command: 'ls -1 out' } },
        { text: 'TOOL-RESULT-BODY-9e2c4d\nsecond line of output' },
      ),
    )
    await new Promise((resolve) => {
      setTimeout(resolve, 0)
    })

    // assistant entry が window から消えた（tool name だけ残る）結果も出さない
    await fixture.updateRoot(
      completedCallView(
        nextGenerationLiveDoc(),
        { id: 'bash-orphan', name: 'bash' },
        { text: 'ORPHAN-TOOL-RESULT-4a71' },
      ),
    )
    await new Promise((resolve) => {
      setTimeout(resolve, 0)
    })

    // 失敗した tool 結果（error を返した call）も出さない
    await fixture.updateRoot(
      completedCallView(
        nextGenerationLiveDoc(),
        { id: 'bash-failed', name: 'bash', arguments: { command: 'cat missing.md' } },
        { text: 'FAILED-TOOL-RESULT-6b18', isError: true },
      ),
    )
    await new Promise((resolve) => {
      setTimeout(resolve, 0)
    })

    // 送出されたのは実行中 notice の command 全文だけ
    assert.deepEqual(fixture.delivered, ['コマンドを実行中\n```bash\nls -1 out\n```'])
    for (const marker of [
      'TOOL-RESULT-BODY-9e2c4d',
      'ORPHAN-TOOL-RESULT-4a71',
      'FAILED-TOOL-RESULT-6b18',
    ]) {
      assert.equal(
        fixture.delivered.filter((text) => {
          return text.includes(marker)
        }).length,
        0,
        `tool 結果の本文 ${marker} が notice に混ざった: ${fixture.delivered.join(' | ')}`,
      )
    }
    assert.doesNotMatch(fixture.delivered.join('\n'), /コマンド完了|コマンドが失敗|```text/u)
    // tool 結果は /araya status の snapshot を変えない
    assert.equal(monitor.snapshot().main?.operation, 'generation')
    assert.equal(monitor.snapshot().main?.detail, null)
  } finally {
    await monitor.close()
  }
})

test('progress monitor: bash 以外の tool（read / write / edit・task・未知 tool）の結果本文も notice に送らない', async () => {
  const fixture = makeProgressFixture({ rootView: liveView({ run: { inputs: ['main-run'] } }) })
  await closeAfter(await fixture.monitorPromise, async () => {
    // task と未知 tool（Object.prototype の key とぶつかる名前も含む）は name・arguments・result 本文を出さない
    for (const [name, path] of [
      ['read', 'notes.md'],
      ['write', 'out.md'],
      ['edit', 'src/a.ts'],
      ['task', 'background task'],
      ['search', 'notes.md'],
      ['constructor', 'x'],
    ] as const) {
      await fixture.updateRoot(
        completedCallView(
          nextGenerationLiveDoc(),
          { id: `${name}-1`, name, arguments: { path } },
          { text: `TOOL-RESULT-BODY-${name}-3f0a` },
        ),
      )
      await new Promise((resolve) => {
        setTimeout(resolve, 0)
      })
    }

    assert.deepEqual(fixture.delivered, [])
  })
})

test('progress monitor: 実行中 notice の command は env 指定・pipe・リダイレクトを含む全文を末尾まで出す', async () => {
  const fixture = makeProgressFixture({ rootView: liveView({ run: { inputs: ['main-run'] } }) })
  const monitor = await fixture.monitorPromise

  try {
    const commands = [
      'export HOME=/home/koh110 ls -l /home/koh110/.araya/agent/ 2>/dev/null',
      'git -C /home/koh110/dev/araya log --oneline -3 | head -20 2>/dev/null',
    ]
    const details: (string | null | undefined)[] = []

    for (const [index, command] of commands.entries()) {
      await fixture.updateRoot(
        callView(
          {
            run: { inputs: ['main-run'] },
            tools: [{ status: 'running', name: 'bash', callId: `bash-${index.toString()}` }],
          },
          { id: `bash-${index.toString()}`, name: 'bash', arguments: { command } },
        ),
      )
      await new Promise((resolve) => {
        setTimeout(resolve, 0)
      })
      details.push(monitor.snapshot().main?.detail)
    }

    assert.deepEqual(fixture.delivered, [
      'コマンドを実行中\n```bash\nexport HOME=/home/koh110 ls -l /home/koh110/.araya/agent/ 2>/dev/null\n```',
      'コマンドを実行中\n```bash\ngit -C /home/koh110/dev/araya log --oneline -3 | head -20 2>/dev/null\n```',
    ])
    // 末尾の `2>/dev/null` まで落ちている
    assert.ok((fixture.delivered[0] ?? '').endsWith('2>/dev/null\n```'), fixture.delivered[0] ?? '')
    assert.ok((fixture.delivered[1] ?? '').endsWith('2>/dev/null\n```'), fixture.delivered[1] ?? '')
    // `/araya status` の 1 行要約は従来どおり（最初の segment だけ）
    assert.deepEqual(details, [
      'export HOME=/home/koh110 ls -l /home/koh110/.araya/agent/ 2',
      'git -C /home/koh110/dev/araya log --oneline -3',
    ])
  } finally {
    await monitor.close()
  }
})

test('progress monitor: tool 結果が混ざっても実行中 notice の per-run cap は 8 通で打ち切る', async () => {
  const fixture = makeProgressFixture({ rootView: liveView({ run: { inputs: ['main-run'] } }) })
  await closeAfter(await fixture.monitorPromise, async () => {
    for (let index = 0; index < 12; index += 1) {
      const call = {
        id: `bash-${index.toString()}`,
        name: 'bash',
        arguments: { command: `echo ${index.toString()}` },
      }
      await fixture.updateRoot(
        callView(
          {
            run: { inputs: ['main-run'] },
            tools: [{ status: 'running', name: 'bash', callId: call.id }],
          },
          call,
        ),
      )
      await fixture.updateRoot(
        completedCallView(nextGenerationLiveDoc(), call, {
          text: `tool-result-body-${index.toString()}-marker`,
        }),
      )
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 0)
    })

    // 実行中 notice 8 通だけ。tool 結果の通知は足されない（tool_output 用の cap も必要ない）
    assert.equal(fixture.delivered.length, 8)
    assert.equal(
      fixture.delivered.filter((text) => {
        return text.startsWith('コマンドを実行中')
      }).length,
      8,
    )
    assert.equal(fixture.delivered[0], 'コマンドを実行中\n```bash\necho 0\n```')
    assert.equal(
      fixture.delivered.filter((text) => {
        return text.includes('-marker')
      }).length,
      0,
    )

    const capped = fixture.logs.filter((entry) => {
      return entry['type'] === 'discord_progress_notice_capped'
    })
    assert.equal(capped.length, 1)
    assert.equal(capped[0]?.['cap'], 8)
    assert.deepEqual(Object.keys(capped[0] ?? {}).sort(), [
      'cap',
      'kind',
      'minIntervalMs',
      'operation',
      'skipped',
      'type',
    ])
  })
})

test('progress monitor: bash 完了の tool 結果が混ざっても 10 秒 window 内の自動進捗は 1 通にまとまる', async () => {
  let nowMs = 1_000_000
  const fixture = makeProgressFixture({
    rootView: liveView({ run: { inputs: ['main-run'] } }),
    noticeMinIntervalMs: 10_000,
    nowMs: () => {
      return nowMs
    },
  })
  const monitor = await fixture.monitorPromise

  function bashView(callId: string, command: string) {
    return callView(
      {
        run: { inputs: ['main-run'] },
        tools: [{ status: 'running', name: 'bash', callId }],
      },
      { id: callId, name: 'bash', arguments: { command } },
    )
  }

  function completedView(callId: string, command: string) {
    return completedCallView(
      nextGenerationLiveDoc(),
      { id: callId, name: 'bash', arguments: { command } },
      { text: `tool-result-${callId}-marker` },
    )
  }

  try {
    // window を開ける initial signal（t0）
    await fixture.updateRoot(bashView('bash-0', 'echo first'))
    nowMs += 2_000
    // 完了 update: tool 結果が出ても notice は増えない
    await fixture.updateRoot(completedView('bash-0', 'echo first'))
    nowMs += 2_000
    await fixture.updateRoot(bashView('bash-1', 'echo second'))
    // window 内なので打ち捨てられる
    await fixture.updateRoot(completedView('bash-1', 'echo second'))
    nowMs += 8_000
    // window 経過後の update: 現在の activity（bash-2）だけを出す
    await fixture.updateRoot(bashView('bash-2', 'echo third'))
    await fixture.updateRoot(completedView('bash-2', 'echo third'))
    await new Promise((resolve) => {
      setTimeout(resolve, 0)
    })

    assert.deepEqual(fixture.delivered, [
      'コマンドを実行中\n```bash\necho first\n```',
      'コマンドを実行中\n```bash\necho third\n```',
    ])
    assert.equal(
      fixture.delivered.filter((text) => {
        return text.includes('-marker')
      }).length,
      0,
    )

    assert.equal(monitor.snapshot().main?.operation, 'generation')
  } finally {
    await monitor.close()
  }
})

// 40 / 64 字の 16 進は git の object id と GitHub classic PAT が同じ形。
// test の token 風 string はすべて合成値（実際の credential ではない）
const FAKE_HEX40 = 'abcdef0123456789abcdef0123456789abcdef01'
const FAKE_HEX64 = '4f3c1e2d5b6a7988def0123456789abcdef0123456789abcdef0123456789abc'

/** 新しい bash call を 1 本流して、送出された notice 本文を返す（call id を重ねて call 交代にする） */
async function runCommand(
  monitorFixture: ReturnType<typeof makeProgressFixture>,
  command: string,
  callIndex: number,
) {
  const callId = `bash-${callIndex.toString()}`

  await monitorFixture.updateRoot(
    callView(
      {
        run: { inputs: ['main-run'] },
        tools: [{ status: 'running', name: 'bash', callId }],
      },
      { id: callId, name: 'bash', arguments: { command } },
    ),
  )
  await new Promise((resolve) => {
    setTimeout(resolve, 0)
  })

  return monitorFixture.delivered[monitorFixture.delivered.length - 1]
}

test('progress monitor: git 実行の bare 40 / 64 字 16 進 object id は notice と 1 行要約にそのまま出す', async () => {
  const fixture = makeProgressFixture({ rootView: liveView({ run: { inputs: ['main-run'] } }) })
  const monitor = await fixture.monitorPromise

  try {
    const commands = [
      'git show 3ef6fb746e396fbba822dcf59e9955544efdaa28 --stat',
      'git -C /home/koh110/dev/araya log 3ef6fb746e396fbba822dcf59e9955544efdaa28 --format=%H -n 1',
      'git rebase --onto 3ef6fb746e396fbba822dcf59e9955544efdaa28 HEAD~3',
      `git rev-parse ${FAKE_HEX64}`,
      'GIT_DIR=/home/koh110/dev/araya/.git git show 3ef6fb746e396fbba822dcf59e9955544efdaa28',
    ]
    const details: (string | null | undefined)[] = []

    for (const [index, command] of commands.entries()) {
      await runCommand(fixture, command, index)
      details.push(monitor.snapshot().main?.detail)
    }

    assert.deepEqual(fixture.delivered, [
      'コマンドを実行中\n```bash\ngit show 3ef6fb746e396fbba822dcf59e9955544efdaa28 --stat\n```',
      'コマンドを実行中\n```bash\ngit -C /home/koh110/dev/araya log 3ef6fb746e396fbba822dcf59e9955544efdaa28 --format=%H -n 1\n```',
      'コマンドを実行中\n```bash\ngit rebase --onto 3ef6fb746e396fbba822dcf59e9955544efdaa28 HEAD~3\n```',
      `コマンドを実行中\n\`\`\`bash\ngit rev-parse ${FAKE_HEX64}\n\`\`\``,
      'コマンドを実行中\n```bash\nGIT_DIR=/home/koh110/dev/araya/.git git show 3ef6fb746e396fbba822dcf59e9955544efdaa28\n```',
    ])
    // truncateDetail 経由（`/araya status` の 1 行要約）でも [secret] にならない
    assert.deepEqual(details, [
      'git show 3ef6fb746e396fbba822dcf59e9955544efdaa28 --stat',
      'git -C /home/koh110/dev/araya log 3ef6fb746e396fbba822dcf59e9955544efdaa28 --format=%H -n 1',
      'git rebase --onto 3ef6fb746e396fbba822dcf59e9955544efdaa28 HEAD~3',
      `git rev-parse ${FAKE_HEX64}`,
      'GIT_DIR=/home/koh110/dev/araya/.git git show 3ef6fb746e396fbba822dcf59e9955544efdaa28',
    ])
    // 送出成功の log 仕様（type / operation / kind / hasDetail）は変えない
    assert.deepEqual(
      fixture.logs.filter((entry) => {
        return entry['type'] === 'progress_delivered'
      }),
      commands.map(() => {
        return {
          type: 'progress_delivered',
          operation: 'bash',
          kind: 'main',
          hasDetail: true,
        }
      }),
    )
    // log に command 本文・object id を残さない
    assert.doesNotMatch(
      JSON.stringify(fixture.logs),
      /3ef6fb746e396fbba822dcf59e9955544efdaa28|abcdef0123456789|4f3c1e2d5b6a7988/u,
    )
  } finally {
    await monitor.close()
  }
})

test('progress monitor: quote・URL に埋めた credential は囲み文字と host を残して伏せる（Issue #95）', async () => {
  const fixture = makeProgressFixture({ rootView: liveView({ run: { inputs: ['main-run'] } }) })
  const monitor = await fixture.monitorPromise

  try {
    const commands = [
      `curl -s https://example.com -H "Authorization: ${FAKE_HEX40}" https://example.com`,
      'git push https://user:pa55w0rd@github.com/koh110/araya main',
      `git log "${FAKE_HEX40}"`,
      `echo "token=${FAKE_HEX40}"`,
      `git commit -m "bump ${FAKE_HEX40} deps"`,
      `git clone https://${FAKE_HEX40}@github.com/koh110/araya`,
      // 通常の URL・quote 付きの短い語は変えない
      'git clone https://github.com/koh110/araya "my repo"',
    ]
    const details: (string | null | undefined)[] = []

    for (const [index, command] of commands.entries()) {
      await runCommand(fixture, command, index)
      details.push(monitor.snapshot().main?.detail)
    }

    assert.deepEqual(details, [
      'curl -s https://example.com -H "Authorization: [secret]" https://example.com',
      'git push https://user:***@github.com/koh110/araya main',
      'git log "[secret]"',
      'echo "token=[secret]"',
      'git commit -m "bump [secret] deps"',
      'git clone https://***@github.com/koh110/araya',
      'git clone https://github.com/koh110/araya "my repo"',
    ])
    // 本文（notice）・log のどちらにも credential の値を残さない
    assert.doesNotMatch(fixture.delivered.join('\n'), /abcdef0123456789|pa55w0rd/u)
    assert.doesNotMatch(JSON.stringify(fixture.logs), /abcdef0123456789|pa55w0rd/u)
  } finally {
    await monitor.close()
  }
})

test('progress monitor: git 実行の command 区間以外の bare 40 / 64 字 16 進は credential のまま伏せる（regression guard）', async () => {
  const fixture = makeProgressFixture({ rootView: liveView({ run: { inputs: ['main-run'] } }) })
  const monitor = await fixture.monitorPromise

  try {
    const commands = [
      `echo ${FAKE_HEX40}`,
      `curl -H Authorization: ${FAKE_HEX40}`,
      `npm publish --token ${FAKE_HEX40}`,
      `echo ${FAKE_HEX64}`,
      'git log ghp_abcdefghijklmnopqrstuvwxyz012345',
      // 40 / 64 以外の長さ（68 字）は従来の opaque mask
      'git show 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123',
    ]
    const details: (string | null | undefined)[] = []

    for (const [index, command] of commands.entries()) {
      await runCommand(fixture, command, index)
      details.push(monitor.snapshot().main?.detail)
    }

    assert.deepEqual(fixture.delivered, [
      `コマンドを実行中\n\`\`\`bash\necho [secret]\n\`\`\``,
      `コマンドを実行中\n\`\`\`bash\ncurl -H Authorization: [secret]\n\`\`\``,
      `コマンドを実行中\n\`\`\`bash\nnpm publish --token [secret]\n\`\`\``,
      `コマンドを実行中\n\`\`\`bash\necho [secret]\n\`\`\``,
      'コマンドを実行中\n```bash\ngit log [secret]\n```',
      'コマンドを実行中\n```bash\ngit show [secret]\n```',
    ])
    assert.deepEqual(details, [
      'echo [secret]',
      'curl -H Authorization: [secret]',
      'npm publish --token [secret]',
      'echo [secret]',
      'git log [secret]',
      'git show [secret]',
    ])
  } finally {
    await monitor.close()
  }
})

test('progress monitor: 行 / command 区間ごとに判定する（git 行の sha は出し、同じ command の非 git 行の bare 40 字 16 進は伏せる）', async () => {
  const fixture = makeProgressFixture({ rootView: liveView({ run: { inputs: ['main-run'] } }) })
  const monitor = await fixture.monitorPromise

  try {
    const commands = [
      // multi-line: git 行の sha はそのまま、非 git 行の bare 40 字 16 進は [secret]
      'git show 3ef6fb746e396fbba822dcf59e9955544efdaa28 --stat\ncurl -H Authorization: abcdef0123456789abcdef0123456789abcdef01',
      // 同じ行に混ざっても `;` で切った区間ごとに判定
      'curl -H Authorization: abcdef0123456789abcdef0123456789abcdef01 ; git log 3ef6fb746e396fbba822dcf59e9955544efdaa28',
      // 継続行（行末 \）は同じ command の続きなので sha を出す
      'git -C /home/koh110/dev/araya show \\\n  3ef6fb746e396fbba822dcf59e9955544efdaa28 --stat',
      // 非 git 行の後ろの git 行も出す
      'echo first\n  git show 3ef6fb746e396fbba822dcf59e9955544efdaa28 --stat',
    ]
    const details: (string | null | undefined)[] = []

    for (const [index, command] of commands.entries()) {
      await runCommand(fixture, command, index)
      details.push(monitor.snapshot().main?.detail)
    }

    assert.deepEqual(fixture.delivered, [
      'コマンドを実行中\n```bash\ngit show 3ef6fb746e396fbba822dcf59e9955544efdaa28 --stat\ncurl -H Authorization: [secret]\n```',
      'コマンドを実行中\n```bash\ncurl -H Authorization: [secret] ; git log 3ef6fb746e396fbba822dcf59e9955544efdaa28\n```',
      'コマンドを実行中\n```bash\ngit -C /home/koh110/dev/araya show \\\n  3ef6fb746e396fbba822dcf59e9955544efdaa28 --stat\n```',
      'コマンドを実行中\n```bash\necho first\n  git show 3ef6fb746e396fbba822dcf59e9955544efdaa28 --stat\n```',
    ])
    // 1 行要約（truncateDetail 経由）でも行単位の判定を保つ: 非 git 行の 16 進は伏せる。
    // 1 行要約は commandDetailOf が連結より後を出さないので、`;` より前だけが出る（既存仕様）
    assert.deepEqual(details, [
      'git show 3ef6fb746e396fbba822dcf59e9955544efdaa28 --stat curl -H Authorization: [secret]',
      'curl -H Authorization: [secret]',
      'git -C /home/koh110/dev/araya show \\ 3ef6fb746e396fbba822dcf59e9955544efdaa28 --stat',
      'echo first git show 3ef6fb746e396fbba822dcf59e9955544efdaa28 --stat',
    ])
  } finally {
    await monitor.close()
  }
})

test('progress monitor: 設定secretを切り詰め前にredactして断片漏えいを防ぐ', async () => {
  const secret = 'secret-from-config-98765'
  const fixture = makeProgressFixture({
    rootView: liveView({ run: { inputs: ['main-run'] } }),
    redactor: createRedactor([secret]),
  })
  const monitor = await fixture.monitorPromise

  try {
    await fixture.updateRoot(
      callView(
        {
          run: { inputs: ['main-run'] },
          tools: [{ status: 'running', name: 'bash', callId: 'redaction-cutoff' }],
        },
        {
          id: 'redaction-cutoff',
          name: 'bash',
          arguments: { command: `echo ${'safe '.repeat(117)}${secret}` },
        },
      ),
    )
    await new Promise((resolve) => {
      setTimeout(resolve, 0)
    })

    assert.equal(fixture.delivered.length, 1)
    assert.ok(fixture.delivered[0]?.includes('[REDACTED]'))
    assert.equal(fixture.delivered[0]?.includes(secret.slice(0, 9)), false)
    assert.equal(monitor.snapshot().main?.detail?.includes(secret.slice(0, 9)), false)
  } finally {
    await monitor.close()
  }
})
