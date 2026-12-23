// `github:<owner>/*` wildcard の scope 拡張 test（docs/spec/discovery-plugin-boundary.md の grammar 拡張）。
// 対象: grammar（parse・acceptsTarget）、gh repo list による決定的展開（archived 除外・名前昇順）、
// 明示指定優先・dedupe・truncation gap、展開失敗が gap として観測を壊さないこと、
// 展開済み repo が observation・snapshot に載ること。既存 `owner/repo` の挙動は plugin.test.ts で確認。

import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'

import { githubDiscoveryPlugin } from './github.ts'
import {
  DISCOVERY_SCOPE_TARGET_PATTERN,
  parseDiscoveryScope,
  pluginTargetsOf,
  type LoopGoal,
} from '../model.ts'
import { isObservationRepo, isObservationWildcardRepo } from '../observe.ts'
import type { PluginContext } from '../plugin.ts'
import type { BoundedProcessResult } from '../../infrastructure/process.ts'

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

function ghFailure(text: string): BoundedProcessResult {
  return {
    exitCode: 1,
    signal: null,
    stdout: '',
    stderr: text,
    stdoutBytes: 0,
    stderrBytes: Buffer.byteLength(text),
    terminationReason: undefined,
    terminationConfirmed: true,
  }
}

type RepoListEntry = {
  name: string
  isPrivate: boolean
  archivedAt: string | null
}

function repoListPayload(entries: readonly RepoListEntry[]) {
  return entries.map((entry) => {
    return {
      name: entry.name,
      isPrivate: entry.isPrivate,
      archivedAt: entry.archivedAt,
    }
  })
}

function emptyItemsPayload() {
  return []
}

function testGoal(scope: string[]): LoopGoal {
  const now = '2026-12-01T00:00:00.000Z'

  return {
    key: 'wildcard-probe',
    objective: 'wildcard の展開と枠の消費を確かめる',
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

// gh repo list / issue list / pr list を runCommand で捌く fixture
function makeCtx(run: (args: readonly string[]) => BoundedProcessResult): PluginContext {
  return ctxFixture({
    runCommand: async (_command: string, args: readonly string[]) => {
      return run(args)
    },
  })
}

function repoListArgsOf(args: readonly string[]) {
  return args[0] === 'repo' && args[1] === 'list'
}

test('grammar: github:<owner>/* が parse・target pattern を通る（class 中立 grammar + plugin 側 strict 検査）', () => {
  assert.equal(DISCOVERY_SCOPE_TARGET_PATTERN.test('koh110/*'), true)
  assert.deepEqual(parseDiscoveryScope('github:koh110/*'), {
    pluginId: 'github',
    target: 'koh110/*',
  })
  assert.equal(isObservationRepo('koh110/*'), false)
  assert.equal(isObservationWildcardRepo('koh110/*'), true)
  assert.equal(isObservationWildcardRepo('koh110/**'), false)
  assert.equal(isObservationWildcardRepo('*/araya'), false)
  assert.equal(isObservationWildcardRepo('koh110/araya'), false)

  const plugin = githubDiscoveryPlugin()
  assert.equal(plugin.acceptsTarget('koh110/*'), true)
  assert.equal(plugin.acceptsTarget('koh110/araya'), true)
  assert.equal(plugin.acceptsTarget('koh110/**'), false)
  assert.equal(plugin.acceptsTarget('a/b/c'), false)

  assert.deepEqual(
    pluginTargetsOf([testGoal(['github:koh110/*', 'github:koh110/araya'])], 'github'),
    ['koh110/*', 'koh110/araya'],
  )
})

test('wildcard: gh repo list は archived を除き repo 名昇順で決定的に展開する（--json name,isPrivate,archivedAt）', async () => {
  const plugin = githubDiscoveryPlugin()
  const seenArgs: string[][] = []
  const ctx = makeCtx((args) => {
    seenArgs.push([...args])

    if (repoListArgsOf(args)) {
      // 入力の順が結果を決めないこと（昇順に並び替わる）
      return ghResult(
        repoListPayload([
          { name: 'zeta', isPrivate: false, archivedAt: null },
          { name: 'archived-one', isPrivate: false, archivedAt: '2026-01-01T00:00:00Z' },
          { name: 'alpha', isPrivate: true, archivedAt: null },
          { name: 'bad name', isPrivate: false, archivedAt: null },
          { name: 'beta', isPrivate: false, archivedAt: null },
        ]),
      )
    }

    return ghResult(emptyItemsPayload())
  })

  const observations = await plugin.collect(['koh110/*'], ctx)
  assert.equal(observations.length, 1)
  const first = observations[0]
  assert.ok(first)
  assert.equal(first?.target, 'koh110/*')
  assert.ok(Array.isArray(first.data))
  // archived・grammar 外 name を除き名前昇順
  assert.deepEqual(
    first.data.map((repo) => {
      return repo.repo
    }),
    ['koh110/alpha', 'koh110/beta', 'koh110/zeta'],
  )
  // expansion fingerprint は決定的（16 hex）。repo list の args 形も固定
  assert.equal(typeof first.fingerprint, 'string')
  assert.equal(first.fingerprint?.length, 16)
  assert.deepEqual(first?.gaps, [])
  const listArgs = seenArgs.find((args) => {
    return repoListArgsOf(args)
  })
  assert.deepEqual(listArgs, [
    'repo',
    'list',
    'koh110',
    '--limit',
    '6',
    '--json',
    'name,isPrivate,archivedAt',
  ])
})

test('wildcard: 明示指定 repo を優先し、残り枠まで採用。重複はスキップ、超過は truncation gap', async () => {
  const plugin = githubDiscoveryPlugin()
  const ctx = makeCtx((args) => {
    if (repoListArgsOf(args)) {
      return ghResult(
        repoListPayload([
          { name: 'explicit-one', isPrivate: false, archivedAt: null },
          { name: 'beta', isPrivate: false, archivedAt: null },
          { name: 'alpha', isPrivate: false, archivedAt: null },
          { name: 'zeta', isPrivate: false, archivedAt: null },
          { name: 'eta', isPrivate: false, archivedAt: null },
          { name: 'theta', isPrivate: false, archivedAt: null },
        ]),
      )
    }

    return ghResult(emptyItemsPayload())
  })

  // 明示 4 + wildcard: 残り 2 枠。alpha/beta を採用し、dedupe と truncation gap だけ
  const observations = await plugin.collect(
    [
      'koh110/explicit-one',
      'koh110/explicit-two',
      'koh110/explicit-three',
      'koh110/explicit-four',
      'koh110/*',
    ],
    ctx,
  )

  assert.deepEqual(
    observations.map((obs) => {
      return obs.target
    }),
    [
      'koh110/explicit-one',
      'koh110/explicit-two',
      'koh110/explicit-three',
      'koh110/explicit-four',
      'koh110/*',
    ],
  )
  const wildcard = observations[4]
  assert.ok(wildcard)
  assert.ok(Array.isArray(wildcard.data))
  assert.deepEqual(
    wildcard.data.map((repo) => {
      return repo.repo
    }),
    ['koh110/alpha', 'koh110/beta'],
  )
  assert.equal(
    (wildcard?.gaps ?? []).some((gap) => {
      return gap.includes('expansion truncated') && gap.includes('6 repos')
    }),
    true,
  )
})

test('wildcard: gh repo list の失敗は gap になり、観測全体は失敗させない（fingerprint は null 側）', async () => {
  const plugin = githubDiscoveryPlugin()
  const ctx = makeCtx((args) => {
    if (repoListArgsOf(args)) {
      return ghFailure('gh: Not Found (HTTP 404)')
    }

    return ghResult(emptyItemsPayload())
  })

  const observations = await plugin.collect(['koh110/*', 'koh110/ok-repo'], ctx)
  const wildcard = observations.find((obs) => {
    return obs.target === 'koh110/*'
  })
  const explicit = observations.find((obs) => {
    return obs.target === 'koh110/ok-repo'
  })

  // 明示指定 repo は従来どおり観測される（展開失敗が波及しない）
  assert.notEqual(explicit, undefined)
  assert.deepEqual(explicit?.gaps, [])
  assert.equal(typeof explicit?.fingerprint, 'string')
  assert.notEqual(wildcard, undefined)
  assert.deepEqual(wildcard?.data, [])
  assert.equal(wildcard?.fingerprint, null)
  assert.equal(
    (wildcard?.gaps ?? []).some((gap) => {
      return gap.startsWith('expansion failed:') && gap.includes('gh repo list koh110')
    }),
    true,
  )
})

test('wildcard: 展開済み repo が observation・snapshot に載る（title などの external text は snapshot に入らない）', async () => {
  const plugin = githubDiscoveryPlugin()
  const ctx = makeCtx((args) => {
    if (repoListArgsOf(args)) {
      return ghResult(repoListPayload([{ name: 'araya', isPrivate: false, archivedAt: null }]))
    }

    if (args.includes('issue')) {
      return ghResult([{ number: 5, title: 'secret title', updatedAt: '2026-12-01T08:00:00Z' }])
    }

    return ghResult([
      { number: 9, title: 'pr title', isDraft: true, updatedAt: '2026-12-01T08:30:00Z' },
    ])
  })

  const observations = await plugin.collect(['koh110/*'], ctx)
  const view = plugin.assemble('loop:2026-12-01T09:00:00.000Z', observations, ctx)

  if (view === null) {
    assert.fail('expected an assembled GitHub observation')
  }

  // 展開済み repo が observation に載る（repo 単位の観測。wildcard target 名は repo にならない）
  assert.deepEqual(
    view.observation.repos.map((repo) => {
      return repo.repo
    }),
    ['koh110/araya'],
  )
  assert.equal(view.observation.repos[0]?.openIssues, 1)
  assert.equal(view.observation.repos[0]?.draftPrs, 1)
  // snapshot は repo 形（owner/repo）だけ。wildcard target は snapshot に現れない
  assert.ok(view.snapshot !== null)
  assert.deepEqual(
    view.snapshot.repos.map((repo) => {
      return repo.repo
    }),
    ['koh110/araya'],
  )
  assert.deepEqual(view.snapshot.repos[0]?.issueNumbers, ['5'])
  assert.notEqual(JSON.stringify(view.snapshot).includes('secret title'), true)
  assert.notEqual(JSON.stringify(view.snapshot).includes('koh110/*'), true)
})

test('wildcard: 展開済み repo に gap（観測壊れ）がある場合、集約 fingerprint は null に倒す', async () => {
  const plugin = githubDiscoveryPlugin()
  const ctx = makeCtx((args) => {
    if (repoListArgsOf(args)) {
      return ghResult(
        repoListPayload([
          { name: 'good', isPrivate: false, archivedAt: null },
          { name: 'broken', isPrivate: false, archivedAt: null },
        ]),
      )
    }

    if (args[0] === 'issue' && args.includes('koh110/broken')) {
      return ghFailure('gh: broken')
    }

    return ghResult(emptyItemsPayload())
  })

  const observations = await plugin.collect(['koh110/*'], ctx)
  const wildcard = observations[0]

  assert.equal(wildcard?.fingerprint, null)
  // repo 単位の gap が wildcard target の gap に repo 名付きで載る
  assert.equal(
    (wildcard?.gaps ?? []).some((gap) => {
      return gap.startsWith('koh110/broken: ')
    }),
    true,
  )
})
