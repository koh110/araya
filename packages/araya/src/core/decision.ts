// Decision / approval。自己改善の適用や委任外の本当に必要な判断を、対象 Mission /
// 候補 revision に紐付けて永続化する。重複・古い対象への回答、承認後の候補変更、取消は拒否し、
// 承認待ちはその候補の適用だけを止め、独立した Mission は継続する。
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context'
import { type ChordStore } from '@earendil-works/chord'

export type DecisionStatus = 'pending' | 'approved' | 'rejected' | 'cancelled'

export type Decision = {
  id: string
  // 対象 Mission。自己改善の場合は改善 candidate を指す Mission
  missionId: string
  // 回答が対象とする Mission revision。承認後の候補変更はこの revision と一致しなければ拒否する
  targetRevision: number
  question: string
  // 出典・証拠参照
  evidenceRefs: readonly string[]
  status: DecisionStatus
  // 回答した principal の ID。未回答なら null
  answeredBy: string | null
  createdAt: string
  updatedAt: string
}

export type AnswerResult =
  | { ok: true; decision: Decision }
  | { ok: false; reason: 'already_answered' | 'stale_revision' | 'cancelled' }

export function answerDecision(
  decision: Decision,
  input: { answer: 'approved' | 'rejected'; answeredBy: string; targetRevision: number; now: string },
): AnswerResult {
  if (decision.status === 'cancelled') {
    return { ok: false, reason: 'cancelled' }
  }
  if (decision.status !== 'pending') {
    return { ok: false, reason: 'already_answered' }
  }
  if (decision.targetRevision !== input.targetRevision) {
    return { ok: false, reason: 'stale_revision' }
  }
  return {
    ok: true,
    decision: {
      ...decision,
      status: input.answer,
      answeredBy: input.answeredBy,
      updatedAt: input.now,
    },
  }
}

export function cancelDecision(decision: Decision, now: string): Decision {
  if (decision.status !== 'pending') {
    return decision
  }
  return { ...decision, status: 'cancelled', updatedAt: now }
}

const TABLE = 'araya_decisions'

const FENCE = {
  admit: (): boolean => {
    return true
  },
  adopt: (): void => {},
}

type DecisionRow = {
  id: string
  mission_id: string
  target_revision: number
  question: string
  evidence_refs: string
  status: DecisionStatus
  answered_by: string | null
  created_at: string
  updated_at: string
}

function toRow(decision: Decision): DecisionRow {
  return {
    id: decision.id,
    mission_id: decision.missionId,
    target_revision: decision.targetRevision,
    question: decision.question,
    evidence_refs: JSON.stringify(decision.evidenceRefs),
    status: decision.status,
    answered_by: decision.answeredBy,
    created_at: decision.createdAt,
    updated_at: decision.updatedAt,
  }
}

function fromRow(row: DecisionRow): Decision {
  return {
    id: row.id,
    missionId: row.mission_id,
    targetRevision: row.target_revision,
    question: row.question,
    evidenceRefs: JSON.parse(row.evidence_refs),
    status: row.status,
    answeredBy: row.answered_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export class ChordDecisionStore {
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
              `CREATE TABLE IF NOT EXISTS ${TABLE} (id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, target_revision INTEGER NOT NULL, question TEXT NOT NULL, evidence_refs TEXT NOT NULL, status TEXT NOT NULL, answered_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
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

  async create(decision: Decision): Promise<void> {
    await this.ensure()
    const row = toRow(decision)
    await this.store.commit(
      [
        {
          order: 'write',
          apply: async (step) => {
            await step.run(
              `INSERT INTO ${TABLE} (id, mission_id, target_revision, question, evidence_refs, status, answered_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              row.id,
              row.mission_id,
              row.target_revision,
              row.question,
              row.evidence_refs,
              row.status,
              row.answered_by,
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

  async get(id: string): Promise<Decision | undefined> {
    await this.ensure()
    const row = await this.store.read(
      (executor) => {
        return executor.get<DecisionRow>(`SELECT * FROM ${TABLE} WHERE id = ?`, id)
      },
      this.context,
    )
    return row === undefined ? undefined : fromRow(row)
  }

  // pending かつ targetRevision 一致のときだけ回答する。0 行なら現在の状態から理由を返す
  async answer(
    id: string,
    input: { answer: 'approved' | 'rejected'; answeredBy: string; targetRevision: number; now: string },
  ): Promise<AnswerResult> {
    await this.ensure()
    let answered = false
    await this.store.commit(
      [
        {
          order: 'write',
          apply: async (step) => {
            const changed = await step.runCounted(
              `UPDATE ${TABLE} SET status = ?, answered_by = ?, updated_at = ? WHERE id = ? AND status = 'pending' AND target_revision = ?`,
              input.answer,
              input.answeredBy,
              input.now,
              id,
              input.targetRevision,
            )
            answered = changed === 1
            return []
          },
        },
      ],
      FENCE,
      this.context,
    )
    if (answered) {
      const decision = await this.get(id)
      if (decision !== undefined) {
        return { ok: true, decision }
      }
    }
    const current = await this.get(id)
    if (current === undefined) {
      return { ok: false, reason: 'already_answered' }
    }
    if (current.status === 'cancelled') {
      return { ok: false, reason: 'cancelled' }
    }
    if (current.targetRevision !== input.targetRevision) {
      return { ok: false, reason: 'stale_revision' }
    }
    return { ok: false, reason: 'already_answered' }
  }

  async cancel(id: string, now: string): Promise<Decision | undefined> {
    await this.ensure()
    await this.store.commit(
      [
        {
          order: 'write',
          apply: async (step) => {
            await step.runCounted(
              `UPDATE ${TABLE} SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'pending'`,
              now,
              id,
            )
            return []
          },
        },
      ],
      FENCE,
      this.context,
    )
    return this.get(id)
  }
}
