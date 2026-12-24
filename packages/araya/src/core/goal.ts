// Goal: 継続的な委任の単位。作成と状態変更は人間だけで、Goal や権限を自分で広げられない。
// 既定の失効は持たず、expiresAt を明示した場合だけ失効する。
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context'
import { type ChordStore } from '@earendil-works/chord'

import type { Principal } from './principal.ts'

export type GoalState = 'active' | 'paused' | 'stopped'

export type Goal = {
  id: string
  // 達成条件
  objective: string
  // 委任する対象 scope の prefix 一覧
  scopes: readonly string[]
  state: GoalState
  revision: number
  expiresAt: string | null
  createdAt: string
  updatedAt: string
}

export type GoalWriteResult =
  | { ok: true; goal: Goal }
  | { ok: false; reason: 'forbidden' | 'not_found' | 'conflict' | 'stopped' | 'already_exists' }

// 委任が有効か。停止・一時停止・明示した期限切れは無効
export function isGoalActive(goal: Goal, now: string): boolean {
  return goal.state === 'active' && (goal.expiresAt === null || goal.expiresAt > now)
}

const TABLE = 'araya_goals'

const FENCE = {
  admit: (): boolean => {
    return true
  },
  adopt: (): void => {},
}

type GoalRow = {
  id: string
  objective: string
  scopes: string
  state: GoalState
  revision: number
  expires_at: string | null
  created_at: string
  updated_at: string
}

export function createChordGoalStore(store: ChordStore, context: Context = BACKGROUND_CONTEXT) {
  let ensured = false

  async function write(sql: string, ...params: (string | number | null)[]): Promise<number> {
    let changed = 0
    await store.commit(
      [
        {
          order: 'write',
          apply: async (step) => {
            changed = await step.runCounted(sql, ...params)
            return []
          },
        },
      ],
      FENCE,
      context,
    )
    return changed
  }

  async function ensure(): Promise<void> {
    if (ensured) {
      return
    }
    await write(
      `CREATE TABLE IF NOT EXISTS ${TABLE} (id TEXT PRIMARY KEY, objective TEXT NOT NULL, scopes TEXT NOT NULL, state TEXT NOT NULL, revision INTEGER NOT NULL, expires_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    )
    ensured = true
  }

  async function get(id: string): Promise<Goal | undefined> {
    await ensure()
    const row = await store.read((executor) => {
      return executor.get<GoalRow>(`SELECT * FROM ${TABLE} WHERE id = ?`, id)
    }, context)
    if (row === undefined) {
      return undefined
    }
    return {
      id: row.id,
      objective: row.objective,
      scopes: JSON.parse(row.scopes),
      state: row.state,
      revision: row.revision,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  async function create(
    input: Pick<Goal, 'id' | 'objective' | 'scopes' | 'expiresAt'> & { now: string },
    principal: Principal,
  ): Promise<GoalWriteResult> {
    if (principal.kind !== 'human') {
      return { ok: false, reason: 'forbidden' }
    }
    await ensure()
    const changed = await write(
      `INSERT OR IGNORE INTO ${TABLE} (id, objective, scopes, state, revision, expires_at, created_at, updated_at) VALUES (?, ?, ?, 'active', 0, ?, ?, ?)`,
      input.id,
      input.objective,
      JSON.stringify(input.scopes),
      input.expiresAt,
      input.now,
      input.now,
    )
    const goal = await get(input.id)
    if (changed !== 1 || goal === undefined) {
      return { ok: false, reason: 'already_exists' }
    }
    return { ok: true, goal }
  }

  // stopped は終端。再開するには新しい Goal を作る
  async function setState(
    id: string,
    input: { state: GoalState; expectedRevision: number; now: string },
    principal: Principal,
  ): Promise<GoalWriteResult> {
    if (principal.kind !== 'human') {
      return { ok: false, reason: 'forbidden' }
    }
    await ensure()
    const changed = await write(
      `UPDATE ${TABLE} SET state = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ? AND state <> 'stopped'`,
      input.state,
      input.now,
      id,
      input.expectedRevision,
    )
    const goal = await get(id)
    if (goal === undefined) {
      return { ok: false, reason: 'not_found' }
    }
    if (changed !== 1) {
      return { ok: false, reason: goal.state === 'stopped' ? 'stopped' : 'conflict' }
    }
    return { ok: true, goal }
  }

  return { get, create, setState }
}
