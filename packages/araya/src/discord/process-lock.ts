// transport process の process lock（issue #37 対応）。
// proper-lockfile の lock は directory だけで所有者情報を残さないため、SIGKILL 後の残留 lock は
// stale（30 s）が切れるまで起動側は ELOCKED を返すだけだった。実測で異常終了後に 20〜40 s 起動できない
// 状態が再現していた（unit の SIGKILL と組み合わさると #36 で message を受信できていない期間も伸ばす）。
// ここでは dataDir に owner record（PID と /proc starttime）を書き、「holder が実在しない」かつ
// 「lock が refresh で更新されていない」場合だけ先に回収する。生存 holder の排他は従来どおり保つ。
// file 名は transport 名から決める（discord → .discord-bot.lock）。transport を増やしても
// 命名規則（.<transport>-bot.lock）はそのままで、log type 名（discord_* 等）も transport 名から組み立てる。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DISCORD_LOCK_OWNER_FILE_NAME = '.discord-bot.lock-owner.json'

export type ProcessLockOwner = {
  pid: number
  starttime: string | null
  startedAt: string
  hostname: string
}

export type ProcessLockOwnerStatus = 'alive' | 'dead' | 'pid_reused'

export type ProcessLockReclaimReason =
  | 'no_lock'
  | 'no_owner_record'
  | 'owner_alive'
  | 'lock_fresh'
  | 'reclaim_failed'
  | 'reclaimed'
  | 'reclaim_race'

export type ProcessLockReclaim = {
  reason: ProcessLockReclaimReason
  reclaimed: boolean
  ownerPid: number | null
  ownerStatus: ProcessLockOwnerStatus | null
  lockAgeMs: number
}

// 互換のために残す alias（transport 非依存の型へ改名。discord の file 名は従来と同一）
export type DiscordLockOwner = ProcessLockOwner
export type DiscordLockOwnerStatus = ProcessLockOwnerStatus
export type DiscordLockReclaim = ProcessLockReclaim

export function processLockFilePath(dataDir: string, name: string): string {
  return path.join(dataDir, `.${name}-bot.lock`)
}

export function processLockOwnerFilePath(dataDir: string, name: string): string {
  return path.join(dataDir, `.${name}-bot.lock-owner.json`)
}

export function discordLockPath(dataDir: string): string {
  return processLockFilePath(dataDir, 'discord')
}

export function discordLockOwnerPath(dataDir: string): string {
  return processLockOwnerFilePath(dataDir, 'discord')
}

// /proc/<pid>/stat の starttime（通し番号 22 番目）。PID 再利用で「死んだ PID と同じ番号の別 process」を
// 生存と誤判定しないための材料にする。読めない環境では null（不明として保守的に生存扱い）
function procStarttime(pid: number): string | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const fields = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)

    return fields[19] ?? null
  } catch {
    return null
  }
}

export function currentProcessLockOwner(): ProcessLockOwner {
  return {
    pid: process.pid,
    starttime: procStarttime(process.pid),
    startedAt: new Date().toISOString(),
    hostname: os.hostname(),
  }
}

export function currentDiscordLockOwner(): ProcessLockOwner {
  return currentProcessLockOwner()
}

export async function writeProcessLockOwner(
  dataDir: string,
  name: string,
  owner: ProcessLockOwner,
): Promise<void> {
  try {
    await fs.promises.writeFile(processLockOwnerFilePath(dataDir, name), `${JSON.stringify(owner)}\n`, { mode: 0o600 })
  } catch {
    // owner record を書けないだけで起動は止めない。その場合は proper-lockfile の stale 側で回復する
  }
}

export async function writeDiscordLockOwner(dataDir: string, owner: ProcessLockOwner): Promise<void> {
  await writeProcessLockOwner(dataDir, 'discord', owner)
}

export async function removeProcessLockOwner(dataDir: string, name: string): Promise<void> {
  try {
    await fs.promises.rm(processLockOwnerFilePath(dataDir, name), { force: true })
  } catch {
    // 後始末の失敗は終了処理の邪魔をしない
  }
}

export async function removeDiscordLockOwner(dataDir: string): Promise<void> {
  await removeProcessLockOwner(dataDir, 'discord')
}

async function readProcessLockOwner(dataDir: string, name: string): Promise<ProcessLockOwner | null> {
  let parsed: unknown

  try {
    parsed = JSON.parse(await fs.promises.readFile(processLockOwnerFilePath(dataDir, name), 'utf8')) as unknown
  } catch {
    return null
  }

  if (typeof parsed !== 'object' || parsed === null) {
    return null
  }

  const record = parsed as Partial<DiscordLockOwner>

  if (typeof record.pid !== 'number' || !Number.isInteger(record.pid) || record.pid <= 0) {
    return null
  }

  return {
    pid: record.pid,
    starttime: typeof record.starttime === 'string' ? record.starttime : null,
    startedAt: typeof record.startedAt === 'string' ? record.startedAt : '',
    hostname: typeof record.hostname === 'string' ? record.hostname : '',
  }
}

export function processLockOwnerStatus(owner: ProcessLockOwner): ProcessLockOwnerStatus {
  try {
    process.kill(owner.pid, 0)
  } catch (error) {
    const code =
      error instanceof Error && 'code' in error ? (error as NodeJS.ErrnoException).code : undefined

    // EPERM は「実在するが自分以外の user の process」。存在自体は確か
    return code === 'EPERM' ? 'alive' : 'dead'
  }

  const starttime = procStarttime(owner.pid)

  if (owner.starttime !== null && starttime !== null && starttime !== owner.starttime) {
    return 'pid_reused'
  }

  return 'alive'
}

export function discordLockOwnerStatus(owner: ProcessLockOwner): ProcessLockOwnerStatus {
  return processLockOwnerStatus(owner)
}

// 残留 lock を回収できるか確かめて、できるなら削除する。
// minLockAgeMs は「refresh 周期の半分」。生きている holder は update 周期で mtime を更新するので、
// mtime が新しいうちに削除すると生存 holder の lock を奪う可能性がある（PID 判定と 2 重のガード）。
export async function reclaimDeadProcessLock(
  dataDir: string,
  name: string,
  deps: { nowMs: () => number; minLockAgeMs: number },
): Promise<ProcessLockReclaim> {
  const lockPath = processLockFilePath(dataDir, name)
  let lockAgeMs = 0

  try {
    const stat = await fs.promises.stat(lockPath)
    lockAgeMs = Math.max(0, deps.nowMs() - stat.mtimeMs)
  } catch {
    return { reason: 'no_lock', reclaimed: false, ownerPid: null, ownerStatus: null, lockAgeMs: 0 }
  }

  const owner = await readProcessLockOwner(dataDir, name)

  if (owner === null) {
    // owner record を書かない古い build の残留。従来どおり proper-lockfile の stale 判定に任せる
    return { reason: 'no_owner_record', reclaimed: false, ownerPid: null, ownerStatus: null, lockAgeMs }
  }

  const status = processLockOwnerStatus(owner)

  if (status === 'alive') {
    return { reason: 'owner_alive', reclaimed: false, ownerPid: owner.pid, ownerStatus: status, lockAgeMs }
  }

  if (lockAgeMs < deps.minLockAgeMs) {
    // holder が死んでしばらく経っていない。systemd の RestartSec=1s の次の試行なら回収できるので
    // 今回は拒否する
    return { reason: 'lock_fresh', reclaimed: false, ownerPid: owner.pid, ownerStatus: status, lockAgeMs }
  }

  try {
    await fs.promises.rm(lockPath, { recursive: true, force: true })
  } catch {
    return { reason: 'reclaim_failed', reclaimed: false, ownerPid: owner.pid, ownerStatus: status, lockAgeMs }
  }

  await removeProcessLockOwner(dataDir, name)

  return { reason: 'reclaimed', reclaimed: true, ownerPid: owner.pid, ownerStatus: status, lockAgeMs }
}

export async function reclaimDeadDiscordProcessLock(
  dataDir: string,
  deps: { nowMs: () => number; minLockAgeMs: number },
): Promise<ProcessLockReclaim> {
  return await reclaimDeadProcessLock(dataDir, 'discord', deps)
}
