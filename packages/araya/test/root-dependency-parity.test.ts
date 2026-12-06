import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { test } from 'vite-plus/test'
import { fileURLToPath } from 'node:url'

// root manifest は npm pack / npm install -g（tarball）の基準。shipped workspace（packages/araya）の
// runtime 依存は root manifest にも宣言が必要。さもないと tarball install 後に欠け、CLI が起動失敗する
// （例: acp.ts が import する @agentclientprotocol/sdk が一度 workspace manifest だけに存在した）。
type Pkg = { dependencies?: Record<string, string> }

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)))

test('root manifest declares all runtime dependencies of packages/araya', async () => {
  const root = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8')) as Pkg
  const ws = JSON.parse(
    await fs.readFile(path.join(REPO_ROOT, 'packages/araya/package.json'), 'utf8'),
  ) as Pkg
  const rootDeps = root.dependencies ?? {}
  const mismatches = Object.entries(ws.dependencies ?? {})
    .filter(([name, version]) => rootDeps[name] !== version)
    .map(([name, version]) => `${name}: workspace=${version} root=${rootDeps[name] ?? '(missing)'}`)
  assert.deepEqual(
    mismatches,
    [],
    `root manifest に欠けまたは不一致の runtime 依存があります:\n${mismatches.join('\n')}`,
  )
})