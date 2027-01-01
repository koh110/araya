import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'

import { runCiRepairPush } from './ci-repair-push.ts'
import { runCli } from './main.ts'
import type { BoundedProcessResult } from '../infrastructure/process.ts'

const OLD = 'a'.repeat(40)
const NEXT = 'b'.repeat(40)
const REPO = 'koh110/limit-monitor'

function result(stdout = '', exitCode = 0) {
  return {
    exitCode,
    signal: null,
    stdout,
    stderr: '',
    stdoutBytes: Buffer.byteLength(stdout),
    stderrBytes: 0,
    terminationReason: undefined,
    terminationConfirmed: true,
  } satisfies BoundedProcessResult
}

function metadata(overrides: Record<string, unknown> = {}) {
  return {
    state: 'OPEN',
    author: { login: 'app/dependabot' },
    headRefOid: OLD,
    headRefName: 'dependabot/npm_and_yarn/vite-plus-1.12.0',
    headRepositoryOwner: { login: 'koh110' },
    headRepository: { name: 'limit-monitor' },
    statusCheckRollup: [{ name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' }],
    ...overrides,
  }
}

function fixture(
  input: {
    before?: Record<string, unknown>
    after?: Record<string, unknown>
    currentRemote?: string
    checkoutStatus?: string
    ancestor?: boolean
    pushExit?: number
    actor?: string
  } = {},
) {
  const calls: Array<{ command: string; args: readonly string[] }> = []
  let views = 0
  let remoteReads = 0
  async function runCommand(command: string, args: readonly string[]) {
    calls.push({ command, args })
    if (command === 'gh' && args[0] === 'api') return result(`${input.actor ?? 'koh110'}\n`)
    if (command === 'gh' && args[0] === 'pr') {
      views += 1
      return result(
        JSON.stringify(
          metadata(
            views === 1 ? input.before : { ...input.before, headRefOid: NEXT, ...input.after },
          ),
        ),
      )
    }
    if (command === 'git' && args[0] === 'status') return result(input.checkoutStatus ?? '')
    if (command === 'git' && args[0] === 'rev-parse') return result(`${NEXT}\n`)
    if (command === 'git' && args[0] === 'check-ref-format') {
      return result('', args[1]?.includes(':') ? 1 : 0)
    }
    if (command === 'git' && args[0] === 'merge-base')
      return result('', input.ancestor === false ? 1 : 0)
    if (command === 'git' && args[0] === 'ls-remote') {
      remoteReads += 1
      return result(`${remoteReads === 1 ? (input.currentRemote ?? OLD) : NEXT}\t${args[3]}\n`)
    }
    if (command === 'git' && args[0] === 'push') return result('', input.pushExit ?? 0)
    throw new Error(`unexpected command: ${command} ${args[0]}`)
  }
  return { calls, runCommand }
}

const target = { repo: REPO, number: 28, expectedHead: OLD, cwd: '/safe/worktree' }

test('ci repair push: Dependabot PR の head に通常 push して PR と remote を読み戻す', async () => {
  const f = fixture()
  const pushed = await runCiRepairPush(target, { runCommand: f.runCommand })
  assert.equal(pushed.url, `https://github.com/${REPO}/pull/28`)
  assert.equal(pushed.headRefOid, NEXT)
  assert.deepEqual(
    f.calls
      .filter((call) => {
        return call.args[0] === 'push'
      })
      .map((call) => {
        return call.args
      }),
    [
      [
        'push',
        'https://github.com/koh110/limit-monitor.git',
        `${NEXT}:refs/heads/dependabot/npm_and_yarn/vite-plus-1.12.0`,
      ],
    ],
  )
  assert.equal(
    f.calls.filter((call) => {
      return call.args[0] === 'ls-remote'
    }).length,
    2,
  )
})

test('ci repair push: 本人の PR は許すが、他人や別 bot・不明な author は push しない', async () => {
  for (const login of ['koh110', 'someone-else', 'app/other-bot', 'dependabot', undefined]) {
    const f = fixture({ before: { author: login === undefined ? null : { login } } })
    if (login === 'koh110') {
      assert.equal((await runCiRepairPush(target, { runCommand: f.runCommand })).headRefOid, NEXT)
    } else {
      await assert.rejects(runCiRepairPush(target, { runCommand: f.runCommand }), /author|権限/u)
      assert.equal(
        f.calls.some((call) => {
          return call.args[0] === 'push'
        }),
        false,
      )
    }
  }
})

test('ci repair push: 本人の PR は organization の同一 head repo でも許す', async () => {
  const f = fixture({
    before: {
      author: { login: 'koh110' },
      headRepositoryOwner: { login: 'example-org' },
      headRepository: { name: 'example-repo' },
    },
  })
  assert.equal(
    (
      await runCiRepairPush(
        { ...target, repo: 'example-org/example-repo' },
        {
          runCommand: f.runCommand,
        },
      )
    ).headRefOid,
    NEXT,
  )
  assert.deepEqual(
    f.calls
      .filter((call) => {
        return call.args[0] === 'push'
      })
      .map((call) => {
        return call.args[1]
      }),
    ['https://github.com/example-org/example-repo.git'],
  )
})

test('ci repair push: Git が認める + や @ を含む head branch も対象にする', async () => {
  const branch = 'feature/new+api@next'
  const f = fixture({ before: { headRefName: branch } })
  assert.equal((await runCiRepairPush(target, { runCommand: f.runCommand })).headRefOid, NEXT)
  assert.equal(
    f.calls.find((call) => {
      return call.args[0] === 'push'
    })?.args[2],
    `${NEXT}:refs/heads/${branch}`,
  )
})

test('ci repair push: CI 状態や draft によらず、本人と Dependabot の既存 PR への push を許す', async () => {
  for (const before of [
    { statusCheckRollup: [] },
    { statusCheckRollup: [{ status: 'IN_PROGRESS', conclusion: '' }] },
    { statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }] },
    { isDraft: true },
  ]) {
    const f = fixture({ before })
    assert.equal((await runCiRepairPush(target, { runCommand: f.runCommand })).headRefOid, NEXT)
    assert.equal(
      f.calls.filter((call) => {
        return call.args[0] === 'push'
      }).length,
      1,
    )
  }
})

test('ci repair push: head が異なる・head repo が異なる場合は push しない', async () => {
  const cases = [
    { headRefOid: 'c'.repeat(40) },
    { headRepositoryOwner: { login: 'someone-else' } },
    { headRefName: 'refs/heads/other:main' },
    { state: 'CLOSED' },
  ]
  for (const before of cases) {
    const f = fixture({ before })
    await assert.rejects(runCiRepairPush(target, { runCommand: f.runCommand }))
    assert.equal(
      f.calls.some((call) => {
        return call.args[0] === 'push'
      }),
      false,
      JSON.stringify(before),
    )
  }
})

test('ci repair push: remote の移動、汚れた checkout、非祖先 commit は push しない', async () => {
  for (const config of [
    { currentRemote: 'c'.repeat(40) },
    { checkoutStatus: ' M package.json\n' },
    { ancestor: false },
  ]) {
    const f = fixture(config)
    await assert.rejects(runCiRepairPush(target, { runCommand: f.runCommand }))
    assert.equal(
      f.calls.some((call) => {
        return call.args[0] === 'push'
      }),
      false,
    )
  }
})

test('ci repair push: push 失敗と結果の不一致は成功として報告しない', async () => {
  await assert.rejects(
    runCiRepairPush(target, { runCommand: fixture({ pushExit: 1 }).runCommand }),
    /push/u,
  )
  const mismatch = fixture({ after: { headRefOid: 'c'.repeat(40) } })
  await assert.rejects(
    runCiRepairPush(target, { runCommand: mismatch.runCommand }),
    /結果不明|read-back/u,
  )
  assert.equal(
    mismatch.calls.filter((call) => {
      return call.args[0] === 'push'
    }).length,
    1,
  )
})

test('ci repair push: 不正な引数は外部 command より前に拒否する', async () => {
  for (const patch of [
    { repo: 'koh110/*' },
    { number: 0 },
    { expectedHead: 'not-sha' },
    { cwd: '' },
  ]) {
    const f = fixture()
    await assert.rejects(runCiRepairPush({ ...target, ...patch }, { runCommand: f.runCommand }))
    assert.deepEqual(f.calls, [])
  }
})

test('araya pr push: CLI は明示した PR head と worktree だけを push gate へ渡す', async () => {
  let received: unknown
  assert.deepEqual(
    await runCli(
      ['pr', 'push', '--repo', REPO, '--number', '28', '--expected-head', OLD, '--cwd', target.cwd],
      undefined,
      undefined,
      {},
      undefined,
      undefined,
      async (input) => {
        received = input
        return { url: `https://github.com/${REPO}/pull/28`, headRefOid: NEXT }
      },
    ),
    { url: `https://github.com/${REPO}/pull/28`, headRefOid: NEXT },
  )
  assert.deepEqual(received, target)
})

test('araya pr push: 未指定・未知の引数では push gate を呼ばない', async () => {
  let calls = 0
  async function fake() {
    calls += 1
    return { url: '', headRefOid: NEXT }
  }
  for (const args of [
    ['pr', 'push'],
    ['pr', 'push', '--repo', REPO],
    [
      'pr',
      'push',
      '--repo',
      REPO,
      '--number',
      '28',
      '--expected-head',
      OLD,
      '--cwd',
      target.cwd,
      '--force',
    ],
  ]) {
    await assert.rejects(runCli(args, undefined, undefined, {}, undefined, undefined, fake))
  }
  assert.equal(calls, 0)
})
