import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createHost, defineFacet, local, method, sleep, str } from '@earendil-works/chord'
import { createModels } from '@earendil-works/pi-ai/models'
import {
  createRegistry,
  defineExtension,
  defineTask,
  Harness,
  type HarnessOptions,
} from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { expect, onTestFinished, test } from 'vite-plus/test'

import { removeTempFixture } from './support/temp-fixture-removal.ts'

// #281: 定期起動（周期 wake）が、いつ・何回動くかを 1.10.0 で固定する。
// 再起動をまたぐのは Pi Durable の task で、Chord の onLive は process の中だけで動く

const PERIOD_MS = 60_000

type Fixture = {
  now: number
  ticks: number[]
  // 設定すると、副作用（ticks への記録）の後、次の予定を保存する前で止まる
  interrupt: PromiseWithResolvers<void> | undefined
}

async function makeStorageFile() {
  const root = await mkdtemp(join(tmpdir(), 'araya-periodic-wake-'))
  onTestFinished(async () => {
    await removeTempFixture({ root })
  })

  return join(root, 'runtime.sqlite')
}

async function openHarness(
  file: string,
  fixture: Fixture,
  options: Pick<HarnessOptions, 'onWake'> = {},
) {
  const timers = new Map<symbol, { at: number; fire: () => void }>()
  const periodic = defineTask<object, { phase: 'tick' }, null>({
    name: 'probe.periodic',
    version: 1,
    initial: () => {
      return { phase: 'tick' }
    },
    phases: {
      tick: async (_task, runtime, context) => {
        fixture.ticks.push(runtime.now())

        if (fixture.interrupt) {
          const { promise, resolve } = Promise.withResolvers<void>()
          runtime.signal.addEventListener('abort', () => {
            resolve()
          })
          fixture.interrupt.resolve()
          await promise
        }

        await runtime.sleepUntil(runtime.now() + PERIOD_MS, { phase: 'tick' }, context)
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(() => {
        return { status: 'terminal', outcome: { status: 'aborted' } }
      }, context)
    },
  })
  const registry = createRegistry()
  registry.install(defineExtension({ name: 'probe', tasks: [periodic] }))
  const harness = await Harness.open(
    await openNodeSqliteStorage(file),
    {
      models: createModels(),
      registry,
      now: () => {
        return fixture.now
      },
      setTimer: (callback, delayMs) => {
        const id = Symbol('timer')
        timers.set(id, { at: fixture.now + delayMs, fire: callback })

        return () => {
          timers.delete(id)
        }
      },
      ...options,
    },
    BACKGROUND_CONTEXT,
  )
  onTestFinished(async () => {
    await harness.close(BACKGROUND_CONTEXT)
  })

  return {
    harness,
    async start() {
      await (
        await harness.root(BACKGROUND_CONTEXT, {})
      ).commit(async (tx) => {
        return await tx.createTask(periodic, {}, { ownership: { kind: 'conversation' } })
      }, BACKGROUND_CONTEXT)
      harness.resume()
    },
    // 時計を進め、その時刻までに来る timer を鳴らす
    advanceTo(now: number) {
      fixture.now = now

      for (const [id, timer] of timers) {
        if (timer.at <= now) {
          timers.delete(id)
          timer.fire()
        }
      }
    },
    // 次の予定まで眠った（やることが残っていない）状態になるのを待つ
    async sleepsUntil(at: number) {
      await expect
        .poll(() => {
          return harness.wake()
        })
        .toEqual({ active: false, at })
    },
  }
}

test('予定の時刻に 1 回だけ動き、止まっていた間に過ぎた周期は 1 回にまとまる', async () => {
  const file = await makeStorageFile()
  const fixture: Fixture = { now: 1_000_000, ticks: [], interrupt: undefined }
  const first = await openHarness(file, fixture)
  await first.start()
  await first.sleepsUntil(1_060_000)

  first.advanceTo(1_059_999)
  await first.sleepsUntil(1_060_000)
  expect(fixture.ticks).toEqual([1_000_000])
  first.advanceTo(1_060_000)
  await first.sleepsUntil(1_120_000)
  expect(fixture.ticks).toEqual([1_000_000, 1_060_000])
  await first.harness.close(BACKGROUND_CONTEXT)

  // 5 周期と少しの間、止めておく
  fixture.now = 1_360_010
  const second = await openHarness(file, fixture)
  expect(fixture.ticks).toHaveLength(2)
  second.harness.resume()
  await second.sleepsUntil(1_420_010)
  expect(fixture.ticks).toEqual([1_000_000, 1_060_000, 1_360_010])
})

test('次の予定を保存する前に止まると、同じ回がもう一度動く', async () => {
  const file = await makeStorageFile()
  const interrupt = Promise.withResolvers<void>()
  const fixture: Fixture = { now: 1_000_000, ticks: [], interrupt }
  const first = await openHarness(file, fixture)
  await first.start()
  await interrupt.promise
  await first.harness.close(BACKGROUND_CONTEXT)

  fixture.interrupt = undefined
  const second = await openHarness(file, fixture)
  second.harness.resume()
  await second.sleepsUntil(1_060_000)
  expect(fixture.ticks).toEqual([1_000_000, 1_000_000])
})

test('onWake を渡すと、時刻が来ても自分では起きず、resume を呼ぶまで待つ', async () => {
  const wakes: unknown[] = []
  const fixture: Fixture = { now: 1_000_000, ticks: [], interrupt: undefined }
  const opened = await openHarness(await makeStorageFile(), fixture, {
    onWake: (wake) => {
      wakes.push(wake)
    },
  })
  await opened.start()
  await opened.sleepsUntil(1_060_000)
  expect(wakes.at(-1)).toEqual({ active: false, at: 1_060_000 })

  opened.advanceTo(1_060_000)
  expect(opened.harness.wake()).toEqual({ active: true, at: undefined })
  expect(fixture.ticks).toHaveLength(1)
  opened.harness.resume()
  await opened.sleepsUntil(1_120_000)
  expect(fixture.ticks).toHaveLength(2)
})

// Pi Durable も 2 つ目の Harness を拒否しない。Araya は process lock で、同じ dataDir の 2 つ目の起動を断る
test('同じ DB を 2 つの Harness で開くと、同じ回が両方で動く', async () => {
  const file = await makeStorageFile()
  const fixture: Fixture = { now: 1_000_000, ticks: [], interrupt: undefined }
  const left = await openHarness(file, fixture)
  await left.start()
  await left.sleepsUntil(1_060_000)
  const right = await openHarness(file, fixture)
  right.harness.resume()

  right.advanceTo(1_060_000)
  await right.sleepsUntil(1_120_000)
  left.advanceTo(1_060_000)
  await left.sleepsUntil(1_120_000)
  expect(fixture.ticks).toEqual([1_000_000, 1_060_000, 1_060_000])
})

const Routine = local('probe.routine', {
  version: 1,
  params: {},
  members: { ping: method(undefined, str()) },
})

test('Chord の onLive による周期実行は、例外の後もやり直し、host を閉じると止まる', async () => {
  let ticks = 0
  const errors: string[] = []
  const host = createHost({
    principal: { kind: 'test' },
    onError: (error) => {
      errors.push(error.kind)
    },
  })
  await host.load(
    [
      {
        name: 'probe',
        facet: defineFacet((scope) => {
          scope.serve(Routine, (_params, self) => {
            self.onLive(async (ctx) => {
              for (;;) {
                await sleep(5, ctx)
                ticks += 1

                if (ticks === 2) {
                  throw new Error('fixture tick failure')
                }
              }
            })

            return {
              ping: async () => {
                return 'pong'
              },
            }
          })
        }),
      },
    ],
    BACKGROUND_CONTEXT,
  )
  await host.get(Routine, {}, BACKGROUND_CONTEXT)

  // 例外の後は、約 1 秒おいてから再開する
  await expect
    .poll(
      () => {
        return ticks
      },
      { timeout: 10_000 },
    )
    .toBeGreaterThan(4)
  expect(errors).toEqual(['routine_failed'])
  await host.close(BACKGROUND_CONTEXT)
  const atClose = ticks
  await sleep(50, BACKGROUND_CONTEXT)
  expect(ticks).toBe(atClose)
})
