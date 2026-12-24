// Mission の reconcile を定期実行する loop。tick は 1 回分の照合で、
// 遷移があれば onTransition に渡す。transport が start/stop を管理する。
import {
  reconcileRunningMissions,
  type MissionTransition,
  type ReconcileStore,
} from './mission-reconciler.ts'
import type { RuntimePort } from './runtime-port.ts'

export function createMissionReconcileLoop(deps: {
  store: ReconcileStore
  runtime: RuntimePort
  now(): string
  intervalMs?: number
  onTransition(transition: MissionTransition): Promise<void> | void
  log?: (entry: Record<string, unknown>) => void
}) {
  let timer: NodeJS.Timeout | undefined
  async function tick(): Promise<MissionTransition[]> {
    const transitions = await reconcileRunningMissions(
      deps.store,
      deps.runtime,
      deps.now(),
      (missionId, error) => {
        deps.log?.({
          type: 'mission_reconcile_failed',
          missionId,
          error: error instanceof Error ? error.message : String(error),
        })
      },
    )
    for (const transition of transitions) {
      deps.log?.({
        type: 'mission_transition',
        missionId: transition.mission.id,
        from: transition.previousState,
        to: transition.mission.state,
      })
      await deps.onTransition(transition)
    }
    return transitions
  }
  return {
    tick,
    start() {
      if (timer !== undefined) {
        return
      }
      timer = setInterval(() => {
        void tick().catch((error: unknown) => {
          deps.log?.({
            type: 'mission_reconcile_failed',
            error: error instanceof Error ? error.message : String(error),
          })
        })
      }, deps.intervalMs ?? 30_000)
      timer.unref()
    },
    stop() {
      if (timer !== undefined) {
        clearInterval(timer)
        timer = undefined
      }
    },
  }
}
