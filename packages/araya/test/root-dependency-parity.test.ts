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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPackageManifest(value: unknown): value is Pkg {
  if (!isRecord(value)) return false
  const dependencies = value.dependencies
  return (
    dependencies === undefined ||
    (isRecord(dependencies) &&
      Object.values(dependencies).every((version) => {
        return typeof version === 'string'
      }))
  )
}

async function readPackageManifest(filePath: string): Promise<Pkg> {
  const parsed: unknown = JSON.parse(await fs.readFile(filePath, 'utf8'))
  if (!isPackageManifest(parsed)) throw new Error(`Invalid package manifest: ${filePath}`)
  return parsed
}

function dependenciesMatch(name: string, rootValue: string | undefined, workspaceValue: string) {
  if (rootValue === workspaceValue) return true
  if (
    name === '@araya/decision-inbox-contract' &&
    workspaceValue === '*' &&
    rootValue?.startsWith('file:')
  ) {
    return (
      path.resolve(REPO_ROOT, rootValue.slice('file:'.length)) ===
      path.resolve(REPO_ROOT, 'packages/decision-inbox-contract')
    )
  }
  if (!rootValue?.startsWith('file:') || !workspaceValue.startsWith('file:')) return false
  const rootTarget = path.resolve(REPO_ROOT, rootValue.slice('file:'.length))
  const workspaceTarget = path.resolve(
    REPO_ROOT,
    'packages/araya',
    workspaceValue.slice('file:'.length),
  )
  return name === '@araya/decision-inbox-contract' && rootTarget === workspaceTarget
}

test('root manifest declares all runtime dependencies of packages/araya', async () => {
  const root = await readPackageManifest(path.join(REPO_ROOT, 'package.json'))
  const ws = await readPackageManifest(path.join(REPO_ROOT, 'packages/araya/package.json'))
  const rootDeps = root.dependencies ?? {}
  const mismatches = Object.entries(ws.dependencies ?? {})
    .filter(([name, version]) => {
      return !dependenciesMatch(name, rootDeps[name], version)
    })
    .map(([name, version]) => {
      return `${name}: workspace=${version} root=${rootDeps[name] ?? '(missing)'}`
    })
  assert.deepEqual(
    mismatches,
    [],
    `root manifest に欠けまたは不一致の runtime 依存があります:\n${mismatches.join('\n')}`,
  )
})
