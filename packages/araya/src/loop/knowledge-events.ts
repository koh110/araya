// Loop の記録から、知識化の入力になるイベントだけを決まった規則で集める（Issue #458 段階 1）。
// model は呼ばず、state も変えず、永続化もしない。Skill や Memory への変換は段階 2 以降。
// 自由文（lastError・verification の method/result など）は一切写さない。構造化された
// status・時刻・件数・対象の種類だけを出すので、秘密情報や外部文面が混入しない。
import type { LoopInjectRequest, LoopState, LoopWorkOutcome } from './model.ts'

// 出力の上限。古い記録ほど後回しにし、直近の分だけを残す
export const KNOWLEDGE_EVENTS_MAX = 100

export type KnowledgeEventKind =
  | 'work_verified'
  | 'work_failed'
  | 'work_unknown'
  | 'request_failed'
  | 'stalled'

export type KnowledgeEvent = {
  // 出所を特定する一意の key。同じ request から作られるイベントは 1 件に限る
  key: string
  kind: KnowledgeEventKind
  requestKey: string
  goalKeys: string[]
  // イベントの根拠になった記録の時刻（新しい順の並べ替えに使う）
  at: string
  // 作業の結末。workEvidence が無いイベントでは null（成功とみなさない）
  outcome: LoopWorkOutcome | null
  // 検証の status。workEvidence が無いイベントでは null（成功とみなさない）
  verificationStatus: 'passed' | 'failed' | 'unknown' | null
  // 検証対象の種類だけ。revision の値・fingerprint の値・unknown の理由は出さない
  targetKind: 'revision' | 'fingerprint' | 'unknown' | null
  // modelUsage が記録された作業の token 合計。不明な場合は null（0 として推測しない）
  totalTokens: number | null
  durationMs: number | null
  stallKind: 'long_tool' | 'provider_retry' | 'model_silent' | 'no_activity' | null
}

function eventFromEvidence(request: LoopInjectRequest): KnowledgeEvent | null {
  const evidence = request.workEvidence ?? null
  if (evidence === null) {
    return null
  }

  return {
    key: `${request.key}:work`,
    kind:
      evidence.verification.status === 'passed'
        ? 'work_verified'
        : evidence.verification.status === 'failed'
          ? 'work_failed'
          : 'work_unknown',
    requestKey: request.key,
    goalKeys: [...request.goalKeys],
    at: evidence.finishedAt,
    outcome: evidence.outcome,
    verificationStatus: evidence.verification.status,
    targetKind: evidence.target.kind,
    totalTokens: evidence.modelUsage?.totalTokens ?? null,
    durationMs: evidence.durationMs,
    stallKind: null,
  }
}

function eventFromRequest(request: LoopInjectRequest): KnowledgeEvent | null {
  // evidence がある依頼はそちらが結末の根拠。evidence が無い failed は配送失敗として区別する
  if ((request.workEvidence ?? null) !== null || request.status !== 'failed') {
    return null
  }

  return {
    key: `${request.key}:request`,
    kind: 'request_failed',
    requestKey: request.key,
    goalKeys: [...request.goalKeys],
    at: request.updatedAt,
    outcome: null,
    verificationStatus: null,
    targetKind: null,
    totalTokens: null,
    durationMs: null,
    stallKind: null,
  }
}

function eventFromStall(request: LoopInjectRequest): KnowledgeEvent | null {
  const stall = request.stall ?? null
  if (stall === null) {
    return null
  }

  return {
    key: `${request.key}:stall`,
    kind: 'stalled',
    requestKey: request.key,
    goalKeys: [...request.goalKeys],
    at: stall.detectedAt,
    outcome: null,
    verificationStatus: null,
    targetKind: null,
    totalTokens: null,
    durationMs: null,
    stallKind: stall.kind,
  }
}

// 新しい順に、最大 KNOWLEDGE_EVENTS_MAX 件まで返す。重複は key で除き、
// 入力の順序に依存しないよう at の降順で並べる（同時刻は requestKey で決める）
export function collectKnowledgeEvents(state: LoopState) {
  const seen = new Set<string>()
  const events: KnowledgeEvent[] = []

  for (const request of state.injectRequests) {
    for (const event of [
      eventFromEvidence(request),
      eventFromRequest(request),
      eventFromStall(request),
    ]) {
      if (event === null || seen.has(event.key)) {
        continue
      }
      seen.add(event.key)
      events.push(event)
    }
  }

  return events
    .toSorted((left, right) => {
      if (left.at !== right.at) {
        return left.at < right.at ? 1 : -1
      }
      return left.key < right.key ? -1 : left.key > right.key ? 1 : 0
    })
    .slice(0, KNOWLEDGE_EVENTS_MAX)
}
