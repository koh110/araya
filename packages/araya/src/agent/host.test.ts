import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, vi } from 'vite-plus/test'

import { Harness } from '@earendil-works/pi-durable'
import { fauxProvider, type Message } from '@earendil-works/pi-ai'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'

import {
  ABORT_NOTICE_MAX_ATTEMPTS,
  MAX_REPORT_CONTINUATIONS,
  REPORT_DELIVERY_MAX_ATTEMPTS,
  compactionPolicyFailure,
  createReporterTask,
  effectiveCompactionKeepRecentTokens,
  effectiveCompactionReserveTokens,
  openArayaAgentHost as openRawArayaAgentHost,
} from './host.ts'
import { createRedactor } from '../infrastructure/redaction.ts'
import { typed } from '../typed.ts'
import {
  answer,
  createFauxModels,
  modelError,
  toolCall,
  truncatedAnswer,
} from '../../test/support/faux-shiki.ts'
import { SubagentsDoc } from './progress.ts'
import {
  TRANSIENT_REMOVAL_ERROR_CODES,
  fixtureRootExists,
  removeTempFixture,
  type TempRemovalFailure,
  type TempRemovalResult,
} from '../../test/support/temp-fixture-removal.ts'

type ReporterSendTestSeam = {
  definition: {
    phases: {
      send(task: unknown, runtime: unknown, context: unknown): Promise<void>
    }
    abort(task: unknown, runtime: unknown, context: unknown): Promise<void>
  }
}

type ReporterAbortTestSeam = {
  definition: {
    abort(task: unknown, runtime: unknown, context: unknown): Promise<void>
  }
}

type ReporterDeliveryTestSeam = {
  definition: {
    phases: {
      deliver(task: unknown, runtime: unknown, context: unknown): Promise<void>
    }
  }
}

async function makeAgentFixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'araya-agent-host-test-')))
  const dataDir = path.join(root, 'data')
  const devRoot = path.join(root, 'dev')
  const agentDir = path.join(root, 'pi')

  for (const dir of [dataDir, devRoot, agentDir]) {
    await fs.mkdir(dir, { recursive: true })
  }
  execFileSync('git', ['init', '-b', 'main'], { cwd: devRoot, stdio: 'ignore' })
  execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:koh110/araya.git'], {
    cwd: devRoot,
    stdio: 'ignore',
  })
  execFileSync('git', ['config', 'user.name', 'Araya Fixture'], { cwd: devRoot, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'araya-fixture@example.invalid'], {
    cwd: devRoot,
    stdio: 'ignore',
  })
  execFileSync('git', ['commit', '--allow-empty', '-m', 'fixture'], {
    cwd: devRoot,
    stdio: 'ignore',
  })

  return { root, dataDir, devRoot, agentDir }
}

async function openArayaAgentHost(input: Parameters<typeof openRawArayaAgentHost>[0]) {
  return openRawArayaAgentHost(input)
}

// teardown の late recreate ガード (issue #70) は test 用の共有 helper に寄せた
// (packages/araya/test/support/temp-fixture-removal.ts)。loop-agent.test.ts の teardown と同じ実装を使う。
// helper は attempts / retries / failures を返すので、retry が起きたかは test から観測できる。

async function waitUntil(cond: () => boolean, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs

  while (Date.now() < deadline) {
    if (cond()) {
      return true
    }

    await new Promise((resolve) => {
      setTimeout(resolve, 100)
    })
  }

  return cond()
}

test('agent host: task tool の spawn で child が作業し、報告が main 経由で deliverReport に届き、reopen でも name 対応が続く', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  const reports: { name: string; text: string }[] = []

  async function openHost() {
    return await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor(['secret-value']),
      deliverReport: async (name, text) => {
        reports.push({ name, text })
      },
      context: BACKGROUND_CONTEXT,
    })
  }

  try {
    // main: spawn を呼んで tool 結果を受けたら要約。child: 依頼を受けて答えだけ返す
    models.script((view) => {
      if (view.prompt.includes('CHILD-WORK')) {
        return answer('child 作業完了')
      }

      if (view.toolResults.length === 0) {
        return toolCall('task', {
          action: 'spawn',
          name: 'worker-1',
          message: 'CHILD-WORK を実施',
        })
      }

      return answer('main まとめ secret-value')
    })

    const first = await openHost()

    try {
      const answerText = await first.submit('メイン依頼', 'message-1')
      assert.match(answerText, /main まとめ/)
      assert.doesNotMatch(answerText, /secret-value/u)

      assert.ok(
        await waitUntil(() => {
          return reports.length > 0
        }, 20_000),
        'deliverReport が呼ばれなかった',
      )
      assert.equal(reports[0]?.name, 'worker-1')
      assert.match(reports[0]?.text ?? '', /main まとめ/u)
    } finally {
      await first.close()
    }

    // reopen: session-scoped document で child の name 対応が残り、status から一覧できる
    // main の context には過去の tool result が残るので、この session の turn 番号で分岐する
    let statusTurn = 0

    models.script((view) => {
      statusTurn += 1

      if (statusTurn === 1) {
        return toolCall('task', { action: 'status', name: 'worker-1' })
      }

      return answer(view.toolResults.at(-1)?.text ?? '')
    })

    const second = await openHost()

    try {
      assert.match(await second.submit('STATUS-CHECK', 'message-2'), /"name":"worker-1"/u)

      // 同じ name の spawn は child を増やさない
      let dupTurn = 0

      models.script(() => {
        dupTurn += 1

        if (dupTurn === 1) {
          return toolCall('task', { action: 'spawn', name: 'worker-1', message: 'CHILD-WORK 2' })
        }

        return answer('dup-rejected')
      })

      assert.equal(await second.submit('DUPLICATE-SPAWN', 'message-3'), 'dup-rejected')
      assert.equal(reports.length, 1)
    } finally {
      await second.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent host: Main の返答が見出しだけで終わると worker 原文を配送する', async () => {
  const deliveries: Array<{ text: string; sourceItemIds?: readonly string[] }> = []
  const reporter: ReporterSendTestSeam = createReporterTask({
    deliveryRetryMs: 100,
    redact: (value) => {
      return value
    },
    deliverReport: async (_name, text, _eventId, _kind, sourceItemIds) => {
      deliveries.push({ text, sourceItemIds })
    },
  })
  const report = '作業対象: 依存更新\n確認結果: テスト成功'
  const runtime = {
    taskId: 'test-heading-fallback',
    commit: async (update: () => unknown) => {
      return update()
    },
  }

  const headingOnlyAnswers = [
    '報告を受け取りました。\n\n## 要点\n',
    '報告を受け取りました。\r\n\r\n### 次の手順\r\n   ',
    '#',
  ] as const
  for (const answer of headingOnlyAnswers) {
    await reporter.definition.phases.send(
      {
        input: { name: 'worker' },
        state: { checkpoint: { phase: 'send', report, answer, sourceItemIds: ['1:2'] } },
      },
      runtime,
      {},
    )
  }

  assert.deepEqual(
    deliveries,
    headingOnlyAnswers.map(() => {
      return { text: report, sourceItemIds: undefined }
    }),
  )
})

test('agent host: 報告配送の失敗は有界で、成果は通知の成否に依存せず確定する', async () => {
  const committed: Array<Record<string, unknown>> = []
  const logs: Record<string, unknown>[] = []
  const released: string[] = []
  const eventIds: string[] = []
  let attempts = 0
  const reporter: ReporterSendTestSeam = createReporterTask({
    deliveryRetryMs: 100,
    redact: (value) => {
      return value
    },
    log: (entry) => {
      logs.push(entry)
    },
    deliverReport: async (_name, _text, eventId) => {
      attempts += 1
      eventIds.push(eventId)
      throw new Error('synthetic delivery failure')
    },
    releaseReport: async (eventId) => {
      released.push(eventId)
    },
  })
  const runtime = {
    taskId: 'test-bounded-delivery',
    now: () => {
      return 1_700_000_000_000
    },
    commit: async (update: () => Record<string, unknown>) => {
      const next = update()
      committed.push(next)
      return next
    },
  }
  const base = {
    input: { name: 'worker' },
    state: {
      checkpoint: { phase: 'send', report: 'worker 原文', answer: 'main 返答', work: 'completed' },
    },
  }

  await reporter.definition.phases.send(base, runtime, {})
  assert.equal(attempts, 1)
  assert.deepEqual(committed.at(-1), {
    status: 'sleeping',
    checkpoint: {
      phase: 'send',
      report: 'worker 原文',
      answer: 'main 返答',
      work: 'completed',
      deliveryAttempts: 1,
    },
    until: 1_700_000_000_100,
  })
  assert.equal(released.length, 0)

  await reporter.definition.phases.send(
    {
      input: base.input,
      state: {
        checkpoint: {
          ...base.state.checkpoint,
          deliveryAttempts: REPORT_DELIVERY_MAX_ATTEMPTS - 1,
        },
      },
    },
    runtime,
    {},
  )
  assert.equal(attempts, 2)
  const finalized = committed.at(-1)
  assert.equal(finalized?.status, 'terminal', '上限では配送の失敗でも成果を確定する')
  assert.deepEqual(finalized?.outcome, {
    status: 'completed',
    result: { report: 'worker 原文', work: 'completed' },
  })
  assert.deepEqual(logs, [
    {
      type: 'task_report_delivery_dropped',
      eventId: eventIds.at(-1),
      attempts: REPORT_DELIVERY_MAX_ATTEMPTS,
    },
  ])
  assert.deepEqual(eventIds, [eventIds.at(-1), eventIds.at(-1)])
  assert.equal(released.length, 1)
})

test('agent host: 本文のある見出しは Main の返答と参照をそのまま配送する', async () => {
  const deliveries: Array<{ text: string; sourceItemIds?: readonly string[] }> = []
  const answer = '報告を受け取りました。\n\n## 要点\nテスト成功'

  await typed<ReporterSendTestSeam>(
    createReporterTask({
      deliveryRetryMs: 100,
      redact: (value) => {
        return value
      },
      deliverReport: async (_name, text, _eventId, _kind, sourceItemIds) => {
        deliveries.push({ text, sourceItemIds })
      },
    }),
  ).definition.phases.send(
    {
      input: { name: 'worker' },
      state: {
        checkpoint: {
          phase: 'send',
          report: 'worker 原文',
          answer,
          sourceItemIds: ['1:2'],
        },
      },
    },
    {
      taskId: 'test-complete-answer',
      commit: async (update: () => unknown) => {
        return update()
      },
    },
    {},
  )

  assert.deepEqual(deliveries, [{ text: answer, sourceItemIds: ['1:2'] }])
})

test('agent host: abort で送信待ちの task report retention も解除する', async () => {
  const attemptedEvents: string[] = []
  const releasedEvents: string[] = []
  let reportEventId = ''
  const reporter: ReporterSendTestSeam = createReporterTask({
    deliveryRetryMs: 100,
    redact: (value) => {
      return value
    },
    deliverReport: async (_name, _text, eventId, kind) => {
      attemptedEvents.push(eventId)
      if (kind === 'task-report') {
        reportEventId = eventId
        throw new Error('temporary delivery failure')
      }
    },
    releaseReport: async (eventId) => {
      releasedEvents.push(eventId)
    },
  })
  const runtime = {
    taskId: 'test-reporter-task',
    conversation: async () => {
      return undefined
    },
    now: () => {
      return 1_700_000_000_000
    },
    commit: async (update: () => unknown) => {
      return update()
    },
  }
  const task = {
    input: { name: 'worker' },
    state: { checkpoint: { phase: 'send', report: 'partial report', answer: 'main answer' } },
  }

  await reporter.definition.phases.send(task, runtime, {})
  assert.ok(reportEventId !== '')
  assert.equal(releasedEvents.length, 0)

  await reporter.definition.abort(task, runtime, {})
  assert.equal(attemptedEvents.length, 2)
  assert.ok(releasedEvents.includes(reportEventId))
  assert.equal(releasedEvents.length, 2)
})

async function clearTimeoutAfter(timer: NodeJS.Timeout, body: () => Promise<void>) {
  try {
    await body()
  } finally {
    clearTimeout(timer)
  }
}

// body の成否にかかわらず、並走させた処理を cleanup へ渡して片付ける
async function settleThen(
  pending: Promise<unknown>,
  body: () => Promise<void>,
  cleanup: (pending: Promise<unknown>) => Promise<void>,
) {
  try {
    await body()
  } finally {
    await cleanup(pending)
  }
}

// reporter の test 用の内部 seam として扱う
function toDeliverySeam(reporter: ReporterDeliveryTestSeam) {
  return reporter
}

function toAbortSeam(reporter: ReporterAbortTestSeam) {
  return reporter
}

// 送信途中で abort された reporter task
function abortingTask() {
  return {
    input: { name: 'worker' },
    state: { checkpoint: { phase: 'send', report: 'partial report', answer: 'main answer' } },
  }
}

function abortRuntime(committedStates: Array<{ status: string }>, signal: AbortSignal) {
  return {
    taskId: 'test-reporter-task',
    conversation: async () => {
      return undefined
    },
    now: () => {
      return 1_700_000_000_000
    },
    signal,
    commit: async (update: () => { status: string }) => {
      const next = update()
      committedStates.push(next)
      return next
    },
  }
}

// 開始済みの処理を、body で状態を確かめて進めた後に待つ
async function awaitAfter<T>(pending: Promise<T>, body: () => Promise<void>) {
  await body()
  return await pending
}

// 実行中の run に後続 input を積んでから run を失敗させ、後続 input の決着を返す
async function settleBehindFailure(input: {
  failed: Promise<string>
  waitForRunning: () => Promise<void>
  queue: () => Promise<string>
  release: () => Promise<void>
}) {
  await input.waitForRunning()
  return await settleQueued(input.failed, input.queue(), input.release)
}

async function settleQueued(
  failed: Promise<string>,
  queuedBehind: Promise<string>,
  release: () => Promise<void>,
) {
  await release()
  await assert.rejects(failed, /araya_agent_unanswered/u)

  return await Promise.race([
    queuedBehind.then(
      (text) => {
        return `resolved:${text}`
      },
      () => {
        return 'rejected'
      },
    ),
    new Promise<string>((resolve) => {
      setTimeout(() => {
        return resolve('pending')
      }, 20_000).unref()
    }),
  ])
}

test('agent host: reporter の child input は task abort と原子的に受け付ける', async () => {
  const admissions: unknown[] = []
  const submissions: unknown[] = []
  let inCommit = false
  const child = {
    admit: async (_tx: unknown, draft: unknown) => {
      assert.equal(inCommit, true, 'child input の admission は task commit 内で行う')
      admissions.push(draft)
      return 1
    },
    submit: async (draft: unknown) => {
      assert.equal(inCommit, false, 'commit 後に同じ admission を再取得する')
      submissions.push(draft)
      return {
        wait: async () => {
          return { status: 'unanswered', reason: 'aborted' }
        },
      }
    },
  }
  await toDeliverySeam(
    createReporterTask({
      deliveryRetryMs: 1,
      redact: (value) => {
        return value
      },
      deliverReport: async () => {},
    }),
  ).definition.phases.deliver(
    {
      input: {
        name: 'worker',
        childConversationId: 2,
        mainConversationId: 1,
        message: 'requested work',
      },
      state: { checkpoint: { phase: 'deliver' } },
    },
    {
      signal: new AbortController().signal,
      conversation: async () => {
        return child
      },
      commit: async (update: (tx: unknown) => unknown) => {
        inCommit = true
        try {
          await update({})
        } finally {
          inCommit = false
        }
      },
    },
    {},
  )

  assert.equal(admissions.length, 1)
  assert.deepEqual(submissions, admissions)
})

test('agent host: abort 通知の永続受付に失敗しても handler の中で再試行し、受付できたら terminal 化する', async () => {
  const attemptedEvents: string[] = []
  const releasedEvents: string[] = []
  const committedStates: Array<{ status: string }> = []
  await toAbortSeam(
    createReporterTask({
      deliveryRetryMs: 1,
      redact: (value) => {
        return value
      },
      deliverReport: async (_name, _text, eventId, kind) => {
        attemptedEvents.push(eventId)
        // 最初の 2 回は永続受付が拒否される（journal 容量上限など）。3 回目に受け付けられる
        if (kind === 'task-abort' && attemptedEvents.length <= 2) {
          throw new Error('persistence rejected')
        }
      },
      releaseReport: async (eventId) => {
        releasedEvents.push(eventId)
      },
    }),
  ).definition.abort(
    abortingTask(),
    abortRuntime(committedStates, new AbortController().signal),
    {},
  )

  // pi-durable は abort handler の sleep を拒否して task を faulted にするので、sleeping へは戻さない。
  // 受付できるまで handler の中で同じ event ID で再送し、受け付けたら terminal 化する
  assert.equal(attemptedEvents.length, 3)
  assert.equal(new Set(attemptedEvents).size, 1)
  assert.deepEqual(
    committedStates.map((state) => {
      return state.status
    }),
    ['terminal'],
  )
  assert.ok(releasedEvents.length > 0)
})

test('agent host: abort 通知の受付待ち中に signal が止まったら terminal 化せず、再起動後の再実行に任せる', async () => {
  const attemptedEvents: string[] = []
  const releasedEvents: string[] = []
  const committedStates: Array<{ status: string }> = []
  const controller = new AbortController()
  await awaitAfter(
    toAbortSeam(
      createReporterTask({
        // 待ち時間より先に signal が止まる（Harness の close）ことを確かめるため、長い待ち時間にする
        deliveryRetryMs: 60_000,
        redact: (value) => {
          return value
        },
        deliverReport: async (_name, _text, eventId) => {
          attemptedEvents.push(eventId)
          throw new Error('persistence rejected')
        },
        releaseReport: async (eventId) => {
          releasedEvents.push(eventId)
        },
      }),
    ).definition.abort(abortingTask(), abortRuntime(committedStates, controller.signal), {}),
    async () => {
      assert.ok(
        await waitUntil(() => {
          return attemptedEvents.length >= 1
        }, 5_000),
        'abort 通知の最初の受付が試されなかった',
      )
      controller.abort()
    },
  )

  // terminal にも sleeping にもせず、retention も解除しない（通知を受け付けていないので）
  assert.deepEqual(committedStates, [])
  assert.deepEqual(releasedEvents, [])
  assert.equal(attemptedEvents.length, 1)
})

test('agent host: abort 通知を受け付けられないまま上限回数に達したら、abort を終えるため terminal 化する', async () => {
  const attemptedEvents: string[] = []
  const committedStates: Array<{ status: string }> = []
  const logs: Record<string, unknown>[] = []
  await toAbortSeam(
    createReporterTask({
      deliveryRetryMs: 0,
      redact: (value) => {
        return value
      },
      deliverReport: async (_name, _text, eventId) => {
        attemptedEvents.push(eventId)
        throw new Error('persistence rejected: secret-detail')
      },
      log: (entry) => {
        return logs.push(entry)
      },
    }),
  ).definition.abort(
    abortingTask(),
    abortRuntime(committedStates, new AbortController().signal),
    {},
  )

  assert.equal(attemptedEvents.length, ABORT_NOTICE_MAX_ATTEMPTS)
  assert.deepEqual(
    committedStates.map((state) => {
      return state.status
    }),
    ['terminal'],
  )
  // 通知を失ったことは log に残すが、通知本文・例外本文は残さない
  assert.deepEqual(logs, [
    {
      type: 'task_abort_notice_dropped',
      eventId: attemptedEvents[0],
      attempts: ABORT_NOTICE_MAX_ATTEMPTS,
    },
  ])
  assert.doesNotMatch(JSON.stringify(logs), /partial report|main answer|secret-detail/u)
})

test('agent host: 中止の通知を受け付けた後も、作業 session が止まり終わるまで完了にしない', async () => {
  const childStopped = Promise.withResolvers<void>()
  const notified: string[] = []
  const committedStates: Array<{ status: string }> = []
  await awaitAfter(
    toAbortSeam(
      createReporterTask({
        deliveryRetryMs: 1,
        redact: (value) => {
          return value
        },
        deliverReport: async (_name, _text, _eventId, kind) => {
          notified.push(kind)
        },
      }),
    ).definition.abort(
      {
        input: { name: 'worker', childConversationId: 42 },
        state: { checkpoint: { phase: 'deliver' } },
      },
      {
        taskId: 'test-reporter-task',
        conversation: async (id: number) => {
          assert.equal(id, 42)
          return {
            abort: async () => {
              await childStopped.promise
            },
          }
        },
        signal: new AbortController().signal,
        commit: async (update: () => { status: string }) => {
          const next = update()
          committedStates.push(next)
          return next
        },
      },
      {},
    ),
    async () => {
      assert.ok(
        await waitUntil(() => {
          return notified.length > 0
        }, 5_000),
        '中止の通知が送られなかった',
      )
      // 完了にする処理が先に進むなら、この間に commit される
      await new Promise((resolve) => {
        setTimeout(resolve, 50)
      })
      assert.equal(committedStates.length, 0)

      childStopped.resolve()
    },
  )
  assert.deepEqual(notified, ['task-abort'])
  assert.deepEqual(
    committedStates.map((state) => {
      return state.status
    }),
    ['terminal'],
  )
})

test('agent host: main 会話は lease なしで bash / write / edit を実行できる', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  models.script((view) => {
    switch (view.toolResults.length) {
      case 0:
        return toolCall('bash', { command: 'pwd; date -u' })
      case 1:
        return toolCall('write', { path: '.main-write-proof', content: 'main-write-ok' })
      default:
        return answer(
          view.toolResults
            .map((r) => {
              return r.isError === true ? 'ERR' : 'OK'
            })
            .join(','),
        )
    }
  })

  const host = await openArayaAgentHost({
    dataDir: fixture.dataDir,
    devRoot: fixture.devRoot,
    models: models.runtime,
    model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
    redactor: createRedactor([]),
    deliverReport: async () => {},
    context: BACKGROUND_CONTEXT,
  })

  try {
    assert.equal(await host.submit('MAIN-WRITER', 'main-no-lease-1'), 'OK,OK')
    assert.equal(
      await fs.readFile(path.join(fixture.devRoot, '.main-write-proof'), 'utf8'),
      'main-write-ok',
    )
  } finally {
    await host.close()
    await removeTempFixture(fixture)
  }
})

test('agent host: task child も lease なしで bash を実行し、結果を報告できる', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  const progress: string[] = []
  const reports: string[] = []

  try {
    models.script((view) => {
      if (view.latestPrompt.includes('CHILD-WORK')) {
        if (view.toolResults.length === 0) {
          return toolCall('bash', { command: 'printf child-secret' })
        }

        return answer(view.toolResults.at(-1)?.text ?? 'child 作業完了')
      }

      if (view.latestPrompt.startsWith('task[progress-worker] の報告:')) {
        return answer(view.latestPrompt)
      }

      if (view.toolResults.length === 0) {
        return toolCall('task', {
          action: 'spawn',
          name: 'progress-worker',
          message: 'CHILD-WORK を実施',
        })
      }

      return answer('main 作業完了')
    })

    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: {
        provider: models.model.provider,
        modelId: models.model.id,
        thinkingLevel: 'medium' as const,
      },
      redactor: createRedactor(['child-secret']),
      deliverReport: async (_name: string, text: string) => {
        reports.push(text)
      },
      deliverProgress: async (text: string) => {
        progress.push(text)
      },
      progressNoticeMinIntervalMs: 0,
      context: BACKGROUND_CONTEXT,
    })

    try {
      assert.equal(await host.submit('child 進捗テスト', 'child-progress-1'), 'main 作業完了')
      assert.ok(
        await waitUntil(() => {
          return reports.length > 0
        }, 5_000),
        `child の報告が届かなかった: ${reports.join(' | ')}`,
      )
      assert.match(reports.join('\n'), /child-secret/u)
    } finally {
      assert.ok(
        await waitUntil(() => {
          return reports.length > 0
        }, 5_000),
        'child の report が完了しなかった',
      )
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent host: 選択中モデルの要約出力枠を使う compaction reserve を設定する', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  const openHarness = Harness.open
  let observedReserveTokens: number | undefined
  const modelKey = `${models.model.provider}/${models.model.id}`
  vi.spyOn(Harness, 'open').mockImplementation(async (storage, options, context) => {
    observedReserveTokens = (
      typeof options.settings === 'function' ? options.settings() : options.settings
    )?.compaction?.modelOverrides?.[modelKey]?.reserveTokens
    return await openHarness(storage, options, context)
  })
  let host: Awaited<ReturnType<typeof openArayaAgentHost>> | undefined

  try {
    models.script(() => {
      return answer('設定確認')
    })
    host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })

    assert.equal(observedReserveTokens, 81_920)
    assert.equal(await host.submit('設定確認', 'compaction-reserve-1'), '設定確認')
  } finally {
    await host?.close()
    vi.restoreAllMocks()
    await removeTempFixture(fixture)
  }
})

test('agent host: agent.compaction の policy が指定されていれば harness 全体の compaction policy を使う', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  const openHarness = Harness.open
  let observed:
    | {
        reserveTokens?: number
        keepRecentTokens?: number
        backgroundTokens?: number
        modelOverrides?: unknown
      }
    | undefined
  vi.spyOn(Harness, 'open').mockImplementation(async (storage, options, context) => {
    observed = (typeof options.settings === 'function' ? options.settings() : options.settings)
      ?.compaction
    return await openHarness(storage, options, context)
  })
  let host: Awaited<ReturnType<typeof openArayaAgentHost>> | undefined

  try {
    models.script(() => {
      return answer('policy 確認')
    })
    host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      compaction: {
        provider: models.model.provider,
        modelId: models.model.id,
        thinkingLevel: 'low',
        policy: { reserveTokens: 16_384, keepRecentTokens: 20_000, backgroundTokens: 0 },
      },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })

    // policy 指定時は modelOverrides ではなく harness 全体の policy として渡る（spec: compaction-policy-tuning）
    assert.equal(observed?.reserveTokens, 16_384)
    assert.equal(observed?.keepRecentTokens, 20_000)
    assert.equal(observed?.backgroundTokens, 0)
    assert.equal(observed?.modelOverrides, undefined)
    assert.equal(await host.submit('policy 確認', 'compaction-policy-1'), 'policy 確認')
  } finally {
    await host?.close()
    vi.restoreAllMocks()
    await removeTempFixture(fixture)
  }
})

test('agent host: compaction reserveTokens の実効値は policy に追随する', () => {
  // policy 未指定時は既存配線（modelOverrides の 81_920）
  assert.equal(effectiveCompactionReserveTokens(undefined), 81_920)
  // policy 指定時は設定値
  assert.equal(effectiveCompactionReserveTokens({ reserveTokens: 16_384 }), 16_384)
  // policy 指定で reserveTokens 欠落時は pi-durable の harness 既定
  assert.equal(effectiveCompactionReserveTokens({ backgroundTokens: 0 }), 16_384)
})

test('agent host: compaction keepRecentTokens の実効値は policy に追随する', () => {
  // policy 未指定時・keepRecentTokens 欠落時は pi-durable の harness 既定
  assert.equal(effectiveCompactionKeepRecentTokens(undefined), 20_000)
  assert.equal(effectiveCompactionKeepRecentTokens({ backgroundTokens: 0 }), 20_000)
  // policy 指定時は設定値
  assert.equal(effectiveCompactionKeepRecentTokens({ keepRecentTokens: 12_000 }), 12_000)
})

test('agent host: compaction policy validation は contextWindow 解決不能・reserveTokens/keepRecentTokens >= contextWindow を拒否する', () => {
  // contextWindow を解決できないと threshold compaction が一切発火しないため起動拒否
  assert.match(
    compactionPolicyFailure('faux/model', 0, 81_920, 20_000) ?? '',
    /contextWindow を解決できない/u,
  )
  assert.match(
    compactionPolicyFailure('faux/model', -1, 81_920, 20_000) ?? '',
    /contextWindow を解決できない/u,
  )
  // reserveTokens >= contextWindow なら blocking threshold が 0 以下になり起動拒否
  assert.match(
    compactionPolicyFailure('faux/model', 128_000, 128_000, 20_000) ?? '',
    /blocking threshold/u,
  )
  assert.match(
    compactionPolicyFailure('faux/model', 131_072, 131_072, 20_000) ?? '',
    /blocking threshold/u,
  )
  // keepRecentTokens >= contextWindow なら verbatim 保持分だけで window を超え、
  // 圧縮後 context が model call ごとに overflow し selectCut も進歩しないため起動拒否
  assert.match(
    compactionPolicyFailure('faux/model', 131_072, 16_384, 131_072) ?? '',
    /keepRecentTokens/u,
  )
  assert.match(compactionPolicyFailure('faux/model', 128_000, 16_384, 200_000) ?? '', /overflow/u)
  // 正常な組み合わせは undefined
  assert.equal(compactionPolicyFailure('faux/model', 131_072, 16_384, 20_000), undefined)
  assert.equal(compactionPolicyFailure('faux/model', 128_000, 81_920, 20_000), undefined)
  // 推奨 policy（reserveTokens 16_384 / keepRecentTokens 20_000）は両 window 解像度で正常
  assert.equal(compactionPolicyFailure('faux/model', 131_072, 16_384, 20_000), undefined)
  assert.equal(compactionPolicyFailure('faux/model', 128_000, 16_384, 20_000), undefined)
})

test('agent host: run が model_error で失敗しても後ろに queued の input を走らせる（既定 keep だと Discord 側の待ちで解鍵されない）', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  const startedPath = path.join(fixture.devRoot, 'stalled-tool-started')
  const releasePath = path.join(fixture.devRoot, 'stalled-tool-release')
  async function exists(target: string) {
    try {
      await fs.stat(target)

      return true
    } catch {
      return false
    }
  }

  try {
    // 1 turn 目の tool は release file ができるまで待つ（= run が実行中だと external に確定できる）。
    // 2 turn 目で model_error を返して run を失敗させる。
    models.faux.setResponses([
      toolCall('bash', {
        command: `printf started > ${startedPath}; while [ ! -f ${releasePath} ]; do sleep 0.02; done; printf stalled`,
      }),
      modelError('araya test forced model failure'),
      answer('queued input の応答'),
      answer('queued input の応答'),
    ])

    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })

    try {
      assert.equal(
        await settleBehindFailure({
          failed: host.submit('CASE-STALLED-RUN', 'message-stalled'),
          waitForRunning: async () => {
            let toolStarted = false

            for (let attempt = 0; attempt < 200 && !toolStarted; attempt += 1) {
              toolStarted = await exists(startedPath)

              if (!toolStarted) {
                await new Promise((resolve) => {
                  setTimeout(resolve, 100)
                })
              }
            }

            assert.equal(toolStarted, true, 'tool が始まらない')
          },
          // run 実行中に届いた input → queued。この input が失敗後も流れるか
          queue: () => {
            return host.submit('CASE-QUEUED-BEHIND', 'message-queued-behind')
          },
          release: async () => {
            await fs.writeFile(releasePath, 'release')
          },
        }),
        'resolved:queued input の応答',
        'afterFailedRun: continue にしたので失敗 run の後ろの queued input が新しい run で流れる（keep だと pending のまま解鍵されない）',
      )
    } finally {
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent host: progress monitor の初期化失敗があっても会話を続ける', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  const logs: Record<string, unknown>[] = []
  const openHarness = Harness.open
  vi.spyOn(Harness, 'open').mockImplementation(async (storage, options, context) => {
    const harness = await openHarness(storage, options, context)
    vi.spyOn(harness, 'watchTaskGraph').mockRejectedValue(new Error('progress-watch-init-secret'))
    return harness
  })
  let host: Awaited<ReturnType<typeof openArayaAgentHost>> | undefined

  try {
    models.script(() => {
      return answer('進捗監視失敗後も通常応答')
    })
    host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      log: (entry) => {
        logs.push(entry)
      },
      context: BACKGROUND_CONTEXT,
    })

    assert.equal(
      await host.submit('通常の依頼', 'progress-init-failure-1'),
      '進捗監視失敗後も通常応答',
    )
    assert.ok(
      logs.some((entry) => {
        return entry.type === 'discord_progress_monitor_initialization_failed'
      }),
    )
    assert.doesNotMatch(JSON.stringify(logs), /progress-watch-init-secret/u)
  } finally {
    await host?.close()
    vi.restoreAllMocks()
    await removeTempFixture(fixture)
  }
})

test('agent host: progress 通知に実行中の command 全文と path を載せ、tool の結果本文は載せない', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  const progress: { text: string; eventId: string }[] = []
  const logs: Record<string, unknown>[] = []
  await fs.writeFile(
    path.join(fixture.devRoot, 'progress-a.txt'),
    'secret-output TOOL-RESULT-BODY-7c41b\n',
  )
  await fs.writeFile(path.join(fixture.devRoot, 'progress-b.txt'), 'other-output')

  try {
    models.script((view) => {
      if (view.toolResults.length === 0) {
        return toolCall('read', { path: 'progress-a.txt' })
      }

      if (view.toolResults.length === 1) {
        return toolCall('read', { path: 'progress-b.txt' })
      }

      if (view.toolResults.length === 2) {
        // git の object id（commit id）を引数にした command は progress notice に伏せない
        return toolCall('bash', {
          command: 'git log 3ef6fb746e396fbba822dcf59e9955544efdaa28 --format=%H -n 1',
        })
      }

      if (view.toolResults.length === 3) {
        return toolCall('bash', { command: 'grep secret-output progress-a.txt | head' })
      }

      return answer('完了')
    })

    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: {
        provider: models.model.provider,
        modelId: models.model.id,
        thinkingLevel: 'medium' as const,
      },
      redactor: createRedactor(['secret-output']),
      deliverReport: async () => {},
      deliverProgress: async (text: string, eventId: string) => {
        progress.push({ text, eventId })
      },
      log: (entry: Record<string, unknown>) => {
        logs.push(entry)
      },
      // call 単位の詳細表示を見るので window throttle は無効にする
      progressNoticeMinIntervalMs: 0,
      context: BACKGROUND_CONTEXT,
    })

    try {
      assert.equal(await host.submit('進捗通知テスト', 'progress-notification-1'), '完了')
      assert.ok(
        await waitUntil(() => {
          return progress.some((message) => {
            return message.text.includes('コマンドを実行中')
          })
        }, 3_000),
        'コマンド実行の progress message が届かなかった',
      )

      // 同じ種の tool でも call ごとに新しい工程として送る
      assert.deepEqual(
        progress
          .filter((message) => {
            return message.text.includes('ファイルを読み取り中')
          })
          .map((message) => {
            return message.text
          }),
        ['ファイルを読み取り中: `progress-a.txt`', 'ファイルを読み取り中: `progress-b.txt`'],
      )
      // bash は command 全文を fenced code block に出す。secret は host の redactor で伏せる
      assert.deepEqual(
        progress
          .filter((message) => {
            return message.text.includes('コマンドを実行中')
          })
          .map((message) => {
            return message.text
          }),
        [
          'コマンドを実行中\n```bash\ngit log 3ef6fb746e396fbba822dcf59e9955544efdaa28 --format=%H -n 1\n```',
          'コマンドを実行中\n```bash\ngrep [REDACTED] progress-a.txt | head\n```',
        ],
      )
      // 進捗通知の log entry は field 仕様を変えない（command 本文・object id を log に残さない）
      const deliveredLogs = logs.filter((entry) => {
        return entry['type'] === 'progress_delivered'
      })
      assert.equal(deliveredLogs.length, 4)
      assert.deepEqual(
        [
          ...new Set(
            deliveredLogs.map((entry) => {
              return Object.keys(entry).sort().join(',')
            }),
          ),
        ],
        ['hasDetail,kind,operation,type'],
      )
      assert.doesNotMatch(
        JSON.stringify(deliveredLogs),
        /3ef6fb746e396fbba822dcf59e9955544efdaa28|secret-output|progress-a\.txt|REDACTED/u,
      )
      // bash 完了の tool 結果抜粋 notice は出さない（完了 / 失敗 label と ```text fence を持つ message が 0 件）
      assert.deepEqual(
        progress.filter((message) => {
          return (
            message.text.includes('コマンド完了') ||
            message.text.includes('コマンドが失敗') ||
            message.text.includes('```text')
          )
        }),
        [],
      )
      assert.doesNotMatch(
        progress
          .map((message) => {
            return message.text
          })
          .join('\n'),
        /secret-output|other-output|private-command|TOOL-RESULT-BODY/u,
      )
      assert.doesNotMatch(
        progress
          .map((message) => {
            return message.text
          })
          .join('\n'),
        /モデル応答を生成中/u,
      )
      assert.equal(
        new Set(
          progress.map((message) => {
            return message.eventId
          }),
        ).size,
        progress.length,
      )
      assert.ok(
        progress.every(({ eventId }) => {
          return /^araya-progress-[a-f0-9]{32}$/u.test(eventId)
        }),
      )
    } finally {
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent host: progress 通知の配送失敗は main の実行を止めず、安全な失敗記録だけを残す', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  const logs: Record<string, unknown>[] = []

  try {
    models.script((view) => {
      if (view.toolResults.length === 0) {
        return toolCall('bash', { command: 'printf delivery-failure-secret' })
      }

      return answer('配送失敗後も完了')
    })

    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: {
        provider: models.model.provider,
        modelId: models.model.id,
        thinkingLevel: 'medium' as const,
      },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      deliverProgress: async () => {
        throw new Error('delivery-failure-secret')
      },
      log: (entry: Record<string, unknown>) => {
        logs.push(entry)
      },
      context: BACKGROUND_CONTEXT,
    })

    try {
      assert.equal(await host.submit('通知失敗テスト', 'progress-failure-1'), '配送失敗後も完了')
      assert.ok(
        await waitUntil(() => {
          return logs.some((entry) => {
            return entry.type === 'progress_delivery_failed'
          })
        }, 5_000),
        '進捗通知の失敗記録がない',
      )
      assert.doesNotMatch(JSON.stringify(logs), /delivery-failure-secret/u)
    } finally {
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent host: deliverReport 失敗後は durable state から同じ event ID で再送する', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  const deliveries: {
    name: string
    text: string
    eventId: string
    sourceItemIds?: readonly string[]
  }[] = []

  async function openHost() {
    return await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      deliveryRetryMs: 300,
      deliverReport: async (name, text, eventId, _kind, sourceItemIds) => {
        deliveries.push({ name, text, eventId, sourceItemIds })

        if (deliveries.length === 1) {
          throw new Error('synthetic delivery failure')
        }
      },
      context: BACKGROUND_CONTEXT,
    })
  }

  try {
    models.script((view) => {
      if (view.prompt.includes('CHILD-WORK')) {
        return answer('child 作業完了')
      }

      if (view.toolResults.length === 0) {
        return toolCall('task', {
          action: 'spawn',
          name: 'retry-worker',
          message: 'CHILD-WORK を実施',
        })
      }

      return answer('main まとめ')
    })

    const host = await openHost()

    try {
      await host.submit('再送テスト', 'message-1')

      assert.ok(
        await waitUntil(() => {
          return deliveries.length >= 2
        }, 20_000),
        'deliverReport 再送が観測されなかった',
      )
      assert.equal(deliveries[1]?.eventId, deliveries[0]?.eventId)
      assert.match(deliveries[0]?.eventId ?? '', /^araya-report-[a-f0-9]{32}$/u)
      assert.equal(deliveries[1]?.name, 'retry-worker')
      assert.match(deliveries[0]?.sourceItemIds?.[0] ?? '', /^\d+:\d+$/u)
      assert.deepEqual(deliveries[1]?.sourceItemIds, deliveries[0]?.sourceItemIds)
    } finally {
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
})

// 実 Harness で abort 通知を試す共通の組み立て。child は release file ができるまで bash で停止し、
// main は child を spawn して answer を返す。host.stop() で main と background task を止めると reporter の abort handler が走る
async function openAbortScenario(input: {
  fixture: Awaited<ReturnType<typeof makeAgentFixture>>
  models: Awaited<ReturnType<typeof createFauxModels>>
  deliverReport: NonNullable<Parameters<typeof openArayaAgentHost>[0]['deliverReport']>
  progress: string[]
  deliveryRetryMs?: number
}) {
  let releaseChild!: () => void
  const childStarted = Promise.withResolvers<void>()
  const childGate = new Promise<void>((resolve) => {
    releaseChild = resolve
  })
  input.models.script((view) => {
    if (view.latestPrompt.includes('CHILD-WORK')) {
      if (view.toolResults.length === 0) {
        childStarted.resolve()
        return childGate.then(() => {
          return answer('child 作業完了')
        })
      }

      return answer('child 作業完了')
    }

    if (view.toolResults.length === 0) {
      return toolCall('task', {
        action: 'spawn',
        name: 'abort-worker',
        message: 'CHILD-WORK を実施',
      })
    }

    return answer('main 作業完了')
  })

  return {
    host: await openArayaAgentHost({
      dataDir: input.fixture.dataDir,
      devRoot: input.fixture.devRoot,
      models: input.models.runtime,
      model: {
        provider: input.models.model.provider,
        modelId: input.models.model.id,
        thinkingLevel: 'medium',
      },
      redactor: createRedactor([]),
      deliveryRetryMs: input.deliveryRetryMs ?? 50,
      deliverReport: input.deliverReport,
      deliverProgress: async (text: string) => {
        input.progress.push(text)
      },
      progressNoticeMinIntervalMs: 0,
      context: BACKGROUND_CONTEXT,
    }),
    childStarted: childStarted.promise,
    releaseChild,
  }
}

test('agent host: main session から所有する child conversation だけを個別に停止できる', async () => {
  const fixture = await makeAgentFixture()

  try {
    const scenario = await openAbortScenario({
      fixture,
      models: await createFauxModels(fixture),
      progress: [],
      deliverReport: async () => {},
    })
    const { host } = scenario

    try {
      assert.equal(await host.submit('個別停止の確認', 'child-stop-1'), 'main 作業完了')
      await scenario.childStarted

      const mainConversationId = host.describe().conversationId
      assert.ok(mainConversationId !== null)
      const db = new DatabaseSync(path.join(fixture.dataDir, 'agent', 'agent.sqlite'), {
        readOnly: true,
      })
      let childConversationId: number
      try {
        const rows: unknown[] = db
          .prepare('select id from conversations where owner_conversation_id = ?')
          .all(mainConversationId)
        assert.equal(rows.length, 1)
        const row = rows[0]
        assert.ok(typeof row === 'object' && row !== null && 'id' in row)
        if (typeof row.id !== 'number') throw new Error('child conversation id is not numeric')
        childConversationId = row.id
      } finally {
        db.close()
      }

      assert.ok(host.stopChildConversation !== undefined)
      await awaitAfter(host.stopChildConversation(childConversationId), async () => {
        scenario.releaseChild()
      })
      assert.equal(
        host.describe().conversationId,
        mainConversationId,
        'main conversation remains unchanged',
      )
    } finally {
      scenario.releaseChild()
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent host: 実 Harness の abort handler で、通知の永続受付が失敗しても同じ event ID で再試行して受け付ける', async () => {
  const fixture = await makeAgentFixture()
  const abortAttempts: { eventId: string; text: string }[] = []

  try {
    const scenario = await openAbortScenario({
      fixture,
      models: await createFauxModels(fixture),
      progress: [],
      deliverReport: async (_name, text, eventId, kind) => {
        if (kind !== 'task-abort') return
        abortAttempts.push({ eventId, text })
        // 最初の 2 回は永続受付が拒否される。abort handler は sleep できないので、この中で再試行する必要がある
        if (abortAttempts.length <= 2) throw new Error('persistence rejected')
      },
    })
    const { host } = scenario

    try {
      assert.equal(await host.submit('abort 通知の再試行', 'abort-retry-1'), 'main 作業完了')
      await scenario.childStarted

      assert.ok(host.stop !== undefined, 'host.stop が提供されていない')
      await awaitAfter(host.stop(), async () => {
        scenario.releaseChild()
      })

      assert.ok(
        await waitUntil(() => {
          return abortAttempts.length >= 3
        }, 20_000),
        `abort 通知が再試行されなかった（受付試行 ${abortAttempts.length} 回）`,
      )
      assert.equal(
        new Set(
          abortAttempts.map((attempt) => {
            return attempt.eventId
          }),
        ).size,
        1,
      )
      assert.match(abortAttempts[0]?.eventId ?? '', /^araya-report-[a-f0-9]{32}$/u)
      assert.match(abortAttempts[2]?.text ?? '', /task\[abort-worker\] が中止されました/u)
    } finally {
      scenario.releaseChild()
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent host: 実 Harness の abort handler が通知待ち中に close されても fault にせず、再起動後に同じ event ID で再送する', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  const progress: string[] = []
  const firstAttempts: string[] = []
  const secondAttempts: string[] = []

  try {
    const firstScenario = await openAbortScenario({
      fixture,
      models,
      progress,
      // 再試行の待ち時間の途中で close する（上限回数まで使い切らない）ため、長い待ち時間にする
      deliveryRetryMs: 30_000,
      // 永続受付が回復しない状態。handler は受付を待って再試行を続ける
      deliverReport: async (_name, _text, eventId, kind) => {
        if (kind !== 'task-abort') return
        firstAttempts.push(eventId)
        throw new Error('persistence rejected')
      },
    })
    const { host: first } = firstScenario

    try {
      assert.equal(await first.submit('abort 通知の再起動', 'abort-restart-1'), 'main 作業完了')
      await firstScenario.childStarted

      assert.ok(first.stop !== undefined, 'host.stop が提供されていない')
      // stop() は abort handler が終わるまで戻らない。handler が通知の受付を待っている間に close したいので待たない
      first.stop().catch(() => {})
      assert.ok(
        await waitUntil(() => {
          return firstAttempts.length >= 1
        }, 20_000),
        'abort 通知の受付が試されなかった',
      )
    } finally {
      // 通知を受け付けられないまま close する。signal が止まった handler は terminal にも fault にもせず戻る
      firstScenario.releaseChild()
      await first.close()
    }
    assert.equal(firstAttempts.length, 1, 'close 前に上限回数まで使い切ってはならない')

    const { host: second } = await openAbortScenario({
      fixture,
      models,
      progress,
      deliverReport: async (_name, _text, eventId, kind) => {
        if (kind === 'task-abort') secondAttempts.push(eventId)
      },
    })

    try {
      // 再起動後に abort handler が再実行され、受け付けられなかった通知が同じ event ID で再送される
      assert.ok(
        await waitUntil(() => {
          return secondAttempts.length >= 1
        }, 20_000),
        '再起動後に abort 通知が再送されなかった（abort handler が fault などで終わった可能性）',
      )
      assert.equal(secondAttempts[0], firstAttempts[0])
    } finally {
      await fs.writeFile(path.join(fixture.devRoot, '.abort-child-release'), 'release')
      await second.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent host: tool の shell に agent session の目印を足さない（撤去したことを固定する）', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  // host process の env に目印が有る environment（dev unit など）でも test が environment 依存にならないよう一時的に消す
  const hostMarkerBefore = process.env.ARAYA_AGENT_SESSION
  delete process.env.ARAYA_AGENT_SESSION

  try {
    models.script((view) => {
      if (view.toolResults.length === 0) {
        return toolCall('bash', { command: 'printf "marker=%s" "$ARAYA_AGENT_SESSION"' })
      }

      return answer(view.toolResults.at(-1)?.text ?? '')
    })

    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor(['secret-value']),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })

    try {
      // agent host 側が tool の shell に目印を足すことは無い（消した値のまま）
      assert.equal(await host.submit('MARKER-CHECK', 'marker-message-1'), 'marker=')
      // control command の status 表示用の conversation id が取れる
      assert.equal(typeof host.describe().conversationId, 'number')
    } finally {
      await host.close()
    }
  } finally {
    if (hostMarkerBefore !== undefined) {
      process.env.ARAYA_AGENT_SESSION = hostMarkerBefore
    }

    await removeTempFixture(fixture)
  }
})

test('agent host: 同じ requestId の submit は durable で 1 回だけ走り、記録済みの answer を返す（inject 再試行が重複作業にならない）', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  let modelRuns = 0

  try {
    models.script(() => {
      modelRuns += 1

      return answer('inject 応答')
    })

    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor(['secret-value']),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })

    try {
      assert.equal(await host.submit('INJECT-CASE', 'loop-inject:loop-prop-abc:1'), 'inject 応答')
      // 同じ dedupe key での再 submit（poll の再試行・restart 後の再.poll）は model を走らせない
      assert.equal(
        await host.submit('INJECT-CASE-RETRY', 'loop-inject:loop-prop-abc:1'),
        'inject 応答',
      )
      // key が違えば別案件として走る
      assert.equal(await host.submit('INJECT-CASE-2', 'loop-inject:loop-prop-abc:2'), 'inject 応答')
      assert.equal(modelRuns, 2)
    } finally {
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent fixture teardown: 削除中に data / pi が recreate されても ENOTEMPTY で失敗しない', async () => {
  const fixture = await makeAgentFixture()

  await fs.mkdir(path.join(fixture.dataDir, 'agent'), { recursive: true })
  await fs.writeFile(path.join(fixture.dataDir, 'agent', 'agent.sqlite'), 'db')
  await fs.writeFile(path.join(fixture.dataDir, 'agent', 'agent.sqlite-wal'), 'wal')

  // openArayaAgentHost の mkdir(dataDir/agent, {recursive:true})、NodeExecutionEnv.writeFile の
  // mkdir(dirname, {recursive:true})、FileAuthStorageBackend.ensureParentDir + ensureFileExists と同じ
  // 「消しかけた dir を親ごと作り直す」呼び出しを teardown と並走させて rmdir の窓を開く。
  // CI の並列負荷でも削除期限を超えないよう、競合を作る時間を有限にし、再作成処理を停止して完了を待つ。
  let stopRecreating = false
  let recreationWorkersStarted = 0
  let recreationOperations = 0
  function recreate() {
    return Promise.all(
      Array.from({ length: 4 }, async () => {
        recreationWorkersStarted += 1

        for (let round = 0; round < 200 && !stopRecreating; round += 1) {
          recreationOperations += 1

          try {
            await fs.mkdir(path.join(fixture.dataDir, 'agent'), { recursive: true })
            await fs.mkdir(fixture.agentDir, { recursive: true })
            await fs.writeFile(path.join(fixture.agentDir, 'auth.json'), '{}')
          } catch {
            // 削除と競合した側は ENOENT / ENOTDIR になる (teardown 側の検証対象ではない)
          }
        }
      }),
    )
  }

  const failures: TempRemovalFailure[] = []
  function onRetry(failure: TempRemovalFailure) {
    failures.push(failure)
    stopRecreating = true
  }
  let removal: TempRemovalResult | undefined
  let sweep: TempRemovalResult | undefined
  await settleThen(
    recreate(),
    async () => {
      await clearTimeoutAfter(
        setTimeout(() => {
          stopRecreating = true
        }, 1_000),
        async () => {
          removal = await removeTempFixture(fixture, { onRetry })
        },
      )
    },
    async (recreating) => {
      stopRecreating = true
      await recreating
      // churn の最後の mkdir で復活した分も helper がスイープできる (idempotent)
      sweep = await removeTempFixture(fixture, { onRetry })
    },
  )

  // churn が走った後の 1 回目の削除は root が有るので最低 1 試行する
  assert.ok(removal)
  assert.ok(sweep)
  assert.equal(removal.removed, true)
  assert.ok(removal.attempts >= 1, `attempts: ${removal.attempts}`)
  assert.equal(recreationWorkersStarted, 4)
  assert.ok(recreationOperations > 0, `recreationOperations: ${recreationOperations}`)
  // churn が消えた後の 2 回目も root を残さない (idempotent)
  assert.equal(sweep.removed, true)
  // teardown 中に起きた失敗は transient として retry 対象になっている (transient でない error は throw される)
  assert.ok(
    failures.every((failure) => {
      return failure.code === undefined || TRANSIENT_REMOVAL_ERROR_CODES.has(failure.code)
    }),
  )
  assert.equal(await fixtureRootExists(fixture.root), false)
})

test('agent host: stable request ID で durable receipt を再利用し、redacted transcript を replay する', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  let modelCalls = 0
  let firstHistoryJson = ''

  async function openHost() {
    return await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor(['secret-value']),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })
  }

  try {
    models.script(() => {
      modelCalls += 1

      return answer('Araya answer secret-value')
    })

    const first = await openHost()
    const receipts: { requestId: string; submissionId: number; conversationId: number }[] = []
    const projections: {
      userItemId: string
      userText: string
      assistantItemId: string
      assistantText: string
    }[] = []
    const requestId = 'paseo-stable-request-1'

    try {
      assert.equal(
        await first.submit(
          'Paseo input secret-value',
          requestId,
          (receipt) => {
            return receipts.push(receipt)
          },
          (projection) => {
            return projections.push(projection)
          },
        ),
        'Araya answer [REDACTED]',
      )

      const readFirstHistory = first.history

      assert.ok(readFirstHistory)
      const history = await readFirstHistory({ cursor: null, limit: 10 })

      assert.deepEqual(
        history.items.map((item) => {
          return item.role
        }),
        ['user', 'assistant'],
      )
      assert.deepEqual(
        history.items.map((item) => {
          return item.text
        }),
        ['Paseo input [REDACTED]', 'Araya answer [REDACTED]'],
      )
      assert.ok(
        history.items.every((item) => {
          return item.id !== ''
        }),
      )
      assert.equal(JSON.stringify(history).includes('secret-value'), false)
      assert.equal(receipts.length, 1)
      assert.equal(receipts[0]?.requestId, requestId)
      assert.equal(receipts[0]?.conversationId, first.describe().conversationId)
      assert.equal(typeof receipts[0]?.submissionId, 'number')
      assert.equal(projections.length, 1)
      assert.deepEqual(projections[0], {
        userItemId: history.items[0]?.id,
        userText: history.items[0]?.text,
        assistantItemId: history.items[1]?.id,
        assistantText: history.items[1]?.text,
      })
      assert.equal(JSON.stringify(projections).includes('secret-value'), false)
      firstHistoryJson = JSON.stringify(history.items)

      const duplicateReceipts: typeof receipts = []

      assert.equal(
        await first.submit('Paseo input secret-value', requestId, (receipt) => {
          return duplicateReceipts.push(receipt)
        }),
        'Araya answer [REDACTED]',
      )
      assert.equal(modelCalls, 1, 'retry は durable task を二重実行しない')
      assert.deepEqual(duplicateReceipts, receipts, 'retry は同じ durable receipt を返す')

      await first.submit('Later input secret-value', 'paseo-stable-request-2')
      const latestHistory = await readFirstHistory({ cursor: 'latest', limit: 2 })

      assert.deepEqual(
        latestHistory.items.map((item) => {
          return item.role
        }),
        ['user', 'assistant'],
      )
      assert.deepEqual(
        latestHistory.items.map((item) => {
          return item.text
        }),
        ['Later input [REDACTED]', 'Araya answer [REDACTED]'],
      )
      assert.equal(latestHistory.cursor, latestHistory.items[1]?.id)
      firstHistoryJson = JSON.stringify((await readFirstHistory({ cursor: null, limit: 10 })).items)
    } finally {
      await first.close()
    }

    const reopened = await openHost()

    try {
      const readReopenedHistory = reopened.history

      assert.ok(readReopenedHistory)

      assert.equal(
        JSON.stringify((await readReopenedHistory({ cursor: null, limit: 10 })).items),
        firstHistoryJson,
      )
    } finally {
      await reopened.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent host: history にredacted tool callと結果を含める', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  let called = false

  try {
    models.script(() => {
      if (!called) {
        called = true
        const message = toolCall('bash', {
          command: `printf 'secret"quoted'; printf 'a%.0s' {1..3984}; printf 'secret-crossing'`,
          timeout: 42,
        })
        const call = message.content.find((block) => {
          return block.type === 'toolCall'
        })
        assert.ok(call)
        Object.assign(call, { id: 'call_42' })
        return message
      }
      return answer('tool 結果を確認しました')
    })

    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor(['secret-crossing', 'secret"quoted', '42']),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })

    try {
      await host.submit('tool 履歴を記録', 'tool-history-redaction-1')
      assert.ok(
        (await host.history?.({ cursor: 'latest', limit: 10 }))?.items.every((item) => {
          return item.toolCalls === undefined
        }),
      )
      const history = await host.history?.({ cursor: null, limit: 20, includeTools: true })
      const tool = history?.items.find((item) => {
        return item.toolCalls?.length
      })?.toolCalls?.[0]

      assert.equal(tool?.name, 'bash')
      assert.equal(tool?.input.timeout, '[REDACTED]')
      assert.equal(tool?.id.includes('42'), false)
      assert.equal(
        tool?.input.command,
        "printf '[REDACTED]'; printf 'a%.0s' {1..3984}; printf '[REDACTED]'",
      )
      assert.equal(tool?.output?.length, 4_000)
      assert.notEqual(
        tool?.output?.at(-1),
        's',
        'secret prefix must not cross the output truncation boundary',
      )
      assert.equal(tool?.isError, false)
      assert.equal(JSON.stringify(history).includes('secret-crossing'), false)
      assert.equal(JSON.stringify(history).includes('secret"quoted'), false)
      assert.equal(JSON.stringify(history).includes('call_42'), false)
    } finally {
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent host: 別turnで同じtool call IDを再利用しても結果を混同しない', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  let called = false
  let command = "printf 'first-result'"

  try {
    models.script(() => {
      if (called) return answer('command completed')
      called = true
      const message = toolCall('bash', { command })
      const call = message.content.find((block) => {
        return block.type === 'toolCall'
      })
      assert.ok(call)
      Object.assign(call, { id: 'reused-tool-call-id' })
      return message
    })

    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })

    try {
      await host.submit('first turn', 'reused-tool-call-id-1')
      called = false
      command = "printf 'second-error' >&2; exit 1"
      await host.submit('second turn', 'reused-tool-call-id-2')

      const calls =
        (await host.history?.({ cursor: null, limit: 20, includeTools: true }))?.items.flatMap(
          (item) => {
            return item.toolCalls ?? []
          },
        ) ?? []

      assert.equal(calls.length, 2)
      assert.equal(calls[0]?.output, 'first-result')
      assert.equal(calls[0]?.isError, false)
      assert.equal(calls[1]?.isError, true)
      assert.match(calls[1]?.output ?? '', /second-error/)
    } finally {
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent host: Paseo keeps a long answer intact in projection and history', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  const longAnswer = '長'.repeat(50_000)
  const projections: { assistantText: string }[] = []

  try {
    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })

    try {
      const readHistory = host.history
      assert.ok(readHistory)
      models.script(() => {
        return answer(longAnswer)
      })
      assert.equal(
        await host.submit('長い回答', 'paseo-long-answer-1', undefined, (projection) => {
          projections.push(projection)
        }),
        longAnswer,
        '返答本文はprojectionのsize制限に関係なく全文のまま',
      )

      const projection = projections[0]
      assert.ok(projection)
      assert.equal(projection.assistantText, longAnswer)

      assert.deepEqual(
        (await readHistory({ cursor: 'latest', limit: 10 })).items
          .filter((item) => {
            return item.role === 'assistant'
          })
          .map((item) => {
            return item.text
          }),
        [longAnswer],
      )
    } finally {
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent host: setModel で model を切り替え、次の submit から新しい model を使い、一覧に無い model は拒否して active model を変えない', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)

  try {
    models.script(() => {
      return answer('initial model response')
    })

    // 切り替え先の 2 つ目の provider/model。次の submit がこれ使ったときだけ callCount が増える
    const second = fauxProvider({
      provider: 'faux-second',
      models: [{ id: 'faux-second-model', reasoning: false }],
    })
    models.runtime.registerNativeProvider(second.provider)
    await models.runtime.refresh({ allowNetwork: false })
    second.setResponses(
      Array.from({ length: 50 }, () => {
        return answer('second model response')
      }),
    )

    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: {
        provider: models.model.provider,
        modelId: models.model.id,
        thinkingLevel: 'medium',
      },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })

    try {
      const setModel = host.setModel

      if (setModel === undefined) {
        throw new Error('host.setModel がありません')
      }

      assert.equal(await host.submit('first', 'model-switch-1'), 'initial model response')
      assert.equal(models.faux.state.callCount, 1)
      assert.equal(second.state.callCount, 0)

      // 2 つ目の model へ切り替える。reasoning 非対応なので high は minimal に clamp される
      assert.deepEqual(
        await setModel({
          provider: 'faux-second',
          id: 'faux-second-model',
          thinkingLevel: 'high',
        }),
        { provider: 'faux-second', id: 'faux-second-model', thinkingLevel: 'minimal' },
      )

      assert.equal(await host.submit('second', 'model-switch-2'), 'second model response')
      assert.equal(second.state.callCount, 1)
      // 1 つ目の model は使われない
      assert.equal(models.faux.state.callCount, 1)

      // 一覧に無い model は拒否され、active model は変わらない
      await assert.rejects(
        setModel({ provider: 'faux', id: 'no-such-model', thinkingLevel: null }),
        /araya_agent_model_unavailable/u,
      )

      assert.equal(await host.submit('third', 'model-switch-3'), 'second model response')
      assert.equal(second.state.callCount, 2)
      assert.equal(models.faux.state.callCount, 1)
    } finally {
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent host: listModels は選択できる model の一覧を provider/model id の snapshot として返す', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)

  try {
    // 2 つ目の provider を登録して、一覧に複数件ある状態にする
    models.runtime.registerNativeProvider(
      fauxProvider({
        provider: 'faux-second',
        models: [{ id: 'faux-second-model', reasoning: false }],
      }).provider,
    )
    await models.runtime.refresh({ allowNetwork: false })

    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: {
        provider: models.model.provider,
        modelId: models.model.id,
        thinkingLevel: 'medium',
      },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })

    try {
      const listModels = host.listModels

      if (listModels === undefined) {
        throw new Error('host.listModels がありません')
      }

      const listed = await listModels()
      const labels = listed.map((model) => {
        return `${model.provider}/${model.id}`
      })

      // 登録済み両 provider の model が一覧に出る
      assert.ok(labels.includes(`${models.model.provider}/${models.model.id}`))
      assert.ok(labels.includes('faux-second/faux-second-model'))
      // 表示が安定するよう label 順にソートされている
      assert.deepEqual(
        labels,
        [...labels].sort((a, b) => {
          return a.localeCompare(b)
        }),
      )
      // 呼び直しても同じ結果（ローカル snapshot を読み、ネットワークには行かない）
      assert.deepEqual(await listModels(), listed)
    } finally {
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent host: runWorker は 2 件を並行して実行し、報告は main 経由で届き、同じ requestId はやり直さない', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  const reports: string[] = []
  let workerCalls = 0

  models.script((view) => {
    if (view.prompt.includes('WORKER-REQUEST')) {
      workerCalls += 1
      return answer('作業しました')
    }

    return answer('main が受けました')
  })

  try {
    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      deliverReport: async (name) => {
        reports.push(name)
      },
      context: BACKGROUND_CONTEXT,
    })

    try {
      function run(requestId: string) {
        assert.ok(host.runWorker !== undefined)
        return host.runWorker({ requestId, content: `WORKER-REQUEST ${requestId}` })
      }
      assert.deepEqual(
        (await Promise.all([run('a'), run('b')])).map((result) => {
          return typeof result === 'string' ? result : result.outcome
        }),
        ['completed', 'completed'],
      )
      const resumed = await run('a')
      assert.equal(typeof resumed === 'string' ? resumed : resumed.outcome, 'completed')
      assert.equal(workerCalls, 2)
      assert.equal(new Set(reports).size, 2)
    } finally {
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
}, 30_000)

test('agent host: restart 後も同じ requestId の child task に再接続する', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  let workerCalls = 0
  let reportCalls = 0

  models.script((view) => {
    if (view.prompt.includes('WORKER-RESTART-ID')) {
      workerCalls += 1
      return answer('再接続後も同じ作業結果')
    }

    return answer('main report')
  })

  async function openHost() {
    return await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      deliverReport: async () => {
        reportCalls += 1
      },
      context: BACKGROUND_CONTEXT,
    })
  }

  try {
    const firstHost = await openHost()
    try {
      assert.ok(firstHost.runWorker !== undefined)
      const first = await firstHost.runWorker({
        requestId: 'restart-worker',
        content: 'WORKER-RESTART-ID',
      })
      assert.equal(typeof first === 'string' ? first : first.outcome, 'completed')
    } finally {
      await firstHost.close()
    }

    const restartedHost = await openHost()
    try {
      assert.ok(restartedHost.runWorker !== undefined)
      const resumed = await restartedHost.runWorker({
        requestId: 'restart-worker',
        content: 'WORKER-RESTART-ID',
      })
      assert.equal(typeof resumed === 'string' ? resumed : resumed.outcome, 'completed')
      assert.equal(workerCalls, 1)
      assert.equal(reportCalls, 1)
    } finally {
      await restartedHost.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
}, 30_000)

test('agent host: 受付直後に child を個別停止すると reporter task も abort される', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  const workerStarted = Promise.withResolvers<void>()
  const reports: string[] = []
  let workerCalls = 0
  let harness: Awaited<ReturnType<typeof Harness.open>> | undefined
  const openHarness = Harness.open

  models.faux.setResponses(
    Array.from({ length: 6 }, () => {
      return async (context: { messages: unknown[] }, options?: { signal?: AbortSignal }) => {
        if (!JSON.stringify(context.messages).includes('WORKER-STOP-AFTER-ACCEPT')) {
          return answer('main report')
        }

        workerCalls += 1
        workerStarted.resolve()
        await new Promise<never>((_resolve, reject) => {
          options?.signal?.addEventListener(
            'abort',
            () => {
              reject(new Error('aborted'))
            },
            { once: true },
          )
        })
        return answer('unexpected worker completion')
      }
    }),
  )

  vi.spyOn(Harness, 'open').mockImplementation(async (storage, options, context) => {
    harness = await openHarness(storage, options, context)
    return harness
  })

  try {
    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      deliverReport: async (_name, _text, _eventId, kind) => {
        reports.push(kind)
      },
      context: BACKGROUND_CONTEXT,
    })

    try {
      assert.ok(host.runWorker !== undefined)
      const result = await awaitAfter(
        host.runWorker({
          requestId: 'stop-after-acceptance',
          content: 'WORKER-STOP-AFTER-ACCEPT',
        }),
        async () => {
          await workerStarted.promise

          assert.ok(harness !== undefined)
          const root = await harness.root(BACKGROUND_CONTEXT)
          const worker = await root.commit(async (tx) => {
            const entry = Object.values((await tx.doc(SubagentsDoc, root.id)).agents).find(
              (candidate) => {
                return candidate.taskId !== undefined
              },
            )

            if (entry === undefined) return undefined

            return {
              conversationId: entry.conversationId,
              taskId: entry.taskId,
            }
          }, BACKGROUND_CONTEXT)
          assert.ok(worker !== undefined)
          assert.ok(host.stopChildConversation !== undefined)

          await host.stopChildConversation(worker.conversationId)
        },
      )
      assert.ok(typeof result === 'object')
      assert.equal(result.outcome, 'stopped')
      assert.equal(result.modelUsage, null)
      assert.equal(workerCalls, 1)
      assert.deepEqual(reports, ['task-abort'])
    } finally {
      await host.close()
    }
  } finally {
    vi.restoreAllMocks()
    await removeTempFixture(fixture)
  }
}, 30_000)

test('agent host: stop は中止の通知を受け付けられない間も作業 session を止め、再起動後も続きを実行しない', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  const events: string[] = []
  let accepting = false

  models.faux.setResponses(
    Array.from({ length: 4 }, () => {
      return async (_context: unknown, options?: { signal?: AbortSignal }) => {
        events.push('作業の開始')
        await new Promise<never>((_resolve, reject) => {
          options?.signal?.addEventListener(
            'abort',
            () => {
              events.push('作業の停止')
              reject(new Error('aborted'))
            },
            { once: true },
          )
        })
        return answer('unexpected worker completion')
      }
    }),
  )

  async function open() {
    return await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      // 上限回数まで使い切らず、再試行を待つ間に close する
      deliveryRetryMs: 30_000,
      deliverReport: async (_name, _text, _eventId, kind) => {
        events.push(kind)
        if (!accepting) throw new Error('persistence rejected')
      },
      context: BACKGROUND_CONTEXT,
    })
  }

  try {
    const first = await open()
    assert.ok(first.runWorker !== undefined && first.stop !== undefined)
    await settleThen(
      assert.rejects(first.runWorker({ requestId: 'stop-order', content: '作業' })),
      async () => {
        await waitUntil(() => {
          return events.includes('作業の開始')
        }, 10_000)
        // stop は通知を受け付けられるまで戻らないので待たない
        first.stop?.().catch(() => {})
        assert.ok(
          await waitUntil(() => {
            return events.includes('task-abort') && events.includes('作業の停止')
          }, 5_000),
          `通知の再試行を待つ間に作業 session が止まらなかった: ${events.join(' → ')}`,
        )
        assert.equal(
          await first.steerWorker?.({ requestId: 'stop-order', content: '続けてください' }),
          'stopping',
        )
      },
      async (interrupted) => {
        await first.close()
        await interrupted
      },
    )

    accepting = true
    events.length = 0
    const second = await open()
    try {
      assert.ok(second.runWorker !== undefined)
      const result = await second.runWorker({ requestId: 'stop-order', content: '作業' })
      assert.equal(typeof result === 'string' ? result : result.outcome, 'stopped')
      assert.deepEqual(events, ['task-abort'])
    } finally {
      await second.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
}, 30_000)

test('agent host: Loop worker の構造化根拠をworker reportの参照と一緒に返す', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  const requestId = 'structured-evidence'
  const revision = '0123456789abcdef0123456789abcdef01234567'
  const workerAnswer = [
    '作業結果',
    '<araya-work-evidence>',
    JSON.stringify({
      requestId,
      target: { kind: 'revision', value: revision },
      verification: {
        status: 'passed',
        method: 'npm run test',
        result: '129 files / 1203 tests passed',
      },
    }),
    '</araya-work-evidence>',
  ].join('\n')

  let workerSystem = ''
  models.script((view) => {
    if (view.prompt.includes('WORKER-STRUCTURED-EVIDENCE')) {
      workerSystem = view.system
      return answer(workerAnswer)
    }
    return answer('main report')
  })

  try {
    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })

    try {
      assert.ok(host.runWorker !== undefined)
      const result = await host.runWorker(
        JSON.parse(
          JSON.stringify({
            requestId,
            content: 'WORKER-STRUCTURED-EVIDENCE',
            captureWorkEvidence: true,
          }),
        ),
      )
      if (typeof result === 'string') assert.fail('runWorker が構造化根拠を返さなかった')
      assert.ok('workEvidence' in result)
      assert.equal(result.outcome, 'completed')
      const evidence = JSON.parse(JSON.stringify(result)).workEvidence
      assert.deepEqual(evidence, {
        target: { kind: 'revision', value: revision },
        verification: {
          status: 'passed',
          method: 'npm run test',
          result: '129 files / 1203 tests passed',
        },
        reportRef: {
          conversationId: evidence.reportRef.conversationId,
          itemIds: evidence.reportRef.itemIds,
        },
      })
      assert.notEqual(evidence.reportRef.conversationId, host.describe().conversationId)
      assert.ok(evidence.reportRef.conversationId > 0)
      assert.equal(evidence.reportRef.itemIds.length, 1)
      assert.match(evidence.reportRef.itemIds[0] ?? '', /^\d+:\d+$/u)
      // compaction で依頼文が要約されても形式が残るよう、system 側に形式の例と request ID を置く
      assert.match(workerSystem, /<araya-work-evidence>/u)
      assert.ok(workerSystem.includes(`"requestId":"${requestId}"`))
      // 何も変更しない巡査も、確認した対象と時刻を fingerprint にして完了を記録できる
      assert.match(workerSystem, /変更を伴わない確認.*fingerprint/u)
    } finally {
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
}, 30_000)

test('agent host: Loop の作業の記録に、goal と作業が変更した PR・Issue を残す', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  let workerSystem = ''

  function report(requestId: string, extra: Record<string, unknown>) {
    return answer(
      `報告\n<araya-work-evidence>${JSON.stringify({
        requestId,
        target: { kind: 'fingerprint', value: 'fixture-target' },
        verification: { status: 'passed', method: 'check', result: 'ok' },
        ...extra,
      })}</araya-work-evidence>`,
    )
  }

  models.script((view) => {
    if (view.prompt.includes('WORKER-CHANGED')) {
      workerSystem = view.system
      return report('loop-inject:key:1', {
        changedUrls: [
          'https://github.com/koh110/araya/pull/1#issuecomment-2',
          'https://github.com/koh110/araya/pull/1',
          'https://github.com/koh110/araya/commit/0123456',
          'https://github.com/koh110/araya/issues/3',
        ],
      })
    }
    if (view.prompt.includes('WORKER-NO-CHANGE')) {
      return report('loop-patrol:goal-c:1', { changedUrls: [] })
    }
    if (view.prompt.includes('WORKER-UNREADABLE')) {
      return report('loop-patrol:goal-c:2', { changedUrls: ['PR を更新しました'] })
    }
    // changedUrls を求める前に始まった作業の報告
    if (view.prompt.includes('WORKER-OLD-FORMAT')) return report('loop-patrol:goal-c:3', {})
    return answer(view.prompt.includes('NOT-A-LOOP-WORK') ? '報告' : 'main report')
  })

  try {
    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })

    try {
      assert.ok(host.runWorker !== undefined && host.loopWorkRecords !== undefined)
      const startedAtMs = Date.now()
      const changed = await host.runWorker({
        requestId: 'loop-inject:key:1',
        content: 'WORKER-CHANGED',
        goalKeys: ['goal-a', 'goal-b'],
        captureWorkEvidence: true,
      })
      await host.runWorker({
        requestId: 'loop-patrol:goal-c:1',
        content: 'WORKER-NO-CHANGE',
        captureWorkEvidence: true,
      })
      const unreadable = await host.runWorker({
        requestId: 'loop-patrol:goal-c:2',
        content: 'WORKER-UNREADABLE',
        captureWorkEvidence: true,
      })
      await host.runWorker({
        requestId: 'loop-patrol:goal-c:3',
        content: 'WORKER-OLD-FORMAT',
        captureWorkEvidence: true,
      })
      await host.runWorker({ requestId: 'not-loop', content: 'NOT-A-LOOP-WORK' })

      const records = await host.loopWorkRecords(startedAtMs)
      assert.deepEqual(
        records.map(({ requestId, goalKeys, verification, changedUrls }) => {
          return { requestId, goalKeys, verification, changedUrls }
        }),
        [
          {
            requestId: 'loop-patrol:goal-c:3',
            goalKeys: ['goal-c'],
            verification: 'passed',
            changedUrls: null,
          },
          {
            requestId: 'loop-patrol:goal-c:2',
            goalKeys: ['goal-c'],
            verification: 'passed',
            changedUrls: null,
          },
          {
            requestId: 'loop-patrol:goal-c:1',
            goalKeys: ['goal-c'],
            verification: 'passed',
            changedUrls: [],
          },
          {
            requestId: 'loop-inject:key:1',
            goalKeys: ['goal-a', 'goal-b'],
            verification: 'passed',
            changedUrls: [
              'https://github.com/koh110/araya/pull/1',
              'https://github.com/koh110/araya/issues/3',
            ],
          },
        ],
      )
      const record = records.at(-1)
      assert.ok(record !== undefined && record.endedAtMs !== null)
      assert.ok(record.startedAtMs >= startedAtMs && record.endedAtMs >= record.startedAtMs)
      if (typeof changed === 'string' || typeof unreadable === 'string') {
        assert.fail('runWorker が構造化根拠を返さなかった')
      }
      assert.equal(record.totalTokens, changed.modelUsage?.totalTokens)
      // URL の申告だけが読めなくても、作業の根拠は採用する
      assert.equal(unreadable.outcome, 'completed')
      assert.match(workerSystem, /changedUrls には、この依頼で自分が作成または更新した/u)
      assert.deepEqual(await host.loopWorkRecords(Date.now() + 60_000), [])
    } finally {
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
}, 30_000)

test('agent host: 途中で切れた報告は同じ作業 session に書き直させ、根拠を採用する', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  const requestId = 'truncated-report'
  const workerPrompts: string[] = []
  const mainPrompts: string[] = []
  const logs: Record<string, unknown>[] = []
  const complete = [
    '完全な報告',
    '<araya-work-evidence>',
    JSON.stringify({
      requestId,
      target: { kind: 'fingerprint', value: 'fixture-target' },
      verification: { status: 'passed', method: 'check', result: 'ok' },
    }),
    '</araya-work-evidence>',
  ].join('\n')

  models.script((view) => {
    if (!view.prompt.includes('WORKER-TRUNCATED')) {
      mainPrompts.push(view.latestPrompt)
      return answer('main report')
    }

    workerPrompts.push(view.latestPrompt)
    // 1 回目は本文の途中、2 回目は本文が出る前に切れる
    if (workerPrompts.length === 1) return truncatedAnswer('途中までの報')
    return workerPrompts.length === 2 ? truncatedAnswer('') : answer(complete)
  })

  try {
    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      log: (entry) => {
        logs.push(entry)
      },
      context: BACKGROUND_CONTEXT,
    })

    try {
      assert.ok(host.runWorker !== undefined)
      const result = await host.runWorker({
        requestId,
        content: 'WORKER-TRUNCATED',
        captureWorkEvidence: true,
      })
      if (typeof result === 'string') assert.fail('runWorker が構造化根拠を返さなかった')
      assert.equal(result.outcome, 'completed')
      assert.equal(workerPrompts.length, 3)
      assert.equal(workerPrompts[0], 'WORKER-TRUNCATED')
      assert.match(workerPrompts[1] ?? '', /途中で切れました/u)
      // main へ渡すのは書き直した報告だけ
      assert.equal(mainPrompts.length, 1)
      assert.match(mainPrompts[0] ?? '', /完全な報告/u)
      assert.doesNotMatch(mainPrompts[0] ?? '', /途中までの報/u)
      assert.equal(
        logs.filter((entry) => {
          return entry.type === 'worker_report_truncated'
        }).length,
        2,
      )
    } finally {
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
}, 30_000)

test('agent host: 報告が上限まで切れ続けたら打ち切り、完了にせず理由を残す', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  const mainPrompts: string[] = []
  let workerCalls = 0

  models.script((view) => {
    if (view.prompt.includes('WORKER-ALWAYS-TRUNCATED')) {
      workerCalls += 1
      return truncatedAnswer(`途中までの報告 ${workerCalls}`)
    }

    mainPrompts.push(view.latestPrompt)
    return answer('main report')
  })

  try {
    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })

    try {
      assert.ok(host.runWorker !== undefined)
      const captured = await host.runWorker({
        requestId: 'always-truncated',
        content: 'WORKER-ALWAYS-TRUNCATED',
        captureWorkEvidence: true,
      })
      if (typeof captured === 'string') assert.fail('runWorker が構造化根拠を返さなかった')
      assert.equal(captured.outcome, 'unknown')
      assert.equal(workerCalls, 1 + MAX_REPORT_CONTINUATIONS)
      const evidence = JSON.parse(JSON.stringify(captured)).workEvidence
      assert.deepEqual(evidence.target, { kind: 'unknown', reason: 'worker report was truncated' })
      assert.notEqual(evidence.reportRef, null)
      assert.match(mainPrompts[0] ?? '', /途中で切れています/u)

      // 根拠を求めない作業も、切れた報告のまま完了にしない
      const plain = await host.runWorker({
        requestId: 'always-truncated-plain',
        content: 'WORKER-ALWAYS-TRUNCATED',
      })
      assert.equal(typeof plain === 'string' ? plain : plain.outcome, 'unknown')
    } finally {
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
}, 30_000)

test('agent host: 不正・別request・重複の根拠はunknownにし、採用した文字列はredactする', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  const secret = 'structured-evidence-secret'
  function workerAnswer(requestId: string, targetValue: string) {
    return [
      '<araya-work-evidence>',
      JSON.stringify({
        requestId,
        target: { kind: 'fingerprint', value: targetValue },
        verification: {
          status: 'passed',
          method: `check ${secret}`,
          result: `verified ${secret}`,
        },
      }),
      '</araya-work-evidence>',
    ].join('\n')
  }
  models.script((view) => {
    if (view.prompt.includes('WORKER-WRONG-REQUEST')) {
      return answer(workerAnswer('another-request', 'fingerprint-1'))
    }
    if (view.prompt.includes('WORKER-DUPLICATE-BLOCK')) {
      const block = workerAnswer('duplicate-block', 'fingerprint-2')
      return answer(`${block}\n${block}`)
    }
    if (view.prompt.includes('WORKER-MALFORMED-BLOCK')) {
      return answer('<araya-work-evidence>{broken json}</araya-work-evidence>')
    }
    if (view.prompt.includes('WORKER-OVERSIZED-BLOCK')) {
      return answer(
        workerAnswer('oversized-block', 'fingerprint-3').replace(
          'verified structured-evidence-secret',
          `verified ${'x'.repeat(9_000)}`,
        ),
      )
    }
    if (view.prompt.includes('WORKER-NO-BLOCK')) {
      return answer('block のない報告')
    }
    if (view.prompt.includes('WORKER-REDACTED-EVIDENCE')) {
      return answer(workerAnswer('redacted-evidence', secret))
    }
    return answer('main report')
  })

  try {
    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([secret]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })

    try {
      assert.ok(host.runWorker !== undefined)
      const missing = 'worker report did not include structured evidence'
      const invalid = 'worker report included invalid structured evidence'
      for (const { requestId, content, reason } of [
        { requestId: 'no-block', content: 'WORKER-NO-BLOCK', reason: missing },
        { requestId: 'wrong-request', content: 'WORKER-WRONG-REQUEST', reason: invalid },
        { requestId: 'duplicate-block', content: 'WORKER-DUPLICATE-BLOCK', reason: invalid },
        { requestId: 'malformed-block', content: 'WORKER-MALFORMED-BLOCK', reason: invalid },
        { requestId: 'oversized-block', content: 'WORKER-OVERSIZED-BLOCK', reason: invalid },
      ]) {
        const result = await host.runWorker({ requestId, content, captureWorkEvidence: true })
        if (typeof result === 'string')
          assert.fail('runWorker が structured evidence を返さなかった')
        assert.equal(result.outcome, 'unknown')
        assert.deepEqual(result.workEvidence?.target, { kind: 'unknown', reason })
        assert.deepEqual(result.workEvidence?.verification, { status: 'unknown', reason })
        // 根拠が読めなくても、届いた報告は辿れるようにする
        assert.equal(result.workEvidence?.reportRef?.itemIds.length, 1)
      }

      const redacted = await host.runWorker({
        requestId: 'redacted-evidence',
        content: 'WORKER-REDACTED-EVIDENCE',
        captureWorkEvidence: true,
      })
      if (typeof redacted === 'string')
        assert.fail('runWorker が structured evidence を返さなかった')
      const serialized = JSON.stringify(redacted.workEvidence)
      assert.ok(serialized !== undefined)
      assert.doesNotMatch(serialized, /structured-evidence-secret/u)
      assert.equal(redacted.outcome, 'completed')
      assert.notEqual(redacted.workEvidence?.reportRef, null)
    } finally {
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
}, 30_000)

test('agent host: runWorker の使用量は child の作業だけを記録し、再接続しても重複しない', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  const workerAnswer = 'worker usage result'
  const mainAnswer = 'main report '.repeat(400)
  let workerCalls = 0

  models.script((view) => {
    if (view.prompt.includes('WORKER-USAGE-SCOPE')) {
      workerCalls += 1
      return answer(workerAnswer)
    }

    return answer(mainAnswer)
  })

  try {
    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })

    try {
      assert.ok(host.runWorker !== undefined)
      const first = await host.runWorker({
        requestId: 'usage-scope',
        content: 'WORKER-USAGE-SCOPE',
      })
      if (typeof first === 'string') assert.fail('runWorker が usage を返さなかった')

      assert.equal(first.outcome, 'completed')
      assert.deepEqual(first.modelUsage?.models, [`${models.model.provider}/${models.model.id}`])
      assert.equal(first.modelUsage?.outputTokens, Math.ceil(workerAnswer.length / 4))
      assert.ok((first.modelUsage?.totalTokens ?? 0) > (first.modelUsage?.outputTokens ?? 0))
      assert.notEqual(first.modelUsage?.outputTokens, Math.ceil(mainAnswer.length / 4))

      const resumed = await host.runWorker({
        requestId: 'usage-scope',
        content: 'WORKER-USAGE-SCOPE',
      })
      if (typeof resumed === 'string') assert.fail('runWorker の再接続で usage が返らなかった')
      assert.deepEqual(resumed, first)
      assert.equal(workerCalls, 1)
    } finally {
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
}, 30_000)

test('agent host: 失敗した worker でも provider が報告した usage は記録する', async () => {
  // usage が取れない場合の null は model-usage.test.ts で確かめる。faux は失敗応答にも入力の推定 usage を付ける
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  models.script((view) => {
    return view.prompt.includes('WORKER-USAGE-FAILED')
      ? modelError('faux provider failure')
      : answer('main report')
  })

  try {
    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })

    try {
      assert.ok(host.runWorker !== undefined)
      const result = await host.runWorker({
        requestId: 'usage-failed',
        content: 'WORKER-USAGE-FAILED',
      })
      if (typeof result === 'string') assert.fail('runWorker が usage を返さなかった')
      assert.equal(result.outcome, 'failed')
      assert.deepEqual(result.modelUsage?.models, [`${models.model.provider}/${models.model.id}`])
      assert.equal(result.modelUsage?.outputTokens, 0)
      assert.ok((result.modelUsage?.totalTokens ?? 0) > 0)
    } finally {
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
}, 30_000)

const COMPACT_SUMMARY = 'compact summary'

// 依頼の大きさで compaction を起こせる worker。要約 request は、compaction 専用モデル（summarizer）か、
// 専用モデルが無ければ会話のモデルに届く
async function makeCompactionWorker(summarize = async () => {}) {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  const summarizer = fauxProvider({
    provider: 'faux-compaction',
    models: [{ id: 'summary-model', contextWindow: 128_000, maxTokens: 12_000 }],
  })
  models.runtime.registerNativeProvider(summarizer.provider)
  await models.runtime.refresh({ allowNetwork: false })
  models.script(async (view) => {
    if (view.system.includes('context summarization assistant')) {
      await summarize()
      return answer(COMPACT_SUMMARY)
    }
    // compaction 後の child の context は要約から始まり、依頼の marker を含まない
    if (!view.prompt.includes('WORKER-USAGE') && !view.prompt.includes(COMPACT_SUMMARY)) {
      return answer('main report')
    }
    // 1 回目に tool を呼び、compaction の cut 候補（assistant entry）を作る
    return view.toolResults.length === 0
      ? toolCall('bash', { command: 'true' })
      : answer('worker answer')
  })

  async function open(input: { provider?: string; backgroundTokens?: number } = {}) {
    return await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      compaction: {
        provider: input.provider ?? 'faux-compaction',
        modelId: 'summary-model',
        thinkingLevel: 'low',
        // faux の contextWindow は 128,000。keepRecentTokens を小さくし、依頼の user entry ではなく tool 呼び出しの
        // assistant entry で cut させる（依頼だけの会話は要約できる範囲が無く compaction しない）
        policy: {
          reserveTokens: 16_384,
          keepRecentTokens: 1,
          backgroundTokens: input.backgroundTokens ?? 0,
        },
      },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })
  }

  return { fixture, models, summarizer, open }
}

// 111,616 token（contextWindow - reserveTokens）を超え、作業を止めて要約する依頼
const BLOCKING_COMPACTION_REQUEST = `WORKER-USAGE ${'x'.repeat(480_000)}`

test('agent host: worker の作業中に compaction があっても、要約 request の usage を合計に含める', async () => {
  for (const provider of ['faux-compaction', 'faux-missing']) {
    const { fixture, models, summarizer, open } = await makeCompactionWorker()
    const mainModel = `${models.model.provider}/${models.model.id}`
    summarizer.setResponses([answer(COMPACT_SUMMARY)])

    try {
      // 専用モデルが見つからない場合は、pi-durable が会話のモデルで要約する
      const host = await open({ provider })

      try {
        assert.ok(host.runWorker !== undefined)
        const plain = await host.runWorker({ requestId: 'plain', content: 'WORKER-USAGE' })
        const compacted = await host.runWorker({
          requestId: 'compacted',
          content: BLOCKING_COMPACTION_REQUEST,
        })
        if (typeof plain === 'string' || typeof compacted === 'string') {
          assert.fail('runWorker が usage を返さなかった')
        }

        assert.equal(compacted.outcome, 'completed')
        assert.equal(summarizer.state.callCount, provider === 'faux-compaction' ? 1 : 0)
        assert.ok(plain.modelUsage && compacted.modelUsage, provider)
        assert.deepEqual(plain.modelUsage.models, [mainModel])
        assert.deepEqual(
          compacted.modelUsage.models,
          provider === 'faux-compaction'
            ? ['faux-compaction/summary-model', mainModel]
            : [mainModel],
        )
        // 2 つの作業の応答は同じなので、出力の差は要約だけになる
        assert.equal(
          compacted.modelUsage.outputTokens - plain.modelUsage.outputTokens,
          Math.ceil(COMPACT_SUMMARY.length / 4),
        )
        // cache を使わない入力は要約 request だけ
        assert.ok(compacted.modelUsage.inputTokens - plain.modelUsage.inputTokens > 120_000)
      } finally {
        await host.close()
      }
    } finally {
      await removeTempFixture(fixture)
    }
  }
}, 30_000)

test('agent host: worker の終了時に要約がまだ実行中なら、使用量を unknown にする', async () => {
  const summarizing = Promise.withResolvers<void>()
  const { fixture, open } = await makeCompactionWorker(async () => {
    await summarizing.promise
  })

  try {
    // 51,616 token を超えると、作業を止めずに要約する
    const host = await open({ provider: 'faux-missing', backgroundTokens: 60_000 })

    try {
      assert.ok(host.runWorker !== undefined)
      const result = await host.runWorker({
        requestId: 'in-flight',
        content: `WORKER-USAGE ${'x'.repeat(220_000)}`,
      })
      if (typeof result === 'string') assert.fail('runWorker が usage を返さなかった')
      assert.equal(result.outcome, 'completed')
      assert.equal(result.modelUsage, null)
    } finally {
      summarizing.resolve()
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
}, 30_000)

test('agent host: 実行中に閉じた runWorker は、reopen 後に同じ requestId で同じ作業に繋ぎ直し、使用量を unknown にする', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  const prompts: string[] = []
  let release = false

  models.faux.setResponses(
    Array.from({ length: 12 }, () => {
      return async (context: { messages: unknown[] }, options?: { signal?: AbortSignal }) => {
        if (!JSON.stringify(context.messages).includes('WORKER-REQUEST')) {
          return answer('main が受けました')
        }

        prompts.push('worker')
        if (!release) {
          // provider と同じく、中断 signal で応答を打ち切る
          await new Promise<never>((_resolve, reject) => {
            options?.signal?.addEventListener(
              'abort',
              () => {
                reject(new Error('aborted'))
              },
              { once: true },
            )
          })
        }

        return answer('作業しました')
      }
    }),
  )

  async function open() {
    return await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })
  }

  try {
    const first = await open()
    const interrupted = first.runWorker?.({ requestId: 'r', content: 'WORKER-REQUEST' })
    assert.equal(
      await waitUntil(() => {
        return prompts.length === 1
      }, 10_000),
      true,
    )
    await first.close()
    await assert.rejects(async () => {
      await interrupted
    })

    release = true
    const second = await open()
    try {
      const result = await second.runWorker?.({ requestId: 'r', content: 'WORKER-REQUEST' })
      assert.equal(prompts.length, 2)
      // 停止時に実行中だった request の使用量は記録に残らない
      assert.ok(typeof result === 'object')
      assert.equal(result.modelUsage, null)
    } finally {
      await second.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
}, 30_000)

test('agent host: runWorker は回答に至らない作業を成功にせず、やり直さない', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  const reports: string[] = []

  models.script((view) => {
    if (view.prompt.includes('WORKER-FAIL') && !view.prompt.includes('の報告')) {
      return modelError('provider down')
    }

    return answer('受けました')
  })

  try {
    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      deliverReport: async (name) => {
        reports.push(name)
      },
      context: BACKGROUND_CONTEXT,
    })

    try {
      assert.ok(host.runWorker !== undefined)
      const input = { requestId: 'fail', content: 'WORKER-FAIL' }
      const first = await host.runWorker(input)
      assert.equal(typeof first === 'string' ? first : first.outcome, 'failed')
      // 同じ requestId は結末を返すだけで、副作用が起き得る作業を繰り返さない
      const resumed = await host.runWorker(input)
      assert.equal(typeof resumed === 'string' ? resumed : resumed.outcome, 'failed')
      assert.equal(new Set(reports).size, 1)
    } finally {
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
}, 30_000)

test('agent host: 実行中の作業 session が同じ状態のままなら、停滞を 1 回だけ知らせる', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  const stalls: string[] = []
  const release = Promise.withResolvers<void>()

  models.faux.setResponses(
    Array.from({ length: 6 }, () => {
      return async () => {
        await release.promise

        return answer('終わりました')
      }
    }),
  )

  try {
    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
      stallPollMs: 20,
      stallThresholdsMs: { tool: 100, model: 100, idle: 100 },
    })

    try {
      assert.ok(host.runWorker !== undefined)
      const result = await awaitAfter(
        host.runWorker({
          requestId: 'stall',
          content: 'WORKER-STALL',
          onStall: (stall) => {
            stalls.push(stall.kind)
          },
        }),
        async () => {
          await vi.waitFor(() => {
            assert.ok(stalls.length > 0)
          })
          await new Promise((resolve) => {
            setTimeout(resolve, 200)
          })
          assert.deepEqual(stalls, ['model_silent'])
          release.resolve()
        },
      )
      assert.equal(typeof result === 'string' ? result : result.outcome, 'completed')
    } finally {
      release.resolve()
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
}, 30_000)

test('agent host: 停滞を知らせた作業 session が動き出したら、解消を 1 回だけ知らせる', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  const toolReleasePath = path.join(fixture.devRoot, 'stall-tool-release')
  const modelRelease = Promise.withResolvers<void>()
  const events: string[] = []

  models.script(async (view) => {
    if (!view.prompt.includes('WORKER-RESUME')) {
      return answer('main report')
    }
    if (view.toolResults.length > 0) {
      return answer('終わりました')
    }
    await modelRelease.promise

    // file ができるまで終わらない tool。閾値より短いので、動いている間は停滞ではない
    return toolCall('bash', {
      command: `while [ ! -f ${toolReleasePath} ]; do sleep 0.02; done`,
    })
  })

  try {
    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
      stallPollMs: 20,
      stallThresholdsMs: { tool: 60_000, model: 300, idle: 60_000 },
    })

    try {
      assert.ok(host.runWorker !== undefined)
      const result = await awaitAfter(
        host.runWorker({
          requestId: 'stall-resume',
          content: 'WORKER-RESUME',
          onStall: (stall) => {
            events.push(stall.kind)
          },
          onStallResolved: () => {
            events.push('resolved')
          },
        }),
        async () => {
          await vi.waitFor(
            () => {
              assert.deepEqual(events, ['model_silent'])
            },
            { timeout: 10_000 },
          )
          // 停滞が続いている間は、解消を知らせない
          await new Promise((resolve) => {
            setTimeout(resolve, 100)
          })
          assert.deepEqual(events, ['model_silent'])

          modelRelease.resolve()
          await vi.waitFor(
            () => {
              assert.deepEqual(events, ['model_silent', 'resolved'])
            },
            { timeout: 10_000 },
          )
          await new Promise((resolve) => {
            setTimeout(resolve, 100)
          })
          assert.deepEqual(events, ['model_silent', 'resolved'])

          await fs.writeFile(toolReleasePath, '')
        },
      )
      assert.equal(typeof result === 'string' ? result : result.outcome, 'completed')
    } finally {
      modelRelease.resolve()
      await fs.writeFile(toolReleasePath, '')
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
}, 30_000)

test('agent host: 実行中の作業 session には追加の指示を差し込め、終了後は拒否する（steerWorker）', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  const release = Promise.withResolvers<void>()

  models.faux.setResponses(
    Array.from({ length: 6 }, () => {
      return async () => {
        await release.promise

        return answer('終わりました')
      }
    }),
  )

  try {
    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })

    try {
      assert.ok(host.runWorker !== undefined)
      assert.ok(host.steerWorker !== undefined)
      assert.equal(
        await host.steerWorker({ requestId: 'steer-unknown', content: '追加の指示' }),
        'not_found',
      )
      assert.equal(await host.steerWorker({ requestId: 'steer-1', content: '  ' }), 'empty')

      const result = await awaitAfter(
        host.runWorker({ requestId: 'steer-1', content: 'WORKER-STEER' }),
        async () => {
          // child が model 呼び出しに入るまで待つ（その間 task は実行中）
          await vi.waitFor(async () => {
            assert.equal(
              await host.steerWorker?.({
                requestId: 'steer-1',
                content: '方向性を見直してください',
              }),
              'accepted',
            )
          })
          // 同じ内容の再送は重複しない
          assert.equal(
            await host.steerWorker?.({ requestId: 'steer-1', content: '方向性を見直してください' }),
            'duplicate',
          )
          release.resolve()
        },
      )
      assert.equal(typeof result === 'string' ? result : result.outcome, 'completed')
      // 終了済みの作業には差し込まない
      assert.equal(
        await host.steerWorker({ requestId: 'steer-1', content: 'もう一度確認してください' }),
        'finished',
      )
    } finally {
      release.resolve()
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
}, 30_000)

test('agent host: 同時に届いた同じ追加指示は作業 session へ一度だけ受け付ける', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  const workerStarted = Promise.withResolvers<void>()
  const releaseWorker = Promise.withResolvers<void>()

  models.script(async (view) => {
    if (view.prompt.includes('WORKER-CONCURRENT-STEER')) {
      workerStarted.resolve()
      await releaseWorker.promise

      return answer('作業を継続します')
    }

    if (view.latestPrompt.includes('の報告')) {
      return answer('報告を受け付けました')
    }

    return answer('完了しました')
  })

  try {
    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })

    try {
      assert.ok(host.runWorker !== undefined)
      assert.ok(host.steerWorker !== undefined)
      const result = await awaitAfter(
        host.runWorker({
          requestId: 'steer-concurrent-duplicate',
          content: 'WORKER-CONCURRENT-STEER',
        }),
        async () => {
          await workerStarted.promise

          assert.deepEqual(
            await Promise.all([
              host.steerWorker?.({
                requestId: 'steer-concurrent-duplicate',
                content: '同じ追加指示',
              }),
              host.steerWorker?.({
                requestId: 'steer-concurrent-duplicate',
                content: '同じ追加指示',
              }),
            ]),
            ['accepted', 'duplicate'],
          )

          releaseWorker.resolve()
        },
      )
      assert.equal(typeof result === 'string' ? result : result.outcome, 'completed')
    } finally {
      releaseWorker.resolve()
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
}, 30_000)

function userTexts(messages: readonly Message[]) {
  return messages.flatMap((message) => {
    if (message.role !== 'user') return []

    return [
      typeof message.content === 'string'
        ? message.content
        : message.content
            .map((block) => {
              return block.type === 'text' ? block.text : ''
            })
            .join(''),
    ]
  })
}

test('agent host: 追加の指示は、host を開き直した後も、別の指示なら届き、同じ指示なら 1 回だけ届く', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  const release = Promise.withResolvers<void>()
  let started = 0
  let received: string[] = []

  models.faux.setResponses(
    Array.from({ length: 20 }, () => {
      return async (context: { messages: Message[] }, options?: { signal?: AbortSignal }) => {
        const texts = userTexts(context.messages)

        if (texts[0] !== 'WORKER-RESTART-STEER') return answer('報告を受け付けました')

        received = texts
        started += 1
        // 実際の provider と同じく、close の中断で reject する
        await Promise.race([
          release.promise,
          new Promise<never>((_resolve, reject) => {
            options?.signal?.addEventListener(
              'abort',
              () => {
                reject(new Error('aborted'))
              },
              { once: true },
            )
          }),
        ])

        return answer('対応しました')
      }
    }),
  )

  async function open() {
    return await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })
  }
  const work = { requestId: 'restart-steer', content: 'WORKER-RESTART-STEER' }

  try {
    const first = await open()
    const results: unknown[] = []
    assert.ok(first.runWorker !== undefined)
    await settleThen(
      assert.rejects(first.runWorker(work)),
      async () => {
        await waitUntil(() => {
          return started === 1
        }, 10_000)
        results.push(await first.steerWorker?.({ requestId: work.requestId, content: '指示A' }))
      },
      async (interrupted) => {
        await first.close()
        await interrupted
      },
    )

    const second = await open()
    try {
      assert.ok(second.runWorker !== undefined)
      const result = await awaitAfter(second.runWorker(work), async () => {
        await waitUntil(() => {
          return started === 2
        }, 10_000)
        for (const content of ['指示B', '指示A']) {
          results.push(await second.steerWorker?.({ requestId: work.requestId, content }))
        }
        release.resolve()
      })

      assert.deepEqual(received.toSorted(), ['WORKER-RESTART-STEER', '指示A', '指示B'])
      assert.deepEqual(results, ['accepted', 'accepted', 'duplicate'])
      assert.equal(typeof result === 'string' ? result : result.outcome, 'completed')
    } finally {
      release.resolve()
      await second.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
}, 30_000)

for (const late of [
  {
    title: '終わってから、その回答を報告する',
    respond: () => {
      return answer('追加の指示にも対応しました')
    },
    outcome: 'completed',
    report: /追加の指示にも対応しました/u,
  },
  {
    title: '失敗したら成功にせず、元の依頼の報告に失敗を添える',
    respond: () => {
      return modelError('fixture failure')
    },
    outcome: 'failed',
    report: /元の依頼が終わりました[\s\S]*追加の指示への対応は終わっていません/u,
  },
]) {
  test(`agent host: 最後の回答と入れ違いに届いた追加の指示への対応が${late.title}`, async () => {
    const fixture = await makeAgentFixture()
    const models = await createFauxModels(fixture)
    const answering = Promise.withResolvers<void>()
    const releaseAnswer = Promise.withResolvers<void>()
    const followUpStarted = Promise.withResolvers<void>()
    const releaseFollowUp = Promise.withResolvers<void>()
    const reports: string[] = []
    let finished = false

    models.script(async (view) => {
      if (view.prompt !== 'WORKER-LATE-STEER') {
        reports.push(view.latestPrompt)
        return answer('報告を受け付けました')
      }
      if (view.latestPrompt === '最後に届いた指示') {
        followUpStarted.resolve()
        await releaseFollowUp.promise
        return late.respond()
      }

      answering.resolve()
      await releaseAnswer.promise
      return answer('元の依頼が終わりました')
    })

    try {
      const host = await openArayaAgentHost({
        dataDir: fixture.dataDir,
        devRoot: fixture.devRoot,
        models: models.runtime,
        model: {
          provider: models.model.provider,
          modelId: models.model.id,
          thinkingLevel: 'medium',
        },
        redactor: createRedactor([]),
        deliverReport: async () => {},
        context: BACKGROUND_CONTEXT,
      })

      try {
        assert.ok(host.runWorker !== undefined)
        const result = await awaitAfter(
          host.runWorker({ requestId: 'late-steer', content: 'WORKER-LATE-STEER' }).finally(() => {
            finished = true
          }),
          async () => {
            await answering.promise
            await host.steerWorker?.({ requestId: 'late-steer', content: '最後に届いた指示' })
            releaseAnswer.resolve()
            await followUpStarted.promise
            await new Promise((resolve) => {
              setTimeout(resolve, 300)
            })
            assert.deepEqual({ finished, reports }, { finished: false, reports: [] })
            releaseFollowUp.resolve()
          },
        )

        assert.equal(typeof result === 'string' ? result : result.outcome, late.outcome)
        assert.equal(reports.length, 1)
        assert.match(reports[0] ?? '', late.report)
      } finally {
        releaseAnswer.resolve()
        releaseFollowUp.resolve()
        await host.close()
      }
    } finally {
      await removeTempFixture(fixture)
    }
  }, 30_000)
}

test('agent host: 最後の回答と入れ違いに届いた追加の指示へ対応している間も、作業を止められる', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  const answering = Promise.withResolvers<void>()
  const releaseAnswer = Promise.withResolvers<void>()
  const followUpStarted = Promise.withResolvers<void>()
  let followUpStopped = false

  models.faux.setResponses(
    Array.from({ length: 10 }, () => {
      return async (context: { messages: Message[] }, options?: { signal?: AbortSignal }) => {
        if (userTexts(context.messages).at(-1) !== '最後に届いた指示') {
          answering.resolve()
          await releaseAnswer.promise
          return answer('元の依頼が終わりました')
        }

        followUpStarted.resolve()
        return await new Promise<never>((_resolve, reject) => {
          options?.signal?.addEventListener(
            'abort',
            () => {
              followUpStopped = true
              reject(new Error('aborted'))
            },
            { once: true },
          )
        })
      }
    }),
  )

  try {
    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })

    try {
      assert.ok(host.runWorker !== undefined && host.stop !== undefined)
      const result = await awaitAfter(
        host.runWorker({ requestId: 'late-stop', content: 'WORKER-LATE-STOP' }),
        async () => {
          await answering.promise
          await host.steerWorker?.({ requestId: 'late-stop', content: '最後に届いた指示' })
          releaseAnswer.resolve()
          await followUpStarted.promise
          await host.stop?.()
        },
      )

      assert.equal(typeof result === 'string' ? result : result.outcome, 'stopped')
      assert.equal(followUpStopped, true)
    } finally {
      releaseAnswer.resolve()
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
}, 30_000)

test('agent host: 作業 session の shell は本体の checkout の branch を切り替えられない', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  const repo = path.join(fixture.devRoot, 'repo')
  const results: string[] = []
  execFileSync('git', ['init', '-q', '-b', 'main', repo])

  models.script((view) => {
    if (view.prompt.includes('の報告')) {
      return answer('受けました')
    }
    if (view.toolResults.length > 0) {
      results.push(JSON.stringify(view.toolResults))
      return answer('終わりました')
    }

    return toolCall('bash', { command: 'git -C repo switch -c patrol' })
  })

  try {
    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
      shellPath: process.env.PATH,
    })

    try {
      assert.ok(host.runWorker !== undefined)
      await host.runWorker({ requestId: 'guard', content: 'WORKER-GIT' })
      assert.match(results.join(''), /本体の checkout/u)
      assert.equal(
        String(execFileSync('git', ['-C', repo, 'symbolic-ref', '--short', 'HEAD'])).trim(),
        'main',
      )
    } finally {
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
}, 30_000)
