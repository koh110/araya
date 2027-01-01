import assert from 'node:assert/strict'
import os from 'node:os'
import { test } from 'vite-plus/test'
import type { BoundedProcessResult } from '../infrastructure/process.ts'
import type { LoopGoal } from './model.ts'
import {
  comparisonSinceMsOf,
  loopWorkComparisonText,
  loopWorkOutcomesText,
  outcomePeriodOf,
  strategyRecordOf,
  type LoopWorkRecord,
} from './work-outcomes.ts'

const NOW_MS = Date.parse('2026-12-27T12:00:00.000Z')
const PERIOD = outcomePeriodOf('7', NOW_MS)
// 作業は 10:00〜10:30
const BEFORE_WORK = '2026-12-27T09:59:00Z'
const DURING_WORK = '2026-12-27T10:15:00Z'
const AFTER_WORK = '2026-12-27T10:31:00Z'

function goalFixture(key: string, scope: string[]) {
  return {
    key,
    objective: '目的',
    scope,
    constraints: [],
    status: 'active',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    reviewAt: null,
    lastPatrolAt: null,
  } satisfies LoopGoal
}

const GOAL_A = goalFixture('goal-a', ['github:koh110/araya', 'ghproject:koh110/1'])

function workFixture(overrides: Partial<LoopWorkRecord> = {}) {
  return {
    requestId: 'loop-patrol:goal-a:1',
    goalKeys: ['goal-a'],
    startedAtMs: Date.parse('2026-12-27T10:00:00.000Z'),
    endedAtMs: Date.parse('2026-12-27T10:30:00.000Z'),
    verification: 'passed',
    totalTokens: 1_000,
    changedUrls: [],
    ...overrides,
  } satisfies LoopWorkRecord
}

function prUrl(number: number) {
  return `https://github.com/koh110/araya/pull/${number}`
}

function issueUrl(number: number) {
  return `https://github.com/koh110/araya/issues/${number}`
}

function itemFixture(
  state: { pullRequestState: string } | { issueState: string },
  nodes: readonly unknown[],
  overrides: {
    createdAt?: string
    lastEditedAt?: string
    comments?: readonly unknown[]
    hasNextPage?: boolean
  } = {},
) {
  return {
    ...state,
    createdAt: overrides.createdAt ?? '2026-12-01T00:00:00Z',
    lastEditedAt: overrides.lastEditedAt ?? null,
    comments: { pageInfo: { hasNextPage: false }, nodes: overrides.comments ?? [] },
    timelineItems: { pageInfo: { hasNextPage: overrides.hasNextPage ?? false }, nodes },
  }
}

// query の番号ごとに items を返す gh。無い番号があると、GitHub と同じく読めた分と errors を返して終了 code 1 になる
function githubFixture(items: Record<string, unknown>) {
  const queries: string[] = []

  return {
    queries,
    context: {
      cwd: os.tmpdir(),
      nowMs: () => {
        return NOW_MS
      },
      runCommand: async (_command: string, args: readonly string[]) => {
        const query = args.at(-1) ?? ''
        queries.push(query)
        const data = Object.fromEntries(
          [
            ...query.matchAll(
              /(i\d+): repository\(owner: "([^"]+)", name: "([^"]+)"\) \{\s+issueOrPullRequest\(number: (\d+)\)/gu,
            ),
          ].map(([, alias, owner, repo, number]) => {
            const item = items[`${owner}/${repo}#${number}`]

            return [alias, item === undefined ? null : { issueOrPullRequest: item }]
          }),
        )
        const failed = Object.values(data).includes(null)

        return {
          exitCode: failed ? 1 : 0,
          signal: null,
          stdout: JSON.stringify({ data, ...(failed ? { errors: [{ type: 'NOT_FOUND' }] } : {}) }),
          stderr: '',
          stdoutBytes: 0,
          stderrBytes: 0,
          terminationReason: undefined,
          terminationConfirmed: true,
        } satisfies BoundedProcessResult
      },
    },
  }
}

test('loop outcomes: 作業中に作成・更新された PR・Issue だけを、今の結末ごとに数える', async () => {
  const github = githubFixture({
    'koh110/araya#1': itemFixture({ pullRequestState: 'MERGED' }, [
      { commit: { committedDate: DURING_WORK } },
      { createdAt: AFTER_WORK },
    ]),
    'koh110/araya#2': itemFixture({ pullRequestState: 'OPEN' }, [], { createdAt: DURING_WORK }),
    // 作業前からある comment を、作業中に編集した
    'koh110/araya#3': itemFixture({ pullRequestState: 'CLOSED' }, [], {
      comments: [{ createdAt: BEFORE_WORK, lastEditedAt: DURING_WORK }],
    }),
    'koh110/araya#4': itemFixture({ issueState: 'CLOSED' }, [{ createdAt: DURING_WORK }]),
    'koh110/araya#5': itemFixture({ issueState: 'OPEN' }, [], { lastEditedAt: DURING_WORK }),
    // 作業の前後にだけ動いた Issue は、作業の成果にしない
    'koh110/araya#6': itemFixture({ issueState: 'CLOSED' }, [{ createdAt: AFTER_WORK }], {
      comments: [{ createdAt: AFTER_WORK, lastEditedAt: null }, { createdAt: BEFORE_WORK }],
    }),
  })
  assert.equal(
    (
      await loopWorkOutcomesText({
        records: [
          workFixture({
            changedUrls: [
              prUrl(1),
              prUrl(2),
              prUrl(3),
              issueUrl(4),
              issueUrl(5),
              issueUrl(6),
              'https://github.com/other/repo/pull/7',
              issueUrl(8),
            ],
          }),
        ],
        goals: [GOAL_A],
        period: PERIOD,
        github: github.context,
      })
    ).split('\n\n')[1],
    [
      'goal goal-a: 1 件',
      '  検証: 成功 1 / 失敗 0 / 不明 0',
      '  PR: merge 済み 1 / open 1 / merge せず close 1',
      '  Issue: close 済み 1 / open 1',
      '  結末が不明の PR・Issue: 1 件（GitHub から読めないか、goal の対象・作業中の更新を確かめられない）',
      '  成果に数えない申告: goal の対象外 1 件 / 作業中の作成・更新を確認できない 1 件',
      '  所要時間: 中央値 30分 / 合計 30分',
      '  token: 合計 1,000',
      '  戦略記録が無い作業: 1 件（戦略の比較には使えない）',
    ].join('\n'),
  )
  assert.equal(github.queries.length, 1)
  assert.match(github.queries[0] ?? '', /since: "2026-12-27T10:00:00\.000Z"/u)
  // since は作成時刻で絞るので、comment の編集は更新の新しい順の一覧から読む
  assert.match(
    github.queries[0] ?? '',
    /comments\(first: 100, orderBy: \{ field: UPDATED_AT, direction: DESC \}\)/u,
  )
  // goal の対象でない repository は、申告されても読まない
  assert.doesNotMatch(github.queries[0] ?? '', /owner: "other"/u)
})

test('loop outcomes: 同じ PR は goal ごとに 1 件とし、更新を確かめられた作業の結果を採る', async () => {
  const [, goalA, goalB] = (
    await loopWorkOutcomesText({
      records: [
        workFixture({ goalKeys: ['goal-a', 'goal-b'], changedUrls: [prUrl(1)] }),
        workFixture({
          startedAtMs: Date.parse('2026-12-27T11:00:00.000Z'),
          endedAtMs: Date.parse('2026-12-27T11:10:00.000Z'),
          // GraphQL が整数として読めない番号の書き方も、同じ PR として読む
          changedUrls: ['https://github.com/koh110/araya/pull/001'],
        }),
      ],
      goals: [GOAL_A, goalFixture('goal-b', ['github:koh110/*'])],
      period: PERIOD,
      github: githubFixture({
        'koh110/araya#1': itemFixture({ pullRequestState: 'MERGED' }, [{ createdAt: DURING_WORK }]),
      }).context,
    })
  ).split('\n\n')

  assert.match(goalA ?? '', /^goal goal-a: 2 件$/mu)
  assert.match(goalA ?? '', /PR: merge 済み 1 \/ open 0/u)
  assert.doesNotMatch(goalA ?? '', /成果に数えない申告|結末が不明/u)
  assert.match(goalB ?? '', /^goal goal-b: 1 件$/mu)
  assert.match(goalB ?? '', /PR: merge 済み 1 \/ open 0/u)
})

test('loop outcomes: 対象の repository が分からない goal の PR は、対象外ではなく不明にする', async () => {
  const changedUrls = [prUrl(1)]
  const sections = (
    await loopWorkOutcomesText({
      records: [
        workFixture({ goalKeys: [], changedUrls }),
        workFixture({ goalKeys: ['purged'], changedUrls }),
        workFixture({ goalKeys: ['project-only'], changedUrls }),
      ],
      goals: [GOAL_A, goalFixture('project-only', ['ghproject:koh110/1'])],
      period: PERIOD,
      github: githubFixture({
        'koh110/araya#1': itemFixture({ pullRequestState: 'MERGED' }, [{ createdAt: DURING_WORK }]),
      }).context,
    })
  )
    .split('\n\n')
    .slice(1, 4)

  assert.deepEqual(
    sections.map((section) => {
      return section.split('\n')[0]
    }),
    ['goal project-only: 1 件', 'goal purged（削除済み）: 1 件', 'goal を特定できない作業: 1 件'],
  )

  for (const section of sections) {
    assert.match(section, /PR: merge 済み 0 \/ open 0/u)
    assert.match(section, /結末が不明の PR・Issue: 1 件/u)
    assert.doesNotMatch(section, /成果に数えない申告/u)
  }
})

test('loop outcomes: 分からない検証結果・申告・使用量は、0 や成功に含めず件数で示す', async () => {
  const [summary, goalA] = (
    await loopWorkOutcomesText({
      records: [
        workFixture({ totalTokens: 1_234_567 }),
        workFixture({
          verification: 'failed',
          endedAtMs: Date.parse('2026-12-27T11:45:00.000Z'),
        }),
        workFixture({
          verification: 'unknown',
          totalTokens: null,
          changedUrls: null,
          endedAtMs: Date.parse('2026-12-27T10:00:20.000Z'),
        }),
        workFixture({ endedAtMs: null, verification: 'unknown', totalTokens: null }),
      ],
      goals: [GOAL_A],
      period: PERIOD,
      github: githubFixture({}).context,
    })
  ).split('\n\n')

  assert.match(summary ?? '', /直近 7 日に始まった作業（2026-12-20T12:00:00\.000Z 以降）/u)
  assert.match(summary ?? '', /終わった作業 3 件（ほかに実行中 1 件）/u)
  assert.equal(
    goalA,
    [
      'goal goal-a: 3 件',
      '  検証: 成功 1 / 失敗 1 / 不明 1',
      '  PR: merge 済み 0 / open 0 / merge せず close 0',
      '  Issue: close 済み 0 / open 0',
      '  PR・Issue の申告を確認できない作業: 1 件',
      '  所要時間: 中央値 30分 / 合計 2時間15分',
      '  token: 合計 1,235,567（使用量が不明の 1 件を含まない）',
      '  戦略記録が無い作業: 3 件（戦略の比較には使えない）',
    ].join('\n'),
  )
})

test('loop outcomes: 更新の履歴を最後まで読めないときと、gh を実行できないときは不明にする', async () => {
  const records = [workFixture({ changedUrls: [prUrl(1), prUrl(2)] })]
  const truncated = githubFixture({
    'koh110/araya#1': itemFixture({ pullRequestState: 'OPEN' }, [{ createdAt: AFTER_WORK }], {
      hasNextPage: true,
    }),
    // 読めた範囲に作業中の更新があれば、続きを読まなくても数えられる
    'koh110/araya#2': itemFixture({ pullRequestState: 'OPEN' }, [{ createdAt: DURING_WORK }], {
      hasNextPage: true,
    }),
  })
  const partial = await loopWorkOutcomesText({
    records,
    goals: [GOAL_A],
    period: PERIOD,
    github: truncated.context,
  })
  const failed = await loopWorkOutcomesText({
    records,
    goals: [GOAL_A],
    period: PERIOD,
    github: {
      ...truncated.context,
      runCommand: async () => {
        throw new Error('spawn gh ENOENT')
      },
    },
  })

  assert.match(partial, /PR: merge 済み 0 \/ open 1/u)
  assert.match(partial, /結末が不明の PR・Issue: 1 件/u)
  assert.match(failed, /PR: merge 済み 0 \/ open 0/u)
  assert.match(failed, /結末が不明の PR・Issue: 2 件/u)
})

test('loop outcomes: 読み取りの時間の上限を超えたら、残りは読まずに不明にする', async () => {
  const numbers = Array.from({ length: 130 }, (_, index) => {
    return index + 1
  })
  const github = githubFixture(
    Object.fromEntries(
      numbers.map((number) => {
        return [
          `koh110/araya#${number}`,
          itemFixture({ pullRequestState: 'MERGED' }, [{ createdAt: DURING_WORK }]),
        ]
      }),
    ),
  )
  let nowMs = NOW_MS
  const text = await loopWorkOutcomesText({
    records: [workFixture({ changedUrls: numbers.map(prUrl) })],
    goals: [GOAL_A],
    period: PERIOD,
    github: {
      ...github.context,
      nowMs: () => {
        return nowMs
      },
      runCommand: async (command, args) => {
        // 1 回目の読み取りに 1 分以上かかった
        nowMs = NOW_MS + 61_000

        return await github.context.runCommand(command, args)
      },
    },
  })

  // 25 件ずつ 4 本を同時に読み、上限を超えたので次の 30 件は読まない
  assert.equal(github.queries.length, 4)
  assert.match(text, /PR: merge 済み 100 \/ open 0/u)
  assert.match(text, /結末が不明の PR・Issue: 30 件/u)
})

test('loop outcomes: 期間は既定 7 日で、1〜90 の整数だけを受け付ける', () => {
  assert.deepEqual(outcomePeriodOf(undefined, NOW_MS), {
    days: 7,
    sinceMs: Date.parse('2026-12-20T12:00:00.000Z'),
  })
  assert.equal(outcomePeriodOf('90', NOW_MS).days, 90)

  for (const days of ['0', '91', '1.5', '', 'week']) {
    assert.throws(() => {
      return outcomePeriodOf(days, NOW_MS)
    }, /days は 1〜90 の整数/u)
  }
})

// 直近 7 日は 2026-12-20T12:00 から。前の 7 日は 2026-12-13T12:00 から
function previousWorkFixture(overrides: Partial<LoopWorkRecord> = {}) {
  return workFixture({
    startedAtMs: Date.parse('2026-12-15T10:00:00.000Z'),
    endedAtMs: Date.parse('2026-12-15T10:30:00.000Z'),
    ...overrides,
  })
}

const DURING_PREVIOUS_WORK = '2026-12-15T10:15:00Z'

test('loop outcomes: 比較は、前の N 日と直近 N 日の作業を goal ごとに並べる', async () => {
  const text = await loopWorkComparisonText({
    records: [
      workFixture({ changedUrls: [prUrl(2)], totalTokens: 1_000 }),
      workFixture({
        changedUrls: [issueUrl(3)],
        totalTokens: 500,
        endedAtMs: Date.parse('2026-12-27T10:20:00.000Z'),
      }),
      workFixture({ endedAtMs: null, verification: 'unknown', totalTokens: null }),
      // 同じ PR を 2 つの作業が更新した
      previousWorkFixture({ changedUrls: [prUrl(1)], totalTokens: 1_000 }),
      previousWorkFixture({ changedUrls: [prUrl(1)], totalTokens: 3_000, verification: 'failed' }),
      // 何も更新しなかった
      previousWorkFixture({ changedUrls: [], totalTokens: 2_000 }),
      // 申告も使用量も分からない
      previousWorkFixture({ changedUrls: null, totalTokens: null, verification: 'unknown' }),
    ],
    goals: [GOAL_A],
    period: PERIOD,
    github: githubFixture({
      'koh110/araya#1': itemFixture({ pullRequestState: 'MERGED' }, [
        { commit: { committedDate: DURING_PREVIOUS_WORK } },
      ]),
      'koh110/araya#2': itemFixture({ pullRequestState: 'OPEN' }, [], { createdAt: DURING_WORK }),
      'koh110/araya#3': itemFixture({ issueState: 'CLOSED' }, [{ createdAt: DURING_WORK }]),
    }).context,
  })
  const [summary, goalA] = text.split('\n\n')

  assert.equal(
    summary,
    [
      'Loop の作業の比較: 前の 7 日（2026-12-13T12:00:00.000Z 以降） → 直近 7 日（2026-12-20T12:00:00.000Z 以降）',
      '終わった作業 4 → 2 件（ほかに実行中 1 件）',
    ].join('\n'),
  )
  assert.equal(
    goalA,
    [
      'goal goal-a: 4 → 2 件',
      '  検証: 成功 2 → 2 / 失敗 1 → 0 / 不明 1 → 0',
      '  PR: merge 済み 1 → 0 / open 0 → 1 / merge せず close 0 → 0',
      '  Issue: close 済み 0 → 1 / open 0 → 0',
      '  複数の作業が更新した PR・Issue: 1 → 0 件',
      '  PR・Issue を更新しなかった作業: 1 → 0 件（確かめられない作業 1 → 0 件）',
      '  所要時間の中央値: 30分 → 30分',
      '  token: 合計 6,000 → 1,500 / 1 作業あたり 2,000 → 750（使用量が不明の作業 1 → 0 件を含まない）',
    ].join('\n'),
  )
  assert.match(text, /前の期間の方が、merge や close までの時間が長くなります/u)
})

test('loop outcomes: 比較の境目ちょうどに始まった作業は、直近の期間に入れる', async () => {
  assert.equal(comparisonSinceMsOf(PERIOD), Date.parse('2026-12-13T12:00:00.000Z'))

  const text = await loopWorkComparisonText({
    records: [
      workFixture({ startedAtMs: PERIOD.sinceMs }),
      workFixture({ startedAtMs: PERIOD.sinceMs - 1 }),
      workFixture({ startedAtMs: PERIOD.sinceMs - 2 }),
    ],
    goals: [GOAL_A],
    period: PERIOD,
    github: githubFixture({}).context,
  })

  assert.match(text, /^終わった作業 2 → 1 件$/mu)
  assert.match(text, /^goal goal-a: 2 → 1 件$/mu)
})

test('loop outcomes: 比較で、GitHub から読めない更新は「更新しなかった」に数えない', async () => {
  const text = await loopWorkComparisonText({
    records: [
      workFixture({ changedUrls: [prUrl(1)] }),
      // 読めた分に作業中の更新があれば、残りが読めなくても更新した作業とする
      workFixture({ changedUrls: [prUrl(1), prUrl(2)] }),
      // 作業中に動いていない PR と、goal の対象外の PR だけを申告した
      previousWorkFixture({
        changedUrls: [prUrl(2), 'https://github.com/other/repo/pull/7'],
      }),
    ],
    goals: [GOAL_A],
    period: PERIOD,
    github: githubFixture({
      'koh110/araya#2': itemFixture({ pullRequestState: 'OPEN' }, [], { createdAt: DURING_WORK }),
    }).context,
  })

  assert.match(
    text,
    /^ {2}PR・Issue を更新しなかった作業: 1 → 0 件（確かめられない作業 0 → 1 件）$/mu,
  )
  assert.match(text, /^ {2}結末が不明の PR・Issue: 0 → 1 件/mu)
})

test('loop outcomes: 比べる作業が無い期間は、0 を良い値に見せず、理由を区別できないと書く', async () => {
  const text = await loopWorkComparisonText({
    records: [workFixture({ totalTokens: null })],
    goals: [{ ...GOAL_A, createdAt: '2026-12-18T00:00:00.000Z' }],
    period: PERIOD,
    github: githubFixture({}).context,
  })

  assert.match(
    text,
    /^前の 7 日に終わった作業がありません。作業が無かったのか、記録が残っていないのかは区別できません。$/mu,
  )
  assert.match(text, /^ {2}所要時間の中央値: 作業なし → 30分$/mu)
  assert.match(text, /1 作業あたり 作業なし → 不明/u)
  // 前の期間の途中に作った goal は、比べる長さがそろっていない
  assert.match(
    text,
    /^ {2}goal の作成は 2026-12-18T00:00:00\.000Z で、前の 7 日の始まりより後です/mu,
  )
})

test('strategyRecordOf: 欠け・型違いは不明のまま残し、URL は重複を取り除く', () => {
  assert.equal(strategyRecordOf(undefined), null)
  assert.equal(strategyRecordOf('single'), null)
  assert.deepEqual(
    strategyRecordOf({
      strategyId: ' parallel ',
      strategyRevision: '',
      model: 42,
      evidenceUrls: [' https://example.com/a ', 'https://example.com/a', ''],
      dependencyCount: -1,
      parallelCount: 2.5,
      discarded: 'yes',
    }),
    {
      strategyId: 'parallel',
      strategyRevision: null,
      reason: null,
      model: null,
      provider: null,
      planRevision: null,
      evidenceUrls: ['https://example.com/a'],
      dependencyCount: null,
      parallelCount: null,
      planChanges: null,
      discarded: null,
    },
  )
  // 0 は欠測ではなく実測値として残す
  assert.deepEqual(
    strategyRecordOf({ parallelCount: 0, planChanges: 0, discarded: false })?.parallelCount,
    0,
  )
})

test('loop outcomes: 戦略記録が無い作業を不明として出し、記録があれば出さない', async () => {
  const without = await loopWorkOutcomesText({
    records: [workFixture()],
    goals: [GOAL_A],
    period: PERIOD,
    github: githubFixture({}).context,
  })
  assert.match(without, /^ {2}戦略記録が無い作業: 1 件（戦略の比較には使えない）$/mu)

  const withStrategy = await loopWorkOutcomesText({
    records: [
      workFixture({
        strategy: {
          strategyId: 'single',
          strategyRevision: 'r1',
          reason: null,
          model: null,
          provider: null,
          planRevision: null,
          evidenceUrls: null,
          dependencyCount: null,
          parallelCount: null,
          planChanges: null,
          discarded: null,
        },
      }),
    ],
    goals: [GOAL_A],
    period: PERIOD,
    github: githubFixture({}).context,
  })
  assert.doesNotMatch(withStrategy, /戦略記録が無い作業/u)
})
