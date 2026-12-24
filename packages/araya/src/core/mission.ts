// Araya Core の Mission domain。SDK の具体型・host lifecycle に依存しない純粋な定義。
// 共有 Mission 状態は Session の間をつなぐ意味的な正本であり、native task 台帳や transcript の写しではない。

export type MissionState =
  | 'queued'
  | 'running'
  | 'waiting'
  | 'needs_judgment'
  | 'unknown'
  | 'completed'
  | 'failed'
  | 'cancelled'

export type Mission = {
  id: string
  // 属する Goal（Loop の goal key）。単発の依頼は null。Goal の定義と状態は Loop が持つ
  goalId: string | null
  // 達成条件の要約。意味的な進捗判定の基準
  objective: string
  state: MissionState
  // 楽観的照合用の単調 revision。書き込みは期待 revision と一致する場合のみ受理する
  revision: number
  // 同一対象の重複着手を防ぐ衝突キー（repository・issue/PR・checkout など）
  targetKey: string
  // 担当を保持する lease の期限（ISO 8601）。期限切れの claim は再取得できる
  leaseExpiresAt: string | null
  // Runtime に直接 submit した受付 receipt。settled と Mission 達成は別
  receipt: Receipt | null
  createdAt: string
  updatedAt: string
}

export type Intent = {
  // 固定の intent ID。同じ intent の再送は新しい実行を作らない
  id: string
  missionId: string
  // 期待する Mission revision。古い intent は拒否する
  expectedRevision: number
  // 固定の request ID。Runtime への submit はこの ID で照合する
  requestId: string
  // intent 内容の fingerprint。同じ request ID で内容が変われば拒否する
  fingerprint: string
  content: string
  createdAt: string
}

export type Receipt = {
  requestId: string
  // Runtime が受付した opaque な参照。Core は中身を解釈しない
  runtimeRef: string
  acceptedAt: string
}

export type ReconcileOutcome =
  | { kind: 'accepted' }
  | { kind: 'settled'; settledAt: string }
  | { kind: 'rejected'; reason: string }
  | { kind: 'unknown' }

export type ClaimResult =
  | { ok: true; mission: Mission }
  | { ok: false; reason: 'already_claimed' | 'stale_revision' | 'terminal' }

const TERMINAL_STATES: ReadonlySet<MissionState> = new Set(['completed', 'failed', 'cancelled'])

export function isTerminalMission(mission: Mission): boolean {
  return TERMINAL_STATES.has(mission.state)
}

// 対象 claim を取得する。同一 targetKey の未期限 lease は競合として拒否し、
// 期限切れ lease は再取得できる。terminal な Mission は claim できない。
export function claimMission(
  mission: Mission,
  input: { now: string; leaseExpiresAt: string },
  expectedRevision: number,
): ClaimResult {
  if (isTerminalMission(mission)) {
    return { ok: false, reason: 'terminal' }
  }
  if (mission.revision !== expectedRevision) {
    return { ok: false, reason: 'stale_revision' }
  }
  if (mission.leaseExpiresAt !== null && mission.leaseExpiresAt > input.now) {
    return { ok: false, reason: 'already_claimed' }
  }
  return {
    ok: true,
    mission: {
      ...mission,
      state: 'running',
      revision: mission.revision + 1,
      leaseExpiresAt: input.leaseExpiresAt,
      updatedAt: input.now,
    },
  }
}

// intent を受理できるか判定する。revision が古い・fingerprint が違う intent は拒否し、
// unknown の receipt を持つ Mission への再送は新しい実行を作らない（盲目的再送禁止）。
export function acceptIntent(
  mission: Mission,
  intent: Intent,
  now: string,
):
  | { ok: true; mission: Mission }
  | { ok: false; reason: 'stale_revision' | 'unknown_receipt' | 'terminal' } {
  if (isTerminalMission(mission)) {
    return { ok: false, reason: 'terminal' }
  }
  if (mission.revision !== intent.expectedRevision) {
    return { ok: false, reason: 'stale_revision' }
  }
  if (mission.receipt !== null && mission.receipt.requestId === intent.requestId) {
    // 同一 request ID の再送は冪等に既存 receipt を指す。新しい実行は作らない
    return { ok: true, mission }
  }
  if (mission.state === 'unknown') {
    return { ok: false, reason: 'unknown_receipt' }
  }
  return {
    ok: true,
    mission: { ...mission, state: 'queued', revision: mission.revision + 1, updatedAt: now },
  }
}

// reconcile の結果を Mission へ反映する。unknown は実行状態を確定できないため
// state を unknown にし、再送は acceptIntent が止める。
export function applyReconcile(mission: Mission, outcome: ReconcileOutcome, now: string): Mission {
  switch (outcome.kind) {
    case 'accepted':
      return { ...mission, state: 'running', revision: mission.revision + 1, updatedAt: now }
    case 'settled':
      return {
        ...mission,
        state: 'completed',
        revision: mission.revision + 1,
        leaseExpiresAt: null,
        updatedAt: now,
      }
    case 'rejected':
      return {
        ...mission,
        state: 'failed',
        revision: mission.revision + 1,
        leaseExpiresAt: null,
        updatedAt: now,
      }
    case 'unknown':
      return { ...mission, state: 'unknown', revision: mission.revision + 1, updatedAt: now }
  }
}

export function cancelMission(mission: Mission, now: string): Mission {
  if (isTerminalMission(mission)) {
    return mission
  }
  return {
    ...mission,
    state: 'cancelled',
    revision: mission.revision + 1,
    leaseExpiresAt: null,
    updatedAt: now,
  }
}
