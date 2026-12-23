// Main の永続 Identity。論理 Main binding（main-binding.ts）と別物で、binding が
// 失われても Identity は残る。旧承認の自動継承はせず、明示登録のみで作る。
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context'
import { type ChordStore } from '@earendil-works/chord'

export type MainIdentity = {
  // 固定の Identity ID。binding の再 bind で変わらない
  id: string
  displayName: string
  createdAt: string
}

const TABLE = 'araya_main_identity'
const IDENTITY_KEY = 'main'

const FENCE = {
  admit: (): boolean => {
    return true
  },
  adopt: (): void => {},
}

export class ChordMainIdentityStore {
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
              `CREATE TABLE IF NOT EXISTS ${TABLE} (key TEXT PRIMARY KEY, id TEXT NOT NULL, display_name TEXT NOT NULL, created_at TEXT NOT NULL)`,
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

  async get(): Promise<MainIdentity | undefined> {
    await this.ensure()
    const row = await this.store.read(
      (executor) => {
        return executor.get<{ id: string; display_name: string; created_at: string }>(
          `SELECT id, display_name, created_at FROM ${TABLE} WHERE key = ?`,
          IDENTITY_KEY,
        )
      },
      this.context,
    )
    if (row === undefined) {
      return undefined
    }
    return { id: row.id, displayName: row.display_name, createdAt: row.created_at }
  }

  // 明示登録のみ。既に登録済みなら既存を返し、作り直さない
  async register(identity: MainIdentity): Promise<MainIdentity> {
    const existing = await this.get()
    if (existing !== undefined) {
      return existing
    }
    await this.ensure()
    await this.store.commit(
      [
        {
          order: 'write',
          apply: async (step) => {
            await step.run(
              `INSERT OR IGNORE INTO ${TABLE} (key, id, display_name, created_at) VALUES (?, ?, ?, ?)`,
              IDENTITY_KEY,
              identity.id,
              identity.displayName,
              identity.createdAt,
            )
            return []
          },
        },
      ],
      FENCE,
      this.context,
    )
    return (await this.get()) ?? identity
  }
}
