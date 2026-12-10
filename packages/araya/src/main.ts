// process の composition root（main）。process の組み立てはこの file が所有し、
// 線形に書かれる: Discord transport の prepare → createAppHost → start → Discord runtime。
//
// createAppHost を呼ぶのはこの file だけ。Discord（discord/transport.ts）は transport
// adapter として prepare（config・unit・state の検証と core port の組み立て）と
// run（gateway・handlers・backfill・shutdown loop）を差し込む側。
// logger・lock・signal の process wrapper は呼び出し側（discord/bot.ts の runDiscordBot）が作る。

import type { createDefaultArayaAgentSession } from './agent/host.ts'
import {
  createAppHost,
  type AppHost,
  type AppHostDependencies,
  type AppHostStart,
} from './app/host.ts'
import { createDiscordProcess, type DiscordBotDependencies } from './discord/transport.ts'
import type { Redactor } from './infrastructure/redaction.ts'

// process 実行中の共通値。transport の prepare / run はこの context 経由でのみ
// dataDir・env・log・時計にアクセスする（transport が deps を直接持たない）
export type ProcessContext = {
  dataDir: string
  env: Readonly<Record<string, string | undefined>>
  log: (entry: Record<string, unknown>) => void
  nowMs: () => number
  sleep: (ms: number, signal: AbortSignal) => Promise<void>
  stopSignal: AbortSignal
}

// app host の assembly に transport が差し込む port（配送・HOOT・readiness gate）
export type CorePorts = Pick<AppHostDependencies, 'transport' | 'hoot' | 'transportReady'>

// prepare の結果。起動を続けられない場合（config 無効・unit 未検証など）は exitCode を返す。
// log（discord_disabled など）は transport 側の仕事なので、main は code だけ返す
export type PreparedProcess =
  | { ok: true; redactor: Redactor; core: CorePorts }
  | { ok: false; exitCode: number }

export type ProcessRuntime = {
  appHost: AppHost
  started: AppHostStart
}

export type MainDependencies = DiscordBotDependencies & {
  // wrapper（discord/bot.ts）が確定した logger。無ければ作るのは wrapper の仕事
  log: (entry: Record<string, unknown>) => void
}

function defaultSleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve()

      return
    }

    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)

    function onAbort() {
      clearTimeout(timer)
      resolve()
    }

    signal.addEventListener('abort', onAbort, { once: true })
  })
}

// main。transport の prepare が ok:false の場合は app host を作らずに exitCode を返す。
// ok の場合は createAppHost で session・HOOT の lifecycle を組み立ててから transport の
// runtime に渡し、終了 code は runtime の戻り値。process 全体で 1 箇所でのみ assembly する
export async function main(deps: MainDependencies): Promise<number> {
  const ctx: ProcessContext = {
    dataDir: deps.dataDir,
    env: deps.env,
    log: deps.log,
    nowMs: deps.nowMs ?? (() => Date.now()),
    sleep: deps.sleep ?? defaultSleep,
    stopSignal: deps.stopSignal,
  }

  // Discord transport（adapter）の準備。続けられない場合は log 済みで exitCode だけ返す
  const discord = createDiscordProcess(deps)
  const prepared = await discord.prepare(ctx)

  if (!prepared.ok) {
    return prepared.exitCode
  }

  const appHost = createAppHost({
    dataDir: deps.dataDir,
    env: deps.env,
    redactor: prepared.redactor,
    log: deps.log,
    nowMs: ctx.nowMs,
    transport: prepared.core.transport,
    hoot: prepared.core.hoot,
    transportReady: prepared.core.transportReady,
    createSession: deps.createChatSession,
  })
  const started = await appHost.start()

  // transport 固有の runtime（gateway・handlers・backfill・shutdown loop）。appHost の
  // lifecycle 操作（shutdown などの順序）は core の app/host.ts が所有する
  return await discord.run(ctx, { appHost, started })
}