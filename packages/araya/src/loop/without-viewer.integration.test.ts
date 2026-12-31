// 画面を開いている人がいなくても、通知が届かなくても Loop が進むことと、送り直した通知が重複しないことを
// 確かめる。組み立ては本番と同じ main を使い、agent の session と外部 command だけを差し替える
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { removeTempFixture } from '../../test/support/temp-fixture-removal.ts'
import type { ArayaAgentSession } from '../agent/host.ts'
import { main, type MainDependencies } from '../main.ts'
import { createNotificationStore } from '../notifications/store.ts'
import { defaultSettings, defaultState, type LoopState } from './model.ts'
import { readLoopState, updateLoopState, writeLoopState } from './store.ts'

type RunWorker = NonNullable<ArayaAgentSession['runWorker']>
type LoopProgress = {
  state: LoopState
  logs: readonly Record<string, unknown>[]
  // 作業 session へ渡した依頼の ID
  works: readonly string[]
}

const PATROL_NOTICE = 'loop goal 定期巡査を作業 session に渡しました'
const DIGEST_NOTICE = 'loop digest 2026-11-19'
const MAIN_ANSWER = 'main 会話の応答'

// 巡査と digest の期限が来ている状態から始める
async function withLoopFixture(run: (dataDir: string) => Promise<void>) {
  const dataDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'araya-no-viewer-')))

  try {
    await writeLoopState(dataDir, {
      ...defaultState(),
      settings: {
        ...defaultSettings(),
        enabled: true,
        tickMinutes: 5,
        digestHourUtc: 9,
        goalPatrolMinutes: 60,
      },
      goals: [
        {
          key: 'docs-upkeep',
          objective: '文書を最新に保つ',
          scope: ['docs'],
          constraints: [],
          status: 'active',
          createdAt: '2026-11-19T00:00:00.000Z',
          updatedAt: '2026-11-19T00:00:00.000Z',
          reviewAt: null,
          lastPatrolAt: null,
        },
      ],
    })
    await run(dataDir)
  } finally {
    await removeTempFixture({ root: dataDir })
  }
}

// from の時刻から process を動かし、until を満たしたら止める
async function runAraya(
  dataDir: string,
  input: {
    from: string
    until: (progress: LoopProgress) => boolean
    env?: MainDependencies['env']
    discord?: MainDependencies['discord']
    runWorker?: RunWorker
  },
) {
  const controller = new AbortController()
  const logs: Record<string, unknown>[] = []
  const works: string[] = []
  // main 会話へ渡した通知の ID
  const submissions: string[] = []
  const offsetMs = Date.parse(input.from) - Date.now()
  const running = main({
    dataDir,
    env: { HOME: dataDir, ...input.env },
    stopSignal: controller.signal,
    nowMs: () => {
      return Date.now() + offsetMs
    },
    log: (entry) => {
      logs.push(entry)
    },
    discord: {
      verifyUnit: false,
      loopPollMs: 20,
      loopRunCommand: async () => {
        return {
          exitCode: 0,
          signal: null,
          stdout: '',
          stderr: '',
          stdoutBytes: 0,
          stderrBytes: 0,
          terminationReason: undefined,
          terminationConfirmed: true,
        }
      },
      ...input.discord,
    },
    createChatSession: async () => {
      return {
        describe: () => {
          return { conversationId: 1 }
        },
        async submit(_content, requestId) {
          submissions.push(requestId)

          return MAIN_ANSWER
        },
        async loopDecide() {
          return {
            text: 'DECISION: noop\nREASON: 変化なし',
            conversationId: 2,
            conversationReads: { calls: 0, entries: 0, chars: 0 },
          }
        },
        async runWorker(request) {
          works.push(request.requestId)

          if (input.runWorker !== undefined) return await input.runWorker(request)

          return {
            outcome: 'completed',
            modelUsage: null,
            workEvidence: {
              target: { kind: 'revision', value: 'synthetic-revision' },
              verification: { status: 'passed', method: 'test', result: 'ok' },
              reportRef: { conversationId: 3, itemIds: ['3:1'] },
            },
          }
        },
        async reset() {},
        async close() {},
      }
    },
  })
  let exitCode: number | undefined

  try {
    const deadline = Date.now() + 20_000

    while (!input.until({ state: await readLoopState(dataDir), logs, works })) {
      assert.ok(Date.now() < deadline, `Loop が進まない: ${JSON.stringify(logs.slice(-20))}`)
      await new Promise((resolve) => {
        setTimeout(resolve, 20)
      })
    }
  } finally {
    controller.abort('test finished')
    exitCode = await running
  }

  assert.equal(exitCode, 0)

  return { logs, submissions, works }
}

function isPatrolled(state: LoopState) {
  return state.goals.every((goal) => {
    return goal.lastPatrolAt !== null
  })
}

// 巡査の作業、判断、digest がすべて終わった
function isAllDone({ state }: LoopProgress) {
  return isPatrolled(state) && state.runs.length > 0 && state.loop.lastDigestAt !== null
}

// 後から画面を開いたときに読める通知の書き出し。保存期間があるので、同じ日の時刻で読む
async function readNoticeHeads(dataDir: string) {
  const { events } = await createNotificationStore(dataDir, {
    nowMs: () => {
      return Date.parse('2026-11-19T10:00:00.000Z')
    },
  }).history(null, 100)

  return events
    .map((event) => {
      return event.body.split(/[（\n]/u)[0]
    })
    .toSorted()
}

test('loop: 画面も Discord も無くても巡査と判断が進み、通知は履歴に 1 件ずつ残る', async () => {
  await withLoopFixture(async (dataDir) => {
    const { works } = await runAraya(dataDir, {
      from: '2026-11-19T09:00:00.000Z',
      until: isAllDone,
    })

    assert.equal(works.length, 1)
    assert.deepEqual(await readNoticeHeads(dataDir), [DIGEST_NOTICE, PATROL_NOTICE, MAIN_ANSWER])
  })
})

test('loop: Discord に接続できなくても巡査と判断が進み、通知は履歴に 1 件ずつ残る', async () => {
  await withLoopFixture(async (dataDir) => {
    const { logs, works } = await runAraya(dataDir, {
      from: '2026-11-19T09:00:00.000Z',
      until: isAllDone,
      env: {
        ARAYA_DISCORD_BOT_TOKEN: 'synthetic-token',
        ARAYA_DISCORD_APPLICATION_ID: '12345678901234567',
        ARAYA_DISCORD_GUILD_ID: '22345678901234567',
        ARAYA_DISCORD_CHANNEL_ID: '32345678901234567',
        ARAYA_DISCORD_ALLOWED_USER_IDS: '42345678901234567',
      },
      discord: {
        pollMs: 10,
        fetch: async () => {
          return new Response(null, { status: 503 })
        },
        createGateway: async () => {
          throw new Error('synthetic gateway failure')
        },
      },
    })

    assert.ok(
      logs.some((entry) => {
        return entry.type === 'discord_degraded'
      }),
    )
    assert.equal(works.length, 1)
    assert.deepEqual(await readNoticeHeads(dataDir), [DIGEST_NOTICE, PATROL_NOTICE, MAIN_ANSWER])
  })
})

test('loop: 通知を保存できない間も巡査と判断は進み、直った後に digest を 1 回だけ送り直す', async () => {
  await withLoopFixture(async (dataDir) => {
    // 履歴と退避先の directory を作れないので、通知をどこにも受け付けられない
    const blocker = path.join(dataDir, 'notifications')
    await fs.writeFile(blocker, '')
    const outage = await runAraya(dataDir, {
      from: '2026-11-19T09:00:00.000Z',
      until: ({ state, logs }) => {
        return (
          isPatrolled(state) &&
          state.runs.length > 0 &&
          logs.some((entry) => {
            return entry.type === 'loop_digest' && entry.sent === false
          })
        )
      },
    })

    assert.equal(outage.works.length, 1)
    assert.equal(outage.submissions.length, 1)
    assert.equal((await readLoopState(dataDir)).loop.lastDigestAt, null)

    await fs.rm(blocker)
    const recovered = await runAraya(dataDir, {
      from: '2026-11-19T09:07:00.000Z',
      until: ({ state }) => {
        return state.loop.lastDigestAt !== null
      },
    })

    // 終わった作業はやり直さない。main 会話へは同じ ID で渡すので、digest の turn は増えない
    assert.deepEqual(recovered.works, [])
    assert.deepEqual(recovered.submissions, outage.submissions)
    assert.deepEqual(await readNoticeHeads(dataDir), [DIGEST_NOTICE, MAIN_ANSWER])
  })
})

test('loop: 作業の途中で再起動しても同じ依頼に戻り、開始の通知は 1 件のままになる', async () => {
  await withLoopFixture(async (dataDir) => {
    const interrupted = await runAraya(dataDir, {
      from: '2026-11-19T09:00:00.000Z',
      runWorker: () => {
        // 作業が終わる前に process が止まる
        return new Promise(() => {})
      },
      until: ({ state, works }) => {
        return works.length > 0 && state.loop.lastDigestAt !== null
      },
    })

    assert.equal(isPatrolled(await readLoopState(dataDir)), false)

    const resumed = await runAraya(dataDir, {
      from: '2026-11-19T09:07:00.000Z',
      until: isAllDone,
    })

    assert.equal(interrupted.works.length, 1)
    assert.deepEqual(resumed.works, interrupted.works)
    // 2 度目の開始の通知は、拒否されたのではなく、同じ通知として受け付けられている
    assert.ok(
      !resumed.logs.some((entry) => {
        return entry.type === 'loop_notice_publish_failed'
      }),
    )
    assert.deepEqual(await readNoticeHeads(dataDir), [DIGEST_NOTICE, PATROL_NOTICE, MAIN_ANSWER])
  })
})

test('loop: digest を送信済みと記録する前に止まり、再起動までに内容が変わっても、2 通目を出さない', async () => {
  await withLoopFixture(async (dataDir) => {
    const { submissions } = await runAraya(dataDir, {
      from: '2026-11-19T09:00:00.000Z',
      until: isAllDone,
    })

    await updateLoopState(dataDir, (state) => {
      state.loop.lastDigestAt = null
    })

    const restarted = await runAraya(dataDir, {
      from: '2026-11-19T09:07:00.000Z',
      until: ({ state, logs }) => {
        // 判断が増えたので、digest に載る回数も変わる
        return (
          state.runs.length > 1 &&
          logs.some((entry) => {
            return entry.type === 'loop_digest'
          })
        )
      },
    })

    assert.deepEqual(restarted.submissions, submissions)
    assert.deepEqual(await readNoticeHeads(dataDir), [DIGEST_NOTICE, PATROL_NOTICE, MAIN_ANSWER])
  })
})
