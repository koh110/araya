// 観測 plugin の loop 統合 test。
// 対象: plugin の section が decision prompt の観測に出ること、
// fingerprint 不変なら precheckObservation で model を叩かず、
// fingerprint 変化・gap 時に model run に戻る lifecycle。
// plugin-neutral test と同じ fixture 形で、dummy runCommand と fake dir だけで完結する。

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { ghProjectDiscoveryPlugin } from './plugins/ghproject.ts'
import { paseoDiscoveryPlugin } from './plugins/paseo.ts'
import { createLoop } from './tick.ts'
import { writeLoopState } from './store.ts'
import { defaultState, type LoopGoal } from './model.ts'
import type { AnyDiscoveryPlugin, PluginContext } from './plugin.ts'
import type { BoundedCommandOptions, BoundedProcessResult } from '../infrastructure/process.ts'
import { collectSecretValues, createRedactor } from '../infrastructure/redaction.ts'

const NOW_ISO = '2026-12-01T00:00:00.000Z'

function makeGoal(scope: readonly string[]): LoopGoal {
  return {
    key: 'observation-plugin-test',
    objective: 'board 集計と Paseo agent state の観測から次作業の提案を作る',
    scope: [...scope],
    constraints: ['merge は人間の承認後だけ'],
    status: 'active',
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    reviewAt: '2027-01-01T00:00:00.000Z',
    lastPatrolAt: null,
  }
}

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

function fakeRunCommand(
  result:
    | BoundedProcessResult
    | ((command: string, args: readonly string[]) => BoundedProcessResult),
) {
  return async (
    _command: string,
    _args: readonly string[],
    _options: BoundedCommandOptions,
  ): Promise<BoundedProcessResult> => {
    return typeof result === 'function' ? result(_command, _args) : result
  }
}

async function makeTmpDir(prefix: string): Promise<string> {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)))
}

async function writeAgentFile(
  paseoDir: string,
  workspaceDir: string,
  fileName: string,
  record: unknown,
) {
  const dir = path.join(paseoDir, 'agents', workspaceDir)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, fileName), JSON.stringify(record), 'utf8')
}

const BOARD_JSON = JSON.stringify({
  totalCount: 3,
  items: [
    { status: 'Done', title: 'a' },
    { status: 'Done', title: 'b' },
    { status: 'Review', title: 'c' },
  ],
})

async function makeLoopFixture(input: {
  scope: readonly string[]
  plugins: readonly AnyDiscoveryPlugin[]
  env?: Readonly<Record<string, string | undefined>>
  runCommand?: PluginContext['runCommand']
}) {
  const root = await makeTmpDir('araya-loop-obs-test-')
  const dataDir = path.join(root, 'data')
  let currentMs = new Date('2026-12-01T09:00:00.000Z').getTime()
  const prompts: string[] = []

  await writeLoopState(dataDir, {
    ...defaultState(),
    goals: [makeGoal(input.scope)],
    loop: { ...defaultState().loop, goalFingerprints: {} },
    settings: { ...defaultState().settings, enabled: true },
  })

  const loop = createLoop({
    dataDir,
    devRoot: root,
    redactor: createRedactor(collectSecretValues(input.env ?? {})),
    decide: async (request) => {
      prompts.push(request.prompt)

      return { text: 'DECISION: noop\nREASON: 観測から次作業は無し', conversationId: 12 }
    },
    log: () => {},
    nowMs: () => {
      return currentMs
    },
    env: input.env,
    plugins: input.plugins,
    runCommand: input.runCommand,
  })

  return {
    prompts,
    async advance(minutes: number) {
      currentMs += minutes * 60_000
    },
    loop,
  }
}

test('loop 統合: board 集計が prompt の観測 section に出る。fingerprint 不変なら precheck noop、件数変化で model run', async () => {
  let boardJson = BOARD_JSON
  const fixture = await makeLoopFixture({
    scope: ['ghproject:koh110/1'],
    plugins: [ghProjectDiscoveryPlugin()],
    runCommand: fakeRunCommand(() => {
      return ghResult(boardJson)
    }),
  })

  const first = await fixture.loop.tickOnce()
  assert.equal(first.kind, 'ran')
  assert.equal(fixture.prompts.length, 1)
  assert.match(fixture.prompts[0] ?? '', /- board koh110\/1:/u)
  assert.match(fixture.prompts[0] ?? '', /items 3: Done 2, Review 1/u)

  // 観測不変 → precheckObservation が model を叩かない（変化がなければ model run しない）
  await fixture.advance(60)
  const second = await fixture.loop.tickOnce()
  assert.equal(second.kind, 'prechecked_noop')
  assert.equal(fixture.prompts.length, 1)

  // board の件数変化 → fingerprint 変化 → model run
  boardJson = JSON.stringify({
    totalCount: 4,
    items: [
      { status: 'Done', title: 'a' },
      { status: 'Done', title: 'b' },
      { status: 'Done', title: 'c' },
      { status: 'Todo', title: 'd' },
    ],
  })
  await fixture.advance(60)
  const third = await fixture.loop.tickOnce()
  assert.equal(third.kind, 'ran')
  assert.equal(fixture.prompts.length, 2)
  assert.match(fixture.prompts[1] ?? '', /items 4: Done 3, Todo 1/u)
})

test('loop 統合: Paseo agent state の summary が prompt に出る。attentionReason=finished は attention に数えない', async () => {
  const paseoDir = await makeTmpDir('araya-paseo-test-')
  await writeAgentFile(paseoDir, 'home-dev-araya', 'agent-a.json', {
    lastStatus: 'running',
    requiresAttention: false,
    attentionReason: null,
  })
  await writeAgentFile(paseoDir, 'home-dev-araya', 'agent-b.json', {
    lastStatus: 'waiting',
    requiresAttention: true,
    attentionReason: 'finished',
  })

  const fixture = await makeLoopFixture({
    scope: ['paseo:araya'],
    plugins: [paseoDiscoveryPlugin()],
    env: { ARAYA_PASEO_DIR: paseoDir },
  })

  const first = await fixture.loop.tickOnce()
  assert.equal(first.kind, 'ran')
  assert.match(fixture.prompts[0] ?? '', /- paseo agents \(araya\):/u)
  assert.match(fixture.prompts[0] ?? '', /agents 2: running 1, waiting 1, requiresAttention 0/u)
  assert.equal((fixture.prompts[0] ?? '').includes('agent-b'), false)

  await fixture.advance(60)
  const second = await fixture.loop.tickOnce()
  assert.equal(second.kind, 'prechecked_noop')
  assert.equal(fixture.prompts.length, 1)
})

test('loop 統合: gh 失敗時は gap 記録で loop は止まらず、precheck せず model run する', async () => {
  const fixture = await makeLoopFixture({
    scope: ['ghproject:koh110/1'],
    plugins: [ghProjectDiscoveryPlugin()],
    runCommand: fakeRunCommand(ghResult('', 1)),
  })

  const first = await fixture.loop.tickOnce()
  assert.equal(first.kind, 'ran')
  assert.equal(fixture.prompts.length, 1)

  await fixture.advance(60)
  const second = await fixture.loop.tickOnce()
  // gap がある occurrence は precheck しない（証拠が欠けた状態で code 側の noop を確定させない）
  assert.equal(second.kind, 'ran')
  assert.equal(fixture.prompts.length, 2)
})
