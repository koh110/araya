// Discord bot process の wrapper: logger、process lock、stop signal の統合だけを持つ。
// process の組み立て（transport prepare → createAppHost → start）と Discord runtime は
// app/run.ts（本体側）と discord/transport.ts が所有する。設定が無ければ有効化されない
// （discord_disabled を log して終了 code 1。unit file を入れるのは人間）
// log は <dataDir>/logs/discord.log（JSON lines）。external 由来の文字列は秘密を置き換えてから書く

import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { collectSecretValues, createRedactor } from '../infrastructure/redaction.ts'
import { ensurePrivateLogFile } from '../infrastructure/private-file-mode.ts'
import { runArayaProcess } from '../app/run.ts'
import {
  currentDiscordLockOwner,
  discordLockPath,
  reclaimDeadDiscordProcessLock,
  removeDiscordLockOwner,
  writeDiscordLockOwner,
  type DiscordLockReclaim,
} from './process-lock.ts'
import { createDiscordTransport, type DiscordBotDependencies } from './transport.ts'

export type { DiscordBotDependencies } from './transport.ts'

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
const DISCORD_PROCESS_LOCK_STALE_MS = 30_000
const DISCORD_PROCESS_LOCK_UPDATE_MS = 10_000
// 残留 lock を先行回収してよい最小 age。生きている holder は update 周期で mtime を更新するので、
// その半分より若い lock を削るのは「 refresh が止まっている」証拠が揃うまで待つ
const DISCORD_PROCESS_LOCK_MIN_RECLAIM_AGE_MS = DISCORD_PROCESS_LOCK_UPDATE_MS / 2

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

// log 失敗で bot を止めない。appendFileSync は 1 行ずつ開く（小さい log なので十分）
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

// <dataDir>/logs を 0700、discord.log を 0600 に整えてから logger を作る（docs の「log file は mode 0600」を
// 実側の値にする）。整えられなくても bot は止めず、discord.log 自身に discord_log_mode_failed を出す
// （log が書けない状況だとその 1 行も落ちない。fileLogger は append 失敗を握る）
async function createFileLogger(dataDir: string) {
  const filePath = path.join(dataDir, 'logs', 'discord.log')
  const log = fileLogger(filePath)
  const outcome = await ensurePrivateLogFile(filePath)

  if (!outcome.ok) {
    log({ type: 'discord_log_mode_failed', message: outcome.message.slice(0, 500) })
  }

  return log
}

// systemd と foreground の同じ dataDir 起動を排他し、異常終了後は残留 lock を即回収する（#37）。
// proper-lockfile の stale（30 s）だけを待つと SIGKILL 後に 20〜40 s 起動できない状態が続く。
// owner record で「 holder が実在しない」と確かめられた分だけ先に回収し、生存 holder の排他は保つ。
// ELOCKED には判定理由（owner PID・lock age）を載せて、呼び出し側の log で追えるようにする。
async function acquireDiscordProcessLock(
  dataDir: string,
  log: (entry: Record<string, unknown>) => void,
  onCompromised: (error: Error) => void,
): Promise<{ release: () => Promise<void>; canonicalDataDir: string }> {
  const canonicalDataDir = await fs.promises.realpath(dataDir)
  const lockOptions = {
    lockfilePath: discordLockPath(canonicalDataDir),
    retries: 0,
    stale: DISCORD_PROCESS_LOCK_STALE_MS,
    update: DISCORD_PROCESS_LOCK_UPDATE_MS,
    onCompromised,
  }
  const acquire = async (): Promise<() => Promise<void>> => {
    const release = await properLockfile.lock(canonicalDataDir, lockOptions)
    await writeDiscordLockOwner(canonicalDataDir, currentDiscordLockOwner())

    return release
  }

  try {
    return { release: await acquire(), canonicalDataDir }
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ELOCKED') {
      throw error
    }
  }

  const reclaim = await reclaimDeadDiscordProcessLock(canonicalDataDir, {
    nowMs: (): number => Date.now(),
    minLockAgeMs: DISCORD_PROCESS_LOCK_MIN_RECLAIM_AGE_MS,
  })

  if (!reclaim.reclaimed) {
    throw lockedError(reclaim)
  }

  log({
    type: 'discord_lock_reclaimed',
    ownerPid: reclaim.ownerPid,
    ownerStatus: reclaim.ownerStatus,
    lockAgeMs: Math.round(reclaim.lockAgeMs),
  })

  try {
    return { release: await acquire(), canonicalDataDir }
  } catch {
    // 回収の隙間に別の起動が lock を取った。排他は保たれているので従来どおり起動失敗で返す
    throw lockedError({ ...reclaim, reason: 'reclaim_race' })
  }
}

function lockedError(reclaim: DiscordLockReclaim): Error {
  return Object.assign(new Error('discord_already_running'), {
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

  const record = error as Error & {
    lockReason?: unknown
    lockOwnerPid?: unknown
    lockOwnerStatus?: unknown
    lockAgeMs?: unknown
  }
  const entry: Record<string, unknown> = {}

  if (typeof record.lockReason === 'string') {
    entry.lockReason = record.lockReason
  }

  if (typeof record.lockOwnerPid === 'number') {
    entry.lockOwnerPid = record.lockOwnerPid
  }

  if (typeof record.lockOwnerStatus === 'string') {
    entry.lockOwnerStatus = record.lockOwnerStatus
  }

  if (typeof record.lockAgeMs === 'number') {
    entry.lockAgeMs = record.lockAgeMs
  }

  return entry
}

export async function runDiscordBot(deps: DiscordBotDependencies) {
  try {
    await fs.promises.mkdir(path.join(deps.dataDir, 'logs'), { recursive: true, mode: 0o700 })
  } catch {
    // transport の prepare が設定の誤りを処理し、必要なら失敗を記録する
  }

  const log = deps.log ?? (await createFileLogger(deps.dataDir))
  const redactor = createRedactor(collectSecretValues(deps.env))
  // lock の維持が壊れた（stale を越えて mtime を更新できなかった）ときは library の既定である timer 内 throw
  // （未処理例外で process が死んで残留 lock を残すもう一つの入口）にせず、clean shutdown に入る
  const lockLost = new AbortController()
  const onLockCompromised = (error: Error): void => {
    log({
      type: 'discord_lock_compromised',
      message: redactor.redact(errorMessage(error)).slice(0, 500),
    })
    lockLost.abort()
  }
  let acquired: { release: () => Promise<void>; canonicalDataDir: string }

  try {
    acquired = await acquireDiscordProcessLock(deps.dataDir, log, onLockCompromised)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ELOCKED') {
      log({ type: 'discord_already_running', ...lockDiagnosticsOf(error) })

      return 1
    }

    log({
      type: 'discord_instance_lock_failed',
      message: redactor.redact(errorMessage(error)).slice(0, 500),
    })

    return 1
  }

  const shutdown = new AbortController()

  for (const signal of [deps.stopSignal, lockLost.signal]) {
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
    // process の組み立て（transport prepare → app host assembly → start → transport runtime）は
    // app/run.ts が所有する。wrapper は logger・lock・signal だけを差し込む
    return await runArayaProcess({
      dataDir: deps.dataDir,
      env: deps.env,
      stopSignal: shutdown.signal,
      log,
      nowMs: deps.nowMs,
      sleep: deps.sleep,
      createChatSession: deps.createChatSession,
      transport: createDiscordTransport(deps),
    })
  } finally {
    try {
      await acquired.release()
    } catch {
      // 回収済み lock の release 失敗（ENOTACQUIRED 等）で終了処理を止めない
    }

    await removeDiscordLockOwner(acquired.canonicalDataDir)
  }
}