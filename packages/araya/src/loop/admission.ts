// #461 段階 1 の投入判定: code 側の純粋な policy。
// LLM は仕事の選択・優先度（candidates の順序）のみを提案し、ここでは I/O をしない。
// scope / 停止 / 認可 / 残予算 / 空き枠 / 依存 / 競合（同一対象・同一 id の重複）/ unknown を
// 決定論的に確認し、実行可能候補と待機理由を返す。snapshot が古い場合は全候補を待機にし、
// 受付直前の原子的再確認に委ねる（再確認自体は tick/host 側の責務で、この関数はしない）。
// 状態は保持しない。Noodle の固定閾値・一律 cooldown は移植しない。

export type AdmissionScope = 'allowed' | 'denied' | 'unknown'
export type AdmissionDependencyStatus = 'satisfied' | 'failed' | 'cancelled' | 'pending' | 'unknown'

export type AdmissionCandidate = {
  id: string
  // 同一作業対象の正規化 key（issue・branch・worktree・共有更新対象など、呼び出し側が決める）。
  targetKey: string
  scope: AdmissionScope
  // 停止要求があるか。null は観測 gap（unknown）として扱う
  stopped: boolean | null
  approvalRequired: boolean
  approved: boolean
  // 残予算と推定費用。null は unknown（推測して投入しない）
  budgetRemaining: number | null
  estimatedCost: number | null
  dependencies: { id: string; status: AdmissionDependencyStatus }[]
  // 上流の滞留（検証・統合待ち等）。true なら対象の投入を抑える
  upstreamBlocked: boolean
}

export type AdmissionContext = {
  // snapshot が観測された時刻（ms）。null は観測時刻不明
  observedAtMs: number | null
  nowMs: number
  maxAgeMs: number
  capacityTotal: number | null
  runningCount: number | null
  // 既に実行中の candidate id と対象 key（二重受付防止）
  activeCandidateIds: readonly string[]
  activeTargetKeys: readonly string[]
}

export type AdmissionDecision = {
  id: string
  status: 'admit' | 'wait'
  // 待機理由の code 一覧（admit のときは空）。順序は判定順で決定的
  reasons: string[]
}

export function decideAdmission(
  candidates: readonly AdmissionCandidate[],
  context: AdmissionContext,
): AdmissionDecision[] {
  const stale =
    context.observedAtMs === null || context.nowMs - context.observedAtMs > context.maxAgeMs
  const capacityUnknown = context.capacityTotal === null || context.runningCount === null
  const freeSlots =
    context.capacityTotal === null || context.runningCount === null
      ? 0
      : Math.max(0, context.capacityTotal - context.runningCount)
  let admitted = 0

  return candidates.map((candidate) => {
    const reasons: string[] = []

    if (stale) {
      reasons.push('stale-snapshot')
    }
    if (candidate.scope === 'denied') {
      reasons.push('scope-denied')
    } else if (candidate.scope === 'unknown') {
      reasons.push('scope-unknown')
    }
    if (candidate.stopped === true) {
      reasons.push('stopped')
    } else if (candidate.stopped === null) {
      reasons.push('stop-state-unknown')
    }
    if (candidate.approvalRequired && !candidate.approved) {
      reasons.push('approval-required')
    }
    if (candidate.budgetRemaining === null || candidate.estimatedCost === null) {
      reasons.push('budget-unknown')
    } else if (candidate.estimatedCost > candidate.budgetRemaining) {
      reasons.push('budget-insufficient')
    }
    for (const dependency of candidate.dependencies) {
      if (dependency.status !== 'satisfied') {
        reasons.push(`dependency-${dependency.status}`)
      }
    }
    if (candidate.upstreamBlocked) {
      reasons.push('upstream-blocked')
    }
    if (context.activeCandidateIds.includes(candidate.id)) {
      reasons.push('duplicate-candidate')
    }
    if (context.activeTargetKeys.includes(candidate.targetKey)) {
      reasons.push('duplicate-target')
    }

    if (reasons.length === 0) {
      if (capacityUnknown) {
        reasons.push('capacity-unknown')
      } else if (admitted >= freeSlots) {
        reasons.push('capacity-full')
      } else {
        admitted += 1
        return { id: candidate.id, status: 'admit', reasons: [] }
      }
    }

    return { id: candidate.id, status: 'wait', reasons }
  })
}
