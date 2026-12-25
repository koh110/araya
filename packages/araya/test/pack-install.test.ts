import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'
import { fileURLToPath } from 'node:url'

import { readProcessEnvironment } from './config.ts'

// #109 段階 2: 実インストール確認。scripts/deploy.sh と同じ手順で
// @araya/shared と root の tarball を pack し、一時 prefix に実 install して
// provider の manifest / entry が解決できることを確認する。
// 単独の root tarball では @araya/shared が registry に無いため依存解決に失敗するので、
// deploy.sh のとおり 2 つの tarball を同一の npm install に含める。
// 実際の home・global prefix・~/.araya には触れない。
const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)))

const PROVIDER_IDS: Record<string, string> = {
  'araya-main-paseo-provider': 'araya-main',
  'pi-durable-paseo-provider': 'pi-durable',
  'paseo-session-monitor': 'session-monitor',
}

async function runProcess(command: string, args: string[], env: NodeJS.ProcessEnv, cwd: string) {
  const child = spawn(command, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] })
  const stdout: string[] = []
  const stderr: string[] = []
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout.push(chunk)
  })
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr.push(chunk)
  })
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => {
        resolve({ code, signal })
      })
    },
  )

  return { exit, stdout: stdout.join(''), stderr: stderr.join('') }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function packTarball(
  args: string[],
  packDirectory: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  // npm test は先に clean build を実行する。並列 test 中の再 build で生成物を消さないよう
  // script（prepack の build）を抑止する。
  const result = await runProcess(
    'npm',
    ['pack', '--json', '--ignore-scripts', '--pack-destination', packDirectory, ...args],
    env,
    REPO_ROOT,
  )
  assert.deepEqual(result.exit, { code: 0, signal: null }, result.stderr)
  const metadata: unknown = JSON.parse(result.stdout)
  assert.ok(Array.isArray(metadata) && metadata.length === 1, 'npm pack metadata が不正')
  const packedPackage: unknown = metadata[0]
  assert.ok(isRecord(packedPackage), 'npm pack metadata が不正')
  if (typeof packedPackage.filename !== 'string') {
    throw new Error('npm pack metadata の filename が不正')
  }
  const archivePath = path.join(packDirectory, packedPackage.filename)
  assert.ok((await fs.stat(archivePath)).size > 0, 'tarball が空')
  return archivePath
}

async function assertNoNodeModules(dir: string) {
  const entries = await fs.readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    assert.notEqual(entry.name, 'node_modules', `${dir} に node_modules が混入している`)
    if (entry.isDirectory()) {
      await assertNoNodeModules(path.join(dir, entry.name))
    }
  }
}

test('pack-install: shared と root の tarball を一時 prefix に install すると provider が解決できる', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'araya-pack-install-')))
  const packDirectory = path.join(root, 'packs')
  const prefix = path.join(root, 'prefix')
  const home = path.join(root, 'home')
  const cache = path.join(root, 'npm-cache')
  await fs.mkdir(packDirectory)
  await fs.mkdir(home)
  await fs.mkdir(cache)

  const env: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: readProcessEnvironment('PATH'),
    TMPDIR: readProcessEnvironment('TMPDIR'),
    npm_config_cache: cache,
  }

  try {
    const sharedTarball = await packTarball(['--workspace', '@araya/shared'], packDirectory, env)
    const arayaTarball = await packTarball([], packDirectory, env)

    const install = await runProcess(
      'npm',
      [
        'install',
        '--prefix',
        prefix,
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--force',
        sharedTarball,
        arayaTarball,
      ],
      env,
      root,
    )
    assert.deepEqual(install.exit, { code: 0, signal: null }, install.stderr)

    const installed = path.join(prefix, 'node_modules')
    await fs.access(path.join(installed, 'araya', 'packages', 'araya', 'dist', 'bin', 'cli.js'))
    await fs.access(path.join(installed, '@araya', 'shared', 'dist', 'index.js'))

    const help = await runProcess(
      path.join(prefix, 'node_modules', '.bin', 'araya'),
      ['--help'],
      env,
      root,
    )
    assert.deepEqual(help.exit, { code: 0, signal: null }, help.stderr)
    assert.match(help.stdout, /araya --help/u)

    for (const [provider, expectedId] of Object.entries(PROVIDER_IDS)) {
      const providerDir = path.join(installed, 'araya', 'packages', provider)
      const manifest: unknown = JSON.parse(
        await fs.readFile(path.join(providerDir, 'paseo-plugin.json'), 'utf8'),
      )
      assert.ok(isRecord(manifest), `${provider}: manifest が JSON object でない`)
      assert.equal(manifest.id, expectedId, `${provider}: manifest の id が想定と異なる`)
      await fs.access(path.join(providerDir, 'package.json'))
      await fs.access(path.join(providerDir, 'index.server.ts'))
      await assertNoNodeModules(providerDir)
    }
    await fs.access(
      path.join(
        installed,
        'araya',
        'packages',
        'pi-durable-paseo-provider',
        'server',
        'dist',
        'index.server.js',
      ),
    )
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
