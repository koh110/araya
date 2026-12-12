// Issue #175 の観測拡張 test。
// - ghproject plugin: `gh project item-list` の status 件数集計を section として出す
// - paseo plugin: `<paseoDir>/agents` 配下の agent state summary を section として出す
// - loop 統合: section が decision prompt に載り、fingerprint 変化→model run /
//   不変→precheckObservation で model を叩かない lifecycle を reuse する
// 失敗系（gh 失敗・board 不在・壊れた JSON・agent dir 不在）は空観測 / gap で loop を失敗させない。
// secret や実 ~/.paseo を触らず、test は fake dir と dummy runCommand だけで完結する。

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { ghProjectDiscoveryPlugin, type GhProjectBoardData } from './ghproject-plugin.ts'
import { paseoDiscoveryPlugin, type PaseoAgentData } from './paseo-plugin.ts'
import { createLoop } from './tick.ts'
import { writeLoopState } from './store.ts'
import { defaultState, type LoopGoal } from './model.ts'
import type { AnyDiscoveryPlugin, PluginContext } from './plugin.ts'
import type { BoundedCommandOptions, BoundedProcessResult } from '../infrastructure/process.ts'
import { collectSecretValues, createRedactor } from '../infrastructure/redaction.ts'

const NOW_ISO = '2026-12-01T00:00:00.000Z'

function makeGoal(scope: readonly string[]): LoopGoal {
  return {
    key: 'obs-175',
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

function pluginCtx(overrides?: Partial<PluginContext>): PluginContext {
  return {
    cwd: '/tmp',
    env: {},
    nowMs: () => new Date('2026-12-01T09:00:00.000Z').getTime(),
    timeoutMs: 5_000,
    ...overrides,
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

function fakeRunCommand(result: BoundedProcessResult | ((command: string, args: readonly string[]) => BoundedProcessResult)) {
  return async (_command: string, _args: readonly string[], _options: BoundedCommandOptions): Promise<BoundedProcessResult> => {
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

// ---------------------------------------------------------------------------
// ghproject plugin（unit）
// ---------------------------------------------------------------------------

const BOARD_JSON = JSON.stringify({
  totalCount: 3,
  items: [
    { status: 'Done', title: 'a' },
    { status: 'Done', title: 'b' },
    { status: 'Review', title: 'c' },
  ],
})

test('ghproject: status 件数を data に集計し、安定した fingerprint と section 行を作る', async () => {
  const plugin = ghProjectDiscoveryPlugin()
  assert.equal(plugin.acceptsTarget('koh110/1'), true)
  assert.equal(plugin.acceptsTarget('koh110/not-a-number'), false)

  const observations = await plugin.collect(['koh110/1'], pluginCtx({
    runCommand: fakeRunCommand(ghResult(BOARD_JSON)),
  }))

  assert.equal(observations.length, 1)
  const observation = observations[0]
  assert.ok(observation !== undefined)
  assert.equal(observation.target, 'koh110/1')
  assert.deepEqual(observation.gaps, [])
  assert.notEqual(observation.fingerprint, null)
  const data = observation.data as GhProjectBoardData
  assert.equal(data.totalCount, 3)
  assert.deepEqual(data.statusCounts, [
    { name: 'Done', count: 2 },
    { name: 'Review', count: 1 },
  ])

  // 同一 board なら fingerprint が一致する（precheckObservation の再利用条件）
  const again = await plugin.collect(['koh110/1'], pluginCtx({
    runCommand: fakeRunCommand(ghResult(BOARD_JSON)),
  }))
  assert.equal(again[0]?.fingerprint, observation.fingerprint)

  const view = plugin.assemble('occ-1', observations, pluginCtx())
  assert.ok(view !== null)
  assert.equal(view?.snapshot, null)
  assert.equal(view?.observation.repos.length, 0)
  const section = view?.observation.sections?.[0]
  assert.ok(section !== undefined)
  assert.equal(section.section, 'board koh110/1')
  assert.deepEqual(section.lines, ['items 3: Done 2, Review 1'])
})

test('ghproject: title が変わっただけでは fingerprint は変わらない（集計が同じなら変化なし）', async () => {
  const plugin = ghProjectDiscoveryPlugin()
  const before = await plugin.collect(['koh110/1'], pluginCtx({
    runCommand: fakeRunCommand(ghResult(BOARD_JSON)),
  }))
  const renamed = JSON.stringify({
    totalCount: 3,
    items: [
      { status: 'Done', title: 'renamed a' },
      { status: 'Done', title: 'renamed b' },
      { status: 'Review', title: 'renamed c' },
    ],
  })
  const after = await plugin.collect(['koh110/1'], pluginCtx({
    runCommand: fakeRunCommand(ghResult(renamed)),
  }))

  assert.equal(after[0]?.fingerprint, before[0]?.fingerprint)
})

test('ghproject: gh 失敗・壊れた JSON は gap + null fingerprint（run を失敗させない）', async () => {
  const plugin = ghProjectDiscoveryPlugin()

  const failed = await plugin.collect(['koh110/1'], pluginCtx({
    runCommand: fakeRunCommand(ghResult('', 1)),
  }))
  assert.equal(failed[0]?.fingerprint, null)
  assert.equal(failed[0]?.gaps.length, 1)
  assert.match(failed[0]?.gaps[0] ?? '', /exit 1/u)

  const corrupt = await plugin.collect(['koh110/1'], pluginCtx({
    runCommand: fakeRunCommand(ghResult('not-json')),
  }))
  assert.equal(corrupt[0]?.fingerprint, null)
  assert.equal(corrupt[0]?.gaps.length, 1)

  // 全 target が観測不能なら assemble は view を出さない（fingerprint・gap だけ lifecycle へ）
  assert.equal(plugin.assemble('occ-2', failed, pluginCtx()), null)
})

test('ghproject: status 名は制御文字除去・60 字 cut・空なら unknown（外部 text のサニタイズ）', async () => {
  const plugin = ghProjectDiscoveryPlugin()
  const board = JSON.stringify({
    items: [
      { status: 'To​do\nlist\t' },
      { status: 'x'.repeat(200) },
      { status: '   ' },
    ],
  })
  const observations = await plugin.collect(['koh110/1'], pluginCtx({
    runCommand: fakeRunCommand(ghResult(board)),
  }))
  const data = observations[0]?.data as GhProjectBoardData
  const names = data.statusCounts.map((status) => {
    return status.name
  })

  assert.ok(names.includes('To​do list'))
  assert.ok(names.some((name) => {
    return name === 'x'.repeat(60)
  }))
  assert.ok(names.includes('unknown'))
  for (const name of names) {
    assert.match(name, /^[\x20-\x7e\u00a0-\uffff]{1,60}$/u)
  }
})

// ---------------------------------------------------------------------------
// paseo plugin（unit）
// ---------------------------------------------------------------------------

test('paseo: agent state を集計し attentionReason=finished は attention 扱いしない', async () => {
  const paseoDir = await makeTmpDir('araya-paseo-test-')
  await writeAgentFile(paseoDir, 'home-dev-araya', 'agent-a.json', {
    title: 'untrusted title should not appear',
    lastStatus: 'running',
    requiresAttention: false,
    attentionReason: null,
  })
  await writeAgentFile(paseoDir, 'home-dev-araya', 'agent-b.json', {
    lastStatus: 'waiting',
    requiresAttention: true,
    attentionReason: 'question',
  })
  await writeAgentFile(paseoDir, 'home-dev-other', 'agent-c.json', {
    lastStatus: 'done',
    requiresAttention: true,
    attentionReason: 'finished',
  })

  const plugin = paseoDiscoveryPlugin()
  assert.equal(plugin.acceptsTarget('araya'), true)
  assert.equal(plugin.acceptsTarget('../escape'), false)

  const observations = await plugin.collect(['araya'], pluginCtx({
    env: { ARAYA_PASEO_DIR: paseoDir },
  }))
  const data = observations[0]?.data as PaseoAgentData
  assert.equal(observations[0]?.fingerprint === null, false)
  assert.equal(data.matchedDirs.length, 1)
  assert.equal(data.agents.length, 2)
  assert.equal(data.skipped, 0)

  const view = plugin.assemble('occ-3', observations, pluginCtx())
  const section = view?.observation.sections?.[0]
  assert.ok(section !== undefined)
  assert.equal(section.section, 'paseo agents (araya)')
  // requiresAttention 2 件のうち finished は Attention 行に出さず 1 件だけ載る
  assert.match(section.lines[0] ?? '', /agents 2: running 1, waiting 1, requiresAttention 1/u)
  assert.match(section.lines.join('\n'), /home-dev-araya\/agent-b: waiting \(question\)/u)
  assert.equal(section.lines.join('\n').includes('finished'), false)
  // 外部 text（title）は summary に載せない
  assert.equal(section.lines.join('\n').includes('untrusted title'), false)

  // 同一 state なら fingerprint 一致（precheck 経路を reuse）
  const again = await plugin.collect(['araya'], pluginCtx({ env: { ARAYA_PASEO_DIR: paseoDir } }))
  assert.equal(again[0]?.fingerprint, observations[0]?.fingerprint)
})

test('paseo: 壊れた JSON は skip として数え、collect は成功する', async () => {
  const paseoDir = await makeTmpDir('araya-paseo-test-')
  await writeAgentFile(paseoDir, 'dev-araya', 'ok.json', { lastStatus: 'idle' })
  await fs.writeFile(path.join(paseoDir, 'agents', 'dev-araya', 'bad.json'), '{{{', 'utf8')

  const plugin = paseoDiscoveryPlugin()
  const observations = await plugin.collect(['araya'], pluginCtx({ env: { ARAYA_PASEO_DIR: paseoDir } }))
  const data = observations[0]?.data as PaseoAgentData

  assert.notEqual(observations[0]?.fingerprint, null)
  assert.deepEqual(observations[0]?.gaps, [])
  assert.equal(data.agents.length, 1)
  assert.equal(data.skipped, 1)
  const view = plugin.assemble('occ-4', observations, pluginCtx())
  assert.match(view?.observation.sections?.[0]?.lines[0] ?? '', /読めない file 1/u)
})

test('paseo: agent dir 不在は空観測（gap にしない・fingerprint は安定）', async () => {
  const paseoDir = await makeTmpDir('araya-paseo-test-')
  const plugin = paseoDiscoveryPlugin()
  const observations = await plugin.collect(['araya'], pluginCtx({ env: { ARAYA_PASEO_DIR: paseoDir } }))
  const data = observations[0]?.data as PaseoAgentData

  assert.deepEqual(observations[0]?.gaps, [])
  assert.equal(data.agents.length, 0)
  assert.match(data.note ?? '', /agent dir/u)
  const again = await plugin.collect(['araya'], pluginCtx({ env: { ARAYA_PASEO_DIR: paseoDir } }))
  assert.equal(again[0]?.fingerprint, observations[0]?.fingerprint)
})

test('paseo: dir 読み取りの予期しない失敗は gap + null fingerprint（loop は失敗しない）', async () => {
  const root = await makeTmpDir('araya-paseo-test-')
  // `agents` が file だと readdir は ENOTDIR を投げる（ENOENT ではない）
  await fs.writeFile(path.join(root, 'agents'), 'not a dir', 'utf8')

  const plugin = paseoDiscoveryPlugin()
  const observations = await plugin.collect(['araya'], pluginCtx({ env: { ARAYA_PASEO_DIR: root } }))

  assert.equal(observations[0]?.fingerprint, null)
  assert.equal(observations[0]?.gaps.length, 1)
  assert.equal(plugin.assemble('occ-5', observations, pluginCtx()), null)
})

// ---------------------------------------------------------------------------
// loop 統合（createLoop + plugin-neutral test と同じ fixture 形）
// ---------------------------------------------------------------------------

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
    nowMs: () => currentMs,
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
    runCommand: fakeRunCommand(() => ghResult(boardJson)),
  })

  const first = await fixture.loop.tickOnce()
  assert.equal(first.kind, 'ran')
  assert.equal(fixture.prompts.length, 1)
  assert.match(fixture.prompts[0] ?? '', /- board koh110\/1:/u)
  assert.match(fixture.prompts[0] ?? '', /items 3: Done 2, Review 1/u)

  // 観測不変 → precheckObservation が model を叩かない（#175: 変化がなければ model run しない）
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