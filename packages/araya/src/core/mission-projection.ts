// Mission 観測投影（#217 P1 最小版）。Core の Mission 状態と RuntimePort の bounded な
// 観測を、Paseo/CLI/Main が参照できる読み取り専用ビューに変換する純粋関数。
// transcript・tool の引数/結果・reasoning・system prompt・secret は一切含めない。
// 全履歴の複製ではなく、status/receipt/revision/cursor/freshness/unknown のみを投影する。
import type { Mission, MissionState, Receipt } from './mission.ts'
import type { Observation, OpaqueCursor } from './runtime-port.ts'

export type MissionFreshness = 'fresh' | 'stale' | 'unknown'

// receipt を持つ Mission は Araya が直接 submit した管理対象、
// receipt が無い Mission は観測のみで制御権を仮定しない
export type MissionManagement = 'managed' | 'observed_only'

export type MissionProjection = {
  id: string
  goalId: string | null
  objective: string
  state: MissionState
  revision: number
  targetKey: string
  leaseExpiresAt: string | null
  receipt: Receipt | null
  // Runtime 側の bounded 観測。未観測なら null
  entryCount: number | null
  cursor: OpaqueCursor | null
  freshness: MissionFreshness
  managed: MissionManagement
  // state が unknown か、観測で受付を確認できなかった場合 true。unknown は 0 や terminal とみなさない
  unknown: boolean
  updatedAt: string
}

export type ProjectMissionInput = {
  // 観測を取得した時刻（ISO 8601）。freshness の判定基準
  observedAt: string
  // observedAt と Mission の updatedAt の差がこれを超えたら stale とする（ミリ秒）
  staleAfterMs: number
}

export function projectMission(
  mission: Mission,
  observation: Observation | undefined,
  input: ProjectMissionInput,
): MissionProjection {
  const managed: MissionManagement = mission.receipt !== null ? 'managed' : 'observed_only'
  let freshness: MissionFreshness
  if (observation === undefined || !observation.accepted) {
    freshness = 'unknown'
  } else if (Date.parse(input.observedAt) - Date.parse(mission.updatedAt) > input.staleAfterMs) {
    freshness = 'stale'
  } else {
    freshness = 'fresh'
  }
  return {
    id: mission.id,
    goalId: mission.goalId,
    objective: mission.objective,
    state: mission.state,
    revision: mission.revision,
    targetKey: mission.targetKey,
    leaseExpiresAt: mission.leaseExpiresAt,
    // receipt は allowlist で明示コピーする。入力側の余分なフィールドを素通しで漏らさない
    receipt:
      mission.receipt === null
        ? null
        : {
            requestId: mission.receipt.requestId,
            runtimeRef: mission.receipt.runtimeRef,
            acceptedAt: mission.receipt.acceptedAt,
          },
    entryCount: observation?.entryCount ?? null,
    cursor: observation?.cursor ?? null,
    freshness,
    managed,
    unknown: mission.state === 'unknown' || (observation !== undefined && !observation.accepted),
    updatedAt: mission.updatedAt,
  }
}

export type MissionProjectionList = {
  items: MissionProjection[]
  total: number
  truncated: boolean
}

// bounded な一覧投影。limit を超える分は切り捨て、truncated で示す。
// 同じ id が重複して渡されたら最初の出現だけを残す（重複 event の再投影で二重表示しない）
export function projectMissionList(
  missions: readonly Mission[],
  observations: ReadonlyMap<string, Observation>,
  input: ProjectMissionInput,
  limit: number,
): MissionProjectionList {
  const seen = new Set<string>()
  const projected: MissionProjection[] = []
  for (const mission of missions) {
    if (seen.has(mission.id)) {
      continue
    }
    seen.add(mission.id)
    projected.push(projectMission(mission, observations.get(mission.id), input))
  }
  return {
    items: projected.slice(0, limit),
    total: projected.length,
    truncated: projected.length > limit,
  }
}
