// GitHub Project board 観測 plugin（ghproject）の unit test。
// 対象: `gh project item-list` の status 件数集計、fingerprint の安定性、
// 外部 text のサニタイズ、失敗系（gh 失敗・壊れた JSON）が gap になること。
// runCommand は dummy だけで完結し、実 `gh` も実 board にも触れない。

import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'

import { ghProjectDiscoveryPlugin, type GhProjectBoardData } from './ghproject.ts'
import type { PluginContext } from '../plugin.ts'
import type { BoundedCommandOptions, BoundedProcessResult } from '../../infrastructure/process.ts'

function pluginCtx(overrides?: Partial<PluginContext>) {
  return {
    cwd: '/tmp',
    env: {},
    nowMs: () => {
      return new Date('2026-12-01T09:00:00.000Z').getTime()
    },
    timeoutMs: 5_000,
    ...overrides,
  } satisfies PluginContext
}

function ghResult(stdout: string, exitCode: number | null = 0) {
  return {
    exitCode,
    signal: null,
    stdout,
    stderr: '',
    stdoutBytes: Buffer.byteLength(stdout),
    stderrBytes: 0,
    terminationReason: undefined,
    terminationConfirmed: false,
  } satisfies BoundedProcessResult
}

function fakeRunCommand(
  result:
    | BoundedProcessResult
    | ((command: string, args: readonly string[]) => BoundedProcessResult),
) {
  return async (_command: string, _args: readonly string[], _options: BoundedCommandOptions) => {
    return typeof result === 'function' ? result(_command, _args) : result
  }
}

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

  const observations = await plugin.collect(
    ['koh110/1'],
    pluginCtx({
      runCommand: fakeRunCommand(ghResult(BOARD_JSON)),
    }),
  )

  assert.equal(observations.length, 1)
  const observation = observations[0]
  assert.ok(observation !== undefined)
  assert.equal(observation.target, 'koh110/1')
  assert.deepEqual(observation.gaps, [])
  assert.notEqual(observation.fingerprint, null)
  const data = observation.data
  assert.ok(isGhProjectBoardData(data))
  assert.equal(data.totalCount, 3)
  assert.deepEqual(data.statusCounts, [
    { name: 'Done', count: 2 },
    { name: 'Review', count: 1 },
  ])

  // 同一 board なら fingerprint が一致する（precheckObservation の再利用条件）
  assert.equal(
    (
      await plugin.collect(
        ['koh110/1'],
        pluginCtx({
          runCommand: fakeRunCommand(ghResult(BOARD_JSON)),
        }),
      )
    )[0]?.fingerprint,
    observation.fingerprint,
  )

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
  // title だけを変えた board の前後で比較する（左が変更前、右が変更後）
  assert.equal(
    (
      await plugin.collect(
        ['koh110/1'],
        pluginCtx({
          runCommand: fakeRunCommand(ghResult(BOARD_JSON)),
        }),
      )
    )[0]?.fingerprint,
    (
      await plugin.collect(
        ['koh110/1'],
        pluginCtx({
          runCommand: fakeRunCommand(
            ghResult(
              JSON.stringify({
                totalCount: 3,
                items: [
                  { status: 'Done', title: 'renamed a' },
                  { status: 'Done', title: 'renamed b' },
                  { status: 'Review', title: 'renamed c' },
                ],
              }),
            ),
          ),
        }),
      )
    )[0]?.fingerprint,
  )
})

test('ghproject: gh 失敗・壊れた JSON は gap + null fingerprint（run を失敗させない）', async () => {
  const plugin = ghProjectDiscoveryPlugin()

  const failed = await plugin.collect(
    ['koh110/1'],
    pluginCtx({
      runCommand: fakeRunCommand(ghResult('', 1)),
    }),
  )
  assert.equal(failed[0]?.fingerprint, null)
  assert.equal(failed[0]?.gaps.length, 1)
  assert.match(failed[0]?.gaps[0] ?? '', /exit 1/u)

  const corrupt = await plugin.collect(
    ['koh110/1'],
    pluginCtx({
      runCommand: fakeRunCommand(ghResult('not-json')),
    }),
  )
  assert.equal(corrupt[0]?.fingerprint, null)
  assert.equal(corrupt[0]?.gaps.length, 1)

  // 全 target が観測不能なら assemble は view を出さない（fingerprint・gap だけ lifecycle へ）
  assert.equal(plugin.assemble('occ-2', failed, pluginCtx()), null)
})

test('ghproject: status 名は制御文字除去・60 字 cut・空なら unknown（外部 text のサニタイズ）', async () => {
  const data = (
    await ghProjectDiscoveryPlugin().collect(
      ['koh110/1'],
      pluginCtx({
        runCommand: fakeRunCommand(
          ghResult(
            JSON.stringify({
              items: [{ status: 'To​do\nlist\t' }, { status: 'x'.repeat(200) }, { status: '   ' }],
            }),
          ),
        ),
      }),
    )
  )[0]?.data
  assert.ok(isGhProjectBoardData(data))
  const names = data.statusCounts.map((status) => {
    return status.name
  })

  assert.ok(names.includes('To​do list'))
  assert.ok(
    names.some((name) => {
      return name === 'x'.repeat(60)
    }),
  )
  assert.ok(names.includes('unknown'))
  for (const name of names) {
    assert.match(name, /^[\x20-\x7e\u00a0-\uffff]{1,60}$/u)
  }
})

function isGhProjectBoardData(value: unknown): value is GhProjectBoardData {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'project' in value &&
    typeof value.project === 'string' &&
    'totalCount' in value &&
    typeof value.totalCount === 'number' &&
    'statusCounts' in value &&
    Array.isArray(value.statusCounts) &&
    value.statusCounts.every((status: unknown) => {
      return (
        typeof status === 'object' &&
        status !== null &&
        !Array.isArray(status) &&
        'name' in status &&
        typeof status.name === 'string' &&
        'count' in status &&
        typeof status.count === 'number'
      )
    })
  )
}
