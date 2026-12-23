import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'vite-plus/test'
import { openStore, sqliteBackend } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'

import { ChordMissionStore } from '../core/chord-mission-store.ts'
import { FakeRuntime } from '../core/fake-runtime.ts'
import type { DiscordChatMessage } from './chat.ts'
import {
  createMissionEntryFactory,
  createMissionEntryHandler,
  routeDiscordMessage,
  type MissionEntryConfig,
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

function makeMessage(overrides: Partial<DiscordChatMessage> = {}): DiscordChatMessage {
  return {
    guildId: 'guild-1',
    channelId: 'channel-chat',
    userId: 'user-1',
    isBot: false,
    isWebhook: false,
    isSystem: false,
    mentionsBot: false,
    messageId: 'msg-1',
    content: 'こんにちは',
    ...overrides,
  }
}

describe('routeDiscordMessage', () => {
  it('mission channel の message は本文そのまま Mission になる', () => {
    assert.deepEqual(routeDiscordMessage(makeMessage({ channelId: 'channel-hoot', content: 'テストを直して' }), CONFIG), {
      kind: 'mission',
      target: HOOT_TARGET,
      content: 'テストを直して',
    })
  })

  it('prefix が付いた message は prefix を除いて Mission になる', () => {
    assert.deepEqual(routeDiscordMessage(makeMessage({ content: '/mission テストを直して' }), CONFIG), {
      kind: 'mission',
      target: HOOT_TARGET,
      content: 'テストを直して',
    })
  })

  it('それ以外は chat になる', () => {
    assert.deepEqual(routeDiscordMessage(makeMessage(), CONFIG), { kind: 'chat' })
  })
})

describe('createMissionEntryHandler', () => {
  async function openHandler() {
    const db = await openNodeSqliteDatabase(':memory:')
    const store = await openStore(sqliteBackend(db), BACKGROUND_CONTEXT)
    const missions = new ChordMissionStore(store)
    const replies: { content: string; nonce: string }[] = []
    const chatHandled: string[] = []
    const handler = createMissionEntryHandler({
      config: CONFIG,
      store: missions,
      runtime: new FakeRuntime(),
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
    const reply = async (content: string, nonce: string) => {
      replies.push({ content, nonce })
    }
    return { handler, missions, replies, chatHandled, reply }
  }

  it('mission channel の message は Mission を作り、受付を reply する', async () => {
    const { handler, missions, replies, chatHandled, reply } = await openHandler()

    await handler.handle(makeMessage({ channelId: 'channel-hoot', content: 'テストを直して' }), reply)

    assert.deepEqual(chatHandled, [])
    assert.equal(replies.length, 1)
    assert.match(replies[0]?.content ?? '', /Mission を受付しました/)
    assert.equal((await missions.get('mission:msg-1'))?.state, 'running')
  })

  it('chat 宛の message は chat handler へ回す', async () => {
    const { handler, chatHandled, reply } = await openHandler()

    await handler.handle(makeMessage(), reply)

    assert.deepEqual(chatHandled, ['msg-1'])
  })
})

describe('createMissionEntryFactory', () => {
  it('file-backed の mission store で mission channel の message を dispatch する', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'araya-mission-entry-'))
    const factory = createMissionEntryFactory({
      config: CONFIG,
      openRuntime: async () => {
        return { port: new FakeRuntime(), close: async () => {} }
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
    assert.notEqual(handler, null)
    const replies: string[] = []
    await handler?.handler.handle(makeMessage({ channelId: 'channel-hoot', content: 'テストを直して' }), async (content) => {
      replies.push(content)
    })
    assert.deepEqual(chatHandled, [])
    assert.equal(replies.length, 1)
    assert.match(replies[0] ?? '', /Mission を受付しました/)
    const missions = new ChordMissionStore(
      await openStore(sqliteBackend(await openNodeSqliteDatabase(join(dir, 'missions.sqlite'))), BACKGROUND_CONTEXT),
    )
    assert.equal((await missions.get('mission:msg-1'))?.state, 'running')
  })

  it('opener が null を返したら handler も null になる', async () => {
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
    assert.equal(handler, null)
  })
})
