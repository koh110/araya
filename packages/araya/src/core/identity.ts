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

export function createChordMainIdentityStore(
  store: ChordStore,
  context: Context = BACKGROUND_CONTEXT,
) {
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
              `CREATE TABLE IF NOT EXISTS ${TABLE} (key TEXT PRIMARY KEY, id TEXT NOT NULL, display_name TEXT NOT NULL, created_at TEXT NOT NULL)`,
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

  async function get(): Promise<MainIdentity | undefined> {
    await ensure()
    const row = await store.read((executor) => {
      return executor.get<{ id: string; display_name: string; created_at: string }>(
        `SELECT id, display_name, created_at FROM ${TABLE} WHERE key = ?`,
        IDENTITY_KEY,
      )
    }, context)
    if (row === undefined) {
      return undefined
    }
    return { id: row.id, displayName: row.display_name, createdAt: row.created_at }
  }

  // 明示登録のみ。既に登録済みなら既存を返し、作り直さない

  async function register(identity: MainIdentity): Promise<MainIdentity> {
    const existing = await get()
    if (existing !== undefined) {
      return existing
    }
    await ensure()
    await store.commit(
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
      context,
    )
    return (await get()) ?? identity
  }
  return {
    get,
    register,
  }
}

export type ChordMainIdentityStore = ReturnType<typeof createChordMainIdentityStore>
