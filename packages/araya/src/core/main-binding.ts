// Main の論理 binding。永続 Identity と Main の conversation は別物で、binding が
// 失われても Identity / Goal / Memory は残り、明示的に新しい会話へ bind し直せる。
// Main は人間との窓口であり、HOOT の実行中継点ではない。binding の記録だけを担い、
// Mission の dispatch には関与しない。
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context'
import { type ChordStore } from '@earendil-works/chord'
import { type Harness } from '@earendil-works/pi-durable'

export type MainBinding = {
  // Main の conversation の不透明な ID 文字列
  conversationId: string
  // binding を保持する owner（frontend / host の識別子）
  owner: string
  boundAt: string
}

const TABLE = 'araya_main_binding'
const BINDING_KEY = 'main'

const FENCE = {
  admit: (): boolean => {
    return true
  },
  adopt: (): void => {},
}

export class ChordMainBindingStore {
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
              `CREATE TABLE IF NOT EXISTS ${TABLE} (key TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, owner TEXT NOT NULL, bound_at TEXT NOT NULL)`,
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

  async get(): Promise<MainBinding | undefined> {
    await this.ensure()
    const row = await this.store.read(
      (executor) => {
        return executor.get<{ conversation_id: string; owner: string; bound_at: string }>(
          `SELECT conversation_id, owner, bound_at FROM ${TABLE} WHERE key = ?`,
          BINDING_KEY,
        )
      },
      this.context,
    )
    if (row === undefined) {
      return undefined
    }
    return { conversationId: row.conversation_id, owner: row.owner, boundAt: row.bound_at }
  }

  async bind(binding: MainBinding): Promise<void> {
    await this.ensure()
    await this.store.commit(
      [
        {
          order: 'write',
          apply: async (step) => {
            await step.run(
              `INSERT OR REPLACE INTO ${TABLE} (key, conversation_id, owner, bound_at) VALUES (?, ?, ?, ?)`,
              BINDING_KEY,
              binding.conversationId,
              binding.owner,
              binding.boundAt,
            )
            return []
          },
        },
      ],
      FENCE,
      this.context,
    )
  }

  async unbind(): Promise<void> {
    await this.ensure()
    await this.store.commit(
      [
        {
          order: 'write',
          apply: async (step) => {
            await step.run(`DELETE FROM ${TABLE} WHERE key = ?`, BINDING_KEY)
            return []
          },
        },
      ],
      FENCE,
      this.context,
    )
  }
}

// 既存 binding が解決できればそれを返し、無ければ新しい Main conversation を作って bind する。
// Main の不在・切断は HOOT を止めないため、ここは Main 専用の入口として分離する。
export async function bindMain(
  harness: Harness,
  bindings: ChordMainBindingStore,
  input: { owner: string; model: { provider: string; modelId: string }; now: string },
): Promise<MainBinding> {
  const existing = await bindings.get()
  if (existing !== undefined) {
    const conversation = await harness.conversation(JSON.parse(existing.conversationId), BACKGROUND_CONTEXT)
    if (conversation !== undefined) {
      return existing
    }
  }
  const conversation = await harness.createConversation(
    { ownership: { kind: 'ownerless' }, agent: { model: input.model } },
    BACKGROUND_CONTEXT,
  )
  const binding: MainBinding = {
    conversationId: String(conversation.id),
    owner: input.owner,
    boundAt: input.now,
  }
  await bindings.bind(binding)
  return binding
}

// 明示的な再 bind のみ。自動では呼ばない。
export async function rebindMain(
  harness: Harness,
  bindings: ChordMainBindingStore,
  input: { owner: string; model: { provider: string; modelId: string }; now: string },
): Promise<MainBinding> {
  const conversation = await harness.createConversation(
    { ownership: { kind: 'ownerless' }, agent: { model: input.model } },
    BACKGROUND_CONTEXT,
  )
  const binding: MainBinding = {
    conversationId: String(conversation.id),
    owner: input.owner,
    boundAt: input.now,
  }
  await bindings.bind(binding)
  return binding
}
