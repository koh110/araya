// Mission と Pi Durable の conversation の対応を保持する index。
// 再起動後も同じ Mission の既存 session を解決するためのもの。request ID と submission の対応は
// runtime storage を基準にする（別 DB に複製すると、復元時点がずれたとき別の submission を指す）。
// Core は ID を不透明な文字列として扱い、SDK の branded ID 型は adapter 側に閉じ込める。
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context'
import { type ChordStore } from '@earendil-works/chord'

export type RuntimeSessionIndex = {
  getConversationId(missionId: string): Promise<string | undefined>
  setConversationId(missionId: string, conversationId: string): Promise<void>
}

export function createMemorySessionIndex() {
  let conversations = new Map<string, string>()
  async function getConversationId(missionId: string): Promise<string | undefined> {
    return conversations.get(missionId)
  }

  async function setConversationId(missionId: string, conversationId: string): Promise<void> {
    conversations.set(missionId, conversationId)
  }

  return {
    getConversationId,
    setConversationId,
  }
}

const TABLE = 'araya_runtime_index'

const FENCE = {
  admit: (): boolean => {
    return true
  },
  adopt: (): void => {},
}

export function createChordSessionIndex(store: ChordStore, context: Context = BACKGROUND_CONTEXT) {
  let ensured = false

  async function ensure(): Promise<void> {
    if (ensured) {
      return
    }
    await store.commit(
      [
        {
          order: 'write',
          apply: async (step) => {
            await step.run(
              `CREATE TABLE IF NOT EXISTS ${TABLE} (kind TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (kind, key))`,
            )
            return []
          },
        },
      ],
      FENCE,
      context,
    )
    ensured = true
  }

  async function get(kind: string, key: string): Promise<string | undefined> {
    await ensure()
    const row = await store.read((executor) => {
      return executor.get<{ value: string }>(
        `SELECT value FROM ${TABLE} WHERE kind = ? AND key = ?`,
        kind,
        key,
      )
    }, context)
    return row?.value
  }

  async function set(kind: string, key: string, value: string): Promise<void> {
    await ensure()
    await store.commit(
      [
        {
          order: 'write',
          apply: async (step) => {
            await step.run(
              `INSERT OR REPLACE INTO ${TABLE} (kind, key, value) VALUES (?, ?, ?)`,
              kind,
              key,
              value,
            )
            return []
          },
        },
      ],
      FENCE,
      context,
    )
  }

  async function getConversationId(missionId: string): Promise<string | undefined> {
    return get('conversation', missionId)
  }

  async function setConversationId(missionId: string, conversationId: string): Promise<void> {
    return set('conversation', missionId, conversationId)
  }

  return {
    getConversationId,
    setConversationId,
  }
}
