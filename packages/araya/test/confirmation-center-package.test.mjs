import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'vite-plus/test'

const repositoryRoot = fileURLToPath(new URL('../../../', import.meta.url))

test('Araya installable package declares every workspace runtime dependency', async () => {
  const [rootManifestText, ...workspaceManifestTexts] = await Promise.all([
    readFile(join(repositoryRoot, 'package.json'), 'utf8'),
    readFile(join(repositoryRoot, 'packages/araya/package.json'), 'utf8'),
    readFile(join(repositoryRoot, 'packages/paseo-confirmation-center/package.json'), 'utf8'),
    readFile(join(repositoryRoot, 'packages/paseo-session-monitor/package.json'), 'utf8'),
  ])
  const rootManifest = JSON.parse(rootManifestText)

  for (const manifestText of workspaceManifestTexts) {
    const manifest = JSON.parse(manifestText)
    for (const [name, version] of Object.entries(manifest.dependencies)) {
      assert.ok(
        rootManifest.dependencies[name],
        `root package is missing ${name} required by ${manifest.name} (${version})`,
      )
    }
  }
})

test('Araya npm package includes confirmation center sources and lockfile without installed dependencies', async () => {
  const destination = await mkdtemp(join(tmpdir(), 'araya-confirmation-center-pack-'))
  try {
    const output = execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', destination], {
      cwd: repositoryRoot,
      encoding: 'utf8',
    })
    const [packed] = JSON.parse(output)
    assert.ok(packed)
    const paths = new Set(packed.files.map((file) => {return file.path}))
    const expected = [
      'packages/paseo-confirmation-center/paseo-plugin.json',
      'packages/paseo-confirmation-center/package.json',
      'packages/paseo-confirmation-center/package-lock.json',
      'packages/paseo-confirmation-center/index.client.tsx',
      'packages/paseo-confirmation-center/index.server.ts',
      'packages/paseo-confirmation-center/client/inbox.tsx',
      'packages/paseo-confirmation-center/server/inbox.ts',
      'packages/paseo-confirmation-center/server/decision-mcp.ts',
      'packages/paseo-confirmation-center/server/decision-requests.ts',
      'packages/paseo-confirmation-center/shared/inbox.ts',
      'packages/paseo-confirmation-center/shared/decision-manifest.ts',
      'packages/paseo-confirmation-center/README.md',
    ]
    for (const path of expected) assert.ok(paths.has(path), `package is missing ${path}`)
    assert.equal([...paths].some((path) => {return path.includes('/node_modules/')}), false)
    assert.equal([...paths].some((path) => {return path.startsWith('packages/paseo-confirmation-center/tests/')}), false)
  } finally {
    await rm(destination, { recursive: true, force: true })
  }
})
