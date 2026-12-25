import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from 'vite-plus/test'

import { installGitGuard } from './git-guard.ts'

test('作業 session の git は、本体の checkout を書き換えず、worktree では通す', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'araya-git-guard-')))
  const devRoot = path.join(root, 'dev')
  const repo = path.join(devRoot, 'repo')
  const outside = path.join(root, 'outside')

  try {
    for (const dir of [repo, outside]) {
      await fs.mkdir(dir, { recursive: true })
      execFileSync('git', ['init', '-q', '-b', 'main', dir])
      execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com'])
      execFileSync('git', ['-C', dir, 'config', 'user.name', 'test'])
      execFileSync('git', ['-C', dir, 'commit', '-q', '--allow-empty', '-m', 'init'])
    }
    const PATH = await installGitGuard({
      dataDir: path.join(root, 'data'),
      devRoot,
      path: process.env.PATH,
    })
    const git = (cwd: string, ...args: string[]) => {
      return spawnSync('git', args, { cwd, env: { ...process.env, PATH }, encoding: 'utf8' })
    }
    const branch = () => {
      return git(repo, 'branch', '--show-current').stdout.trim()
    }

    const denied = git(repo, 'checkout', '-b', 'patrol')
    expect(denied.status).toBe(1)
    expect(denied.stderr).toContain('worktree add')
    expect(git(devRoot, '-C', 'repo', 'switch', '-c', 'patrol').status).toBe(1)
    expect(git(repo, '-c', 'core.pager=cat', 'commit', '--allow-empty', '-m', 'x').status).toBe(1)
    expect(branch()).toBe('main')
    expect(git(repo, 'status').status).toBe(0)
    expect(git(repo, 'stash', 'list').status).toBe(0)

    const worktree = path.join(repo, '.worktree', 'work')
    expect(git(repo, 'worktree', 'add', '-q', '-b', 'work', worktree).status).toBe(0)
    expect(git(worktree, 'commit', '-q', '--allow-empty', '-m', 'work').status).toBe(0)
    expect(git(repo, '-C', worktree, 'switch', '-q', '-c', 'work2').status).toBe(0)
    // dev root の外（test の一時 repository など）は制限しない
    expect(git(outside, 'switch', '-q', '-c', 'free').status).toBe(0)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
