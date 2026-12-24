// Evidence: Mission の達成条件を独立に検証した結果の追記専用記録。
// 対象の fingerprint（commit SHA など）が変われば過去の pass は根拠にならない。
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context'
import { type ChordStore } from '@earendil-works/chord'

type EvidenceResult = 'pass' | 'fail' | 'partial' | 'unknown'

export type Evidence = {
  id: string
  missionId: string
  // 検証した達成条件
  requirement: string
  // 検証時点の対象の fingerprint
  fingerprint: string
  verifier: string
  result: EvidenceResult
  checkedAt: string
  artifactRefs: readonly string[]
}

export type Assessment = EvidenceResult | 'stale' | 'missing'

// 現在の fingerprint に対する最新の結果を返す。別の fingerprint の記録しか無ければ stale
export function assessEvidence(
  records: readonly Evidence[],
  target: { requirement: string; fingerprint: string },
): Assessment {
  const related = records.filter((record) => {
    return record.requirement === target.requirement
  })
  const current = related
    .filter((record) => {
      return record.fingerprint === target.fingerprint
    })
    .toSorted((a, b) => {
      return a.checkedAt.localeCompare(b.checkedAt)
    })
    .at(-1)
  if (current !== undefined) {
    return current.result
  }
  return related.length === 0 ? 'missing' : 'stale'
}

const TABLE = 'araya_evidence'

const FENCE = {
  admit: (): boolean => {
    return true
  },
  adopt: (): void => {},
}

type EvidenceRow = {
  id: string
  mission_id: string
  requirement: string
  fingerprint: string
  verifier: string
  result: EvidenceResult
  checked_at: string
  artifact_refs: string
}

export function createChordEvidenceStore(store: ChordStore, context: Context = BACKGROUND_CONTEXT) {
  let ensured = false

  async function write(sql: string, ...params: string[]): Promise<void> {
    await store.commit(
      [
        {
          order: 'write',
          apply: async (step) => {
            await step.run(sql, ...params)
            return []
          },
        },
      ],
      FENCE,
      context,
    )
  }

  async function ensure(): Promise<void> {
    if (ensured) {
      return
    }
    await write(
      `CREATE TABLE IF NOT EXISTS ${TABLE} (id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, requirement TEXT NOT NULL, fingerprint TEXT NOT NULL, verifier TEXT NOT NULL, result TEXT NOT NULL, checked_at TEXT NOT NULL, artifact_refs TEXT NOT NULL)`,
    )
    ensured = true
  }

  // 追記専用。同じ id の再送は最初の記録を残す
  async function append(evidence: Evidence): Promise<void> {
    await ensure()
    await write(
      `INSERT OR IGNORE INTO ${TABLE} (id, mission_id, requirement, fingerprint, verifier, result, checked_at, artifact_refs) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      evidence.id,
      evidence.missionId,
      evidence.requirement,
      evidence.fingerprint,
      evidence.verifier,
      evidence.result,
      evidence.checkedAt,
      JSON.stringify(evidence.artifactRefs),
    )
  }

  async function listByMission(missionId: string): Promise<Evidence[]> {
    await ensure()
    const rows = await store.read((executor) => {
      return executor.all<EvidenceRow>(
        `SELECT * FROM ${TABLE} WHERE mission_id = ? ORDER BY checked_at ASC, id ASC`,
        missionId,
      )
    }, context)
    return rows.map((row) => {
      return {
        id: row.id,
        missionId: row.mission_id,
        requirement: row.requirement,
        fingerprint: row.fingerprint,
        verifier: row.verifier,
        result: row.result,
        checkedAt: row.checked_at,
        artifactRefs: JSON.parse(row.artifact_refs),
      }
    })
  }

  return { append, listByMission }
}
