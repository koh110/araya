// process entry（本体側）。process の組み立てを所有する: transport の prepare →
// app host の assembly（createAppHost）→ start → transport の runtime（run）。
//
// createAppHost を呼ぶのはこの file だけ。transport（例: discord/transport.ts）は
// core を組み立てる側ではなく、port（配送・HOOT・readiness）と runtime を差し込む側。
// logger・lock・signal の process wrapper は呼び出し側（discord/bot.ts の runDiscordBot）が作る。

import type { createDefaultArayaAgentSession } from '../agent/host.ts'
import type { Redactor } from '../infrastructure/redaction.ts'
import {
  createAppHost,
  type AppHost,
  type AppHostDependencies,
  type AppHostStart,
} from './host.ts'

// process 実行中の共通値。transport の prepare / run はこの context 経由でのみ
// dataDir・env・log・時計にアクセスする（transport が deps を直接持たない）
export type ArayaProcessContext = {
  dataDir: string
  env: Readonly<Record<string, string | undefined>>
  log: (entry: Record<string, unknown>) => void
  nowMs: () => number
  sleep: (ms: number, signal: AbortSignal) => Promise<void>
  stopSignal: AbortSignal
}

// app host の assembly に transport が差し込む port（配送・HOOT・readiness gate）
export type ArayaCorePorts = Pick<AppHostDependencies, 'transport' | 'hoot' | 'transportReady'>

// prepare の結果。起動を続けられない場合（config 無効・unit 未検証など）は exitCode を返す。
// log（discord_disabled など）は transport 側の仕事なので、entry は code だけ返す
export type ArayaPrepared =
  | { ok: true; redactor: Redactor; core: ArayaCorePorts }
  | { ok: false; exitCode: number }

export type ArayaTransportRuntime = {
  appHost: AppHost
  started: AppHostStart
}

export type ArayaProcessTransport = {
  name: string
  // process 起動前の検証と port の組み立て（config・state・unit 検証など）。
  // 続けられない場合は { ok: false; exitCode } を返す（log は transport 側が出す）
  prepare(ctx: ArayaProcessContext): Promise<ArayaPrepared>
  // core の assembly 完了後の runtime（gateway・handlers・backfill・shutdown などの
  // transport 固有のloop）。appHost の lifecycle 操作（start は entry が実施。shutdown は
  // core が所有する順序で appHost.shutdown 経由）は core の host.ts が所有する
  run(ctx: ArayaProcessContext, runtime: ArayaTransportRuntime): Promise<number>
}

export type ArayaProcessDependencies = {
  dataDir: string
  env: Readonly<Record<string, string | undefined>>
  stopSignal: AbortSignal
  log: (entry: Record<string, unknown>) => void
  // 壁時計 ms（既定 Date.now）
  nowMs?: () => number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  createChatSession?: typeof createDefaultArayaAgentSession
  devRoot?: string
  transport: ArayaProcessTransport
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

// process entry。transport の prepare が ok:false の場合は app host を作らずに exitCode を返す。
// ok の場合は createAppHost で session・HOOT の lifecycle を組み立ててから transport の
// runtime に渡し、終了 code は runtime の戻り値-process 全体で 1 箇所でのみ assembly する
export async function runArayaProcess(deps: ArayaProcessDependencies): Promise<number> {
  const ctx: ArayaProcessContext = {
    dataDir: deps.dataDir,
    env: deps.env,
    log: deps.log,
    nowMs: deps.nowMs ?? (() => Date.now()),
    sleep: deps.sleep ?? defaultSleep,
    stopSignal: deps.stopSignal,
  }

  const prepared = await deps.transport.prepare(ctx)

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
    devRoot: deps.devRoot,
    createSession: deps.createChatSession,
  })
  const started = await appHost.start()

  return await deps.transport.run(ctx, { appHost, started })
}