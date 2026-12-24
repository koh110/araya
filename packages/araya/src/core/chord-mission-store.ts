// Chord への Mission 永続化。ChordStore の commit queue 上で書き込みを直列化し、
// claim は単一の条件付き UPDATE として atomic に行う（読み→判定→書き込みの隙間を作らない）。
// テーブルはこの store 専用の物理テーブルで、Chord の catalog（fingerprint / migration）には
// 登録しない。スキーマ変更はこのファイルの CREATE TABLE IF NOT EXISTS のみで管理する。
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context'
import { type ChordStore } from '@earendil-works/chord'
import type { ClaimResult, Mission, MissionState } from './mission.ts'

const TABLE = 'araya_missions'

type MissionRow = {
  id: string
  goal_id: string | null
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
      row.receipt_request_id === null ||
      row.receipt_runtime_ref === null ||
      row.receipt_accepted_at === null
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
  goal_id TEXT,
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

// submit の前に固定 request ID を残す。receipt 保存前に落ちても照合できるようにする
const REQUEST_TABLE = 'araya_mission_requests'

// 終端を利用者へ通知済みの Mission
const NOTIFIED_TABLE = 'araya_mission_notified'

const FENCE = {
  admit: (): boolean => {
    return true
  },
  adopt: (): void => {},
}

// 参照用の一覧。read-only で開くので、稼働中の bot の DB に触れず、無い DB も作らない
export function readMissions(path: string): Mission[] {
  if (!existsSync(path)) {
    return []
  }
  const database = new DatabaseSync(path, { readOnly: true })
  try {
    // bot は最初の操作で table を作るので、それまでは file だけがある
    const table = database
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(TABLE)
    if (table === undefined) {
      return []
    }
    return database
      .prepare(`SELECT * FROM ${TABLE} ORDER BY updated_at DESC, id ASC`)
      .all()
      .map((row) => {
        return toMission(JSON.parse(JSON.stringify(row)))
      })
  } finally {
    database.close()
  }
}

export function createChordMissionStore(store: ChordStore, context: Context = BACKGROUND_CONTEXT) {
  let ensured = false

  // テーブルが無ければ作る。何度呼んでも安全。
  async function ensure(): Promise<void> {
    if (ensured) {
      return
    }
    await store.commit(
      [
        {
          order: 'write',
          apply: async (step) => {
            await step.run(CREATE_TABLE_SQL)
            await step.run(
              `CREATE TABLE IF NOT EXISTS ${REQUEST_TABLE} (mission_id TEXT PRIMARY KEY, request_id TEXT NOT NULL)`,
            )
            await step.run(
              `CREATE TABLE IF NOT EXISTS ${NOTIFIED_TABLE} (mission_id TEXT PRIMARY KEY)`,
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

  async function create(mission: Mission): Promise<void> {
    await ensure()
    const row = toRow(mission)
    await store.commit(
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
      context,
    )
  }

  async function get(id: string): Promise<Mission | undefined> {
    await ensure()
    const row = await store.read((executor) => {
      return executor.get<MissionRow>(`SELECT * FROM ${TABLE} WHERE id = ?`, id)
    }, context)
    return row === undefined ? undefined : toMission(row)
  }

  async function recordRequest(missionId: string, requestId: string): Promise<void> {
    await ensure()
    await store.commit(
      [
        {
          order: 'write',
          apply: async (step) => {
            await step.run(
              `INSERT OR REPLACE INTO ${REQUEST_TABLE} (mission_id, request_id) VALUES (?, ?)`,
              missionId,
              requestId,
            )
            return []
          },
        },
      ],
      FENCE,
      context,
    )
  }

  async function pendingRequestId(missionId: string): Promise<string | undefined> {
    await ensure()
    const row = await store.read((executor) => {
      return executor.get<{ request_id: string }>(
        `SELECT request_id FROM ${REQUEST_TABLE} WHERE mission_id = ?`,
        missionId,
      )
    }, context)
    return row?.request_id
  }

  async function listUnnotified(): Promise<Mission[]> {
    await ensure()
    const rows = await store.read((executor) => {
      return executor.all<MissionRow>(
        `SELECT * FROM ${TABLE} WHERE state IN ('completed', 'failed')
         AND id NOT IN (SELECT mission_id FROM ${NOTIFIED_TABLE}) ORDER BY updated_at ASC, id ASC`,
      )
    }, context)
    return rows.map(toMission)
  }

  async function markNotified(missionId: string): Promise<void> {
    await ensure()
    await store.commit(
      [
        {
          order: 'write',
          apply: async (step) => {
            await step.run(
              `INSERT OR IGNORE INTO ${NOTIFIED_TABLE} (mission_id) VALUES (?)`,
              missionId,
            )
            return []
          },
        },
      ],
      FENCE,
      context,
    )
  }

  async function list(): Promise<Mission[]> {
    await ensure()
    const rows = await store.read((executor) => {
      return executor.all<MissionRow>(`SELECT * FROM ${TABLE} ORDER BY created_at ASC, id ASC`)
    }, context)
    return rows.map(toMission)
  }

  // 単一の条件付き UPDATE で claim する。同じ targetKey の別 Mission が実行中・unknown の間
  // （受付済み、または lease が有効）は負ける。それ以外は queued・lease 未設定または期限切れ・
  // revision が期待値と一致する場合のみ 1 行更新され、競合する claim は 0 行で負ける。

  async function claim(
    id: string,
    input: { now: string; leaseExpiresAt: string; expectedRevision: number },
  ): Promise<ClaimResult> {
    await ensure()
    let claimed = false
    await store.commit(
      [
        {
          order: 'write',
          apply: async (step) => {
            const changed = await step.runCounted(
              `UPDATE ${TABLE} SET state = 'running', revision = revision + 1, lease_expires_at = ?, updated_at = ?
             WHERE id = ? AND revision = ?
               AND ((state = 'queued' AND (lease_expires_at IS NULL OR lease_expires_at <= ?))
                    OR (state = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?))
               AND NOT EXISTS (
                 SELECT 1 FROM ${TABLE} AS other
                 WHERE other.id <> ${TABLE}.id AND other.target_key = ${TABLE}.target_key
                   AND other.state IN ('running', 'unknown')
                   AND (other.receipt_request_id IS NOT NULL OR other.lease_expires_at > ?)
               )`,
              input.leaseExpiresAt,
              input.now,
              id,
              input.expectedRevision,
              input.now,
              input.now,
              input.now,
            )
            claimed = changed === 1
            return []
          },
        },
      ],
      FENCE,
      context,
    )
    if (claimed) {
      const mission = await get(id)
      if (mission !== undefined) {
        return { ok: true, mission }
      }
    }
    const current = await get(id)
    if (current === undefined) {
      return { ok: false, reason: 'stale_revision' }
    }
    if (
      current.state === 'completed' ||
      current.state === 'failed' ||
      current.state === 'cancelled'
    ) {
      return { ok: false, reason: 'terminal' }
    }
    if (current.revision !== input.expectedRevision) {
      return { ok: false, reason: 'stale_revision' }
    }
    return { ok: false, reason: 'already_claimed' }
  }

  // 期待 revision と一致する場合のみ書き込む。0 行なら stale として false。

  async function transition(mission: Mission, expectedRevision: number): Promise<boolean> {
    await ensure()
    const row = toRow(mission)
    let written = false
    await store.commit(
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
      context,
    )
    return written
  }
  return {
    ensure,
    create,
    recordRequest,
    pendingRequestId,
    get,
    list,
    listUnnotified,
    markNotified,
    claim,
    transition,
  }
}

export type ChordMissionStore = ReturnType<typeof createChordMissionStore>
