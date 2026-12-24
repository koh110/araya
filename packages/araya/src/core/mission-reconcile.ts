// Mission の reconcile を定期実行する loop。tick は 1 回分の照合で、
// 遷移があれば onTransition に渡す。transport が start/stop を管理する。
import {
  reconcileRunningMissions,
  type MissionTransition,
  type ReconcileStore,
} from './mission-reconciler.ts'
import type { Mission } from './mission.ts'
import type { RuntimePort } from './runtime-port.ts'

// Discord の 1 message に収める
const MAX_ANSWER_CHARS = 1500

export function createMissionReconcileLoop(deps: {
  store: ReconcileStore & {
    listUnnotified(): Promise<Mission[]>
    markNotified(missionId: string): Promise<void>
  }
  runtime: RuntimePort
  now(): string
  intervalMs?: number
  onTransition(transition: MissionTransition): Promise<void> | void
  // 完了・失敗の通知。永続受付できたら resolve する。eventId は再送しても同じ
  notify?: (text: string, eventId: string) => Promise<void>
  log?: (entry: Record<string, unknown>) => void
}) {
  let timer: NodeJS.Timeout | undefined
  // 定期実行中の照合。重ねて走らせず、停止時は完了を待つ
  let running: Promise<void> | undefined
  // 状態遷移とは別に未通知分を引くので、送信失敗や通知前の再起動でも失われない。
  // 本文は状態と ID、完了時は回答（秘密値は adapter が伏せる）。transcript は載せない
  async function answerOf(mission: Mission) {
    if (mission.state !== 'completed' || mission.receipt === null) {
      return ''
    }
    const runtimeRef = await deps.runtime.resolveSession(mission.id)
    if (runtimeRef === undefined) {
      return ''
    }
    const answer = await deps.runtime.answer?.({
      runtimeRef,
      requestId: mission.receipt.requestId,
    })
    if (answer === undefined || answer.trim() === '') {
      return ''
    }
    const text = answer.trim()
    return `\n\n${text.length > MAX_ANSWER_CHARS ? `${text.slice(0, MAX_ANSWER_CHARS)}…（省略）` : text}`
  }
  async function notifySettled(notify: (text: string, eventId: string) => Promise<void>) {
    for (const mission of await deps.store.listUnnotified()) {
      const label = mission.state === 'completed' ? '完了しました' : '失敗しました'
      try {
        await notify(
          `Mission が${label}（${mission.id}）。${await answerOf(mission)}`,
          `${mission.id}:${mission.state}`,
        )
        await deps.store.markNotified(mission.id)
      } catch (error) {
        deps.log?.({
          type: 'mission_notify_failed',
          missionId: mission.id,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }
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
    if (deps.notify !== undefined) {
      await notifySettled(deps.notify)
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
        if (running !== undefined) {
          return
        }
        running = tick()
          .then(() => {})
          .catch((error: unknown) => {
            deps.log?.({
              type: 'mission_reconcile_failed',
              error: error instanceof Error ? error.message : String(error),
            })
          })
          .finally(() => {
            running = undefined
          })
      }, deps.intervalMs ?? 30_000)
      timer.unref()
    },
    async stop() {
      if (timer !== undefined) {
        clearInterval(timer)
        timer = undefined
      }
      await running
    },
  }
}
