import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'

import {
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
