import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { test } from 'vite-plus/test'

const SRC = path.join(import.meta.dirname, '..')
// main.ts は adapter を登録する composition root なので対象外
const COMPOSITION_ROOTS = new Set(['main.ts', 'cli/main.ts'])

test('依存方向: discord/ の外の module は discord/ を import しない', async () => {
  const violations: string[] = []

  for (const file of await fs.readdir(SRC, { recursive: true })) {
    if (
      !file.endsWith('.ts') ||
      file.endsWith('.test.ts') ||
      file.startsWith('discord/') ||
      COMPOSITION_ROOTS.has(file)
    ) {
      continue
    }

    const source = await fs.readFile(path.join(SRC, file), 'utf8')

    if (/(?:from |import\()'[./]*\/discord\//u.test(source)) {
      violations.push(file)
    }
  }

  assert.deepEqual(violations, [])
})
