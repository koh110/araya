// Discovery plugin contract の unit test（docs/spec/discovery-plugin-boundary.md 実装順 1）。
// 対象: scope grammar（parse・target 解決）、GitHub adapter の落し込み、snapshot shape の不変。

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'vite-plus/test'

import {
  DISCOVERY_PLUGIN_ID_PATTERN,
  DISCOVERY_SCOPE_TARGET_PATTERN,
  goalFingerprintOf,
  parseDiscoveryScope,
  pluginTargetsOf,
  scopeTargetsOfGoal,
  type LoopGoal,
} from './model.ts'
import { githubDiscoveryPlugin } from './plugins/github.ts'
import { isObservationRepo, type LoopRepoObservation } from './observe.ts'
import type { PluginContext } from './plugin.ts'
import type { BoundedProcessResult } from '../infrastructure/process.ts'

function ghResult(payload: unknown): BoundedProcessResult {
  const stdout = JSON.stringify(payload)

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
}

function testGoal(scope: string[]): LoopGoal {
  const now = '2026-12-01T00:00:00.000Z'

  return {
    key: 'scope-probe',
    objective: 'scope grammar の target 解決を確かめる',
    scope,
    constraints: [],
    status: 'active',
    createdAt: now,
    updatedAt: now,
    reviewAt: '2027-01-01T00:00:00.000Z',
    lastPatrolAt: null,
  }
}

function ctxFixture(extra: Partial<PluginContext> = {}): PluginContext {
  return {
    cwd: process.cwd(),
    nowMs: () => {
      return Date.UTC(2026, 11, 1, 9, 0, 0)
    },
    ...extra,
  }
}

test('parseDiscoveryScope: pluginId と target に分ける（github 形式は retrofit 前と同じ対象）', () => {
  assert.deepEqual(parseDiscoveryScope('github:koh110/araya'), {
    pluginId: 'github',
    target: 'koh110/araya',
  })
  assert.deepEqual(parseDiscoveryScope('market:boj:price-index'), {
    pluginId: 'market',
    target: 'boj:price-index',
  })
  // pluginId が無い・空は class 対象ではない
  assert.equal(parseDiscoveryScope('koh110/araya'), null)
  assert.equal(parseDiscoveryScope(':orphan'), null)
  assert.equal(parseDiscoveryScope('GitHub:koh110/araya'), null)
})

test('pluginTargetsOf / scopeTargetsOfGoal: unique・sorted（github のみの goal は retrofit 前と同じ集合）', () => {
  const goals = [
    testGoal(['github:koh110/beta', 'github:koh110/araya']),
    testGoal(['github:koh110/araya', 'market:boj']),
  ]

  assert.deepEqual(pluginTargetsOf(goals, 'github'), ['koh110/araya', 'koh110/beta'])
  assert.deepEqual(pluginTargetsOf(goals, 'market'), ['boj'])
  assert.deepEqual(pluginTargetsOf(goals, 'probe'), [])
  assert.deepEqual(scopeTargetsOfGoal(testGoal(['github:koh110/araya'])), ['koh110/araya'])
  assert.deepEqual(scopeTargetsOfGoal(testGoal(['github:koh110/b', 'market:m1'])), [
    'koh110/b',
    'm1',
  ])
})

test('goal fingerprint: target/fingerprint に区切り文字があっても異なる観測を衝突させない', () => {
  const first = goalFingerprintOf(testGoal(['market:foo:bar']), [
    { pluginId: 'market', repo: 'foo:bar', fingerprint: 'baz' },
  ])
  const second = goalFingerprintOf(testGoal(['market:foo']), [
    { pluginId: 'market', repo: 'foo', fingerprint: 'bar:baz' },
  ])

  assert.notEqual(first, second)
})

test('goal fingerprint: plugin の null fingerprint と literal unknown は別の観測として扱う', () => {
  const goal = testGoal(['market:boj'])
  const unknown = goalFingerprintOf(goal, [{ pluginId: 'market', repo: 'boj', fingerprint: null }])
  const literal = goalFingerprintOf(goal, [
    { pluginId: 'market', repo: 'boj', fingerprint: 'unknown' },
  ])

  assert.notEqual(unknown, literal)
})

test('goal fingerprint: observed failure と maxTargets 外の未観測を区別する', () => {
  const goal = testGoal(['market:boj'])
  const failed = goalFingerprintOf(goal, [{ pluginId: 'market', repo: 'boj', fingerprint: null }])
  const unobserved = goalFingerprintOf(goal, [
    { pluginId: 'market', repo: 'boj', fingerprint: null, observed: false },
  ])

  assert.notEqual(failed, unobserved)
})

test('goal fingerprint: GitHub plugin の literal unknown も null fingerprint と衝突させない', () => {
  const goal = testGoal(['github:koh110/araya'])
  const missing = goalFingerprintOf(goal, [
    { pluginId: 'github', repo: 'koh110/araya', fingerprint: null },
  ])
  const literal = goalFingerprintOf(goal, [
    { pluginId: 'github', repo: 'koh110/araya', fingerprint: 'unknown' },
  ])

  assert.notEqual(missing, literal)
})

test('goal fingerprint: GitHub-only hash encoding は維持し、観測対象外の scope は混ぜない', () => {
  const goal = testGoal(['github:koh110/araya'])
  const fingerprint = 'a'.repeat(16)
  const goalText = createHash('sha256')
    .update(`${goal.objective}\n${goal.constraints.join('\n')}`)
    .digest('hex')
    .slice(0, 16)
  const legacy = createHash('sha256')
    .update(`${goal.updatedAt}|${goalText}|koh110/araya:${fingerprint}`)
    .digest('hex')
    .slice(0, 16)
  const legacyUnknown = createHash('sha256')
    .update(`${goal.updatedAt}|${goalText}|koh110/araya:unknown`)
    .digest('hex')
    .slice(0, 16)

  assert.equal(goalFingerprintOf(goal, [{ repo: 'koh110/araya', fingerprint }]), legacy)
  assert.equal(
    goalFingerprintOf(goal, [{ repo: 'koh110/araya', fingerprint: null }]),
    legacyUnknown,
  )
  assert.equal(
    goalFingerprintOf(testGoal(['github:a/b/c']), []),
    goalFingerprintOf(testGoal([]), []),
  )
})

test('grammar は class 中立 shape、厳密検査は plugin 側（a/b/c は grammar を通るが repo 形ではない）', () => {
  assert.equal(DISCOVERY_SCOPE_TARGET_PATTERN.test('a/b/c'), true)
  assert.equal(DISCOVERY_SCOPE_TARGET_PATTERN.test('boj:price-index'), true)
  assert.equal(DISCOVERY_SCOPE_TARGET_PATTERN.test('not a repo'), false)
  assert.equal(isObservationRepo('a/b/c'), false)
  assert.equal(githubDiscoveryPlugin().acceptsTarget('a/b/c'), false)
  assert.equal(githubDiscoveryPlugin().acceptsTarget('koh110/araya'), true)
  assert.equal(DISCOVERY_PLUGIN_ID_PATTERN.test('github'), true)
  assert.equal(DISCOVERY_PLUGIN_ID_PATTERN.test('GitHub'), false)
})

test('github plugin: 空 target と grammar 上の invalid target は観測対象にしない（retrofit 前の ignore 挙動）', async () => {
  const plugin = githubDiscoveryPlugin()
  const ctx = ctxFixture({
    runCommand: async () => {
      throw new Error('runCommand を呼んではいけない')
    },
  })

  assert.deepEqual(await plugin.collect([], ctx), [])
  assert.deepEqual(await plugin.collect(['a/b/c'], ctx), [])
  assert.equal(plugin.assemble('loop:2026-12-01T09:00:00.000Z', [], ctx), null)
})

test('github plugin: fingerprint・gap・data への落し込みと snapshot shape（title を入れない reduce は retrofit 前と同じ）', async () => {
  const plugin = githubDiscoveryPlugin()
  let currentMs = Date.UTC(2026, 11, 1, 9, 0, 0)
  const pluginCtx = ctxFixture({
    nowMs: () => {
      return currentMs
    },
    runCommand: async (_command, args) => {
      return args[0] === 'issue'
        ? ghResult([{ number: 12, title: 'hoge', updatedAt: '2026-12-01T08:00:00Z' }])
        : ghResult([{ number: 7, title: 'pr-a', isDraft: true, updatedAt: '2026-12-01T08:30:00Z' }])
    },
  })
  const observations = await plugin.collect(['koh110/araya'], pluginCtx)

  assert.equal(observations.length, 1)
  const first = observations[0]
  assert.ok(first !== undefined)
  assert.equal(first.target, 'koh110/araya')
  assert.equal(typeof first.fingerprint, 'string')
  assert.equal(first.fingerprint?.length, 16)
  assert.deepEqual(first.gaps, [])
  const data = first.data
  assert.ok(isRepoObservationSummary(data))
  assert.equal(data.repo, 'koh110/araya')
  assert.equal(data.draftPrs, 1)

  currentMs += 60_000
  const view = plugin.assemble('loop:2026-12-01T09:00:00.000Z', observations, pluginCtx)
  if (view === null) {
    assert.fail('expected an assembled GitHub observation')
  }

  assert.equal(view.observation.collectedAt, '2026-12-01T09:00:00.000Z')
  assert.equal(view.snapshot?.observedAt, '2026-12-01T09:00:00.000Z')
  assert.equal(view.observation.repos[0]?.openPrs, 1)
  assert.ok(view.snapshot !== null)
  assert.equal(view.snapshot.occurrenceKey, 'loop:2026-12-01T09:00:00.000Z')
  const snapshotRepo = view.snapshot.repos[0]
  assert.ok(snapshotRepo !== undefined)
  // snapshot の observable shape: open 件数・number list・fingerprint・repo だけ（title・gap text は入らない）
  assert.deepEqual(Object.keys(snapshotRepo).sort(), [
    'closedPrNumbers',
    'draftPrs',
    'fingerprint',
    'issueNumbers',
    'mergedPrNumbers',
    'openIssues',
    'openPrs',
    'prNumbers',
    'repo',
  ])
  assert.deepEqual(snapshotRepo.issueNumbers, ['12'])
  assert.deepEqual(snapshotRepo.prNumbers, ['7'])
  assert.equal(snapshotRepo.fingerprint, first.fingerprint)
})

function isRepoObservationSummary(
  value: unknown,
): value is Pick<LoopRepoObservation, 'repo' | 'draftPrs'> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'repo' in value &&
    typeof value.repo === 'string' &&
    'draftPrs' in value &&
    (typeof value.draftPrs === 'number' || value.draftPrs === null)
  )
}
