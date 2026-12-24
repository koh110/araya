import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { test } from 'vite-plus/test'

const SRC = path.join(import.meta.dirname, '..')
const ALLOWED = new Set([
  // adapter を登録する composition root
  'main.ts',
  // Discord の設定を読む CLI（araya discord・araya service）
  'cli/discord-commands.ts',
  'cli/discord-status.ts',
])

test('依存方向: discord/ の外の module は discord/ を import しない', async () => {
  const violations: string[] = []

  for (const file of await fs.readdir(SRC, { recursive: true })) {
    if (
      !file.endsWith('.ts') ||
      file.endsWith('.test.ts') ||
      file.startsWith('discord/') ||
      ALLOWED.has(file)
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
