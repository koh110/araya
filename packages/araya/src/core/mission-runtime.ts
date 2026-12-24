// Mission Runtime: Chord の共有 Mission 状態と RuntimePort の native session を結ぶ
// Main 非依存の dispatch orchestration。intent を受理し、対象 claim を atomic に取得してから
// 独立 session へ直接 submit し、receipt を永続化する。受付後 crash・再起動は reconcile で照合し、
// unknown のままの Mission へは盲目的に再送しない。
import {
  acceptIntent,
  applyReconcile,
  cancelMission,
  isTerminalMission,
  type ClaimResult,
  type Intent,
  type Mission,
  type Receipt,
} from './mission.ts'
import { authorizeAction, type Principal } from './principal.ts'
import type { RuntimePort } from './runtime-port.ts'

// ChordMissionStore が満たす最小の永続化境界。Core は Chord の具体型に依存しない
export type MissionStore = {
  get(id: string): Promise<Mission | undefined>
  claim(
    id: string,
    input: { now: string; leaseExpiresAt: string; expectedRevision: number },
  ): Promise<ClaimResult>
  transition(mission: Mission, expectedRevision: number): Promise<boolean>
  // submit 前に固定 request ID を残し、receipt がない Mission を後から照合できるようにする
  recordRequest(missionId: string, requestId: string): Promise<void>
  pendingRequestId(missionId: string): Promise<string | undefined>
}

export type DispatchResult =
  | { ok: true; mission: Mission; receipt: Receipt }
  | {
      ok: false
      reason:
        | 'not_found'
        | 'stale_revision'
        | 'unknown_receipt'
        | 'terminal'
        | 'already_claimed'
        | 'rejected'
        | 'unknown'
        | 'forbidden'
        | 'out_of_scope'
        | 'conflict'
    }

export type ReconcileResult =
  | { ok: true; mission: Mission }
  | { ok: false; reason: 'not_found' | 'no_receipt' | 'conflict' }

export type CancelResult =
  | { ok: true; mission: Mission; execution: 'stopped' | 'not_running' | 'unknown' }
  | { ok: false; reason: 'not_found' | 'conflict' | 'forbidden' | 'out_of_scope' }

export function createMissionRuntime(store: MissionStore, runtime: RuntimePort) {
  async function dispatch(
    intent: Intent,
    input: { now: string; leaseExpiresAt: string; principal: Principal },
  ): Promise<DispatchResult> {
    const mission = await store.get(intent.missionId)
    if (mission === undefined) {
      return { ok: false, reason: 'not_found' }
    }
    // I/O entry で principal に結び付けて認可する。委任外の targetKey は claim の前に拒否する
    const authorized = authorizeAction(input.principal, 'mission:dispatch', mission.targetKey)
    if (!authorized.ok) {
      return { ok: false, reason: authorized.reason }
    }
    // 同一 request ID の再送は既存 receipt を指し、新しい実行を作らない
    if (mission.receipt !== null && mission.receipt.requestId === intent.requestId) {
      return { ok: true, mission, receipt: mission.receipt }
    }
    const accepted = acceptIntent(mission, intent, input.now)
    if (!accepted.ok) {
      return { ok: false, reason: accepted.reason }
    }
    const claimed = await store.claim(intent.missionId, {
      now: input.now,
      leaseExpiresAt: input.leaseExpiresAt,
      expectedRevision: mission.revision,
    })
    if (!claimed.ok) {
      return { ok: false, reason: claimed.reason }
    }
    const runtimeRef =
      (await runtime.resolveSession(intent.missionId)) ??
      (await runtime.createSession(intent.missionId))
    await store.recordRequest(intent.missionId, intent.requestId)
    const outcome = await runtime.submit({
      runtimeRef,
      requestId: intent.requestId,
      content: intent.content,
    })
    if (outcome.kind === 'accepted') {
      const receipt: Receipt = { requestId: intent.requestId, runtimeRef, acceptedAt: input.now }
      const updated: Mission = {
        ...claimed.mission,
        receipt,
        revision: claimed.mission.revision + 1,
        updatedAt: input.now,
      }
      const written = await store.transition(updated, claimed.mission.revision)
      if (!written) {
        // 並行する照合が先に同じ receipt を回復していれば受付済み
        const current = await store.get(intent.missionId)
        if (current?.receipt?.requestId === intent.requestId) {
          return { ok: true, mission: current, receipt: current.receipt }
        }
        // submit 中に cancel された場合は、受付された実行を止める
        if (current?.state === 'cancelled') {
          await runtime.stop({ runtimeRef })
          return { ok: false, reason: 'terminal' }
        }
        return { ok: false, reason: 'conflict' }
      }
      return { ok: true, mission: updated, receipt }
    }
    // rejected / unknown は reconcile の意味論で反映し、unknown は再送を止める
    const reconciled = applyReconcile(
      claimed.mission,
      outcome.kind === 'rejected'
        ? { kind: 'rejected', reason: outcome.reason }
        : { kind: 'unknown' },
      input.now,
    )
    const written = await store.transition(reconciled, claimed.mission.revision)
    if (!written) {
      return { ok: false, reason: 'conflict' }
    }
    return { ok: false, reason: outcome.kind === 'rejected' ? 'rejected' : 'unknown' }
  }

  async function reconcileMission(
    missionId: string,
    requestId: string,
    now: string,
  ): Promise<ReconcileResult> {
    const mission = await store.get(missionId)
    if (mission === undefined) {
      return { ok: false, reason: 'not_found' }
    }
    const known = mission.receipt?.requestId ?? (await store.pendingRequestId(missionId))
    if (known !== requestId) {
      return { ok: false, reason: 'no_receipt' }
    }
    // 終端の状態は実行側の結果で上書きしない
    if (isTerminalMission(mission)) {
      return { ok: true, mission }
    }
    const runtimeRef = await runtime.resolveSession(missionId)
    if (runtimeRef === undefined) {
      return { ok: false, reason: 'no_receipt' }
    }
    const outcome = await runtime.reconcile({ runtimeRef, requestId })
    // receipt がない間は、受付を確認できるまで何も書かない
    if (mission.receipt === null && outcome.kind === 'unknown') {
      return { ok: true, mission }
    }
    const reconciled = applyReconcile(mission, outcome, now)
    // 状態が変わらない照合では書き込まない（定期照合のたびに revision が進むと intent が stale になる）
    if (mission.receipt !== null && reconciled.state === mission.state) {
      return { ok: true, mission }
    }
    const updated: Mission = {
      ...reconciled,
      receipt: mission.receipt ?? { requestId, runtimeRef, acceptedAt: now },
    }
    const written = await store.transition(updated, mission.revision)
    if (!written) {
      return { ok: false, reason: 'conflict' }
    }
    return { ok: true, mission: updated }
  }

  // 状態の cancel と実行の停止は別。状態を先に確定してから停止し、停止の結果は execution で返す。
  // cancelled への再実行は停止を再試行する
  async function cancel(
    missionId: string,
    input: { now: string; principal: Principal },
  ): Promise<CancelResult> {
    const mission = await store.get(missionId)
    if (mission === undefined) {
      return { ok: false, reason: 'not_found' }
    }
    const authorized = authorizeAction(input.principal, 'mission:cancel', mission.targetKey)
    if (!authorized.ok) {
      return { ok: false, reason: authorized.reason }
    }
    const updated = cancelMission(mission, input.now)
    if (updated !== mission && !(await store.transition(updated, mission.revision))) {
      return { ok: false, reason: 'conflict' }
    }
    if (updated.state !== 'cancelled') {
      return { ok: true, mission: updated, execution: 'not_running' }
    }
    const runtimeRef = await runtime.resolveSession(missionId)
    const execution = runtimeRef === undefined ? 'not_running' : await runtime.stop({ runtimeRef })
    return { ok: true, mission: updated, execution }
  }

  return {
    dispatch,
    reconcileMission,
    cancel,
  }
}

export type MissionRuntime = ReturnType<typeof createMissionRuntime>
