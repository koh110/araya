import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'

import {
  OBSERVATION_ITEM_LIMIT,
  OBSERVATION_REPOS_MAX,
  collectGitHubObservations,
  observationSnapshotOf,
} from './observe.ts'
import {
  OBSERVATION_SNAPSHOT_ITEMS_MAX,
  OBSERVATION_SNAPSHOT_REPOS_MAX,
  OBSERVATION_SNAPSHOTS_KEPT,
} from './model.ts'
import type { BoundedProcessResult } from '../infrastructure/process.ts'

function ghResult(payload: unknown) {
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
  } satisfies BoundedProcessResult
}

function ghFailure(text: string) {
  return {
    exitCode: 1,
    signal: null,
    stdout: '',
    stderr: text,
    stdoutBytes: 0,
    stderrBytes: Buffer.byteLength(text),
    terminationReason: undefined,
    terminationConfirmed: true,
  } satisfies BoundedProcessResult
}

function issueNumbersPayload(count: number, start = 1) {
  return Array.from({ length: count }, (_entry, index) => {
    const number = start + index

    return {
      number,
      title: `title ${number}`,
      updatedAt: `2026-11-1${number % 9}T00:00:00Z`,
    }
  })
}

function prNumbersPayload(count: number, start = 1) {
  return Array.from({ length: count }, (_entry, index) => {
    const number = start + index

    return {
      number,
      title: `pr title ${number}`,
      isDraft: number % 2 === 0,
      updatedAt: `2026-11-1${number % 9}T00:00:00Z`,
    }
  })
}

function makeDeps(command: (args: readonly string[]) => BoundedProcessResult) {
  return {
    cwd: process.cwd(),
    env: {},
    nowMs: () => {
      return Date.parse('2026-11-19T09:00:00.000Z')
    },
    runCommand: async (_command: string, args: readonly string[]) => {
      return command(args)
    },
  }
}

test('loop observe: open list の number list を保持し、snapshot には title など external text を入れない', async () => {
  const observation = await collectGitHubObservations(
    ['koh110/araya'],
    makeDeps((args) => {
      if (args.includes('issue')) {
        // 重複 number は 1 本に揃える（gh の echo・page 重複で evidence が膨らまない）
        return ghResult([
          { number: 10, title: 'loop discovery loop', updatedAt: '2026-11-18T00:00:00Z' },
          { number: 12, title: 'human token leak', updatedAt: '2026-11-17T00:00:00Z' },
          { number: 10, title: 'loop discovery loop', updatedAt: '2026-11-18T00:00:00Z' },
        ])
      }

      if (args.includes('closed')) {
        // closed PR list は mergedAt で merged / closed に分ける
        return ghResult([
          {
            number: 31,
            title: 'closed evidence',
            mergedAt: null,
            updatedAt: '2026-11-18T00:00:00Z',
          },
          {
            number: 29,
            title: 'merged evidence',
            mergedAt: '2026-11-18T00:00:00Z',
            updatedAt: '2026-11-18T00:00:00Z',
          },
        ])
      }

      // draft PR も number だけで表す（#33(draft) のような形は snapshot にしない）
      return ghResult([
        { number: 33, title: 'draft evidence', isDraft: true, updatedAt: '2026-11-19T00:00:00Z' },
      ])
    }),
  )
  const repo = observation.repos[0]
  assert.notEqual(repo, undefined)
  assert.deepEqual(repo?.issueNumbers, ['10', '12'])
  assert.deepEqual(repo?.prNumbers, ['33'])
  assert.equal(repo?.openIssues, 3)
  assert.equal(repo?.openPrs, 1)
  assert.equal(repo?.draftPrs, 1)
  assert.notEqual(repo?.fingerprint, null)

  const snapshot = observationSnapshotOf('loop:2026-11-19T09:00:00.000Z', observation)
  assert.deepEqual(snapshot, {
    occurrenceKey: 'loop:2026-11-19T09:00:00.000Z',
    observedAt: observation.collectedAt,
    repos: [
      {
        repo: 'koh110/araya',
        openIssues: 3,
        openPrs: 1,
        draftPrs: 1,
        issueNumbers: ['10', '12'],
        prNumbers: ['33'],
        mergedPrNumbers: ['29'],
        closedPrNumbers: ['31'],
        // fingerprint は observe の値そのまま（snapshot のために fingerprint の意味を変えない）
        fingerprint: repo?.fingerprint ?? null,
      },
    ],
  })

  // title・gap text は snapshot に混ざらない（external text を durable な state に溜めない）
  const serialized = JSON.stringify(snapshot)
  assert.equal(serialized.includes('loop discovery loop'), false)
  assert.equal(serialized.includes('draft evidence'), false)
})

test('loop observe: number list は bound で打ち切り、fingerprint は title 変化で動かない', async () => {
  assert.equal(OBSERVATION_SNAPSHOT_ITEMS_MAX, OBSERVATION_ITEM_LIMIT)
  assert.equal(OBSERVATION_SNAPSHOT_REPOS_MAX, OBSERVATION_REPOS_MAX)

  const withTitlesA = await collectGitHubObservations(
    ['koh110/araya'],
    makeDeps((args) => {
      return args.includes('issue')
        ? ghResult(issueNumbersPayload(OBSERVATION_ITEM_LIMIT + 10))
        : ghResult(prNumbersPayload(2))
    }),
  )

  // list の保持は bound まで（gh が返す long list を state に溜めない）
  assert.equal(withTitlesA.repos[0]?.issueNumbers.length, OBSERVATION_SNAPSHOT_ITEMS_MAX)
  assert.equal(withTitlesA.repos[0]?.prNumbers.length, 2)
  // fingerprint は number 集合と件数だけ。title を直しただけで precheck が空振りしない
  assert.equal(
    withTitlesA.repos[0]?.fingerprint,
    (
      await collectGitHubObservations(
        ['koh110/araya'],
        makeDeps((args) => {
          if (args.includes('issue')) {
            return ghResult(
              issueNumbersPayload(OBSERVATION_ITEM_LIMIT + 10).map((entry, index) => {
                return {
                  ...entry,
                  title: `人間が書き直した title ${index}`,
                }
              }),
            )
          }

          return ghResult(prNumbersPayload(2))
        }),
      )
    ).repos[0]?.fingerprint,
  )
})

test('loop observe: item に label と PR が閉じる issue を載せ、件数・長さを絞り、fingerprint と snapshot には入れない（Issue #245）', async () => {
  function issues(labels: unknown) {
    return [
      { number: 7, title: '設計が要る', updatedAt: '2026-12-10T00:00:00Z', labels },
      { number: 8, title: 'label なし', updatedAt: '2026-12-09T00:00:00Z' },
    ]
  }
  function pulls(closing: unknown) {
    return [
      {
        number: 9,
        title: 'fix',
        isDraft: true,
        updatedAt: '2026-12-11T00:00:00Z',
        labels: [{ name: 'bug' }],
        closingIssuesReferences: closing,
      },
    ]
  }
  function collect(labels: unknown, closing: unknown) {
    return collectGitHubObservations(
      ['koh110/araya'],
      makeDeps((args) => {
        return args.includes('issue') ? ghResult(issues(labels)) : ghResult(pulls(closing))
      }),
    )
  }

  const observed = await collect(
    [
      { name: 'design' },
      { name: 'x'.repeat(100) },
      ...Array.from({ length: 8 }, (_v, n) => {
        return { name: `l${n}` }
      }),
      { id: 1 },
      'bad',
    ],
    [
      { number: 7 },
      { number: 'x' },
      null,
      ...Array.from({ length: 8 }, (_v, n) => {
        return { number: 100 + n }
      }),
    ],
  )
  const items = observed.repos[0]?.items ?? []

  assert.equal(
    items[0],
    'pr #9 (draft) updated 2026-12-11 labels [bug] closes #7,#100,#101,#102,#103: fix',
  )
  assert.equal(
    items[1],
    `issue #7 updated 2026-12-10 labels [design, ${'x'.repeat(30)}, l0, l1, l2]: 設計が要る`,
  )
  assert.equal(items[2], 'issue #8 updated 2026-12-09: label なし')

  // label・参照の変化だけでは fingerprint を動かさない（更新時刻が変わらなければ precheck は noop のまま）
  assert.equal(
    observed.repos[0]?.fingerprint,
    (await collect([{ name: 'other' }], [])).repos[0]?.fingerprint,
  )

  // snapshot には external text（label 名）を入れない
  assert.doesNotMatch(JSON.stringify(observationSnapshotOf('loop:x', observed)), /design|bug/u)

  // label が配列でない gh の応答でも観測は壊れない
  assert.equal(
    (await collect('not-an-array', 'not-an-array')).repos[0]?.items[1],
    'issue #7 updated 2026-12-10: 設計が要る',
  )
})

test('loop observe: 観測に gap がある repo は number list が空で fingerprint null（snapshot でも比較できない）', async () => {
  const observation = await collectGitHubObservations(
    ['koh110/araya'],
    makeDeps((args) => {
      return args.includes('issue')
        ? ghFailure('gh: API rate limit exceeded')
        : ghResult(prNumbersPayload(1))
    }),
  )
  const repo = observation.repos[0]
  assert.notEqual(repo, undefined)
  assert.equal(repo?.openIssues, null)
  assert.deepEqual(repo?.issueNumbers, [])
  assert.deepEqual(repo?.prNumbers, ['1'])
  assert.equal(repo?.fingerprint, null)
  assert.equal(repo?.gaps.length, 1)

  const snapshot = observationSnapshotOf('loop:2026-11-19T09:00:00.000Z', observation)
  assert.equal(snapshot.repos[0]?.fingerprint, null)
  assert.deepEqual(snapshot.repos[0]?.issueNumbers, [])
  // gap text（外部由来の error text）は snapshot に入れない
  assert.equal(JSON.stringify(snapshot).includes('rate limit'), false)
})

test('loop observe: closed PR list の取得失敗では merged / closed list を設定しない（区別を推測しない）', async () => {
  const observation = await collectGitHubObservations(
    ['koh110/araya'],
    makeDeps((args) => {
      if (args.includes('issue')) {
        return ghResult(issueNumbersPayload(1))
      }

      if (args.includes('closed')) {
        return ghFailure('gh: API rate limit exceeded')
      }

      return ghResult(prNumbersPayload(1))
    }),
  )
  const repo = observation.repos[0]

  assert.equal(repo?.mergedPrNumbers, undefined)
  assert.equal(repo?.closedPrNumbers, undefined)
  assert.equal(repo?.gaps.length, 1)
  const snapshot = observationSnapshotOf('loop:2026-11-19T09:00:00.000Z', observation)
  assert.equal(snapshot.repos[0]?.mergedPrNumbers, undefined)
  assert.equal(snapshot.repos[0]?.closedPrNumbers, undefined)
})

test('loop observe: CI の失敗・回復と head 更新を観測し、title の変更だけでは fingerprint を変えない', async () => {
  const shaA = 'a'.repeat(40)
  const shaB = 'b'.repeat(40)
  async function collect(conclusion: string, headRefOid = shaA, title = 'dependency bump') {
    return (
      await collectGitHubObservations(
        ['koh110/limit-monitor'],
        makeDeps((args) => {
          if (args.includes('issue') || args.includes('closed')) return ghResult([])
          return ghResult([
            {
              number: 28,
              title,
              updatedAt: '2026-12-30T00:48:30Z',
              isDraft: false,
              author: { login: 'app/dependabot' },
              headRefOid,
              statusCheckRollup: [
                { name: 'test', workflowName: 'CI dashboard', status: 'COMPLETED', conclusion },
              ],
            },
          ])
        }),
      )
    ).repos[0]!
  }
  const pending = await collect('')
  const failed = await collect('FAILURE')
  const recovered = await collect('SUCCESS')
  const nextHead = await collect('FAILURE', shaB)
  assert.notEqual(pending.fingerprint, failed.fingerprint)
  assert.notEqual(failed.fingerprint, recovered.fingerprint)
  assert.notEqual(failed.fingerprint, nextHead.fingerprint)
  assert.equal(failed.fingerprint, (await collect('FAILURE', shaA, 'changed title')).fingerprint)
  assert.equal(pending.ciFailures?.length, 0)
  assert.deepEqual(failed.ciFailures, [
    { number: 28, headRefOid: shaA, author: 'app/dependabot', checks: ['CI dashboard / test'] },
  ])
  assert.equal(recovered.ciFailures?.length, 0)
  assert.doesNotMatch(
    JSON.stringify(observationSnapshotOf('loop:x', { collectedAt: '', repos: [failed] })),
    /CI dashboard|app\/dependabot/u,
  )
})

test('loop observe: 不正・未取得の author/head/check は候補にせず、draft の CI 失敗は観測する', async () => {
  const observation = await collectGitHubObservations(
    ['koh110/limit-monitor'],
    makeDeps((args) => {
      if (args.includes('issue') || args.includes('closed')) return ghResult([])
      return ghResult([
        {
          number: 1,
          author: {},
          headRefOid: 'a'.repeat(40),
          statusCheckRollup: [{ conclusion: 'FAILURE' }],
        },
        {
          number: 2,
          author: { login: 'app/dependabot' },
          headRefOid: 'bad',
          statusCheckRollup: [{ conclusion: 'FAILURE' }],
        },
        { number: 3, author: { login: 'app/dependabot' }, headRefOid: 'a'.repeat(40) },
        {
          number: 4,
          author: { login: 'app/dependabot' },
          headRefOid: 'a'.repeat(40),
          isDraft: true,
          statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE', name: 'test' }],
        },
      ])
    }),
  )
  assert.deepEqual(observation.repos[0]?.ciFailures, [
    { number: 4, headRefOid: 'a'.repeat(40), author: 'app/dependabot', checks: ['test'] },
  ])
})

test('loop observe: snapshot の repo 数と保持 occurrence 数に bound がある', async () => {
  const observation = await collectGitHubObservations(
    Array.from({ length: OBSERVATION_REPOS_MAX + 3 }, (_entry, index) => {
      return `koh110/repo-${index}`
    }),
    makeDeps((args) => {
      return args.includes('issue')
        ? ghResult(issueNumbersPayload(1))
        : ghResult(prNumbersPayload(1))
    }),
  )

  assert.equal(observation.repos.length, OBSERVATION_REPOS_MAX)
  assert.equal(
    observationSnapshotOf('loop:2026-11-19T09:00:00.000Z', observation).repos.length,
    OBSERVATION_SNAPSHOT_REPOS_MAX,
  )
  // state に保持する snapshot の数も bound がある（evidence の比較材料は直近 occurrence だけ）
  assert.ok(OBSERVATION_SNAPSHOTS_KEPT >= 1)
})
