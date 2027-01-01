import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test, vi } from 'vite-plus/test'

import { createRedactor } from '../infrastructure/redaction.ts'
import { typed } from '../typed.ts'
import {
  defaultState,
  goalPatrolKeyOf,
  isLoopStateShape,
  MAX_INJECTS_KEPT,
  type LoopGoal,
  type LoopInjectRequest,
  type LoopRun,
  type LoopSettings,
  type LoopState,
} from './model.ts'
import { loopStateFilePath, writeLoopState } from './store.ts'
import { createLoop } from './tick.ts'

// 次に起きる時刻を決める nextWakeDelayMs と、起きたときに動く条件を見る tickOnce などは、別の関数になっている。
// 条件が食い違うと、「今すぐ動ける」と数えたまま何もせず、寝ずに回り続ける。個別の test では
// 組み合わせの漏れに気付けないので、state と配送の成否を総当たりし、どこから始めても寝ることを確かめる

const NOW_MS = new Date('2026-11-19T09:00:00.000Z').getTime()
const TEN_MINUTES_AGO = '2026-11-19T08:50:00.000Z'
const LONG_AGO = '2026-11-18T00:00:00.000Z'

// 寝る時間の上限を組み合わせごとに変え、どの Loop が寝たかを setTimeout の引数で見分ける。
// state の lock が使う timer（最長 15 秒）とは重ならず、どの組み合わせの次の期限よりも短い値にする
const SLEEP_BASE_MS = 20_000
// 時計を読む回数がこれを超えたら、寝ずに回り続けているとみなす。寝る Loop は 30 回ほどで落ち着く
const CLOCK_READ_LIMIT = 200
const CONCURRENCY = 16

function goalFixture(key: string, overrides: Partial<LoopGoal> = {}) {
  return typed<LoopGoal>({
    key,
    objective: '総当たりの goal',
    scope: ['github:example/repo'],
    constraints: [],
    status: 'active',
    createdAt: LONG_AGO,
    updatedAt: '2026-11-19T08:59:00.000Z',
    reviewAt: null,
    lastPatrolAt: null,
    ...overrides,
  })
}

function requestFixture(key: string, overrides: Partial<LoopInjectRequest> = {}) {
  return typed<LoopInjectRequest>({
    key,
    requestId: key,
    proposalKey: '0123456789abcdef',
    patrolGoalKey: null,
    goalKeys: ['goal-a'],
    decision: 'dispatch',
    authorizedBy: 'human',
    authorizedAt: TEN_MINUTES_AGO,
    status: 'pending',
    createdAt: TEN_MINUTES_AGO,
    updatedAt: TEN_MINUTES_AGO,
    attempts: 0,
    injectedAt: null,
    lastError: null,
    deliveredEvidenceKey: null,
    verificationAcknowledgedAt: null,
    ...overrides,
  })
}

function runFixture(plannedAt: string) {
  return typed<LoopRun>({
    occurrenceKey: `loop:${plannedAt}`,
    source: 'model',
    plannedAt,
    decidedAt: plannedAt,
    decision: 'noop',
    reason: '観測に変化がない',
    summary: '',
    goalKeys: ['goal-a'],
    missedOccurrences: 0,
    dispatched: false,
    observedRepos: [],
    observationGaps: [],
    conversationReads: { calls: 0, entries: 0, chars: 0 },
  })
}

const MODES = ['active', 'dry_run'] as const

const GOALS = typed<Record<string, LoopGoal[]>>({
  なし: [],
  active: [goalFixture('goal-a')],
  巡査の期限切れ: [goalFixture('goal-a', { updatedAt: LONG_AGO })],
  巡査の期限切れが2件: [
    goalFixture('goal-a', { updatedAt: LONG_AGO }),
    goalFixture('goal-b', { updatedAt: LONG_AGO }),
  ],
  reviewの期限切れ: [goalFixture('goal-a', { reviewAt: '2026-11-19T08:00:00.000Z' })],
  一時停止だけ: [goalFixture('goal-a', { status: 'paused', updatedAt: LONG_AGO })],
  退役だけ: [goalFixture('goal-a', { status: 'retired', updatedAt: LONG_AGO })],
  activeと退役: [
    goalFixture('goal-a'),
    goalFixture('goal-b', { status: 'retired', updatedAt: LONG_AGO }),
  ],
})

const LAST_OCCURRENCES = typed<Record<string, string | null>>({
  まだない: null,
  次の期限前: TEN_MINUTES_AGO,
  次の期限切れ: '2026-11-19T06:00:00.000Z',
})

const COOLDOWNS = typed<Record<string, string | null>>({
  なし: null,
  解除済み: '2026-11-19T08:30:00.000Z',
  途中: '2026-11-19T09:55:00.000Z',
})

const LIMITS = typed<Record<string, { settings: Partial<LoopSettings>; runs: LoopRun[] }>>({
  なし: { settings: {}, runs: [] },
  判断が1日の上限: {
    settings: { maxRunsPerDay: 1 },
    runs: [runFixture('2026-11-19T01:00:00.000Z')],
  },
  依頼が1日の上限: { settings: { maxInjectsPerDay: 1 }, runs: [] },
  依頼の間隔待ち: { settings: { injectCooldownMinutes: 30 }, runs: [] },
})

const DISPATCH_KEY = 'loop-inject:0123456789abcdef:1'

// 依頼の記録は古いものから消えるが、確認待ちの依頼は消えない。確認待ちが溜まると、残りの枠を goal どうしで取り合う
const REQUESTS = typed<Record<string, LoopInjectRequest[]>>({
  なし: [],
  確認待ちの依頼で残り1枠: Array.from({ length: MAX_INJECTS_KEPT - 1 }, (_, index) => {
    return requestFixture(`${DISPATCH_KEY}${index}`, { status: 'awaiting_verification' })
  }),
  取り下げた依頼で満杯: Array.from({ length: MAX_INJECTS_KEPT }, (_, index) => {
    return requestFixture(`${DISPATCH_KEY}${index}`, { status: 'blocked' })
  }),
  提案が消えた依頼: [requestFixture(DISPATCH_KEY)],
  待機中の巡査: [
    requestFixture(goalPatrolKeyOf('goal-a', new Date(TEN_MINUTES_AGO).getTime()), {
      proposalKey: '',
      patrolGoalKey: 'goal-a',
      decision: 'noop',
      authorizedBy: 'mode_active',
    }),
  ],
  確認待ちの依頼: [requestFixture(DISPATCH_KEY, { status: 'awaiting_verification' })],
  配送済みの依頼: [
    requestFixture(DISPATCH_KEY, {
      status: 'injected',
      injectedAt: '2026-11-19T08:55:00.000Z',
      updatedAt: '2026-11-19T08:55:00.000Z',
    }),
  ],
})

// 依頼が試行の上限まで失敗したあと、次の依頼をすぐ作ると、寝ずに回り続ける
const DELIVERIES = typed<Record<string, () => Promise<void>>>({
  届く: async () => {},
  失敗し続ける: async () => {
    throw new Error('配送に失敗')
  },
})

function allCombinations() {
  const combinations: { name: string; state: LoopState }[] = []
  const base = defaultState()

  for (const mode of MODES) {
    for (const [goalName, goals] of Object.entries(GOALS)) {
      for (const [lastName, lastOccurrenceAt] of Object.entries(LAST_OCCURRENCES)) {
        for (const [cooldownName, failureCooldownUntil] of Object.entries(COOLDOWNS)) {
          for (const [limitName, limit] of Object.entries(LIMITS)) {
            for (const [requestName, injectRequests] of Object.entries(REQUESTS)) {
              combinations.push({
                name: `mode=${mode} goal=${goalName} 前回の判断=${lastName} cooldown=${cooldownName} 上限=${limitName} 依頼=${requestName}`,
                state: {
                  ...base,
                  settings: {
                    ...base.settings,
                    enabled: true,
                    mode,
                    tickMinutes: 60,
                    digestHourUtc: null,
                    ...limit.settings,
                  },
                  goals,
                  runs: limit.runs,
                  injectRequests,
                  loop: { ...base.loop, lastOccurrenceAt, failureCooldownUntil },
                },
              })
            }
          }
        }
      }
    }
  }

  return combinations.flatMap(({ name, state }) => {
    return Object.entries(DELIVERIES).map(([deliveryName, dispatchInject]) => {
      return { name: `${name} 配送=${deliveryName}`, state, dispatchInject }
    })
  })
}

function hasRunningRequest(snapshot: string) {
  const state: unknown = JSON.parse(snapshot)
  assert.ok(isLoopStateShape(state))

  return state.injectRequests.some((request) => {
    return typeof request.startedAt === 'string'
  })
}

// 寝たところを起こし、もう一度寝るまでに state.json が変わらなければ、落ち着いたとみなす。
// 寝るだけでは足りない。Loop は state.json の変更で起きるので、起きるたびに書き換えると回り続ける
async function comesToRest(
  { state, dispatchInject }: ReturnType<typeof allCombinations>[number],
  dataDir: string,
  sleepMs: number,
  onSleep: Map<number, () => void>,
) {
  await writeLoopState(dataDir, state)
  let settle: ((snapshot: string | null) => void) | undefined
  let clockReads = 0
  onSleep.set(sleepMs, () => {
    settle?.(readFileSync(loopStateFilePath(dataDir), 'utf8'))
  })
  const loop = createLoop({
    dataDir,
    devRoot: dataDir,
    redactor: createRedactor([]),
    decide: async () => {
      return { text: 'DECISION: noop\nREASON: 観測に変化がない', conversationId: 1 }
    },
    deliver: async () => {},
    dispatchInject,
    log: () => {},
    nowMs: () => {
      clockReads += 1
      if (clockReads > CLOCK_READ_LIMIT) settle?.(null)

      return NOW_MS
    },
    plugins: [],
    pollMs: sleepMs,
    sleepMaxMs: sleepMs,
    runCommand: async () => {
      throw new Error('外部 command は使わない')
    },
  })

  async function observe() {
    let previous: string | null = null

    try {
      while (true) {
        const rest = Promise.withResolvers<string | null>()
        settle = rest.resolve
        const snapshot = await rest.promise

        if (snapshot === null) return false

        // 実行中の依頼があれば、終わったときに Loop が自分で起きるので、起こさずに待つ
        if (!hasRunningRequest(snapshot)) {
          if (snapshot === previous) return true
          previous = snapshot
          loop.wake()
        }
      }
    } finally {
      loop.stop()
    }
  }

  return (await Promise.all([observe(), loop.run()]))[0]
}

test('loop tick: state と配送の成否のどの組み合わせでも、寝ずに回り続けない', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'araya-loop-idle-test-')))
  const onSleep = new Map<number, () => void>()
  const originalSetTimeout = globalThis.setTimeout
  vi.stubGlobal(
    'setTimeout',
    (callback: (...args: unknown[]) => void, ms: number, ...args: unknown[]) => {
      onSleep.get(ms)?.()

      return originalSetTimeout(callback, ms, ...args)
    },
  )
  const restless: string[] = []

  try {
    // 1 つの iterator を分け合い、空いた枠から次の組み合わせを始める
    const remaining = allCombinations().entries()
    await Promise.all(
      Array.from({ length: CONCURRENCY }, async () => {
        for (const [index, combination] of remaining) {
          if (
            !(await comesToRest(
              combination,
              path.join(root, String(index)),
              SLEEP_BASE_MS + index,
              onSleep,
            ))
          ) {
            restless.push(combination.name)
          }
        }
      }),
    )
  } finally {
    vi.unstubAllGlobals()
    await fs.rm(root, { recursive: true, force: true })
  }

  assert.equal(
    restless.length,
    0,
    `寝ずに回り続ける組み合わせが ${restless.length} 通りある:\n${restless.slice(0, 10).join('\n')}`,
  )
}, 120_000)
