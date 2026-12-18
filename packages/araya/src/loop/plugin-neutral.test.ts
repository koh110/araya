// class 中立性の証明 test（docs/spec/discovery-plugin-boundary.md 受け入れ条件 2・3）。
// GitHub client（gh）を一切注入しない fake plugin で loop を動かし、core の lifecycle
// （fingerprint 変化→model run / 同一 fingerprint→precheck noop / collect 失敗→gap 記録で loop は止まらない）
// が class 固有 client 無しで成立することを検証する。

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { createLoop } from './tick.ts'
import { readLoopState, writeLoopState } from './store.ts'
import { defaultState, goalFingerprintOf, type LoopGoal } from './model.ts'
import type { AnyDiscoveryPlugin, PluginContext, PluginObservation } from './plugin.ts'
import { collectSecretValues, createRedactor } from '../infrastructure/redaction.ts'

function probeGoal(): LoopGoal {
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
    lastPatrolAt: null,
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
    acceptsTarget: () => {
      return true
    },
    secretValues: () => {
      return state.secretValues ?? []
    },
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

function probeProposalDecisionText() {
  const context = {
    questions: [
      {
        question: 'probe observation をどう扱いますか？',
        items: [
          {
            label: 'Issue #1',
            url: 'https://github.com/koh110/araya/issues/1',
            currentState: 'OPEN・updatedAt 2026-12-01T09:00:00.000Z',
          },
        ],
        choices: [
          { id: 'a', meaning: 'probe の条件を追加調査する' },
          { id: 'b', meaning: '追加調査せず次回の観測を待つ' },
        ],
        ask: 'この判断が欲しい: probe の追加調査を承認するか。',
        recommendation: null,
      },
    ],
  }
  return `DECISION: request_human\nREQUEST_CONTEXT: ${JSON.stringify(context)}\nREASON: probe の人間判断が必要`
}

async function makeProbeLoopFixture(input: {
  pluginState: ProbePluginState
  goals?: LoopGoal[]
  plugins?: readonly AnyDiscoveryPlugin[]
  env?: Readonly<Record<string, string | undefined>>
  decisionText?: string
}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'araya-loop-probe-test-')))
  const dataDir = path.join(root, 'data')
  let currentMs = new Date('2026-12-01T09:00:00.000Z').getTime()
  const nowMs = () => {
    return currentMs
  }

  await writeLoopState(dataDir, {
    ...defaultState(),
    goals: input.goals ?? [probeGoal()],
    loop: { ...defaultState().loop, goalFingerprints: {} },
    settings: { ...defaultState().settings, enabled: true },
  })

  const prompts: string[] = []
  const logs: Record<string, unknown>[] = []
  const loop = createLoop({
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
    log: (entry) => {
      return logs.push(entry)
    },
    nowMs,
    env: input.env,
    plugins: input.plugins ?? [probePlugin(input.pluginState)],
    runCommand: async (command, args) => {
      assert.equal(command, 'gh')
      const number = args[2] ?? '1'
      const url = `https://github.com/koh110/araya/issues/${number}`
      const stdout = JSON.stringify({
        state: 'OPEN',
        updatedAt: new Date(nowMs()).toISOString(),
        url,
      })
      return {
        exitCode: 0,
        signal: null,
        stdout,
        stderr: '',
        stdoutBytes: Buffer.byteLength(stdout),
        stderrBytes: 0,
        terminationReason: undefined,
        terminationConfirmed: true,
      }
    },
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

test('probe plugin: redaction 済み target で内部 fingerprint の照合を失わない', async () => {
  const secret = 'probe-target-secret-123'
  const pluginState = {
    fingerprint: 'a'.repeat(16),
    fail: false,
    secretValues: [secret],
  }
  const goal = { ...probeGoal(), scope: [`probe:${secret}`] }
  const plugin = probePlugin(pluginState)
  let assembledTarget: string | undefined
  plugin.assemble = (_occurrenceKey, observations) => {
    assembledTarget = observations[0]?.target
    return null
  }
  const { loop, advance, prompts } = await makeProbeLoopFixture({
    pluginState,
    goals: [goal],
    plugins: [plugin],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  assert.equal(assembledTarget?.includes(secret) ?? false, false)

  advance(60)
  pluginState.fingerprint = 'b'.repeat(16)
  assert.equal((await loop.tickOnce()).kind, 'ran')
  assert.equal(prompts.length, 2)
})

test('probe plugin: maxTargets getter failure は plugin failure として隔離する', async () => {
  const secret = 'unreported-max-targets-error-123'
  const pluginState = { fingerprint: 'a'.repeat(16), fail: false }
  const plugin = probePlugin(pluginState)
  Object.defineProperty(plugin, 'maxTargets', {
    get() {
      throw new Error(secret)
    },
  })
  const { dataDir, loop, prompts, logs } = await makeProbeLoopFixture({
    pluginState,
    plugins: [plugin],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  const state = await readLoopState(dataDir)
  const lastRun = state.runs[state.runs.length - 1]
  assert.ok(lastRun !== undefined)
  assert.match(lastRun.observationGaps.join(' '), /plugin target selection failed/u)
  assert.equal(JSON.stringify(state).includes(secret), false)
  assert.equal(JSON.stringify(logs).includes(secret), false)
  assert.equal(prompts.length, 1)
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

test('GitHub の maxTargets 外 scope は legacy unknown fingerprint を維持し precheck できる', async () => {
  const pluginState = { fingerprint: 'a'.repeat(16), fail: false }
  const goal = { ...probeGoal(), scope: ['github:owner/a', 'github:owner/b'] }
  const plugin = probePlugin(pluginState, 'github')
  plugin.maxTargets = 1
  const { dataDir, loop, prompts } = await makeProbeLoopFixture({
    pluginState,
    goals: [goal],
    plugins: [plugin],
  })
  const state = await readLoopState(dataDir)
  const goalText = createHash('sha256')
    .update(`${goal.objective}\n${goal.constraints.join('\n')}`)
    .digest('hex')
    .slice(0, 16)
  const legacyFingerprint = createHash('sha256')
    .update(`${goal.updatedAt}|${goalText}|owner/a:${pluginState.fingerprint};owner/b:unknown`)
    .digest('hex')
    .slice(0, 16)
  state.loop.goalFingerprints[goal.key] = legacyFingerprint
  state.loop.lastModelRunAt = '2026-12-01T09:00:00.000Z'
  await writeLoopState(dataDir, state)

  assert.equal((await loop.tickOnce()).kind, 'prechecked_noop')
  assert.equal(prompts.length, 0)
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
    decisionText: probeProposalDecisionText(),
  })

  const result = await loop.tickOnce()
  assert.equal(result.kind, 'ran')
  assert.notEqual(result.kind === 'ran' ? result.proposalKey : null, null)
  assert.match(prompts[0] ?? '', /probe:alpha/)

  const state = await readLoopState(dataDir)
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
  const { dataDir, loop, prompts, logs, advance } = await makeProbeLoopFixture({
    pluginState,
    env,
  })

  const first = await loop.tickOnce()
  assert.equal(first.kind, 'ran')

  const state = await readLoopState(dataDir)
  const lastRun = state.runs[state.runs.length - 1]
  assert.ok(lastRun !== undefined)
  assert.deepEqual(lastRun.observedRepos, [])
  assert.match(lastRun.observationGaps.join(' '), /plugin collect failed/u)
  assert.equal(lastRun.observationGaps.join(' ').includes(secret), false)
  assert.equal(prompts.join(' ').includes(secret), false)
  assert.equal(JSON.stringify(logs).includes(secret), false)
  assert.equal(prompts.length, 1)

  advance(60)
  const second = await loop.tickOnce()
  assert.equal(second.kind, 'ran')
  assert.equal(prompts.length, 2)
})

test('probe plugin: assemble 失敗時も直前に申告された secret で gap を redacted する', async () => {
  const secret = 'assemble-failure-gap-secret-123'
  let secretCalls = 0
  const pluginState = {
    fingerprint: 'a'.repeat(16),
    fail: false,
    failAssembly: true,
    secretValues: [],
  }
  const plugin = probePlugin(pluginState)
  plugin.secretValues = () => {
    secretCalls += 1
    return secretCalls >= 3 ? [secret] : []
  }
  plugin.collect = async (targets) => {
    return targets.map((target) => {
      return {
        target,
        fingerprint: pluginState.fingerprint,
        gaps: [`probe gap ${secret}`],
      }
    })
  }

  const { dataDir, loop, prompts, logs } = await makeProbeLoopFixture({
    pluginState,
    plugins: [plugin],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  assert.ok(secretCalls >= 3)
  const state = await readLoopState(dataDir)
  const lastRun = state.runs[state.runs.length - 1]
  assert.ok(lastRun !== undefined)
  const gaps = lastRun.observationGaps.join(' ')
  assert.match(gaps, /plugin assemble failed/u)
  assert.match(gaps, /\[REDACTED\]/u)
  assert.equal(gaps.includes(secret), false)
  assert.equal(prompts.join(' ').includes(secret), false)
  assert.equal(JSON.stringify(logs).includes(secret), false)
})

test('probe plugin: collect 失敗時も assemble target を伏せて内部 fingerprint は raw target を使う', async () => {
  const secret = 'collect-failure-target-secret-123'
  const goal = { ...probeGoal(), scope: [`probe:${secret}`] }
  const pluginState = {
    fingerprint: 'a'.repeat(16),
    fail: false,
    secretValues: [secret],
  }
  const plugin = probePlugin(pluginState)
  const assembledTargets: string[] = []
  plugin.collect = async () => {
    throw new Error(`probe collect failed ${secret}`)
  }
  plugin.assemble = (_occurrenceKey, observations) => {
    assembledTargets.push(
      ...observations.map((observation) => {
        return observation.target
      }),
    )
    return null
  }
  const { dataDir, loop, logs } = await makeProbeLoopFixture({
    pluginState,
    goals: [goal],
    plugins: [plugin],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  assert.equal(assembledTargets.length, 1)
  assert.equal(assembledTargets[0]?.includes(secret), false)
  assert.match(assembledTargets[0] ?? '', /\[REDACTED\]/u)
  const state = await readLoopState(dataDir)
  assert.equal(
    state.loop.goalFingerprints[goal.key],
    goalFingerprintOf(goal, [{ pluginId: 'probe', repo: secret, fingerprint: null }]),
  )
  const lastRun = state.runs[state.runs.length - 1]
  assert.ok(lastRun !== undefined)
  assert.equal(lastRun.observationGaps.join(' ').includes(secret), false)
  assert.equal(JSON.stringify(logs).includes(secret), false)
})

test('probe plugins: collect rejection secret survives a later plugin secret rotation', async () => {
  const secret = 'collect_rejection_secret_123'
  const replacementSecret = 'replacement_secret_456'
  let currentSecrets: readonly string[] = []
  const failingState = { fingerprint: null, fail: false, secretValues: [] }
  const failingPlugin = probePlugin(failingState)
  failingPlugin.secretValues = () => {
    return currentSecrets
  }

  failingPlugin.collect = async () => {
    currentSecrets = [secret]
    throw new Error(`collect rejected ${secret}`)
  }
  const switchState = { fingerprint: 'a'.repeat(16), fail: false, secretValues: [] }
  const switchPlugin = probePlugin(switchState, 'other')
  switchPlugin.assemble = () => {
    currentSecrets = [replacementSecret]
    return null
  }
  const goal = { ...probeGoal(), scope: [`probe:${secret}`, 'other:alpha'] }
  const assembledTargets: string[] = []
  failingPlugin.assemble = (_occurrenceKey, observations) => {
    assembledTargets.push(
      ...observations.map((observation) => {
        return observation.target
      }),
    )
    return null
  }
  const { dataDir, loop, logs, prompts } = await makeProbeLoopFixture({
    pluginState: failingState,
    goals: [goal],
    plugins: [switchPlugin, failingPlugin],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  assert.deepEqual(assembledTargets, ['[REDACTED]'])
  assert.equal(prompts.join(' ').includes(secret), false)
  assert.equal(JSON.stringify(logs).includes(secret), false)
  const state = await readLoopState(dataDir)
  const lastRun = state.runs[state.runs.length - 1]
  assert.ok(lastRun !== undefined)
  assert.equal(JSON.stringify(lastRun).includes(secret), false)
})

test('probe plugin: assemble 前に初めて申告された secret で collect failure target を伏せる', async () => {
  const secret = 'late-collect-failure-target-secret-123'
  let secretCalls = 0
  const pluginState = {
    fingerprint: 'a'.repeat(16),
    fail: false,
    secretValues: [],
  }
  const goal = { ...probeGoal(), scope: [`probe:${secret}`] }
  const plugin = probePlugin(pluginState)
  plugin.secretValues = () => {
    secretCalls += 1
    return secretCalls >= 2 ? [secret] : []
  }
  plugin.collect = async () => {
    throw new Error(`probe collect failed ${secret}`)
  }
  const assembledTargets: string[] = []
  plugin.assemble = (_occurrenceKey, observations) => {
    assembledTargets.push(
      ...observations.map((observation) => {
        return observation.target
      }),
    )
    return null
  }
  const { dataDir, loop, logs } = await makeProbeLoopFixture({
    pluginState,
    goals: [goal],
    plugins: [plugin],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  assert.ok(secretCalls >= 2)
  assert.deepEqual(assembledTargets, ['[REDACTED]'])
  const state = await readLoopState(dataDir)
  assert.equal(
    state.loop.goalFingerprints[goal.key],
    goalFingerprintOf(goal, [{ pluginId: 'probe', repo: secret, fingerprint: null }]),
  )
  const lastRun = state.runs[state.runs.length - 1]
  assert.ok(lastRun !== undefined)
  assert.match(lastRun.observationGaps.join(' '), /plugin collect failed/u)
  assert.equal(lastRun.observationGaps.join(' ').includes(secret), false)
  assert.equal(JSON.stringify(logs).includes(secret), false)
})

test('probe plugin: observation copy failure でも直前に取得した secret を fallback に保持する', async () => {
  const secret = 'collect-copy-failure-secret-123'
  let secretCalls = 0
  const pluginState = {
    fingerprint: 'a'.repeat(16),
    fail: false,
    secretValues: [],
  }
  const goal = { ...probeGoal(), scope: [`probe:${secret}`] }
  const plugin = probePlugin(pluginState)
  plugin.secretValues = () => {
    secretCalls += 1
    return secretCalls === 2 ? [secret] : []
  }
  plugin.collect = async () => {
    const brokenObservation: PluginObservation = {
      target: secret,
      fingerprint: null,
      get gaps(): readonly string[] {
        throw new Error(`probe observation read failed ${secret}`)
      },
    }

    return [brokenObservation]
  }
  const assembledTargets: string[] = []
  plugin.assemble = (_occurrenceKey, observations) => {
    assembledTargets.push(
      ...observations.map((observation) => {
        return observation.target
      }),
    )
    return null
  }
  const { dataDir, loop, logs, prompts } = await makeProbeLoopFixture({
    pluginState,
    goals: [goal],
    plugins: [plugin],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  assert.ok(secretCalls >= 3)
  assert.deepEqual(assembledTargets, ['[REDACTED]'])
  assert.equal(prompts.join(' ').includes(secret), false)
  const state = await readLoopState(dataDir)
  assert.equal(
    state.loop.goalFingerprints[goal.key],
    goalFingerprintOf(goal, [{ pluginId: 'probe', repo: secret, fingerprint: null }]),
  )
  const lastRun = state.runs[state.runs.length - 1]
  assert.ok(lastRun !== undefined)
  assert.match(lastRun.observationGaps.join(' '), /plugin collect failed/u)
  assert.equal(lastRun.observationGaps.join(' ').includes(secret), false)
  assert.equal(JSON.stringify(logs).includes(secret), false)
})

test('probe plugins: cross-plugin secrets redact rejected scopes and failure gaps', async () => {
  const secret = 'other_private_token_123'
  const declaringState = { fingerprint: null, fail: false, secretValues: [secret] }
  const declaringPlugin = probePlugin(declaringState)
  declaringPlugin.acceptsTarget = () => {
    return false
  }

  const failingState = {
    fingerprint: 'a'.repeat(16),
    fail: false,
    failAssembly: true,
    secretValues: [],
    gapMessage: `${'x'.repeat(180)}${secret}`,
  }
  const failingPlugin = probePlugin(failingState, secret)
  const goal = { ...probeGoal(), scope: [`probe:${secret}`, `${secret}:alpha`] }
  const { dataDir, loop, prompts, logs } = await makeProbeLoopFixture({
    pluginState: failingState,
    goals: [goal],
    plugins: [declaringPlugin, failingPlugin],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  assert.equal(prompts.join(' ').includes(secret), false)
  assert.equal(prompts.join(' ').includes(secret.slice(0, 20)), false)
  assert.equal(JSON.stringify(logs).includes(secret), false)
  assert.equal(JSON.stringify(logs).includes(secret.slice(0, 20)), false)
  const state = await readLoopState(dataDir)
  const lastRun = state.runs[state.runs.length - 1]
  assert.ok(lastRun !== undefined)
  assert.equal(JSON.stringify(lastRun).includes(secret), false)
  assert.equal(JSON.stringify(lastRun).includes(secret.slice(0, 20)), false)
  assert.match(lastRun.observationGaps.join(' '), /plugin assemble failed/u)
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
  const state = await readLoopState(dataDir)
  const lastRun = state.runs[state.runs.length - 1]
  assert.ok(lastRun !== undefined)
  assert.match(lastRun.observationGaps.join(' '), /\[REDACTED\]/u)
  assert.equal(lastRun.observationGaps.join(' ').includes(secret), false)
  assert.equal(prompts.join(' ').includes(secret), false)
  assert.equal(JSON.stringify(logs).includes(secret), false)
})

test('probe plugin: 未申告の secret を含む例外は generic gap だけにする', async () => {
  const secret = 'unreported-plugin-secret-123'
  const pluginState = {
    fingerprint: 'a'.repeat(16),
    fail: true,
    failureMessage: `probe observe failed ${secret}`,
    secretValues: [],
  }
  const { dataDir, loop, prompts, logs } = await makeProbeLoopFixture({ pluginState })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  const state = await readLoopState(dataDir)
  const lastRun = state.runs[state.runs.length - 1]
  assert.ok(lastRun !== undefined)
  assert.match(lastRun.observationGaps.join(' '), /plugin collect failed/u)
  assert.equal(JSON.stringify(state).includes(secret), false)
  assert.equal(prompts.join(' ').includes(secret), false)
  assert.equal(JSON.stringify(logs).includes(secret), false)
})

test('probe plugin: snapshot と observation の全 string 値から secret を除外する', async () => {
  const secret = 'snapshot-plugin-secret-123'
  const pluginState = {
    fingerprint: 'a'.repeat(16),
    fail: false,
    secretValues: [secret],
  }
  const plugin = probePlugin(pluginState)
  plugin.assemble = (occurrenceKey) => {
    return {
      observation: {
        collectedAt: '2026-12-01T09:00:00.000Z',
        repos: [
          {
            repo: 'owner/repo',
            openIssues: 0,
            openPrs: 0,
            draftPrs: 0,
            items: [secret],
            issueNumbers: [],
            prNumbers: [],
            gaps: [],
            fingerprint: secret,
          },
        ],
      },
      snapshot: {
        occurrenceKey,
        observedAt: '2026-12-01T09:00:00.000Z',
        repos: [
          {
            repo: 'owner/repo',
            openIssues: 0,
            openPrs: 0,
            draftPrs: 0,
            issueNumbers: [],
            prNumbers: [],
            fingerprint: secret,
          },
        ],
      },
    }
  }
  const { dataDir, loop, prompts, logs } = await makeProbeLoopFixture({
    pluginState,
    plugins: [plugin],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  const state = await readLoopState(dataDir)
  assert.equal(JSON.stringify(state).includes(secret), false)
  assert.equal(state.loop.observations.length, 0)
  assert.equal(prompts.join(' ').includes(secret), false)
  assert.equal(JSON.stringify(logs).includes(secret), false)
  assert.match(prompts.join(' '), /\[REDACTED\]/u)
})

test('probe plugin: assemble view の array method を host-owned にコピーして再実行しない', async () => {
  const secret = 'plugin-array-method-secret-123'
  const pluginState = { fingerprint: 'a'.repeat(16), fail: false, secretValues: [] }
  const plugin = probePlugin(pluginState)
  plugin.assemble = () => {
    const items = ['ordinary item']
    Object.defineProperty(items, 'map', {
      value: () => {
        const copied = ['ordinary item']
        Object.defineProperty(copied, 'map', {
          value() {
            throw new Error(`plugin-owned map failed ${secret}`)
          },
        })
        return copied
      },
    })

    return {
      observation: {
        collectedAt: '2026-12-01T09:00:00.000Z',
        repos: [
          {
            repo: 'owner/repo',
            openIssues: 0,
            openPrs: 0,
            draftPrs: 0,
            items,
            issueNumbers: [],
            prNumbers: [],
            gaps: [],
            fingerprint: 'a'.repeat(16),
          },
        ],
      },
      snapshot: null,
    }
  }
  const { dataDir, loop, prompts, logs } = await makeProbeLoopFixture({
    pluginState,
    plugins: [plugin],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  assert.equal(prompts.join(' ').includes(secret), false)
  assert.equal(JSON.stringify(logs).includes(secret), false)
  const state = await readLoopState(dataDir)
  const lastRun = state.runs[state.runs.length - 1]
  assert.ok(lastRun !== undefined)
  assert.notEqual(lastRun.source, 'failed')
  assert.equal(JSON.stringify(lastRun).includes(secret), false)
})

test('probe plugin: secretValues array method は呼び出さず host-owned iteration で読む', async () => {
  const secret = 'secret_array_method_123'
  const pluginState = {
    fingerprint: 'a'.repeat(16),
    fail: false,
    secretValues: [],
    gapMessage: `private gap ${secret}`,
  }
  const plugin = probePlugin(pluginState)
  const declared = [secret]
  Object.defineProperty(declared, 'some', {
    value() {
      throw new Error('plugin array some must not run')
    },
  })
  plugin.secretValues = () => {
    return declared
  }

  const { dataDir, loop, prompts, logs } = await makeProbeLoopFixture({
    pluginState,
    plugins: [plugin],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  assert.equal(prompts.join(' ').includes(secret), false)
  assert.equal(JSON.stringify(logs).includes(secret), false)
  const state = await readLoopState(dataDir)
  const lastRun = state.runs[state.runs.length - 1]
  assert.ok(lastRun !== undefined)
  assert.equal(JSON.stringify(lastRun).includes(secret), false)
})

test('probe plugins: overlapping secret declarations redact the entire original value before later output', async () => {
  const longSecret = 'fixture-prefix-123-private-tail-456'
  const shortSecret = 'fixture-prefix-123'
  const declaringState = { fingerprint: null, fail: false, secretValues: [longSecret] }
  const outputState = {
    fingerprint: 'a'.repeat(16),
    fail: false,
    secretValues: [shortSecret],
    gapMessage: longSecret,
  }
  const goal = { ...probeGoal(), scope: ['probe:alpha', 'other:alpha'] }
  const { dataDir, loop, logs, prompts } = await makeProbeLoopFixture({
    pluginState: outputState,
    goals: [goal],
    plugins: [probePlugin(declaringState), probePlugin(outputState, 'other')],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  assert.equal(prompts.join(' ').includes(longSecret), false)
  assert.equal(prompts.join(' ').includes('private-tail-456'), false)
  assert.equal(JSON.stringify(logs).includes(longSecret), false)
  assert.equal(JSON.stringify(logs).includes('private-tail-456'), false)
  const state = await readLoopState(dataDir)
  const lastRun = state.runs[state.runs.length - 1]
  assert.ok(lastRun !== undefined)
  assert.equal(JSON.stringify(lastRun).includes(longSecret), false)
  assert.equal(JSON.stringify(lastRun).includes('private-tail-456'), false)
})

test('probe plugin: target と failure gap を連結した後に occurrence secrets を redaction する', async () => {
  const target = 'fixture-prefix-123-private-tail-456'
  const secret = `${target}: plugin collect failed`
  const declaringState = { fingerprint: null, fail: false, secretValues: [secret] }
  const failingState = {
    fingerprint: null,
    fail: true,
    secretValues: ['fixture-prefix-123'],
  }
  const goal = { ...probeGoal(), scope: [`probe:${target}`, 'other:alpha'] }
  const { dataDir, loop, logs, prompts } = await makeProbeLoopFixture({
    pluginState: failingState,
    goals: [goal],
    plugins: [probePlugin(declaringState), probePlugin(failingState, 'other')],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  assert.equal(prompts.join(' ').includes(secret), false)
  assert.equal(JSON.stringify(logs).includes(secret), false)
  assert.equal(JSON.stringify(logs).includes('private-tail-456'), false)
  const state = await readLoopState(dataDir)
  const lastRun = state.runs[state.runs.length - 1]
  assert.ok(lastRun !== undefined)
  assert.equal(JSON.stringify(lastRun).includes(secret), false)
  assert.equal(JSON.stringify(lastRun).includes('private-tail-456'), false)
})

test('probe plugin: whitespace gap is redacted before normalization and truncation', async () => {
  const secret = 'fixture-key-left  fixture-key-right'
  const normalizedSecret = 'fixture-key-left fixture-key-right'
  const declaringState = { fingerprint: null, fail: false, secretValues: [normalizedSecret] }
  const outputState = {
    fingerprint: 'a'.repeat(16),
    fail: false,
    secretValues: [],
    gapMessage: `${'x'.repeat(180)}${secret}`,
  }
  const goal = { ...probeGoal(), scope: ['probe:alpha', 'other:alpha'] }
  const { dataDir, loop, logs, prompts } = await makeProbeLoopFixture({
    pluginState: outputState,
    goals: [goal],
    plugins: [probePlugin(declaringState), probePlugin(outputState, 'other')],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  assert.equal(prompts.join(' ').includes(secret), false)
  assert.equal(prompts.join(' ').includes(normalizedSecret), false)
  assert.equal(prompts.join(' ').includes('fixture-key-left'), false)
  assert.equal(JSON.stringify(logs).includes(secret), false)
  assert.equal(JSON.stringify(logs).includes(normalizedSecret), false)
  assert.equal(JSON.stringify(logs).includes('fixture-key-left'), false)
  const state = await readLoopState(dataDir)
  const lastRun = state.runs[state.runs.length - 1]
  assert.ok(lastRun !== undefined)
  assert.equal(JSON.stringify(lastRun).includes(secret), false)
  assert.equal(JSON.stringify(lastRun).includes(normalizedSecret), false)
  assert.equal(JSON.stringify(lastRun).includes('fixture-key-left'), false)
})

test('probe plugins: assemble 前に全 plugin の最新 secret を集約して先行 view を伏せる', async () => {
  const target = 'owner/fixture-prefix-123-private-tail-456'
  const longSecret = target
  const firstState = {
    fingerprint: 'a'.repeat(16),
    fail: false,
    secretValues: ['owner/fixture-prefix-123'],
  }
  const laterState = { fingerprint: 'b'.repeat(16), fail: false, secretValues: [] }
  let laterSecretReads = 0
  const firstPlugin = probePlugin(firstState, 'first')
  const laterPlugin = probePlugin(laterState, 'later')
  laterPlugin.secretValues = () => {
    laterSecretReads += 1
    return laterSecretReads >= 3 ? [longSecret] : []
  }
  firstPlugin.assemble = (_occurrenceKey, observations) => {
    return {
      observation: {
        collectedAt: '2026-12-01T09:00:00.000Z',
        repos: [
          {
            repo: observations[0]?.target ?? target,
            openIssues: 0,
            openPrs: 0,
            draftPrs: 0,
            items: [observations[0]?.target ?? target],
            issueNumbers: [],
            prNumbers: [],
            gaps: [],
            fingerprint: 'a'.repeat(16),
          },
        ],
      },
      snapshot: null,
    }
  }
  const goal = { ...probeGoal(), scope: [`first:${target}`, 'later:owner/other'] }
  const { dataDir, loop, logs, prompts } = await makeProbeLoopFixture({
    pluginState: firstState,
    goals: [goal],
    plugins: [firstPlugin, laterPlugin],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  assert.equal(prompts.join(' ').includes(target), false)
  assert.equal(prompts.join(' ').includes('private-tail-456'), false)
  assert.equal(JSON.stringify(logs).includes('private-tail-456'), false)
  const state = await readLoopState(dataDir)
  assert.equal(JSON.stringify(state.runs[0]).includes('private-tail-456'), false)
})

test('probe plugin: valid fingerprint stays raw for internal precheck when display redaction matches it', async () => {
  const fingerprintSecret = 'a'.repeat(16)
  const primaryState = { fingerprint: fingerprintSecret, fail: false, secretValues: [] }
  const declaringState = {
    fingerprint: 'b'.repeat(16),
    fail: false,
    secretValues: [fingerprintSecret],
  }
  const goal = { ...probeGoal(), scope: ['probe:alpha', 'other:alpha'] }
  const { loop, advance } = await makeProbeLoopFixture({
    pluginState: primaryState,
    goals: [goal],
    plugins: [probePlugin(primaryState), probePlugin(declaringState, 'other')],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  advance(60)
  assert.equal((await loop.tickOnce()).kind, 'prechecked_noop')
})

test('probe plugin: assemble view の getter は検証・copy 間に読み直さない', async () => {
  const secret = 'unverified-second-read-secret-123'
  let gapsReads = 0
  const pluginState = { fingerprint: 'a'.repeat(16), fail: false, secretValues: [] }
  const plugin = probePlugin(pluginState)
  plugin.assemble = () => {
    return {
      observation: {
        collectedAt: '2026-12-01T09:00:00.000Z',
        repos: [
          {
            repo: 'owner/repo',
            openIssues: 0,
            openPrs: 0,
            draftPrs: 0,
            items: [],
            issueNumbers: [],
            prNumbers: [],
            fingerprint: pluginState.fingerprint,
            get gaps() {
              gapsReads += 1
              if (gapsReads > 1) throw new Error(secret)
              return []
            },
          },
        ],
      },
      snapshot: null,
    }
  }
  const { dataDir, loop, logs } = await makeProbeLoopFixture({ pluginState, plugins: [plugin] })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  assert.equal(gapsReads, 1)
  assert.equal(JSON.stringify(logs).includes(secret), false)
  const state = await readLoopState(dataDir)
  assert.equal(state.runs[0]?.source, 'model')
})

test('probe plugins: concatenated repo views are capped to the run schema limit', async () => {
  const goals = Array.from({ length: 3 }, (_, pluginIndex) => {
    return {
      ...probeGoal(),
      key: `probe-quality-${pluginIndex}`,
      scope: Array.from({ length: 5 }, (_, repoIndex) => {
        return `p${pluginIndex}:owner${pluginIndex}/repo${repoIndex}`
      }),
    }
  })
  const plugins = Array.from({ length: 3 }, (_, pluginIndex) => {
    const state = { fingerprint: 'a'.repeat(16), fail: false, secretValues: [] }
    const plugin = probePlugin(state, `p${pluginIndex}`)
    plugin.assemble = (_occurrenceKey, observations) => {
      return {
        observation: {
          collectedAt: '2026-12-01T09:00:00.000Z',
          repos: observations.map((entry, repoIndex) => {
            return {
              repo:
                pluginIndex === 0 && repoIndex === 0 ? `owner/${'x'.repeat(195)}` : entry.target,
              openIssues: 0,
              openPrs: 0,
              draftPrs: 0,
              items: [],
              issueNumbers: [],
              prNumbers: [],
              gaps: [],
              fingerprint: entry.fingerprint,
            }
          }),
        },
        snapshot: null,
      }
    }
    return plugin
  })
  const { dataDir, loop } = await makeProbeLoopFixture({
    pluginState: { fingerprint: 'a'.repeat(16), fail: false, secretValues: [] },
    goals,
    plugins,
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  const state = await readLoopState(dataDir)
  assert.equal(state.runs[0]?.observedRepos.length, 12)
  assert.equal(
    state.runs[0]?.observedRepos.every((repo) => {
      return repo.trim().length > 0 && repo.length <= 200
    }),
    true,
  )
  assert.equal(
    state.runs[0]?.observedRepos.some((repo) => {
      return repo === `owner/${'x'.repeat(195)}`
    }),
    false,
  )
})

test('probe plugin: collect observations array iterator は実行せず host-owned index で読む', async () => {
  const pluginState = { fingerprint: 'a'.repeat(16), fail: false, secretValues: [] }
  const plugin = probePlugin(pluginState)
  plugin.collect = async (targets) => {
    const observations = targets.map((target) => {
      return {
        target,
        fingerprint: pluginState.fingerprint,
        gaps: [],
      }
    })
    Object.defineProperty(observations, Symbol.iterator, {
      value: () => {
        return {
          next: () => {
            return { done: true, value: undefined }
          },
        }
      },
    })
    return observations
  }
  const { dataDir, loop } = await makeProbeLoopFixture({ pluginState, plugins: [plugin] })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  const state = await readLoopState(dataDir)
  const lastRun = state.runs[state.runs.length - 1]
  assert.ok(lastRun !== undefined)
  assert.notEqual(lastRun.source, 'failed')
  assert.equal(lastRun.observationGaps.length, 0)
})

test('probe plugin: PluginContext is immutable after it crosses the plugin boundary', async () => {
  const secret = 'plugin-context-mutation-secret-123'
  const pluginState = { fingerprint: 'a'.repeat(16), fail: false, secretValues: [] }
  const plugin = probePlugin(pluginState)
  const env: Record<string, string | undefined> = { HOST_KEY: 'unchanged' }
  plugin.assemble = (_occurrenceKey, _observations, ctx) => {
    ctx.nowMs = () => {
      throw new Error(secret)
    }
    if (ctx.env === undefined) {
      throw new Error('PluginContext env is missing')
    }
    Object.assign(ctx.env, { PLUGIN_MUTATION: secret })
    return null
  }
  const { dataDir, loop, logs } = await makeProbeLoopFixture({
    pluginState,
    plugins: [plugin],
    env,
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  assert.equal(env.PLUGIN_MUTATION, undefined)
  assert.equal(JSON.stringify(logs).includes(secret), false)
  const state = await readLoopState(dataDir)
  const lastRun = state.runs[state.runs.length - 1]
  assert.ok(lastRun !== undefined)
  assert.match(lastRun.observationGaps.join(' '), /plugin assemble failed/u)
  assert.equal(JSON.stringify(lastRun).includes(secret), false)
})

test('probe plugin: assemble は core-owned observations を mutate できない', async () => {
  const secret = 'mutated-plugin-secret-123'
  const pluginState = {
    fingerprint: 'a'.repeat(16),
    fail: false,
    secretValues: [],
  }
  const plugin = probePlugin(pluginState)
  plugin.assemble = (_occurrenceKey, observations) => {
    const first = observations[0]
    const gaps = first?.gaps
    if (gaps !== undefined) {
      Reflect.apply(Array.prototype.push, gaps, [secret])
    }
    return null
  }
  const { dataDir, loop, prompts, logs } = await makeProbeLoopFixture({
    pluginState,
    plugins: [plugin],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  const state = await readLoopState(dataDir)
  const lastRun = state.runs[state.runs.length - 1]
  assert.ok(lastRun !== undefined)
  assert.match(lastRun.observationGaps.join(' '), /plugin assemble failed/u)
  assert.equal(JSON.stringify(state).includes(secret), false)
  assert.equal(prompts.join(' ').includes(secret), false)
  assert.equal(JSON.stringify(logs).includes(secret), false)
})

test('probe plugin: assemble 失敗は generic gap になり、tick と次 occurrence を止めない', async () => {
  const secret = 'probe-assemble-secret-123'
  const pluginState = {
    fingerprint: 'a'.repeat(16),
    fail: false,
    failAssembly: true,
    failureMessage: `probe assemble failed ${secret}`,
    secretValues: [],
  }
  const { dataDir, loop, prompts, logs, advance } = await makeProbeLoopFixture({ pluginState })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  let state = await readLoopState(dataDir)
  let lastRun = state.runs[state.runs.length - 1]
  assert.ok(lastRun !== undefined)
  assert.match(lastRun.observationGaps.join(' '), /plugin assemble failed/u)
  assert.equal(lastRun.observationGaps.join(' ').includes(secret), false)
  assert.equal(prompts.join(' ').includes(secret), false)
  assert.equal(JSON.stringify(logs).includes(secret), false)

  advance(60)
  assert.equal((await loop.tickOnce()).kind, 'ran')
  assert.equal(prompts.length, 2)
  state = await readLoopState(dataDir)
  lastRun = state.runs[state.runs.length - 1]
  assert.ok(lastRun !== undefined)
  assert.match(lastRun.observationGaps.join(' '), /plugin assemble failed/u)
})

test('probe plugin: collect 後に secretValues が変わっても assemble 出力の secret を redacted する', async () => {
  const secret = 'assemble-leak-secret-123'
  const pluginState = {
    fingerprint: 'a'.repeat(16),
    fail: false,
    secretValues: [secret],
  }
  const plugin = probePlugin(pluginState)
  plugin.assemble = (occurrenceKey) => {
    const repo = `owner/${secret}`
    const view = {
      observation: {
        collectedAt: '2026-12-01T09:00:00.000Z',
        repos: [
          {
            repo,
            openIssues: 0,
            openPrs: 0,
            draftPrs: 0,
            items: [],
            issueNumbers: [],
            prNumbers: [],
            gaps: [],
            fingerprint: 'a'.repeat(16),
          },
        ],
      },
      snapshot: {
        occurrenceKey,
        observedAt: '2026-12-01T09:00:00.000Z',
        repos: [
          {
            repo,
            openIssues: 0,
            openPrs: 0,
            draftPrs: 0,
            issueNumbers: [],
            prNumbers: [],
            fingerprint: 'a'.repeat(16),
          },
        ],
      },
    }
    pluginState.secretValues = []
    return view
  }
  const { dataDir, loop, prompts, logs } = await makeProbeLoopFixture({
    pluginState,
    plugins: [plugin],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  const state = await readLoopState(dataDir)
  const serialized = JSON.stringify(state)
  assert.equal(serialized.includes(secret), false)
  assert.equal(prompts.join(' ').includes(secret), false)
  assert.equal(JSON.stringify(logs).includes(secret), false)
  assert.equal(state.loop.observations.length, 0)
})

test('probe plugin: all-rejected plugin secrets are refreshed before assemble redaction', async () => {
  const secret = 'rejected-plugin-secret-123'
  const rejectedState: ProbePluginState = {
    fingerprint: 'a'.repeat(16),
    fail: false,
    secretValues: [],
  }
  const rejected = probePlugin(rejectedState, 'reject')
  rejected.acceptsTarget = () => {
    rejectedState.secretValues = [secret]
    return false
  }
  const observerState: ProbePluginState = {
    fingerprint: 'b'.repeat(16),
    fail: false,
    secretValues: [],
    gapMessage: secret,
  }
  const goal = {
    ...probeGoal(),
    objective: `review ${secret}`,
    scope: ['reject:owner/rejected', 'observe:owner/observed'],
  }
  const { dataDir, loop, prompts, logs } = await makeProbeLoopFixture({
    pluginState: rejectedState,
    goals: [goal],
    plugins: [rejected, probePlugin(observerState, 'observe')],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  const state = await readLoopState(dataDir)
  assert.equal(prompts.join(' ').includes(secret), false)
  assert.equal(JSON.stringify(state.runs).includes(secret), false)
  assert.equal(JSON.stringify(logs).includes(secret), false)
})

test('probe plugins: late assemble secrets trigger a full-union assemble retry', async () => {
  const fullTarget = 'owner/fixture-prefix-123-private-tail-456'
  const initialPrefix = 'owner/fixture-prefix-123'
  const rawGap = `${'x'.repeat(180)}fixture-key-left  fixture-key-right`
  const goal = {
    ...probeGoal(),
    scope: ['first:owner/fixture-prefix-123-private-tail-456', 'later:owner/later'],
  }
  const firstState: ProbePluginState = {
    fingerprint: 'a'.repeat(16),
    fail: false,
    secretValues: [initialPrefix],
    gapMessage: rawGap,
  }
  const laterState: ProbePluginState = {
    fingerprint: 'b'.repeat(16),
    fail: false,
    secretValues: [],
  }
  const first = probePlugin(firstState, 'first')
  let firstAssembleCalls = 0
  first.assemble = (_occurrenceKey, observations) => {
    firstAssembleCalls += 1
    return {
      observation: {
        collectedAt: '2026-12-01T09:00:00.000Z',
        repos: observations.map((entry) => {
          return {
            repo: entry.target,
            openIssues: 0,
            openPrs: 0,
            draftPrs: 0,
            items: [],
            issueNumbers: [],
            prNumbers: [],
            gaps: [...entry.gaps],
            fingerprint: entry.fingerprint,
          }
        }),
      },
      snapshot: null,
    }
  }
  const later = probePlugin(laterState, 'later')
  later.assemble = () => {
    laterState.secretValues = [fullTarget, 'fixture-key-left  fixture-key-right']
    return null
  }
  const { dataDir, loop, prompts, logs } = await makeProbeLoopFixture({
    pluginState: firstState,
    goals: [goal],
    plugins: [first, later],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  assert.equal(firstAssembleCalls, 2)
  const state = await readLoopState(dataDir)
  const serialized = JSON.stringify(state.runs)
  assert.equal(serialized.includes('private-tail-456'), false)
  assert.equal(serialized.includes('fixture-key-left'), false)
  assert.equal(prompts.join(' ').includes('private-tail-456'), false)
  assert.equal(prompts.join(' ').includes('fixture-key-left'), false)
  assert.equal(JSON.stringify(logs).includes('private-tail-456'), false)
  assert.equal(JSON.stringify(logs).includes('fixture-key-left'), false)
})

test('probe plugins: every first-pass assemble uses the same pre-assemble secret set', async () => {
  const sharedSecret = 'first-assemble-secret-123'
  const firstState: ProbePluginState = {
    fingerprint: 'a'.repeat(16),
    fail: false,
    secretValues: [],
  }
  const secondState: ProbePluginState = {
    fingerprint: 'b'.repeat(16),
    fail: false,
    secretValues: [],
    gapMessage: sharedSecret,
  }
  const goal = { ...probeGoal(), scope: ['first:owner/first', 'second:owner/second'] }
  const first = probePlugin(firstState, 'first')
  first.assemble = () => {
    firstState.secretValues = [sharedSecret]
    return null
  }
  const second = probePlugin(secondState, 'second')
  let secondInputGap: string | undefined
  second.assemble = (_occurrenceKey, observations) => {
    secondInputGap = observations[0]?.gaps[0]
    return null
  }
  const { loop } = await makeProbeLoopFixture({
    pluginState: firstState,
    goals: [goal],
    plugins: [first, second],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  assert.equal(secondInputGap, sharedSecret)
})

test('probe plugin: non-stabilizing assemble secrets discard occurrence views and fail closed', async () => {
  const pluginState: ProbePluginState = {
    fingerprint: 'a'.repeat(16),
    fail: false,
    secretValues: [],
  }
  const plugin = probePlugin(pluginState)
  let assembleCalls = 0
  plugin.assemble = (occurrenceKey) => {
    assembleCalls += 1
    const secret = `rotating-assemble-secret-${assembleCalls}`
    pluginState.secretValues = [...(pluginState.secretValues ?? []), secret]
    return {
      observation: {
        collectedAt: '2026-12-01T09:00:00.000Z',
        repos: [
          {
            repo: `owner/${secret}`,
            openIssues: 0,
            openPrs: 0,
            draftPrs: 0,
            items: [],
            issueNumbers: [],
            prNumbers: [],
            gaps: [],
            fingerprint: 'a'.repeat(16),
          },
        ],
      },
      snapshot: {
        occurrenceKey,
        observedAt: '2026-12-01T09:00:00.000Z',
        repos: [],
      },
    }
  }
  const { dataDir, loop, prompts, logs } = await makeProbeLoopFixture({
    pluginState,
    plugins: [plugin],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  assert.equal(assembleCalls, 4)
  const state = await readLoopState(dataDir)
  const run = state.runs[0]
  assert.ok(run !== undefined)
  assert.match(run.observationGaps.join(' '), /plugin assemble failed/u)
  for (let index = 1; index <= assembleCalls; index += 1) {
    const secret = `rotating-assemble-secret-${index}`
    assert.equal(JSON.stringify(state.runs).includes(secret), false)
    assert.equal(prompts.join(' ').includes(secret), false)
    assert.equal(JSON.stringify(logs).includes(secret), false)
  }
})

test('probe plugins: retry failure retains newly captured secrets and suppresses precheck', async () => {
  const retrySecret = 'retry-only-fixture-456'
  const gapSecret = 'retry-gap-secret-123'
  const firstState: ProbePluginState = {
    fingerprint: 'a'.repeat(16),
    fail: false,
    secretValues: [],
    gapMessage: gapSecret,
  }
  const laterState: ProbePluginState = {
    fingerprint: 'b'.repeat(16),
    fail: false,
    secretValues: [],
  }
  const first = probePlugin(firstState, 'first')
  let firstAssembleCalls = 0
  first.assemble = (_occurrenceKey, observations) => {
    firstAssembleCalls += 1
    if (observations[0]?.gaps[0] === '[REDACTED]' && firstAssembleCalls === 2) {
      firstState.secretValues = [retrySecret]
      Object.defineProperty(firstState.secretValues, '1', {
        get() {
          throw new Error(retrySecret)
        },
      })
      throw new Error(retrySecret)
    }
    return {
      observation: {
        collectedAt: '2026-12-01T09:00:00.000Z',
        repos: observations.map((entry) => {
          return {
            repo: entry.target,
            openIssues: 0,
            openPrs: 0,
            draftPrs: 0,
            items: [],
            issueNumbers: [],
            prNumbers: [],
            gaps: [...entry.gaps],
            fingerprint: entry.fingerprint,
          }
        }),
      },
      snapshot: null,
    }
  }
  const later = probePlugin(laterState, 'later')
  later.assemble = () => {
    laterState.secretValues = [gapSecret]
    return null
  }
  const goal = {
    ...probeGoal(),
    objective: `inspect ${retrySecret}`,
    scope: ['first:owner/first', 'later:owner/later'],
  }
  const { dataDir, loop, prompts, logs } = await makeProbeLoopFixture({
    pluginState: firstState,
    goals: [goal],
    plugins: [first, later],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  assert.equal(firstAssembleCalls, 2)
  const state = await readLoopState(dataDir)
  assert.match(state.runs[0]?.observationGaps.join(' ') ?? '', /plugin assemble failed/u)
  assert.equal(JSON.stringify(state.runs).includes(retrySecret), false)
  assert.equal(prompts.join(' ').includes(retrySecret), false)
  assert.equal(JSON.stringify(logs).includes(retrySecret), false)
})

test('probe plugins: a null retry view is stable and keeps the raw fingerprint for precheck', async () => {
  const fingerprintSecret = 'a'.repeat(16)
  const firstState: ProbePluginState = {
    fingerprint: fingerprintSecret,
    fail: false,
    secretValues: [],
  }
  const laterState: ProbePluginState = {
    fingerprint: 'b'.repeat(16),
    fail: false,
    secretValues: [],
  }
  const first = probePlugin(firstState, 'first')
  first.assemble = (occurrenceKey, observations) => {
    const fingerprint = observations[0]?.fingerprint ?? null
    if (fingerprint === null) return null
    return {
      observation: {
        collectedAt: '2026-12-01T09:00:00.000Z',
        repos: [
          {
            repo: observations[0]?.target ?? 'owner/first',
            openIssues: 0,
            openPrs: 0,
            draftPrs: 0,
            items: [],
            issueNumbers: [],
            prNumbers: [],
            gaps: [],
            fingerprint,
          },
        ],
      },
      snapshot: { occurrenceKey, observedAt: '2026-12-01T09:00:00.000Z', repos: [] },
    }
  }
  const later = probePlugin(laterState, 'later')
  later.assemble = () => {
    laterState.secretValues = [fingerprintSecret]
    return null
  }
  const goal = { ...probeGoal(), scope: ['first:owner/first', 'later:owner/later'] }
  const { loop, advance } = await makeProbeLoopFixture({
    pluginState: firstState,
    goals: [goal],
    plugins: [first, later],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  advance(60)
  assert.equal((await loop.tickOnce()).kind, 'prechecked_noop')
})

test('probe plugin: rejected target run-level secret refresh failure creates a generic gap', async () => {
  const state: ProbePluginState = { fingerprint: 'a'.repeat(16), fail: false, secretValues: [] }
  const plugin = probePlugin(state, 'reject')
  let secretReads = 0
  plugin.acceptsTarget = () => {
    return false
  }

  plugin.secretValues = () => {
    secretReads += 1
    if (secretReads % 2 === 0) throw new Error('do-not-store-this-secret')
    return []
  }
  const goal = { ...probeGoal(), scope: ['reject:owner/rejected'] }
  const { dataDir, loop, logs, advance } = await makeProbeLoopFixture({
    pluginState: state,
    goals: [goal],
    plugins: [plugin],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  let stored = await readLoopState(dataDir)
  assert.match(stored.runs[0]?.observationGaps.join(' ') ?? '', /plugin assemble failed/u)
  assert.equal(JSON.stringify(stored).includes('do-not-store-this-secret'), false)
  assert.equal(JSON.stringify(logs).includes('do-not-store-this-secret'), false)
  advance(60)
  assert.equal((await loop.tickOnce()).kind, 'ran')
  stored = await readLoopState(dataDir)
  assert.match(stored.runs[1]?.observationGaps.join(' ') ?? '', /plugin assemble failed/u)
})

test('probe plugin: 初回 secret 配列の部分取得値も prompt・run・log の伏字化に使う', async () => {
  const secret = 'peer'
  const partialValues = [secret]
  Object.defineProperty(partialValues, '1', {
    get() {
      throw new Error(secret)
    },
  })
  const failedState: ProbePluginState = {
    fingerprint: 'a'.repeat(16),
    fail: false,
    secretValues: [],
  }
  const failedPlugin = probePlugin(failedState, 'failed')
  let secretReads = 0
  failedPlugin.secretValues = () => {
    secretReads += 1
    return secretReads === 1 ? partialValues : []
  }
  const peerState: ProbePluginState = { fingerprint: 'b'.repeat(16), fail: false, secretValues: [] }
  const peer = probePlugin(peerState, 'peer')
  peer.collect = async () => {
    throw new Error(secret)
  }
  peer.assemble = (occurrenceKey) => {
    return {
      observation: {
        collectedAt: '2026-12-01T09:00:00.000Z',
        repos: [
          {
            repo: secret,
            openIssues: 0,
            openPrs: 0,
            draftPrs: 0,
            items: [],
            issueNumbers: [],
            prNumbers: [],
            gaps: [],
            fingerprint: peerState.fingerprint,
          },
        ],
      },
      snapshot: { occurrenceKey, observedAt: '2026-12-01T09:00:00.000Z', repos: [] },
    }
  }
  const goal = {
    ...probeGoal(),
    objective: secret,
    scope: ['failed:owner/failed', 'peer:peer'],
  }
  const { dataDir, loop, prompts, logs } = await makeProbeLoopFixture({
    pluginState: failedState,
    goals: [goal],
    plugins: [failedPlugin, peer],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  const state = await readLoopState(dataDir)
  assert.equal(prompts.length, 1)
  assert.equal((prompts[0] ?? '').includes(secret), false)
  assert.equal(JSON.stringify(state.runs).includes(secret), false)
  assert.equal(JSON.stringify(logs).includes(secret), false)
})

test('probe plugin: retry failure gap survives the persisted gap limit', async () => {
  const triggeringSecret = 'd'.repeat(16)
  const firstState: ProbePluginState = {
    fingerprint: 'c'.repeat(16),
    fail: false,
    secretValues: [],
  }
  const first = probePlugin(firstState, 'first')
  first.collect = async (targets) => {
    return targets.map((target) => {
      return {
        target,
        fingerprint: firstState.fingerprint,
        gaps: Array.from({ length: 12 }, (_, index) => {
          return `collect gap ${index}`
        }),
      }
    })
  }

  let firstAssembleCalls = 0
  first.assemble = (occurrenceKey) => {
    firstAssembleCalls += 1
    return {
      observation: {
        collectedAt: '2026-12-01T09:00:00.000Z',
        repos: [
          {
            repo: 'owner/first',
            openIssues: 0,
            openPrs: 0,
            draftPrs: 0,
            items: [],
            issueNumbers: [],
            prNumbers: [],
            gaps: [],
            fingerprint: firstState.fingerprint,
          },
        ],
      },
      snapshot: { occurrenceKey, observedAt: '2026-12-01T09:00:00.000Z', repos: [] },
    }
  }
  const secondState: ProbePluginState = {
    fingerprint: 'f'.repeat(16),
    fail: false,
    secretValues: [],
  }
  const second = probePlugin(secondState, 'second')
  let secondAssembleCalls = 0
  second.assemble = (occurrenceKey) => {
    secondAssembleCalls += 1
    if (secondAssembleCalls === 2) throw new Error('retry failure')
    return {
      observation: {
        collectedAt: '2026-12-01T09:00:00.000Z',
        repos: [
          {
            repo: 'owner/second',
            openIssues: 0,
            openPrs: 0,
            draftPrs: 0,
            items: [],
            issueNumbers: [],
            prNumbers: [],
            gaps: [],
            fingerprint: secondState.fingerprint,
          },
        ],
      },
      snapshot: { occurrenceKey, observedAt: '2026-12-01T09:00:00.000Z', repos: [] },
    }
  }
  const triggerState: ProbePluginState = {
    fingerprint: 'e'.repeat(16),
    fail: false,
    secretValues: [],
  }
  const trigger = probePlugin(triggerState, 'trigger')
  let triggerAssembleCalls = 0
  trigger.assemble = () => {
    triggerAssembleCalls += 1
    triggerState.secretValues = [triggeringSecret]
    return null
  }
  const goal = {
    ...probeGoal(),
    scope: ['first:owner/first', 'second:owner/second', 'trigger:owner/trigger'],
  }
  const { dataDir, loop } = await makeProbeLoopFixture({
    pluginState: firstState,
    goals: [goal],
    plugins: [first, second, trigger],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  const state = await readLoopState(dataDir)
  assert.equal(firstAssembleCalls, 2)
  assert.equal(secondAssembleCalls, 2)
  assert.equal(triggerAssembleCalls, 1)
  assert.equal(state.runs[0]?.observationGaps.length, 12)
  assert.equal(state.runs[0]?.observationGaps[0], 'plugin assemble failed')
})

test('probe plugin: retry failure gap is not truncated by a long target prefix', async () => {
  const triggeringSecret = 'e'.repeat(16)
  const longTarget = 'r'.repeat(198)
  const failedState: ProbePluginState = {
    fingerprint: 'c'.repeat(16),
    fail: false,
    secretValues: [],
  }
  const failed = probePlugin(failedState, 'a')
  let assembleCalls = 0
  failed.assemble = (occurrenceKey) => {
    assembleCalls += 1
    if (assembleCalls === 2) throw new Error('retry failure')
    return {
      observation: {
        collectedAt: '2026-12-01T09:00:00.000Z',
        repos: [
          {
            repo: longTarget,
            openIssues: 0,
            openPrs: 0,
            draftPrs: 0,
            items: [],
            issueNumbers: [],
            prNumbers: [],
            gaps: [],
            fingerprint: failedState.fingerprint,
          },
        ],
      },
      snapshot: { occurrenceKey, observedAt: '2026-12-01T09:00:00.000Z', repos: [] },
    }
  }
  const triggerState: ProbePluginState = {
    fingerprint: 'f'.repeat(16),
    fail: false,
    secretValues: [],
  }
  const trigger = probePlugin(triggerState, 'trigger')
  trigger.assemble = () => {
    triggerState.secretValues = [triggeringSecret]
    return null
  }
  const goal = {
    ...probeGoal(),
    scope: [`a:${longTarget}`, 'trigger:owner/trigger'],
  }
  const { dataDir, loop } = await makeProbeLoopFixture({
    pluginState: failedState,
    goals: [goal],
    plugins: [failed, trigger],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  const state = await readLoopState(dataDir)
  assert.equal(assembleCalls, 2)
  assert.equal(state.runs[0]?.observationGaps[0], 'plugin assemble failed')
})

test('probe plugins: a failed retry remains local and preserves collected fingerprints', async () => {
  const fingerprintSecret = 'a'.repeat(16)
  const firstState: ProbePluginState = {
    fingerprint: fingerprintSecret,
    fail: false,
    secretValues: [],
  }
  const laterState: ProbePluginState = {
    fingerprint: 'b'.repeat(16),
    fail: false,
    secretValues: [],
  }
  const first = probePlugin(firstState, 'first')
  first.assemble = (occurrenceKey) => {
    return {
      observation: {
        collectedAt: '2026-12-01T09:00:00.000Z',
        repos: [
          {
            repo: 'owner/first',
            openIssues: 0,
            openPrs: 0,
            draftPrs: 0,
            items: [],
            issueNumbers: [],
            prNumbers: [],
            gaps: [],
            fingerprint: fingerprintSecret,
          },
        ],
      },
      snapshot: { occurrenceKey, observedAt: '2026-12-01T09:00:00.000Z', repos: [] },
    }
  }
  const later = probePlugin(laterState, 'later')
  let laterSecretReads = 0
  later.secretValues = () => {
    laterSecretReads += 1
    if (laterSecretReads === 5) throw new Error('late secret read failure')
    return laterState.secretValues ?? []
  }
  let laterAssembleCalls = 0
  later.assemble = (occurrenceKey) => {
    laterAssembleCalls += 1
    if (laterAssembleCalls === 1) laterState.secretValues = [fingerprintSecret]
    if (laterAssembleCalls === 2) throw new Error('retry assemble failure')
    return {
      observation: {
        collectedAt: '2026-12-01T09:00:00.000Z',
        repos: [
          {
            repo: 'owner/later',
            openIssues: 0,
            openPrs: 0,
            draftPrs: 0,
            items: [],
            issueNumbers: [],
            prNumbers: [],
            gaps: [],
            fingerprint: laterState.fingerprint,
          },
        ],
      },
      snapshot: { occurrenceKey, observedAt: '2026-12-01T09:00:00.000Z', repos: [] },
    }
  }
  const goal = { ...probeGoal(), scope: ['first:owner/first', 'later:owner/later'] }
  const { dataDir, loop, advance } = await makeProbeLoopFixture({
    pluginState: firstState,
    goals: [goal],
    plugins: [first, later],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  let state = await readLoopState(dataDir)
  assert.equal(laterAssembleCalls, 2)
  assert.equal(laterSecretReads, 5)
  assert.match(state.runs[0]?.observationGaps.join(' ') ?? '', /plugin assemble failed/u)
  assert.equal(state.runs[0]?.observedRepos.includes('owner/first'), true)
  const expectedFingerprint = goalFingerprintOf(goal, [
    { pluginId: 'first', repo: 'owner/first', fingerprint: firstState.fingerprint },
    { pluginId: 'later', repo: 'owner/later', fingerprint: laterState.fingerprint },
  ])
  assert.equal(state.loop.goalFingerprints[goal.key], expectedFingerprint)
  advance(60)
  assert.equal((await loop.tickOnce()).kind, 'prechecked_noop')
  state = await readLoopState(dataDir)
  assert.equal(state.loop.goalFingerprints[goal.key], expectedFingerprint)
})

test('probe plugin: id getter failure は隔離し、後続 plugin を実行する', async () => {
  const secret = 'unreported-plugin-id-error-123'
  const badPlugin = probePlugin({ fingerprint: 'a'.repeat(16), fail: false })
  Object.defineProperty(badPlugin, 'id', {
    get() {
      throw new Error(secret)
    },
  })
  const goodState = { fingerprint: 'b'.repeat(16), fail: false }
  const goodPlugin = probePlugin(goodState)
  const { dataDir, loop, prompts, logs } = await makeProbeLoopFixture({
    pluginState: goodState,
    plugins: [badPlugin, goodPlugin],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  const state = await readLoopState(dataDir)
  const lastRun = state.runs[state.runs.length - 1]
  assert.ok(lastRun !== undefined)
  assert.match(lastRun.observationGaps.join(' '), /plugin identity failed/u)
  assert.equal(JSON.stringify(state).includes(secret), false)
  assert.equal(prompts.length, 1)
  assert.equal(JSON.stringify(logs).includes(secret), false)
})

test('probe plugin: acceptsTarget failure で拒否済み scope を fingerprint に含めない', async () => {
  const secret = 'unreported-target-validation-error-123'
  const goal = { ...probeGoal(), scope: ['probe:a-rejected', 'probe:z-throws'] }
  const pluginState = { fingerprint: 'a'.repeat(16), fail: false }
  const plugin = probePlugin(pluginState)
  plugin.acceptsTarget = (target) => {
    if (target === 'a-rejected') {
      return false
    }

    throw new Error(secret)
  }
  const { dataDir, loop, logs } = await makeProbeLoopFixture({
    pluginState,
    goals: [goal],
    plugins: [plugin],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  const state = await readLoopState(dataDir)
  const lastRun = state.runs[state.runs.length - 1]
  assert.ok(lastRun !== undefined)
  assert.match(lastRun.observationGaps.join(' '), /plugin target validation failed/u)
  assert.equal(state.loop.goalFingerprints[goal.key], goalFingerprintOf(goal, []))
  assert.equal(JSON.stringify(logs).includes(secret), false)
})

test('probe plugin: maxTargets 0 の assemble 失敗でも gap を記録し precheck しない', async () => {
  const pluginState = {
    fingerprint: 'a'.repeat(16),
    fail: false,
    failAssembly: false,
  }
  const plugin = probePlugin(pluginState)
  plugin.maxTargets = 0
  const { dataDir, loop, prompts, advance } = await makeProbeLoopFixture({
    pluginState,
    plugins: [plugin],
  })

  assert.equal((await loop.tickOnce()).kind, 'ran')
  pluginState.failAssembly = true
  advance(60)
  assert.equal((await loop.tickOnce()).kind, 'ran')
  assert.equal(prompts.length, 2)

  const state = await readLoopState(dataDir)
  const lastRun = state.runs[state.runs.length - 1]
  assert.ok(lastRun !== undefined)
  assert.match(lastRun.observationGaps.join(' '), /plugin assemble failed/u)
})
