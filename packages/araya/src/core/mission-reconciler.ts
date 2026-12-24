// running / unknown な Mission を Runtime の状態と照合し、状態遷移を返す。
// dispatch しただけでは完了しないので、定期 reconcile が Mission の終端を確定する。
import type { Mission, MissionState } from './mission.ts'
import { createMissionRuntime, type MissionStore } from './mission-runtime.ts'
import type { RuntimePort } from './runtime-port.ts'

export type ReconcileStore = MissionStore & {
  list(): Promise<Mission[]>
}

export type MissionTransition = {
  mission: Mission
  previousState: MissionState
}

export async function reconcileRunningMissions(
  store: ReconcileStore,
  runtime: RuntimePort,
  now: string,
  onError?: (missionId: string, error: unknown) => void,
): Promise<MissionTransition[]> {
  const missions = await store.list()
  const runtimePort = createMissionRuntime(store, runtime)
  const transitions: MissionTransition[] = []
  for (const mission of missions) {
    // unknown も照合し続ける（切断が復旧した後に自動で確定できるようにする）
    if (mission.state !== 'running' && mission.state !== 'unknown') {
      continue
    }
    try {
      const requestId = mission.receipt?.requestId ?? (await store.pendingRequestId(mission.id))
      if (requestId === undefined) {
        continue
      }
      const result = await runtimePort.reconcileMission(mission.id, requestId, now)
      if (result.ok && result.mission.state !== mission.state) {
        transitions.push({ mission: result.mission, previousState: mission.state })
      }
    } catch (error) {
      // 1 件の壊れた session で他の Mission の照合を止めない
      onError?.(mission.id, error)
    }
  }
  return transitions
}
