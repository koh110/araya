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

export class MemorySessionIndex implements RuntimeSessionIndex {
  private readonly conversations = new Map<string, string>()
  private readonly submissions = new Map<string, string>()

  async getConversationId(missionId: string): Promise<string | undefined> {
    return this.conversations.get(missionId)
  }

  async setConversationId(missionId: string, conversationId: string): Promise<void> {
    this.conversations.set(missionId, conversationId)
  }

  async getSubmissionId(requestId: string): Promise<string | undefined> {
    return this.submissions.get(requestId)
  }

  async setSubmissionId(requestId: string, submissionId: string): Promise<void> {
    this.submissions.set(requestId, submissionId)
  }
}

const TABLE = 'araya_runtime_index'

const FENCE = {
  admit: (): boolean => {
    return true
  },
  adopt: (): void => {},
}

export class ChordSessionIndex implements RuntimeSessionIndex {
  private readonly store: ChordStore
  private readonly context: Context
  private ensured = false

  constructor(store: ChordStore, context: Context = BACKGROUND_CONTEXT) {
    this.store = store
    this.context = context
  }

  private async ensure(): Promise<void> {
    if (this.ensured) {
      return
    }
    await this.store.commit(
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
      this.context,
    )
    this.ensured = true
  }

  private async get(kind: string, key: string): Promise<string | undefined> {
    await this.ensure()
    const row = await this.store.read(
      (executor) => {
        return executor.get<{ value: string }>(`SELECT value FROM ${TABLE} WHERE kind = ? AND key = ?`, kind, key)
      },
      this.context,
    )
    return row?.value
  }

  private async set(kind: string, key: string, value: string): Promise<void> {
    await this.ensure()
    await this.store.commit(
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
      this.context,
    )
  }

  async getConversationId(missionId: string): Promise<string | undefined> {
    return this.get('conversation', missionId)
  }

  async setConversationId(missionId: string, conversationId: string): Promise<void> {
    return this.set('conversation', missionId, conversationId)
  }

  async getSubmissionId(requestId: string): Promise<string | undefined> {
    return this.get('submission', requestId)
  }

  async setSubmissionId(requestId: string, submissionId: string): Promise<void> {
    return this.set('submission', requestId, submissionId)
  }
}
