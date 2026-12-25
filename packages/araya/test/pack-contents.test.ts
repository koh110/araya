import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { test } from 'vite-plus/test'

const repoRoot = path.resolve(import.meta.dirname, '../../..')

// #109 段階 1: npm pack に Paseo provider が同梱されることを、実 pack ではなく
// root package.json の `files` と provider 各 package の `files` から検証する。
// root の `files` に provider の manifest / entry / server が落ちると、
// 配布物から plugin が消えても気づけないため、ここで固定する。
const PROVIDER_PACKAGES = [
  'packages/araya-main-paseo-provider',
  'packages/pi-durable-paseo-provider',
  'packages/paseo-session-monitor',
]

async function readJson(file: string): Promise<unknown> {
  const parsed: unknown = JSON.parse(await fs.readFile(file, 'utf8'))
  return parsed
}

function filesOf(value: unknown): string[] {
  if (typeof value !== 'object' || value === null || !('files' in value)) return []
  const files: unknown = value.files
  return Array.isArray(files)
    ? files.filter((entry): entry is string => {
        return typeof entry === 'string'
      })
    : []
}

function isCoveredByRootFiles(relPath: string, rootFiles: string[]): boolean {
  return rootFiles.some((entry) => {
    return relPath === entry || relPath.startsWith(`${entry}/`)
  })
}

async function walkFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true })
  const files: string[] = []

  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) files.push(...(await walkFiles(full)))
    else if (entry.isFile()) files.push(full)
  }

  return files
}

test('npm pack: Paseo provider の manifest・entry・package.json が root files に含まれる', async () => {
  const rootFiles = filesOf(await readJson(path.join(repoRoot, 'package.json')))
  assert.ok(rootFiles.length > 0, 'root package.json に files が無い')

  for (const pkg of PROVIDER_PACKAGES) {
    const pkgFiles = filesOf(await readJson(path.join(repoRoot, pkg, 'package.json')))
    assert.ok(pkgFiles.includes('paseo-plugin.json'), `${pkg}: manifest が files に無い`)

    for (const required of ['paseo-plugin.json', 'package.json', 'README.md']) {
      assert.ok(
        isCoveredByRootFiles(`${pkg}/${required}`, rootFiles),
        `${pkg}/${required} が root files でカバーされていない`,
      )
    }
    const hasServerEntry = (await walkFiles(path.join(repoRoot, pkg))).some((file) => {
      return file.endsWith('index.server.ts')
    })
    assert.ok(hasServerEntry, `${pkg}: index.server.ts が見つからない`)
  }
})

test('npm pack: provider の宣言済み files が root files でカバーされる', async () => {
  const rootFiles = filesOf(await readJson(path.join(repoRoot, 'package.json')))

  for (const pkg of PROVIDER_PACKAGES) {
    const declared = filesOf(await readJson(path.join(repoRoot, pkg, 'package.json')))
    assert.ok(declared.length > 0, `${pkg}: files が空`)

    for (const entry of declared) {
      const full = path.join(repoRoot, pkg, entry)
      const stat = await fs.stat(full).catch(() => {
        return undefined
      })
      assert.ok(stat, `${pkg}/${entry} が存在しない（files にあるが実体が無い）`)
      assert.ok(
        isCoveredByRootFiles(`${pkg}/${entry}`, rootFiles),
        `${pkg}/${entry} が root files でカバーされていない`,
      )
    }

    // 宣言された files の配下だけを検証する。tests/ や build 専用の scripts/ は
    // 配布物に不要で意図的に pack 外のため、ここでは対象外とする。
    for (const entry of declared) {
      const full = path.join(repoRoot, pkg, entry)
      const stat = await fs.stat(full)
      if (!stat.isDirectory()) continue
      for (const file of await walkFiles(full)) {
        const rel = path.relative(repoRoot, file).split(path.sep).join('/')
        assert.ok(
          isCoveredByRootFiles(rel, rootFiles),
          `${rel} が root files でカバーされていない（pack から落ちる）`,
        )
      }
    }
  }
})
