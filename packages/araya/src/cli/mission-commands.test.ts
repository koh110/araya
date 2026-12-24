import { mkdtemp, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vite-plus/test'
import { openStore, sqliteBackend } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'

import { createChordMissionStore } from '../core/chord-mission-store.ts'
import { createFakeRuntime } from '../core/fake-runtime.ts'
import { createMissionEntryFactory } from '../core/mission-entry.ts'
import { createCliControlLoop } from '../discord/cli-control.ts'
import { readPendingControlRequests } from '../infrastructure/control-bus.ts'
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
  await expect(run(['remove'], dir)).rejects.toThrow('usage')
  await expect(run(['list', '--limit', '0'], dir)).rejects.toThrow('--limit')
})

test('araya mission cancel: control request を bot が実行し、実行を停止して cancelled にする', async () => {
  const dir = await makeDir()
  const runtime = createFakeRuntime()
  const factory = createMissionEntryFactory({
    config: { missionChannels: ['channel'], missionPrefix: '/mission ' },
    openRuntime: async () => {
      return { port: runtime, close: async () => {} }
    },
  })
  const entry = await factory({ dataDir: dir, nowMs: Date.now, chatHandle: async () => {} })
  await entry?.handler.handle(
    { channelId: 'channel', userId: 'user-1', messageId: 'msg-1', content: '調査' },
    async () => {},
  )
  const bot = createCliControlLoop({
    dataDir: dir,
    nowMs: Date.now,
    log: () => {},
    pollMs: 10,
    run: async (command, _requestId, missionId) => {
      expect(command).toBe('mission-cancel')
      return (await entry?.cancel(missionId ?? '')) ?? ''
    },
  })
  bot.start()
  try {
    const lines: string[] = []
    await runMissionCommand(['cancel', 'mission:msg-1'], {
      dataDir: dir,
      nowMs: Date.now,
      stdout: (text) => {
        lines.push(text)
      },
      pollMs: 10,
    })

    expect(lines).toEqual(['Mission を停止しました（mission:msg-1）'])
    expect(runtime.stopped).toEqual(['fake-session-1'])
    await expect(
      runMissionCommand(['cancel', 'mission:none'], {
        dataDir: dir,
        nowMs: Date.now,
        stdout: () => {},
        pollMs: 10,
      }),
    ).rejects.toThrow('not_found')
  } finally {
    bot.stop()
    await entry?.close()
  }
})

test('araya mission cancel: bot が応答しなければ要求を取り消して失敗する', async () => {
  const dir = await makeDir()

  await expect(
    runMissionCommand(['cancel', 'mission-1'], {
      dataDir: dir,
      nowMs: Date.now,
      stdout: () => {},
      pollMs: 5,
      waitMs: 20,
    }),
  ).rejects.toThrow('araya_control_unavailable')
  expect(await readPendingControlRequests(dir)).toEqual([])
})

test('araya mission list: bot が store を開いただけで table が無くても 0 件を表示する', async () => {
  const dir = await makeDir()
  const store = await openStore(
    sqliteBackend(await openNodeSqliteDatabase(join(dir, 'missions.sqlite'))),
    BACKGROUND_CONTEXT,
  )
  try {
    expect(await run(['list'], dir)).toBe('Mission はありません')
  } finally {
    await store.close(BACKGROUND_CONTEXT)
  }
})
