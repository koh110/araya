// Mission / request と Pi Durable の conversation / submission の対応を保持する index。
// 再起動後も同じ Mission の既存 session を解決し、同じ request ID を二重 submit しないためのもの。
// Core は ID を不透明な文字列として扱い、SDK の branded ID 型は adapter 側に閉じ込める。
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context'
import { type ChordStore } from '@earendil-works/chord'

export type RuntimeSessionIndex = {
  getConversationId(missionId: string): Promise<string | undefined>
  setConversationId(missionId: string, conversationId: string): Promise<void>
  getSubmissionId(requestId: string): Promise<string | undefined>
  setSubmissionId(requestId: string, submissionId: string): Promise<void>
}

export function createMemorySessionIndex() {
  let conversations = new Map<string, string>()
  let submissions = new Map<string, string>()
  async function getConversationId(missionId: string): Promise<string | undefined> {
    return conversations.get(missionId)
  }

  async function setConversationId(missionId: string, conversationId: string): Promise<void> {
    conversations.set(missionId, conversationId)
  }

  async function getSubmissionId(requestId: string): Promise<string | undefined> {
    return submissions.get(requestId)
  }

  async function setSubmissionId(requestId: string, submissionId: string): Promise<void> {
    submissions.set(requestId, submissionId)
  }
  return {
    getConversationId,
    setConversationId,
    getSubmissionId,
    setSubmissionId,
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

  async function getSubmissionId(requestId: string): Promise<string | undefined> {
    return get('submission', requestId)
  }

  async function setSubmissionId(requestId: string, submissionId: string): Promise<void> {
    return set('submission', requestId, submissionId)
  }
  return {
    getConversationId,
    setConversationId,
    getSubmissionId,
    setSubmissionId,
  }
}
