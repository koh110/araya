import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { runProjectActionIntakeCycle } from './project-action-intake.ts'
import { openProjectActionStore, projectActionStorePath } from './project-actions.ts'
import { defaultState, type LoopGoal } from './model.ts'
import { updateLoopState, writeLoopState } from './store.ts'
import type { BoundedCommandOptions, BoundedProcessResult } from '../infrastructure/process.ts'
import type { ProjectActionIntakeDeps } from './project-action-intake.ts'

const NOW_MS = Date.parse('2026-12-28T07:00:00.000Z')
const BOARD = 'example/1'
const ITEM_ID = 'PVTI_1'
const ISSUE_URL = 'https://github.com/example/repo/issues/55'
const SECOND_ISSUE_URL = 'https://github.com/example/repo/issues/56'

function ghResult(stdout: string, exitCode: number | null = 0): BoundedProcessResult {
  return {
    exitCode,
    signal: null,
    stdout,
    stderr: '',
    stdoutBytes: Buffer.byteLength(stdout),
    stderrBytes: 0,
    terminationReason: undefined,
    terminationConfirmed: false,
  }
}

function boardJson(totalCount = 1, multiple = false) {
  return JSON.stringify({
    totalCount,
    items: [
      {
        id: ITEM_ID,
        title: '作業する',
        status: 'In Progress',
        content: { type: 'Issue', url: ISSUE_URL, body: '本文' },
      },
      ...(multiple
        ? [
            {
              id: 'PVTI_2',
              title: '次の作業',
              status: 'In Progress',
              content: { type: 'Issue', url: SECOND_ISSUE_URL, body: '本文' },
            },
          ]
        : []),
    ],
  })
}

function issueJson(url = ISSUE_URL, updatedAt = '2026-12-28T06:48:57Z') {
  return JSON.stringify({
    url,
    state: 'OPEN',
    title: '作業する',
    body: '本文',
    updatedAt,
    comments: [],
  })
}

function goalFixture(overrides: Partial<LoopGoal> = {}): LoopGoal {
  return {
    key: 'goal-1',
    objective: 'Project の進行中項目を進める',
    scope: [`ghproject:${BOARD}`],
    constraints: ['merge・deploy・外部送信はしない'],
    status: 'active',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    reviewAt: null,
    lastPatrolAt: null,
    ...overrides,
  }
}

async function seedState(
  dataDir: string,
  settings: { enabled?: boolean; mode?: 'dry_run' | 'active'; autoDispatch?: boolean },
  goals: LoopGoal[],
) {
  await writeLoopState(dataDir, defaultState())
  await updateLoopState(dataDir, (state) => {
    state.settings.enabled = settings.enabled ?? true
    state.settings.mode = settings.mode ?? 'active'
    state.settings.autoDispatch = settings.autoDispatch ?? true
    state.goals = goals
  })
}

type Harness = {
  dataDir: string
  logs: Record<string, unknown>[]
  ghCalls: string[][]
  issueViews: number
  decideCalls: { prompt: string; requestId: string }[]
  workCalls: { requestId: string; content: string; notice: string; goalKeys: readonly string[] }[]
  deps: ProjectActionIntakeDeps
}

function makeHarness(
  options: {
    decide?: (call: number) => string | Promise<string>
    workOutcome?: string
    totalCount?: number | ((call: number) => number)
    multiple?: boolean
    issueFailOnView?: number
    issueUpdatedAt?: (view: number) => string
    decideThrows?: boolean
  } = {},
): Harness {
  const harness: Omit<Harness, 'deps'> = {
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'project-action-intake-')),
    logs: [],
    ghCalls: [],
    issueViews: 0,
    decideCalls: [],
    workCalls: [],
  }
  const runCommand = async (
    command: string,
    args: readonly string[],
    _options: BoundedCommandOptions,
  ): Promise<BoundedProcessResult> => {
    harness.ghCalls.push([command, ...args])
    if (args[0] === 'project') {
      const call = harness.ghCalls.filter((entry) => {
        return entry[1] === 'project'
      }).length
      const totalCount =
        typeof options.totalCount === 'function'
          ? options.totalCount(call)
          : (options.totalCount ?? (options.multiple === true ? 2 : 1))
      return ghResult(boardJson(totalCount, options.multiple))
    }
    if (args[0] === 'issue') {
      harness.issueViews += 1
      if (options.issueFailOnView === harness.issueViews) return ghResult('', 1)
      return ghResult(
        issueJson(args[2], options.issueUpdatedAt?.(harness.issueViews) ?? '2026-12-28T06:48:57Z'),
      )
    }
    throw new Error(`unexpected command: ${command} ${args.join(' ')}`)
  }
  const decideReview: ProjectActionIntakeDeps['decideReview'] = async (input) => {
    harness.decideCalls.push(input)
    if (options.decideThrows === true) throw new Error('decide failed')
    return (
      (await options.decide?.(harness.decideCalls.length)) ??
      JSON.stringify({
        decision: 'work',
        reason: '作業できる',
        task: '矢印の処理を実装する',
      })
    )
  }
  const runWork: ProjectActionIntakeDeps['runWork'] = async (input) => {
    harness.workCalls.push(input)
    return { outcome: options.workOutcome ?? 'completed' }
  }
  return {
    ...harness,
    deps: {
      dataDir: harness.dataDir,
      nowMs: () => {
        return NOW_MS
      },
      log: (entry: Record<string, unknown>) => {
        harness.logs.push(entry)
      },
      runCommand,
      decideReview,
      runWork,
    },
  }
}

async function readRecords(dataDir: string) {
  const store = openProjectActionStore(projectActionStorePath(dataDir))
  try {
    return store.list()
  } finally {
    store.close()
  }
}

test('loop が無効なら board も source も取得せず disabled を返す', async () => {
  const harness = makeHarness()
  await seedState(harness.dataDir, { enabled: false }, [goalFixture()])

  const result = await runProjectActionIntakeCycle(harness.deps)

  assert.equal(result.status, 'disabled')
  assert.deepEqual(harness.ghCalls, [])
  assert.equal(fs.existsSync(projectActionStorePath(harness.dataDir)), false)
})

test('work 判断は source を再照合してから worker へ dispatch し完了する', async () => {
  const harness = makeHarness()
  await seedState(harness.dataDir, {}, [goalFixture()])

  const result = await runProjectActionIntakeCycle(harness.deps)

  assert.equal(result.status, 'ok')
  assert.equal(harness.workCalls.length, 1)
  assert.match(harness.workCalls[0]?.content ?? '', /矢印の処理を実装する/)
  assert.match(harness.workCalls[0]?.content ?? '', new RegExp(ISSUE_URL.replace(/\//gu, '\\/')))
  assert.deepEqual(harness.workCalls[0]?.goalKeys, ['goal-1'])
  const [record] = await readRecords(harness.dataDir)
  assert.equal(record?.state, 'completed')
})

test('ask_human 判断は awaiting_human に留め worker へ渡さない', async () => {
  const harness = makeHarness({
    decide: () => {
      return JSON.stringify({
        decision: 'ask_human',
        reason: '判断が必要',
        question: {
          ask: '矢印をどう扱いますか?',
          context: 'コメントに方針が未定',
          choices: [
            { id: 'keep', label: '残す', meaning: '矢印を残す' },
            { id: 'drop', label: '消す', meaning: '矢印を消す' },
          ],
        },
      })
    },
  })
  await seedState(harness.dataDir, {}, [goalFixture()])

  await runProjectActionIntakeCycle(harness.deps)

  assert.equal(harness.workCalls.length, 0)
  const [record] = await readRecords(harness.dataDir)
  assert.equal(record?.state, 'awaiting_human')
})

test('work dispatch 直前に source が変われば queued へ戻し worker へ渡さない', async () => {
  const harness = makeHarness({
    issueUpdatedAt: (view) => {
      return view === 1 ? '2026-12-28T06:48:57Z' : '2026-12-28T06:50:00Z'
    },
  })
  await seedState(harness.dataDir, {}, [goalFixture()])

  await runProjectActionIntakeCycle(harness.deps)

  assert.equal(harness.workCalls.length, 0)
  const [record] = await readRecords(harness.dataDir)
  assert.equal(record?.state, 'queued')
})

test('dry_run では review だけを行い work を dispatch しない', async () => {
  const harness = makeHarness()
  await seedState(harness.dataDir, { mode: 'dry_run' }, [goalFixture()])

  await runProjectActionIntakeCycle(harness.deps)

  assert.equal(harness.workCalls.length, 0)
  const [record] = await readRecords(harness.dataDir)
  assert.equal(record?.state, 'ready')
})

test('board が全件取れなければ sync せず record を作らない', async () => {
  const harness = makeHarness({ totalCount: 2 })
  await seedState(harness.dataDir, {}, [goalFixture()])

  const result = await runProjectActionIntakeCycle(harness.deps)

  assert.equal(result.status, 'ok')
  assert.deepEqual(await readRecords(harness.dataDir), [])
})

test('一部boardの再取得が不完全ならその保存済みitemは止め、別boardの作業は進める', async () => {
  const harness = makeHarness()
  const runCommand = harness.deps.runCommand
  if (runCommand === undefined) throw new Error('runCommand missing')
  let firstBoardReads = 0
  harness.deps.runCommand = async (command, args, options) => {
    if (args[0] === 'project' && args[2] === '1') {
      firstBoardReads += 1
      if (firstBoardReads === 2) return ghResult(boardJson(2))
    }
    return await runCommand(command, args, options)
  }
  await seedState(harness.dataDir, { mode: 'dry_run' }, [
    goalFixture(),
    goalFixture({ key: 'goal-2', scope: ['ghproject:example/2'] }),
  ])
  await runProjectActionIntakeCycle(harness.deps)
  await updateLoopState(harness.dataDir, (state) => {
    state.settings.mode = 'active'
  })

  const result = await runProjectActionIntakeCycle(harness.deps)

  assert.equal(result.boardsSynced, 1)
  assert.equal(result.works, 1)
  assert.deepEqual(harness.workCalls[0]?.goalKeys, ['goal-2'])
  const records = await readRecords(harness.dataDir)
  assert.equal(
    records.find((record) => {
      return record.board === 'example/1'
    })?.state,
    'ready',
  )
  assert.equal(
    records.find((record) => {
      return record.board === 'example/2'
    })?.state,
    'completed',
  )
})

test('review 判断が失敗したら reviewing を残さず queued へ戻す', async () => {
  const harness = makeHarness({ decideThrows: true })
  await seedState(harness.dataDir, {}, [goalFixture()])

  await runProjectActionIntakeCycle(harness.deps)

  const [record] = await readRecords(harness.dataDir)
  assert.equal(record?.state, 'queued')
  assert.equal(record?.requestId, null)
})

test('一つのreview失敗が同じcycleの他itemを飢餓状態にしない', async () => {
  const harness = makeHarness({ multiple: true, decideThrows: true })
  await seedState(harness.dataDir, {}, [goalFixture()])

  await runProjectActionIntakeCycle(harness.deps)

  assert.equal(harness.decideCalls.length, 2)
  assert.notEqual(harness.decideCalls[0]?.requestId, harness.decideCalls[1]?.requestId)
})

test('source再読が失敗したitemを、別itemの検証結果でclaimしない', async () => {
  const harness = makeHarness({ multiple: true, issueFailOnView: 3 })
  await seedState(harness.dataDir, {}, [goalFixture()])

  await runProjectActionIntakeCycle(harness.deps)

  assert.equal(harness.workCalls.length, 1)
  assert.match(harness.workCalls[0]?.content ?? '', /issues\/56/u)
  const records = await readRecords(harness.dataDir)
  assert.equal(
    records.find((record) => {
      return record.id === ITEM_ID
    })?.state,
    'ready',
  )
})

test('一度同期済みのready itemも、boardの次回取得が不完全ならdispatchしない', async () => {
  const harness = makeHarness({
    totalCount: (call) => {
      return call === 1 ? 1 : 2
    },
  })
  await seedState(harness.dataDir, { mode: 'dry_run' }, [goalFixture()])
  await runProjectActionIntakeCycle(harness.deps)
  await updateLoopState(harness.dataDir, (state) => {
    state.settings.mode = 'active'
  })

  await runProjectActionIntakeCycle(harness.deps)

  assert.equal(harness.workCalls.length, 0)
  assert.equal((await readRecords(harness.dataDir))[0]?.state, 'ready')
})

test('人間回答は空のtaskで実行せず、回答を踏まえたreviewで作業を決め直す', async () => {
  const harness = makeHarness({
    decide: (call) => {
      return call === 1
        ? JSON.stringify({
            decision: 'ask_human',
            reason: '判断が必要',
            question: {
              ask: '矢印を残しますか?',
              context: '進行方針',
              choices: [
                { id: 'keep', label: '残す', meaning: '矢印を残す' },
                { id: 'drop', label: '消す', meaning: '矢印を消す' },
              ],
            },
          })
        : JSON.stringify({ decision: 'work', reason: '回答済み', task: '残す方針で矢印を実装する' })
    },
  })
  await seedState(harness.dataDir, {}, [goalFixture()])
  await runProjectActionIntakeCycle(harness.deps)
  const record = (await readRecords(harness.dataDir))[0]
  if (record?.question === null || record?.question === undefined)
    throw new Error('question missing')
  const store = openProjectActionStore(projectActionStorePath(harness.dataDir))
  try {
    store.answer({
      key: record.key,
      revision: record.revision,
      questionId: record.question.id,
      requestId: 'answer-1',
      choiceId: 'keep',
      text: '',
      nowMs: NOW_MS,
    })
  } finally {
    store.close()
  }

  await runProjectActionIntakeCycle(harness.deps)

  assert.equal(harness.decideCalls.length, 2)
  assert.match(harness.decideCalls[1]?.prompt ?? '', /keep/u)
  assert.equal(harness.workCalls.length, 1)
  assert.match(harness.workCalls[0]?.content ?? '', /残す方針で矢印を実装する/u)
})

test('再起動後のin_progressは同じrequestIdでdurable workerへ再接続する', async () => {
  const harness = makeHarness()
  await seedState(harness.dataDir, { mode: 'dry_run' }, [goalFixture()])
  await runProjectActionIntakeCycle(harness.deps)
  const store = openProjectActionStore(projectActionStorePath(harness.dataDir))
  let requestId: string | null = null
  try {
    const work = store.claimWork(NOW_MS)
    requestId = work?.requestId ?? null
  } finally {
    store.close()
  }
  if (requestId === null) throw new Error('request ID missing')
  await updateLoopState(harness.dataDir, (state) => {
    state.settings.mode = 'active'
  })

  await runProjectActionIntakeCycle(harness.deps)

  assert.equal(harness.workCalls[0]?.requestId, requestId)
  assert.equal((await readRecords(harness.dataDir))[0]?.state, 'completed')
})

test('再起動後のreviewingは同じrequestIdでreviewを再開する', async () => {
  const harness = makeHarness()
  await seedState(harness.dataDir, { mode: 'dry_run' }, [goalFixture()])
  harness.deps.maxReviewsPerCycle = 0
  await runProjectActionIntakeCycle(harness.deps)
  const store = openProjectActionStore(projectActionStorePath(harness.dataDir))
  let requestId: string | null = null
  try {
    requestId = store.claimReview(NOW_MS)?.requestId ?? null
  } finally {
    store.close()
  }
  if (requestId === null) throw new Error('request ID missing')
  harness.deps.maxReviewsPerCycle = 3
  await runProjectActionIntakeCycle(harness.deps)

  assert.equal(harness.decideCalls[0]?.requestId, requestId)
  assert.equal((await readRecords(harness.dataDir))[0]?.state, 'ready')
})

test('回答後のsource変更では旧回答をworkerへ渡さず再reviewする', async () => {
  const harness = makeHarness({
    issueUpdatedAt: (view) => {
      return view === 1 ? '2026-12-28T06:48:57Z' : '2026-12-28T06:50:00Z'
    },
    decide: () => {
      return JSON.stringify({
        decision: 'ask_human',
        reason: '判断が必要',
        question: {
          ask: '矢印を残しますか?',
          context: '進行方針',
          choices: [
            { id: 'keep', label: '残す', meaning: '矢印を残す' },
            { id: 'drop', label: '消す', meaning: '矢印を消す' },
          ],
        },
      })
    },
  })
  await seedState(harness.dataDir, {}, [goalFixture()])
  await runProjectActionIntakeCycle(harness.deps)
  const record = (await readRecords(harness.dataDir))[0]
  if (record?.question === null || record?.question === undefined)
    throw new Error('question missing')
  const store = openProjectActionStore(projectActionStorePath(harness.dataDir))
  try {
    store.answer({
      key: record.key,
      revision: record.revision,
      questionId: record.question.id,
      requestId: 'answer-1',
      choiceId: 'keep',
      text: '',
      nowMs: NOW_MS,
    })
  } finally {
    store.close()
  }

  await runProjectActionIntakeCycle(harness.deps)

  assert.equal(harness.decideCalls.length, 1)
  assert.equal(harness.workCalls.length, 0)
  const updated = (await readRecords(harness.dataDir))[0]
  assert.equal(updated?.state, 'queued')
  assert.equal(updated?.answer, null)
})
