// Chord への Mission 永続化。ChordStore の commit queue 上で書き込みを直列化し、
// claim は単一の条件付き UPDATE として atomic に行う（読み→判定→書き込みの隙間を作らない）。
// テーブルはこの store 専用の物理テーブルで、Chord の catalog（fingerprint / migration）には
// 登録しない。スキーマ変更はこのファイルの CREATE TABLE IF NOT EXISTS のみで管理する。
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context'
import { type ChordStore } from '@earendil-works/chord'
import type { ClaimResult, Mission, MissionState } from './mission.ts'

const TABLE = 'araya_missions'

type MissionRow = {
  id: string
  goal_id: string
  objective: string
  state: MissionState
  revision: number
  target_key: string
  lease_expires_at: string | null
  receipt_request_id: string | null
  receipt_runtime_ref: string | null
  receipt_accepted_at: string | null
  created_at: string
  updated_at: string
}

function toMission(row: MissionRow): Mission {
  return {
    id: row.id,
    goalId: row.goal_id,
    objective: row.objective,
    state: row.state,
    revision: row.revision,
    targetKey: row.target_key,
    leaseExpiresAt: row.lease_expires_at,
    receipt:
      row.receipt_request_id === null || row.receipt_runtime_ref === null || row.receipt_accepted_at === null
        ? null
        : {
            requestId: row.receipt_request_id,
            runtimeRef: row.receipt_runtime_ref,
            acceptedAt: row.receipt_accepted_at,
          },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function toRow(mission: Mission): MissionRow {
  return {
    id: mission.id,
    goal_id: mission.goalId,
    objective: mission.objective,
    state: mission.state,
    revision: mission.revision,
    target_key: mission.targetKey,
    lease_expires_at: mission.leaseExpiresAt,
    receipt_request_id: mission.receipt?.requestId ?? null,
    receipt_runtime_ref: mission.receipt?.runtimeRef ?? null,
    receipt_accepted_at: mission.receipt?.acceptedAt ?? null,
    created_at: mission.createdAt,
    updated_at: mission.updatedAt,
  }
}

const CREATE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS ${TABLE} (
  id TEXT PRIMARY KEY,
  goal_id TEXT NOT NULL,
  objective TEXT NOT NULL,
  state TEXT NOT NULL,
  revision INTEGER NOT NULL,
  target_key TEXT NOT NULL,
  lease_expires_at TEXT,
  receipt_request_id TEXT,
  receipt_runtime_ref TEXT,
  receipt_accepted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`

const FENCE = {
  admit: (): boolean => {
    return true
  },
  adopt: (): void => {},
}

export class ChordMissionStore {
  private readonly store: ChordStore
  private readonly context: Context
  private ensured = false

  constructor(store: ChordStore, context: Context = BACKGROUND_CONTEXT) {
    this.store = store
    this.context = context
  }

  // テーブルが無ければ作る。何度呼んでも安全。
  async ensure(): Promise<void> {
    if (this.ensured) {
      return
    }
    await this.store.commit(
      [
        {
          order: 'write',
          apply: async (step) => {
            await step.run(CREATE_TABLE_SQL)
            return []
          },
        },
      ],
      FENCE,
      this.context,
    )
    this.ensured = true
  }

  async create(mission: Mission): Promise<void> {
    await this.ensure()
    const row = toRow(mission)
    await this.store.commit(
      [
        {
          order: 'write',
          apply: async (step) => {
            await step.run(
              `INSERT INTO ${TABLE} (id, goal_id, objective, state, revision, target_key, lease_expires_at, receipt_request_id, receipt_runtime_ref, receipt_accepted_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              row.id,
              row.goal_id,
              row.objective,
              row.state,
              row.revision,
              row.target_key,
              row.lease_expires_at,
              row.receipt_request_id,
              row.receipt_runtime_ref,
              row.receipt_accepted_at,
              row.created_at,
              row.updated_at,
            )
            return []
          },
        },
      ],
      FENCE,
      this.context,
    )
  }

  async get(id: string): Promise<Mission | undefined> {
    await this.ensure()
    const row = await this.store.read(
      (executor) => {
        return executor.get<MissionRow>(`SELECT * FROM ${TABLE} WHERE id = ?`, id)
      },
      this.context,
    )
    return row === undefined ? undefined : toMission(row)
  }

  async list(): Promise<Mission[]> {
    await this.ensure()
    const rows = await this.store.read(
      (executor) => {
        return executor.all<MissionRow>(`SELECT * FROM ${TABLE} ORDER BY created_at ASC, id ASC`)
      },
      this.context,
    )
    return rows.map(toMission)
  }

  // 単一の条件付き UPDATE で claim する。queued・lease 未設定または期限切れ・
  // revision が期待値と一致する場合のみ 1 行更新され、競合する claim は 0 行で負ける。
  async claim(
    id: string,
    input: { now: string; leaseExpiresAt: string; expectedRevision: number },
  ): Promise<ClaimResult> {
    await this.ensure()
    let claimed = false
    await this.store.commit(
      [
        {
          order: 'write',
          apply: async (step) => {
            const changed = await step.runCounted(
              `UPDATE ${TABLE} SET state = 'running', revision = revision + 1, lease_expires_at = ?, updated_at = ?
               WHERE id = ? AND revision = ?
                 AND ((state = 'queued' AND (lease_expires_at IS NULL OR lease_expires_at <= ?))
                      OR (state = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?))`,
              input.leaseExpiresAt,
              input.now,
              id,
              input.expectedRevision,
              input.now,
              input.now,
            )
            claimed = changed === 1
            return []
          },
        },
      ],
      FENCE,
      this.context,
    )
    if (claimed) {
      const mission = await this.get(id)
      if (mission !== undefined) {
        return { ok: true, mission }
      }
    }
    const current = await this.get(id)
    if (current === undefined) {
      return { ok: false, reason: 'stale_revision' }
    }
    if (current.state === 'completed' || current.state === 'failed' || current.state === 'cancelled') {
      return { ok: false, reason: 'terminal' }
    }
    if (current.revision !== input.expectedRevision) {
      return { ok: false, reason: 'stale_revision' }
    }
    return { ok: false, reason: 'already_claimed' }
  }

  // 期待 revision と一致する場合のみ書き込む。0 行なら stale として false。
  async transition(mission: Mission, expectedRevision: number): Promise<boolean> {
    await this.ensure()
    const row = toRow(mission)
    let written = false
    await this.store.commit(
      [
        {
          order: 'write',
          apply: async (step) => {
            const changed = await step.runCounted(
              `UPDATE ${TABLE} SET goal_id = ?, objective = ?, state = ?, revision = ?, target_key = ?, lease_expires_at = ?, receipt_request_id = ?, receipt_runtime_ref = ?, receipt_accepted_at = ?, created_at = ?, updated_at = ?
               WHERE id = ? AND revision = ?`,
              row.goal_id,
              row.objective,
              row.state,
              row.revision,
              row.target_key,
              row.lease_expires_at,
              row.receipt_request_id,
              row.receipt_runtime_ref,
              row.receipt_accepted_at,
              row.created_at,
              row.updated_at,
              row.id,
              expectedRevision,
            )
            written = changed === 1
            return []
          },
        },
      ],
      FENCE,
      this.context,
    )
    return written
  }
}
