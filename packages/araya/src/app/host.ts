// 上位の composition root（本体側）。
//
// main session（chat session）と HOOT host の assembly・lifecycle を Discord とは独立した
// 1 か所に所有する。transport（Discord gateway・Paseo bridge・CLI）は session と HOOT の
// port（report/progress 配送・inject・viewer push）を差し替えるだけで接続でき、
// session や HOOT の生成順・shutdown 順序はこの module に閉じる。
//
// Phase 2（refactor/core-composition-root）: 元の process wrapper が inline で持っていた
// 「session 生成 → gateway 確保後に HOOT start → shutdown は hoot stop → viewer quiesce →
// session close」の順をここへ抽出したもの。transport 側の log type（discord_*）は
// 呼び出し側が shutdown outcome を映射して出すので、core は log を出さない。
import type { ArayaAgentSession } from '../agent/host.ts'
import { createDefaultArayaAgentSession } from '../agent/host.ts'
import type { Redactor } from '../infrastructure/redaction.ts'
import { withBudget, type BudgetOutcome } from '../infrastructure/budget.ts'
import {
  createHootHost,
  type HootHost,
  type HootHostDependencies,
} from '../hoot/host.ts'
import type { ObservationDependencies } from '../hoot/observe.ts'

// viewer（gateway・frontend）への report / progress 配送 port。session 生成時に渡す
export type AppHostTransport = {
  deliverReport: (name: string, text: string, nonce: string) => Promise<void>
  deliverProgress: (text: string, nonce: string) => Promise<void>
}

// HOOT loop の viewer 非依存 port。discord 側は handler.inject と gateway mirror push を差し込む
export type AppHostHootPorts = {
  inject: HootHostDependencies['inject']
  pushToViewer: HootHostDependencies['pushToViewer']
  pollMs?: number
  runCommand?: ObservationDependencies['runCommand']
  observationTimeoutMs?: number
}

export type AppHostDependencies = {
  dataDir: string
  env: Readonly<Record<string, string | undefined>>
  redactor: Redactor
  log: (entry: Record<string, unknown>) => void
  nowMs: () => number
  transport: AppHostTransport
  hoot: AppHostHootPorts
  // transport の readiness gate。提供すると start() がこれを解決待ってから HOOT 起動を
  // 非同期で発火する（start はブロックしない）。false を返したら起動をスキップする
  // （例: gateway 生成失敗）。省略時は呼び出し側が startHoot を明示する（test・CLI 向け）
  transportReady?: () => Promise<boolean>
  // dev checkout の root（hoot host へ中継）。省略時は ARAYA_DEV_ROOT || $HOME/dev
  devRoot?: string
  // test 用差し替え。既定は createDefaultArayaAgentSession
  createSession?: typeof createDefaultArayaAgentSession
}

export type AppHostStart =
  | { ok: true; session: ArayaAgentSession }
  | { ok: false; error: Error }

export type AppHostShutdown = {
  hoot: 'settled' | 'timeout' | 'not_started'
  session: 'closed' | 'timeout'
  // closeSession が throw したときのエラー（timeout の場合は null）
  sessionError: unknown
}

export type AppHostShutdownOptions = {
  hootBudgetMs: number
  sessionBudgetMs: number
  // hoot settle と session close の間にはさんで transport 側の drain（handler drain・
  // gateway close・state 保存など）を実行する。core は session を閉じる前にこの hook を待つ
  onQuiesce?: () => Promise<void>
}

export type AppHost = {
  // main session を作る。transport の report / progress 配送を session へ配線する。
  // transportReady を渡していれば HOOT 起動も core が gate 解決後に発火する
  start(): Promise<AppHostStart>
  // HOOT host を組み立てて loop を起動する。transportReady 省略時の transport（test・CLI）
  // や test からの明示起動用。transportReady 付きの経路では start() が自動起動するので呼ばない
  startHoot(): Promise<void>
  session(): ArayaAgentSession | null
  // session を閉じる。throw はここでは握らず伝播する（shutdown の withBudget と、
  // 単独呼び出し側の catch はそれぞれ error を拾う。log は呼び出し側の責務）
  closeSession(): Promise<void>
  // shutdown 順（hoot stop → settle → onQuiesce → session close）を実行して outcome を返す。
  // timeout / error の log 出力は呼び出し側が outcome を見て行う
  shutdown(options: AppHostShutdownOptions): Promise<AppHostShutdown>
}

export function createAppHost(deps: AppHostDependencies): AppHost {
  let currentSession: ArayaAgentSession | null = null
  let hootHost: HootHost | null = null
  // transportReady gate 経由の自動 HOOT 起動。shutdown はこの task を待ってから stop する
  let hootStartTask: Promise<void> | null = null
  let stopping = false

  async function start(): Promise<AppHostStart> {
    try {
      const createSession = deps.createSession ?? createDefaultArayaAgentSession
      currentSession = await createSession({
        dataDir: deps.dataDir,
        env: deps.env,
        redactor: deps.redactor,
        deliverReport: deps.transport.deliverReport,
        deliverProgress: deps.transport.deliverProgress,
        log: deps.log,
      })

      // HOOT 起動のタイミング決定（transport の ready 後に始動する）は core の責務。
      // gate は start をブロックせず、解決してから発火する
      if (deps.transportReady !== undefined) {
        hootStartTask = startHootAfterTransportReady()
      }

      return { ok: true, session: currentSession }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error : new Error(String(error)) }
    }
  }

  // gate 解決 → HOOT 起動。失敗は log して握る（session と transport は生かしたままにする）。
  // shutdown が間に合った場合は起動完了後に stop して loop を残さない
  async function startHootAfterTransportReady(): Promise<void> {
    try {
      if (deps.transportReady !== undefined && (await deps.transportReady()) === false) {
        return
      }

      await startHoot()

      if (stopping) {
        hootHost?.stop()
      }
    } catch (error) {
      deps.log({
        type: 'app_hoot_start_failed',
        message: deps.redactor
          .redact(error instanceof Error ? error.message : String(error))
          .slice(0, 500),
      })
    }
  }

  async function startHoot(): Promise<void> {
    hootHost = createHootHost({
      dataDir: deps.dataDir,
      devRoot: deps.devRoot,
      env: deps.env,
      session: currentSession,
      inject: deps.hoot.inject,
      pushToViewer: deps.hoot.pushToViewer,
      redactor: deps.redactor,
      log: deps.log,
      nowMs: deps.nowMs,
      pollMs: deps.hoot.pollMs,
      runCommand: deps.hoot.runCommand,
      observationTimeoutMs: deps.hoot.observationTimeoutMs,
    })
    await hootHost.start()
  }

  function session(): ArayaAgentSession | null {
    return currentSession
  }

  async function closeSession(): Promise<void> {
    await currentSession?.close?.()
  }

  async function shutdown(options: AppHostShutdownOptions): Promise<AppHostShutdown> {
    stopping = true

    // gate 解決待ちの HOOT 起動 task があれば先に終える（budget 付き。gate が永遠に
    // 解決しない場合も stopping flag で起動後の loop を残さない）
    if (hootStartTask !== null) {
      await withBudget(hootStartTask, options.hootBudgetMs)
    }

    let hoot: AppHostShutdown['hoot'] = 'not_started'

    if (hootHost !== null) {
      hootHost.stop()
      const settled = await withBudget(hootHost.settle(options.hootBudgetMs), options.hootBudgetMs)

      hoot = settled.outcome === 'timeout' ? 'timeout' : 'settled'
    }

    await options.onQuiesce?.()

    const sessionOutcome: BudgetOutcome =
      currentSession === null
        ? { outcome: 'done' }
        : await withBudget(closeSession(), options.sessionBudgetMs)
    const sessionResult = sessionOutcome.outcome === 'timeout' ? 'timeout' : 'closed'

    return {
      hoot,
      session: sessionResult,
      sessionError: sessionOutcome.outcome === 'failed' ? sessionOutcome.error : null,
    }
  }

  return { start, startHoot, session, closeSession, shutdown }
}