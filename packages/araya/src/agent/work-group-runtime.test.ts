import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'
import { obj } from '@earendil-works/pi-schema'
import { defineTool } from '@earendil-works/pi-durable'

import {
  gateWriterTools,
  parseWorkGroupTargetFromGitInfo,
  resolveCheckoutWorkGroupTarget,
} from './work-group-runtime.ts'

test('work-group runtime: GitHub remote・branch・HEADからconflict targetを解決する', () => {
  assert.deepEqual(
    parseWorkGroupTargetFromGitInfo(
      'git@github.com:koh110/araya.git',
      'feature/work-groups',
      'a'.repeat(40),
    ),
    {
      repositoryId: 'koh110/araya',
      repository: 'koh110/araya',
      branch: 'refs/heads/feature/work-groups',
      headSha: 'a'.repeat(40),
      pullRequestUrl: null,
    },
  )
})

test('work-group runtime: URL remoteを正規化し、detached HEADや未知hostを拒否する', () => {
  assert.equal(
    parseWorkGroupTargetFromGitInfo('https://github.com/Koh110/Araya.git', 'main', 'b'.repeat(64))
      .repositoryId,
    'koh110/araya',
  )
  assert.throws(() => {
    parseWorkGroupTargetFromGitInfo('git@github.com:koh110/araya.git', '', 'c'.repeat(40))
  }, /work_group_target_detached_head/)
  assert.throws(() => {
    parseWorkGroupTargetFromGitInfo('git@gitlab.com:koh110/araya.git', 'main', 'd'.repeat(40))
  }, /work_group_target_remote_unsupported/)
})

test('work-group runtime: checkoutのGit情報を並列取得する', async () => {
  const calls: string[] = []
  const target = await resolveCheckoutWorkGroupTarget('/repo', async (args, cwd) => {
    calls.push(`${cwd}:${args.join(' ')}`)
    if (args.join(' ') === 'remote get-url origin') return 'git@github.com:koh110/araya.git\n'
    if (args.join(' ') === 'branch --show-current') return 'main\n'
    if (args.join(' ') === 'rev-parse HEAD') return `${'e'.repeat(40)}\n`
    if (args.join(' ') === 'rev-parse --show-toplevel') return '/repo\n'
    throw new Error('unexpected_git_command')
  })

  assert.equal(target.branch, 'refs/heads/main')
  assert.equal(target.headSha, 'e'.repeat(40))
  assert.equal(calls.length, 4)
})

test('work-group runtime: active leaseがなければwrite toolを実行しない', async () => {
  let executed = false
  const writer = defineTool({
    name: 'write',
    description: 'test writer',
    parameters: obj({}),
    async execute() {
      executed = true
      return { output: [{ type: 'text', text: 'written' }] }
    },
  })
  const gated = gateWriterTools(
    [writer],
    {
      getActiveExecutionForOwner: () => {
        return undefined
      },
      updateExecutionHead: () => {
        return false
      },
    },
    '/repo',
    async () => {
      return parseWorkGroupTargetFromGitInfo(
        'git@github.com:koh110/araya.git',
        'main',
        'a'.repeat(40),
      )
    },
  )[0]
  assert.ok(gated)

  const result = await gated.execute(
    {},
    // Minimal test double; the gate reads only conversationId when no lease exists.
    // eslint-disable-next-line typescript/consistent-type-assertions
    { conversationId: 7 } as Parameters<typeof gated.execute>[1],
    // eslint-disable-next-line typescript/consistent-type-assertions
    {} as Parameters<typeof gated.execute>[2],
  )

  assert.equal(executed, false)
  assert.equal(result.isError, true)
})
