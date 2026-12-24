// Araya process の実行 file・composition root（main）。bin/discord-bot.ts・CLI（araya discord run）
//・test はこの main を直接呼ぶだけで、transport を選ぶ側には何もさせない。
// process wrapper（logger・process lock・signal 統合）もこの file が所有し、組み立てを線形に書く:
// lock 取得 → plugin 読み込み（registry から transport 名で）→ plugin の prepare
// → createAppHost → start → plugin の runtime。
// transport plugin（discord/transport.ts など）は prepare / run を差し込む側で、組み立て手順は
// transport が何を問わず同じ。transport を増やす（後日の slack など）のは「plugin を実装して
// registry に 1 行足す」だけで、ここの組み立ては変わらない

import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import type { createDefaultArayaAgentSession } from './agent/host.ts'
import {
  createAppHost,
  type AppHost,
  type AppHostDependencies,
  type AppHostStart,
} from './app/host.ts'
import {
  currentProcessLockOwner,
  processLockFilePath,
  reclaimDeadProcessLock,
  removeProcessLockOwner,
  writeProcessLockOwner,
  type ProcessLockReclaim,
} from './discord/process-lock.ts'
import { createDiscordMissionEntry } from './discord/mission-options.ts'
import { createDiscordPlugin, type DiscordPluginOptions } from './discord/transport.ts'
import { collectSecretValues, createRedactor, type Redactor } from './infrastructure/redaction.ts'
import { ensurePrivateLogFile } from './infrastructure/private-file-mode.ts'

// process 実行中の共通値。transport plugin の prepare / run はこの context 経由でのみ
// dataDir・env・log・時計・stop signal にアクセスする（plugin が process 値を直接持たない）。
// stopSignal は wrapper が確定した signal（外部 stop と lock lost の統合済み）
export type ProcessContext = {
  dataDir: string
  env: Readonly<Record<string, string | undefined>>
  log: (entry: Record<string, unknown>) => void
  nowMs: () => number
  sleep: (ms: number, signal: AbortSignal) => Promise<void>
  stopSignal: AbortSignal
}

// app host の assembly に transport が差し込む port（配送・loop・readiness gate）
type CorePorts = Pick<AppHostDependencies, 'transport' | 'loop' | 'transportReady'>

// prepare の結果。起動を続けられない場合（config 無効・unit 未検証など）は exitCode を返す。
// log（discord_disabled など）は transport 側の仕事なので、main は code だけ返す
export type PreparedProcess =
  | { ok: true; redactor: Redactor; core: CorePorts }
  | { ok: false; exitCode: number }

export type ProcessRuntime = {
  appHost: AppHost
  started: AppHostStart
}

// transport plugin の形。registry（TRANSPORT_PLUGINS）は名前 → factory の map で、
// main は transport 名で plugin を読み込んで組み立てる。名前（key と一致）は
// log file 名（logs/<name>.log）と process lock 名（.<name>-bot.lock）にも使う
export type TransportPlugin = {
  name: string
  prepare(ctx: ProcessContext): Promise<PreparedProcess>
  run(ctx: ProcessContext, runtime: ProcessRuntime): Promise<number>
}

export type MainDependencies = {
  dataDir: string
  env: Readonly<Record<string, string | undefined>>
  // 外部からの stop signal（SIGTERM 等）。wrapper（この file）が lock lost と統合してから context へ渡す
  stopSignal?: AbortSignal
  nowMs?: () => number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  // logger。無ければこの file が <dataDir>/logs/<transport>.log（JSON lines）を作る
  log?: (entry: Record<string, unknown>) => void
  createChatSession?: typeof createDefaultArayaAgentSession
  // Mission の依存（model 解決と照合間隔）。test が差し替える
  mission?: Parameters<typeof createDiscordMissionEntry>[1]
  // 起動する transport。既定 discord（plugin は現状この 1 つ。slack 等は後日 registry に追加）
  transport?: TransportName
  // plugin ごとの options bag（key は transport 名）。discord が readDiscordBot 相当の knobs を持つ
  discord?: DiscordPluginOptions
}

type ProperLockfile = {
  lock(
    resourcePath: string,
    options: {
      lockfilePath: string
      retries: number
      stale: number
      update: number
      onCompromised?: (error: Error) => void
    },
  ): Promise<() => Promise<void>>
}

const properLockfile: ProperLockfile = createRequire(import.meta.url)('proper-lockfile')
const PROCESS_LOCK_STALE_MS = 30_000
const PROCESS_LOCK_UPDATE_MS = 10_000
// 残留 lock を先行回収してよい最小 age。生きている holder は update 周期で mtime を更新するので、
// その半分より若い lock を削るのは「 refresh が止まっている」証拠が揃うまで待つ
const PROCESS_LOCK_MIN_RECLAIM_AGE_MS = PROCESS_LOCK_UPDATE_MS / 2

// Plugin registry: transport 名 → plugin factory。後日の slack などが増えるのは
// 「plugin を実装してここに 1 行足す + MainDependencies に options bag を足す」だけで、
// main の組み立て手順（lock → prepare → appHost → start → run）は.transport 非依存で変わらない
const TRANSPORT_PLUGINS = {
  discord: createDiscordPlugin,
} as const

type TransportName = keyof typeof TRANSPORT_PLUGINS

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

// log 失敗で process を止めない。appendFileSync は 1 行ずつ開く（小さい log なので十分）
// mode については appendFileSync だけでは決まらない: 新規 file は process の umask を引いた mode で作られ
// （実測 0664）、既にある file の mode はそのまま残る。mode の約束は下の createFileLogger で整える
function fileLogger(filePath: string) {
  return (entry: Record<string, unknown>) => {
    try {
      // ts を先頭に: 「いつ」起きたかを log から直接追えるようにする
      fs.appendFileSync(
        filePath,
        `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`,
        'utf8',
      )
    } catch {
      // log が書けないことは診断の失敗で、処理は続けないよりマシに扱う（次 tick でまた試みる）
    }
  }
}

// <dataDir>/logs を 0700、<transport>.log を 0600 に整えてから logger を作る（docs の「log file は
// mode 0600」を実側の値にする）。整えられなくても process は止めず、log 自身に <transport>_log_mode_failed
// を出す（log が書けない状況だとその 1 行も落ちない。fileLogger は append 失敗を握る）
async function createFileLogger(dataDir: string, name: string) {
  const filePath = path.join(dataDir, 'logs', `${name}.log`)
  const log = fileLogger(filePath)
  const outcome = await ensurePrivateLogFile(filePath)

  if (!outcome.ok) {
    log({ type: `${name}_log_mode_failed`, message: outcome.message.slice(0, 500) })
  }

  return log
}

// systemd と foreground の同じ dataDir 起動を排他し、異常終了後は残留 lock を即回収する（#37）。
// proper-lockfile の stale（30 s）だけを待つと SIGKILL 後に 20〜40 s 起動できない状態が続く。
// owner record で「 holder が実在しない」と確かめられた分だけ先に回収し、生存 holder の排他は保つ。
// ELOCKED には判定理由（owner PID・lock age）を載せて、呼び出し側の log で追えるようにする。
async function acquireProcessLock(
  dataDir: string,
  name: string,
  log: (entry: Record<string, unknown>) => void,
  onCompromised: (error: Error) => void,
): Promise<{ release: () => Promise<void>; canonicalDataDir: string }> {
  const canonicalDataDir = await fs.promises.realpath(dataDir)
  const lockOptions = {
    lockfilePath: processLockFilePath(canonicalDataDir, name),
    retries: 0,
    stale: PROCESS_LOCK_STALE_MS,
    update: PROCESS_LOCK_UPDATE_MS,
    onCompromised,
  }
  async function acquire(): Promise<() => Promise<void>> {
    const release = await properLockfile.lock(canonicalDataDir, lockOptions)
    await writeProcessLockOwner(canonicalDataDir, name, currentProcessLockOwner())

    return release
  }

  try {
    return { release: await acquire(), canonicalDataDir }
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ELOCKED') {
      throw error
    }
  }

  const reclaim = await reclaimDeadProcessLock(canonicalDataDir, name, {
    nowMs: (): number => {
      return Date.now()
    },
    minLockAgeMs: PROCESS_LOCK_MIN_RECLAIM_AGE_MS,
  })

  if (!reclaim.reclaimed) {
    throw lockedError(name, reclaim)
  }

  log({
    type: `${name}_lock_reclaimed`,
    ownerPid: reclaim.ownerPid,
    ownerStatus: reclaim.ownerStatus,
    lockAgeMs: Math.round(reclaim.lockAgeMs),
  })

  try {
    return { release: await acquire(), canonicalDataDir }
  } catch {
    // 回収の隙間に別の起動が lock を取った。排他は保たれているので従来どおり起動失敗で返す
    throw lockedError(name, { ...reclaim, reason: 'reclaim_race' })
  }
}

function lockedError(name: string, reclaim: ProcessLockReclaim): Error {
  return Object.assign(new Error(`${name}_already_running`), {
    code: 'ELOCKED',
    lockReason: reclaim.reason,
    lockOwnerPid: reclaim.ownerPid,
    lockOwnerStatus: reclaim.ownerStatus,
    lockAgeMs: Math.round(reclaim.lockAgeMs),
  })
}

// ELOCKED に載せた診断情報を log entry に落とす（値が無い型は key ごと省略する）
function lockDiagnosticsOf(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) {
    return {}
  }

  const entry: Record<string, unknown> = {}

  if ('lockReason' in error && typeof error.lockReason === 'string') {
    entry.lockReason = error.lockReason
  }

  if ('lockOwnerPid' in error && typeof error.lockOwnerPid === 'number') {
    entry.lockOwnerPid = error.lockOwnerPid
  }

  if ('lockOwnerStatus' in error && typeof error.lockOwnerStatus === 'string') {
    entry.lockOwnerStatus = error.lockOwnerStatus
  }

  if ('lockAgeMs' in error && typeof error.lockAgeMs === 'number') {
    entry.lockAgeMs = error.lockAgeMs
  }

  return entry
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

// main。process wrapper（logger・lock・signal）を所有し、registry から transport plugin を
// 読み込んで組み立てる。prepare が ok:false の場合は app host を作らずに exitCode を返す。
// ok の場合は createAppHost で session・loop の lifecycle を組み立ててから plugin の runtime に
// 渡し、終了 code は runtime の戻り値。process 全体で 1 箇所でのみ assembly する
export async function main(deps: MainDependencies): Promise<number> {
  const transportName = deps.transport ?? 'discord'

  try {
    await fs.promises.mkdir(path.join(deps.dataDir, 'logs'), { recursive: true, mode: 0o700 })
  } catch {
    // transport の prepare が設定の誤りを処理し、必要なら失敗を記録する
  }

  const log = deps.log ?? (await createFileLogger(deps.dataDir, transportName))
  const redactor = createRedactor(collectSecretValues(deps.env))
  // lock の維持が壊れた（stale を越えて mtime を更新できなかった）ときは library の既定である timer 内 throw
  // （未処理例外で process が死んで残留 lock を残すもう一つの入口）にせず、clean shutdown に入る
  const lockLost = new AbortController()
  function onLockCompromised(error: Error): void {
    log({
      type: `${transportName}_lock_compromised`,
      message: redactor.redact(errorMessage(error)).slice(0, 500),
    })
    lockLost.abort()
  }
  let acquired: { release: () => Promise<void>; canonicalDataDir: string }

  try {
    acquired = await acquireProcessLock(deps.dataDir, transportName, log, onLockCompromised)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ELOCKED') {
      log({ type: `${transportName}_already_running`, ...lockDiagnosticsOf(error) })

      return 1
    }

    log({
      type: `${transportName}_instance_lock_failed`,
      message: redactor.redact(errorMessage(error)).slice(0, 500),
    })

    return 1
  }

  const shutdown = new AbortController()
  const stopSignals =
    deps.stopSignal === undefined ? [lockLost.signal] : [deps.stopSignal, lockLost.signal]

  for (const signal of stopSignals) {
    if (signal.aborted) {
      shutdown.abort()

      break
    }

    signal.addEventListener(
      'abort',
      () => {
        shutdown.abort()
      },
      { once: true },
    )
  }

  try {
    const ctx: ProcessContext = {
      dataDir: deps.dataDir,
      env: deps.env,
      log,
      nowMs:
        deps.nowMs ??
        (() => {
          return Date.now()
        }),
      sleep: deps.sleep ?? defaultSleep,
      stopSignal: shutdown.signal,
    }

    // transport を plugin として registry から読み込む。options bag の key（discord 等）は
    // MainDependencies の対応 field。組み立て手順は以下、transport 非依存で同じ
    const plugin = TRANSPORT_PLUGINS[transportName](ctx, {
      // bot の unit も `araya discord run` もこの main を通るので、入口はここで組み立てる
      missionEntryFactory: createDiscordMissionEntry(deps.env, deps.mission),
      ...deps.discord,
    })

    // plugin（adapter）の準備。続けられない場合は log 済みで exitCode だけ返す
    const prepared = await plugin.prepare(ctx)

    if (!prepared.ok) {
      return prepared.exitCode
    }

    const appHost = createAppHost({
      dataDir: deps.dataDir,
      env: deps.env,
      redactor: prepared.redactor,
      log,
      nowMs: ctx.nowMs,
      transport: prepared.core.transport,
      loop: prepared.core.loop,
      transportReady: prepared.core.transportReady,
      createSession: deps.createChatSession,
    })
    const started = await appHost.start()

    // transport 固有の runtime（gateway・handlers・backfill・shutdown loop）。appHost の
    // lifecycle 操作（shutdown などの順序）は core の app/host.ts が所有する
    return await plugin.run(ctx, { appHost, started })
  } finally {
    try {
      await acquired.release()
    } catch {
      // 回収済み lock の release 失敗（ENOTACQUIRED 等）で終了処理を止めない
    }

    await removeProcessLockOwner(acquired.canonicalDataDir, transportName)
  }
}
