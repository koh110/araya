// class 中立性の証明 test（docs/spec/discovery-plugin-boundary.md 受け入れ条件 2・3）。
// GitHub client（gh）を一切注入しない fake plugin で loop を動かし、core の lifecycle
// （fingerprint 変化→model run / 同一 fingerprint→precheck noop / collect 失敗→gap 記録で loop は止まらない）
// が class 固有 client 無しで成立することを検証する。

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { createHootLoop } from './tick.ts'
import { readHootState, writeHootState } from './store.ts'
import { defaultState, type HootGoal } from './model.ts'
import type { AnyDiscoveryPlugin, PluginContext, PluginObservation } from './plugin.ts'
import { collectSecretValues, createRedactor } from '../infrastructure/redaction.ts'

function probeGoal(): HootGoal {
  const now = new Date('2026-12-01T00:00:00.000Z').toISOString()

  return {
    key: 'probe-quality',
    objective: 'probe class の観測から次作業の提案を作る',
    scope: ['probe:alpha'],
    constraints: ['merge は人間の承認後だけ'],
    status: 'active',
    createdAt: now,
    updatedAt: now,
    reviewAt: new Date('2027-01-01T00:00:00.000Z').toISOString(),
  }
}

type ProbePluginState = {
  fingerprint: string | null
  fail: boolean
  failAssembly?: boolean
  failureMessage?: string
  secretValues?: readonly string[]
  gapMessage?: string
}

type TestDiscoveryPlugin = AnyDiscoveryPlugin & {
  acceptsTarget(target: string): boolean
  secretValues(ctx: PluginContext): readonly string[]
}

function probePlugin(state: ProbePluginState, id = 'probe'): TestDiscoveryPlugin {
  return {
    id,
    maxTargets: 6,
    acceptsTarget: () => true,
    secretValues: () => state.secretValues ?? [],
    async collect(targets: readonly string[]): Promise<PluginObservation[]> {
      if (state.fail) {
        throw new Error(state.failureMessage ?? 'probe observe failed')
      }

      return targets.map((target) => {
        return {
          target,
          fingerprint: state.fingerprint,
          gaps: state.gapMessage === undefined ? [] : [state.gapMessage],
        }
      })
    },
    // probe class は legacy evidence view を持たない（fingerprint・gap だけ lifecycle へ出す）
    assemble() {
      if (state.failAssembly === true) {
        throw new Error(state.failureMessage ?? 'probe assemble failed')
      }

      return null
    },
  }
}

async function makeProbeLoopFixture(input: {
  pluginState: ProbePluginState
  goals?: HootGoal[]
  plugins?: readonly AnyDiscoveryPlugin[]
  env?: Readonly<Record<string, string | undefined>>
  decisionText?: string
}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'araya-hoot-probe-test-')))
  const dataDir = path.join(root, 'data')
  let currentMs = new Date('2026-12-01T09:00:00.000Z').getTime()
  const nowMs = () => {
    return currentMs
  }

  await writeHootState(dataDir, {
    ...defaultState(),
    goals: input.goals ?? [probeGoal()],
    loop: { ...defaultState().loop, goalFingerprints: {} },
    settings: { ...defaultState().settings, enabled: true },
  })

  const prompts: string[] = []
  const logs: Record<string, unknown>[] = []
  const loop = createHootLoop({
    dataDir,
    devRoot: root,
    redactor: createRedactor(collectSecretValues(input.env ?? {})),
    decide: async (request) => {
      prompts.push(request.prompt)

      return {
        text: input.decisionText ?? 'DECISION: noop\nREASON: probe 変化なし',
        conversationId: 11,
      }
    },
    log: (entry) => logs.push(entry),
    nowMs,
    env: input.env,
    plugins: input.plugins ?? [probePlugin(input.pluginState)],
  })

  const advance = (minutes: number) => {
    currentMs += minutes * 60_000
  }

  return { dataDir, loop, prompts, logs, advance }
}

test('probe plugin: fingerprint 変化→model run・同一 fingerprint→precheck noop（gh client 無しで通る）', async () => {
  const pluginState = { fingerprint: 'a'.repeat(16), fail: false }
  const { loop, prompts, advance } = await makeProbeLoopFixture({ pluginState })

  const first = await loop.tickOnce()
  assert.equal(first.kind, 'ran')
  assert.equal(prompts.length, 1)
  // prompt には plugin scope と goal が入る（class 固有 client 無しで observation なし）
  assert.match(prompts[0] ?? '', /github:koh110\/araya|probe:alpha/)

  advance(60)
  const second = await loop.tickOnce()
  assert.equal(second.kind, 'prechecked_noop')
  assert.equal(prompts.length, 1)

  pluginState.fingerprint = 'b'.repeat(16)
  advance(60)
  const third = await loop.tickOnce()
  assert.equal(third.kind, 'ran')
  assert.equal(prompts.length, 2)
})

test('probe plugin: null fingerprint は連続 occurrence でも precheck noop にしない', async () => {
  const pluginState = { fingerprint: null, fail: false }
  const { loop, prompts, advance } = await makeProbeLoopFixture({ pluginState })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  advance(60)
  assert.equal((await loop.tickOnce()).kind, 'ran')
  assert.equal(prompts.length, 2)
})

test('未登録 plugin prefix は unknown fingerprint として毎 occurrence model を呼ばない', async () => {
  const pluginState = { fingerprint: 'a'.repeat(16), fail: false }
  const goal = { ...probeGoal(), scope: ['market:boj:price-index'] }
  const { loop, prompts, advance } = await makeProbeLoopFixture({
    pluginState,
    goals: [goal],
    plugins: [],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  advance(60)
  assert.equal((await loop.tickOnce()).kind, 'prechecked_noop')
  assert.equal(prompts.length, 1)
})

test('異なる plugin が同じ target を使っても各 fingerprint の変更で model run する', async () => {
  const firstState = { fingerprint: 'a'.repeat(16), fail: false }
  const secondState = { fingerprint: 'a'.repeat(16), fail: false }
  const goal = { ...probeGoal(), scope: ['probe:alpha', 'market:alpha'] }
  const { loop, advance, prompts } = await makeProbeLoopFixture({
    pluginState: firstState,
    goals: [goal],
    plugins: [probePlugin(firstState, 'probe'), probePlugin(secondState, 'market')],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  advance(60)
  assert.equal((await loop.tickOnce()).kind, 'prechecked_noop')

  secondState.fingerprint = 'b'.repeat(16)
  advance(60)
  assert.equal((await loop.tickOnce()).kind, 'ran')
  assert.equal(prompts.length, 2)
})

test('probe plugin: class-neutral observation が人間承認 proposal gate へ届く', async () => {
  const pluginState = { fingerprint: 'a'.repeat(16), fail: false }
  const { dataDir, loop, prompts } = await makeProbeLoopFixture({
    pluginState,
    decisionText: 'DECISION: request_human\nREASON: probe の人間判断が必要',
  })

  const result = await loop.tickOnce()
  assert.equal(result.kind, 'ran')
  assert.notEqual(result.kind === 'ran' ? result.proposalKey : null, null)
  assert.match(prompts[0] ?? '', /probe:alpha/)

  const state = await readHootState(dataDir)
  assert.equal(state.proposals.length, 1)
  assert.equal(state.proposals[0]?.decision, 'request_human')
  assert.deepEqual(state.proposals[0]?.goalKeys, ['probe-quality'])
})

test('probe plugin: collect 失敗は gap として記録され loop を止めない（失敗 occurrence は noop にならない）', async () => {
  const secret = 'probe-secret-value-123'
  const env = { DISCOVERY_MATERIAL: secret }
  const pluginState = {
    fingerprint: 'a'.repeat(16),
    fail: true,
    failureMessage: `probe observe failed ${secret}`,
    secretValues: [secret],
  }
  const { dataDir, loop, prompts, logs, advance } = await makeProbeLoopFixture({ pluginState, env })

  const first = await loop.tickOnce()
  assert.equal(first.kind, 'ran')

  const state = await readHootState(dataDir)
  const lastRun = state.runs[state.runs.length - 1]
  assert.ok(lastRun !== undefined)
  assert.deepEqual(lastRun.observedRepos, [])
  assert.match(lastRun.observationGaps.join(' '), /\[REDACTED\]/u)
  assert.equal(lastRun.observationGaps.join(' ').includes(secret), false)
  assert.equal(prompts.join(' ').includes(secret), false)
  assert.equal(JSON.stringify(logs).includes(secret), false)
  assert.equal(prompts.length, 1)

  advance(60)
  const second = await loop.tickOnce()
  assert.equal(second.kind, 'ran')
  assert.equal(prompts.length, 2)
})

test('probe plugin: plugin-owned secret is redacted from returned gaps before assembly and persistence', async () => {
  const secret = 'probe-gap-secret-value-123'
  const pluginState = {
    fingerprint: 'a'.repeat(16),
    fail: false,
    secretValues: [secret],
    gapMessage: `probe gap ${secret}`,
  }
  const { dataDir, loop, prompts, logs } = await makeProbeLoopFixture({ pluginState })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  const state = await readHootState(dataDir)
  const lastRun = state.runs[state.runs.length - 1]
  assert.ok(lastRun !== undefined)
  assert.match(lastRun.observationGaps.join(' '), /\[REDACTED\]/u)
  assert.equal(lastRun.observationGaps.join(' ').includes(secret), false)
  assert.equal(prompts.join(' ').includes(secret), false)
  assert.equal(JSON.stringify(logs).includes(secret), false)
})

test('probe plugin: assemble 失敗は redacted gap になり、tick と次 occurrence を止めない', async () => {
  const secret = 'probe-assemble-secret-123'
  const env = { DISCOVERY_MATERIAL: secret }
  const pluginState = {
    fingerprint: 'a'.repeat(16),
    fail: false,
    failAssembly: true,
    failureMessage: `probe assemble failed ${secret}`,
    secretValues: [secret],
  }
  const { dataDir, loop, prompts, logs, advance } = await makeProbeLoopFixture({ pluginState, env })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  let state = await readHootState(dataDir)
  let lastRun = state.runs[state.runs.length - 1]
  assert.ok(lastRun !== undefined)
  assert.match(lastRun.observationGaps.join(' '), /probe assemble failed/)
  assert.match(lastRun.observationGaps.join(' '), /\[REDACTED\]/u)
  assert.equal(lastRun.observationGaps.join(' ').includes(secret), false)
  assert.equal(prompts.join(' ').includes(secret), false)
  assert.equal(JSON.stringify(logs).includes(secret), false)

  advance(60)
  assert.equal((await loop.tickOnce()).kind, 'ran')
  assert.equal(prompts.length, 2)
  state = await readHootState(dataDir)
  lastRun = state.runs[state.runs.length - 1]
  assert.ok(lastRun !== undefined)
  assert.match(lastRun.observationGaps.join(' '), /probe assemble failed/)
})
