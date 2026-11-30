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
import type { AnyDiscoveryPlugin, PluginObservation } from './plugin.ts'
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

function probePlugin(state: { fingerprint: string; fail: boolean }): AnyDiscoveryPlugin {
  return {
    id: 'probe',
    maxTargets: 6,
    async collect(targets: readonly string[]): Promise<PluginObservation[]> {
      if (state.fail) {
        throw new Error('probe observe failed')
      }

      return targets.map((target) => {
        return { target, fingerprint: state.fingerprint, gaps: [] }
      })
    },
    // probe class は legacy evidence view を持たない（fingerprint・gap だけ lifecycle へ出す）
    assemble() {
      return null
    },
  }
}

async function makeProbeLoopFixture(input: { pluginState: { fingerprint: string; fail: boolean } }) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'araya-hoot-probe-test-')))
  const dataDir = path.join(root, 'data')
  let currentMs = new Date('2026-12-01T09:00:00.000Z').getTime()
  const nowMs = () => {
    return currentMs
  }

  await writeHootState(dataDir, {
    ...defaultState(),
    goals: [probeGoal()],
    loop: { ...defaultState().loop, goalFingerprints: {} },
    settings: { ...defaultState().settings, enabled: true },
  })

  const prompts: string[] = []
  const loop = createHootLoop({
    dataDir,
    devRoot: root,
    redactor: createRedactor(collectSecretValues({})),
    decide: async (request) => {
      prompts.push(request.prompt)

      return { text: 'DECISION: noop\nREASON: probe 変化なし', conversationId: 11 }
    },
    log: () => {},
    nowMs,
    plugins: [probePlugin(input.pluginState)],
  })

  const advance = (minutes: number) => {
    currentMs += minutes * 60_000
  }

  return { dataDir, loop, prompts, advance }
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

test('probe plugin: collect 失敗は gap として記録され loop を止めない（失敗 occurrence は noop にならない）', async () => {
  const pluginState = { fingerprint: 'a'.repeat(16), fail: true }
  const { dataDir, loop, prompts, advance } = await makeProbeLoopFixture({ pluginState })

  const first = await loop.tickOnce()
  assert.equal(first.kind, 'ran')

  const state = await readHootState(dataDir)
  const lastRun = state.runs[state.runs.length - 1]
  assert.ok(lastRun !== undefined)
  assert.deepEqual(lastRun.observedRepos, [])
  assert.equal(prompts.length, 1)

  advance(60)
  const second = await loop.tickOnce()
  assert.equal(second.kind, 'ran')
  assert.equal(prompts.length, 2)
})
