import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'

import {
  gateWriterTools,
  isReadOnlyBashCommand,
  parseWorkGroupTargetFromGitInfo,
  resolveCheckoutWorkGroupTarget,
} from './work-group-runtime.ts'
import { defineTool, type ToolRegistration } from '@earendil-works/pi-durable'
import { obj, str } from '@earendil-works/pi-schema'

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

test('work-group runtime: read-only な gh・git の bash は lease 無しで許可する', () => {
  for (const command of [
    'gh pr view 270 --repo koh110/araya --json number,state,mergedAt',
    'gh pr list --repo koh110/araya --state open',
    'gh issue view 257 --repo koh110/araya',
    'gh api repos/koh110/araya/pulls/270',
    'git status --short',
    'git log --oneline -5',
    'git diff --stat',
    'git branch --show-current',
    'ls -la',
  ]) {
    assert.equal(isReadOnlyBashCommand(command), true, command)
  }
})

test('work-group runtime: 書き込み・複合・非 GET の bash は lease 無しでは拒否する', () => {
  for (const command of [
    'gh pr merge 270 --repo koh110/araya',
    'gh issue create --title x',
    'gh api -X POST repos/koh110/araya/issues',
    'gh api repos/koh110/araya/issues -f title=x',
    'git commit -m x',
    'git push origin main',
    'npm run build',
    'gh pr view 270 | head',
    'gh pr view 270 && git status',
    'echo hi > file.txt',
    'FOO=bar gh pr view 270',
    '',
    42,
  ]) {
    assert.equal(isReadOnlyBashCommand(command), false, String(command))
  }
})

test('work-group runtime: gate は read-only bash を通し、書き込み系は lease 無しで拒否する', async () => {
  const calls: string[] = []
  function fakeTool(name: string) {
    return defineTool({
      name,
      description: 'test tool',
      parameters: obj({ command: str({ description: 'command' }) }),
      async execute(args) {
        calls.push(`${name}:${args.command ?? ''}`)
        return { output: [{ type: 'text', text: 'ok' }] }
      },
    })
  }
  const gated = gateWriterTools(
    [fakeTool('bash'), fakeTool('write')],
    {
      getActiveExecutionForOwner: () => {
        return undefined
      },
      updateExecutionHead: () => {
        return false
      },
    },
    '/repo',
  )
  const api = { conversationId: 1 }
  const context = {}
  async function call(
    tool: ToolRegistration,
    args: Record<string, unknown>,
  ): Promise<{ output?: { type?: string }[] }> {
    return Reflect.apply(tool.execute, tool, [args, api, context])
  }
  const readOnly = await call(gated[0]!, { command: 'gh pr view 270' })
  assert.equal(readOnly.output?.[0]?.type, 'text')
  assert.deepEqual(calls, ['bash:gh pr view 270'])
  const denied = await call(gated[0]!, { command: 'git push origin main' })
  assert.match(JSON.stringify(denied), /work_group_write_denied/)
  const writeDenied = await call(gated[1]!, {})
  assert.match(JSON.stringify(writeDenied), /work_group_write_denied/)
  assert.deepEqual(calls, ['bash:gh pr view 270'])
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
