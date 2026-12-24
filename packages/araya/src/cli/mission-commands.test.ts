import { mkdtemp, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vite-plus/test'
import { openStore, sqliteBackend } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'

import { createChordMissionStore } from '../core/chord-mission-store.ts'
import { runMissionCommand } from './mission-commands.ts'

const NOW = '2026-12-22T12:00:00.000Z'

async function run(args: string[], dataDir: string) {
  const lines: string[] = []
  await runMissionCommand(args, {
    dataDir,
    nowMs: () => {
      return Date.parse(NOW)
    },
    stdout: (text) => {
      lines.push(text)
    },
  })
  return lines.join('\n')
}

function makeDir() {
  return mkdtemp(join(tmpdir(), 'araya-mission-cli-'))
}

test('araya mission list: 稼働中の store を読み、状態を表示する', async () => {
  const dir = await makeDir()
  const store = await openStore(
    sqliteBackend(await openNodeSqliteDatabase(join(dir, 'missions.sqlite'))),
    BACKGROUND_CONTEXT,
  )
  await createChordMissionStore(store).create({
    id: 'mission-1',
    goalId: 'goal-1',
    objective: '調査\nする',
    state: 'queued',
    revision: 0,
    targetKey: 'repo:araya',
    leaseExpiresAt: null,
    receipt: null,
    createdAt: NOW,
    updatedAt: NOW,
  })
  try {
    expect(await run(['list'], dir)).toBe(`mission-1\tqueued\t${NOW}\trepo:araya\t調査 する`)
    expect(JSON.parse(await run(['list', '--json'], dir))).toMatchObject({
      total: 1,
      truncated: false,
      items: [{ id: 'mission-1', state: 'queued', managed: 'observed_only' }],
    })
  } finally {
    await store.close(BACKGROUND_CONTEXT)
  }
})

test('araya mission list: DB が無ければ何も作らず 0 件を表示し、不正な引数は拒否する', async () => {
  const dir = await makeDir()

  expect(await run(['list'], dir)).toBe('Mission はありません')
  expect(await readdir(dir)).toEqual([])
  await expect(run(['cancel'], dir)).rejects.toThrow('usage')
  await expect(run(['list', '--limit', '0'], dir)).rejects.toThrow('--limit')
})
