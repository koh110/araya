import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vite-plus/test'
import { openStore, sqliteBackend } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'

import { createChordMissionStore } from './chord-mission-store.ts'
import { createFakeRuntime } from './fake-runtime.ts'
import {
  createMissionEntryFactory,
  createMissionEntryHandler,
  routeMissionMessage,
  targetKeyOf,
  type MissionEntryConfig,
  type MissionEntryMessage,
  type MissionRouteTarget,
} from './mission-entry.ts'

const NOW = '2026-12-22T12:00:00.000Z'
const LEASE = '2026-12-22T14:00:00.000Z'

const CONFIG: MissionEntryConfig = {
  missionChannels: { 'channel-hoot': { targetKey: 'repo:araya', goalId: 'goal-1' } },
  missionPrefix: '/mission ',
  prefixTarget: { targetKey: 'repo:araya', goalId: 'goal-1' },
}
const HOOT_TARGET: MissionRouteTarget = { targetKey: 'repo:araya', goalId: 'goal-1' }

function makeMessage(overrides: Partial<MissionEntryMessage> = {}): MissionEntryMessage {
  return {
    channelId: 'channel-chat',
    userId: 'user-1',
    messageId: 'msg-1',
    content: 'こんにちは',
    ...overrides,
  }
}

test('routeMissionMessage: mission channel の message は本文そのまま Mission になる', () => {
  expect(
    routeMissionMessage(
      makeMessage({ channelId: 'channel-hoot', content: 'テストを直して' }),
      CONFIG,
    ),
  ).toEqual({
    kind: 'mission',
    target: HOOT_TARGET,
    content: 'テストを直して',
  })
})

test('routeMissionMessage: prefix が付いた message は prefix を除いて Mission になる', () => {
  expect(routeMissionMessage(makeMessage({ content: '/mission テストを直して' }), CONFIG)).toEqual({
    kind: 'mission',
    target: HOOT_TARGET,
    content: 'テストを直して',
  })
})

test('routeMissionMessage: それ以外は chat になる', () => {
  expect(routeMissionMessage(makeMessage(), CONFIG)).toEqual({ kind: 'chat' })
})

async function openHandler() {
  const db = await openNodeSqliteDatabase(':memory:')
  const store = await openStore(sqliteBackend(db), BACKGROUND_CONTEXT)
  const missions = createChordMissionStore(store)
  const replies: { content: string; nonce: string }[] = []
  const chatHandled: string[] = []
  const handler = createMissionEntryHandler({
    config: CONFIG,
    store: missions,
    runtime: createFakeRuntime(),
    chatHandle: async (message) => {
      chatHandled.push(message.messageId)
    },
    now: () => {
      return NOW
    },
    leaseExpiresAt: () => {
      return LEASE
    },
  })
  async function reply(content: string, nonce: string) {
    replies.push({ content, nonce })
  }
  return { handler, missions, replies, chatHandled, reply }
}

test('createMissionEntryHandler: mission channel の message は Mission を作り、受付を reply する', async () => {
  const { handler, missions, replies, chatHandled, reply } = await openHandler()

  await handler.handle(makeMessage({ channelId: 'channel-hoot', content: 'テストを直して' }), reply)

  expect(chatHandled).toEqual([])
  expect(replies).toHaveLength(1)
  expect(replies[0]?.content ?? '').toMatch(/Mission を受付しました/)
  expect((await missions.get('mission:msg-1'))?.state).toBe('running')
})

test('createMissionEntryHandler: chat 宛の message は chat handler へ回す', async () => {
  const { handler, chatHandled, reply } = await openHandler()

  await handler.handle(makeMessage(), reply)

  expect(chatHandled).toEqual(['msg-1'])
})

test('createMissionEntryFactory: file-backed の mission store で mission channel の message を dispatch する', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'araya-mission-entry-'))
  const factory = createMissionEntryFactory({
    config: CONFIG,
    openRuntime: async () => {
      return { port: createFakeRuntime(), close: async () => {} }
    },
  })
  const chatHandled: string[] = []
  const handler = await factory({
    dataDir: dir,
    nowMs: () => {
      return Date.parse(NOW)
    },
    chatHandle: async (message) => {
      chatHandled.push(message.messageId)
    },
  })
  expect(handler).not.toBeNull()
  const replies: string[] = []
  await handler?.handler.handle(
    makeMessage({ channelId: 'channel-hoot', content: 'テストを直して' }),
    async (content: string) => {
      replies.push(content)
    },
  )
  expect(chatHandled).toEqual([])
  expect(replies).toHaveLength(1)
  expect(replies[0] ?? '').toMatch(/Mission を受付しました/)
  const missions = createChordMissionStore(
    await openStore(
      sqliteBackend(await openNodeSqliteDatabase(join(dir, 'missions.sqlite'))),
      BACKGROUND_CONTEXT,
    ),
  )
  expect((await missions.get('mission:msg-1'))?.state).toBe('running')
})

test('createMissionEntryFactory: opener が null を返したら handler も null になる', async () => {
  const factory = createMissionEntryFactory({
    config: CONFIG,
    openRuntime: async () => {
      return null
    },
  })
  const handler = await factory({
    dataDir: await mkdtemp(join(tmpdir(), 'araya-mission-entry-')),
    nowMs: () => {
      return Date.parse(NOW)
    },
    chatHandle: async () => {},
  })
  expect(handler).toBeNull()
})

test('createMissionEntryFactory: close は runtime と mission store を閉じる', async () => {
  const closed: string[] = []
  const factory = createMissionEntryFactory({
    config: CONFIG,
    openRuntime: async () => {
      return {
        port: createFakeRuntime(),
        close: async () => {
          closed.push('runtime')
        },
      }
    },
  })
  const entry = await factory({
    dataDir: await mkdtemp(join(tmpdir(), 'araya-mission-entry-')),
    nowMs: () => {
      return Date.parse(NOW)
    },
    chatHandle: async () => {},
  })
  await entry?.handler.handle(
    makeMessage({ channelId: 'channel-hoot', content: 'テスト' }),
    async () => {},
  )

  await entry?.close()

  expect(closed).toEqual(['runtime'])
})

test('targetKeyOf: issue / PR の参照を対象にし、参照が無ければ Mission ごとに独立させる', () => {
  expect(targetKeyOf('https://github.com/koh110/araya/pull/12 を直して', 'repo:araya', 'm1')).toBe(
    'github:koh110/araya#12',
  )
  expect(targetKeyOf('Koh110/Araya#12 の続き', 'repo:araya', 'm2')).toBe('github:koh110/araya#12')
  expect(targetKeyOf('テストを直して', 'repo:araya', 'm3')).toBe('repo:araya:message:m3')
})

test('mission handler: 同じ issue が実行中なら受付を断り、queued の Mission を残さない', async () => {
  const store = createChordMissionStore(
    await openStore(sqliteBackend(await openNodeSqliteDatabase(':memory:')), BACKGROUND_CONTEXT),
  )
  const handler = createMissionEntryHandler({
    config: CONFIG,
    store,
    runtime: createFakeRuntime(),
    now: () => {
      return NOW
    },
    leaseExpiresAt: () => {
      return LEASE
    },
  })
  const replies: string[] = []
  async function reply(content: string) {
    replies.push(content)
  }
  const content = 'koh110/araya#12 を直して'
  await handler.handle(makeMessage({ channelId: 'channel-hoot', content }), reply)

  await handler.handle(
    makeMessage({ channelId: 'channel-hoot', content, messageId: 'msg-2' }),
    reply,
  )

  expect(replies[1]).toContain('同じ対象の Mission が実行中')
  expect((await store.get('mission:msg-2'))?.state).toBe('cancelled')
})
