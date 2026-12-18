import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'vite-plus/test'

import { findSuppressionDirectives } from '../../../scripts/check-suppressions.ts'

test('findSuppressionDirectives detects suppression comments without matching string literals', async () => {
  const root = await mkdtemp(join(tmpdir(), 'araya-suppression-check-'))
  try {
    await mkdir(join(root, 'packages/araya/src'), { recursive: true })
    await mkdir(join(root, 'scripts'), { recursive: true })
    await mkdir(join(root, '.github/workflows'), { recursive: true })
    await writeFile(
      join(root, 'packages/araya/src/example.ts'),
      [
        "const directiveText = 'eslint-disable'",
        "const url = 'https://example.invalid/path'",
        'const regex = /\\/\\/ eslint-disable/',
        'const template = `literal ${value} // eslint-disable`',
        '// oxlint-disable-next-line no-console -- temporary exception',
        '/* first line',
        ' * @ts-expect-error legacy boundary',
        ' */',
      ].join('\n'),
    )
    await writeFile(
      join(root, 'packages/araya/src/example.tsx'),
      'const view = <div>literal // eslint-disable</div>\nconst commented = <div>{/* eslint-disable */}</div>\n',
    )
    await writeFile(
      join(root, 'scripts/run.sh'),
      "printf '%s\\n' '# shellcheck disable=SC2086'\nprintf '%s\\n' value # shellcheck disable=SC2086\n",
    )
    await writeFile(
      join(root, '.github/workflows/ci.yml'),
      'name: CI\n# zizmor: ignore[artipacked]\n',
    )

    assert.deepEqual(await findSuppressionDirectives(root), [
      { file: '.github/workflows/ci.yml', line: 2, directive: 'zizmor: ignore' },
      { file: 'packages/araya/src/example.ts', line: 5, directive: 'oxlint-disable-next-line' },
      { file: 'packages/araya/src/example.ts', line: 7, directive: '@ts-expect-error' },
      { file: 'packages/araya/src/example.tsx', line: 2, directive: 'eslint-disable' },
      { file: 'scripts/run.sh', line: 2, directive: 'shellcheck disable' },
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('findSuppressionDirectives skips generated and dependency trees', async () => {
  const root = await mkdtemp(join(tmpdir(), 'araya-suppression-check-'))
  try {
    await mkdir(join(root, 'packages/araya/src/generated'), { recursive: true })
    await mkdir(join(root, 'packages/araya/node_modules/example'), { recursive: true })
    await writeFile(
      join(root, 'packages/araya/src/generated/output.ts'),
      '// eslint-disable\nexport const generated = true\n',
    )
    await writeFile(
      join(root, 'packages/araya/node_modules/example/index.ts'),
      '// eslint-disable\nexport const dependency = true\n',
    )

    assert.deepEqual(await findSuppressionDirectives(root), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('suppression audit CLI fails when a suppression comment exists', async () => {
  const root = await mkdtemp(join(tmpdir(), 'araya-suppression-check-'))
  try {
    await mkdir(join(root, 'packages/araya/src'), { recursive: true })
    await writeFile(join(root, 'packages/araya/src/example.ts'), '// eslint-disable\n')

    const checkerPath = fileURLToPath(
      new URL('../../../scripts/check-suppressions.ts', import.meta.url),
    )
    const result = spawnSync(process.execPath, [checkerPath, root], { encoding: 'utf8' })

    assert.equal(result.error, undefined)
    assert.equal(result.status, 1)
    assert.match(result.stdout, /packages\/araya\/src\/example\.ts:1/)
    assert.match(result.stdout, /suppression audit: findings 1/)
    assert.equal(result.stderr, '')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
