import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import path from 'node:path'

import { countRedactionMarkers } from '../infrastructure/redaction.ts'
import { MAX_NOTIFICATION_BODY_BYTES, type NotificationKind } from './delivery.ts'

// retainForRetry な report・abort 通知が一度でも公開した redaction の下限（floor）を保持する。
// durable reporter は未 redaction の本文を checkpoint に持ち、再試行のたびに現在の秘密設定で
// 伏せ直す。秘密設定が削除・ローテーションされた後の再試行が、以前は伏せていた値を平文で
// 公開しないよう、公開前に必ずここへ記録する。history とは別の file に置き、history の読込障害や
// timeout の間も下限を確認できるようにする（確認できない場合は配送せず再試行に回す）
export type ReportFloor = {
  kind: NotificationKind
  createdAtMs: number
  title: string | null
  body: string
}

type FloorEntry = ReportFloor & { updatedAtMs: number }

type FloorState = {
  version: 1
  floors: Record<string, FloorEntry>
}

const NOTIFICATION_KINDS: ReadonlySet<string> = new Set<NotificationKind>([
  'task-report',
  'task-abort',
  'progress',
  'loop',
])
const NOTIFICATION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u
// releaseReport が失敗しても残り続けないよう、最後の更新からこの期間で回収する。
// history の pin の上限（RETAINED_REPORT_PIN_MAX_AGE_MS）と同じ 180 日にそろえる
const REPORT_FLOOR_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000
const MAX_FLOOR_RECORDS = 2_000
const MAX_FLOOR_FILE_BYTES = 16 * 1024 * 1024

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isFloorEntry(value: unknown): value is FloorEntry {
  return (
    isRecord(value) &&
    typeof value.kind === 'string' &&
    NOTIFICATION_KINDS.has(value.kind) &&
    isNonNegativeSafeInteger(value.createdAtMs) &&
    isNonNegativeSafeInteger(value.updatedAtMs) &&
    (value.title === null ||
      (typeof value.title === 'string' && Buffer.byteLength(value.title, 'utf8') <= 1024)) &&
    typeof value.body === 'string' &&
    Buffer.byteLength(value.body, 'utf8') <= MAX_NOTIFICATION_BODY_BYTES
  )
}

function validateState(value: unknown): value is FloorState {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.floors)) return false
  const entries = Object.entries(value.floors)
  return (
    entries.length <= MAX_FLOOR_RECORDS &&
    entries.every(([eventId, entry]) => {
      return NOTIFICATION_ID_PATTERN.test(eventId) && isFloorEntry(entry)
    })
  )
}

// redaction マーカーが多い側を残す。同数なら retained を維持し、同じ入力の繰り返しで内容が揺れない
function stronger<T extends string | null>(retained: T, incoming: T) {
  return countRedactionMarkers(incoming) > countRedactionMarkers(retained) ? incoming : retained
}

// 読み込み結果の型を FloorState にそろえる（空の floors の literal 型へ狭まらないようにする）
function toFloorState(state: FloorState) {
  return state
}

export function createReportFloorStore(dataDir: string, options: { nowMs?: () => number } = {}) {
  const directory = path.join(dataDir, 'notifications')
  const filePath = path.join(directory, 'report-floors.json')
  const nowMs = options.nowMs ?? Date.now
  let operationQueue: Promise<void> = Promise.resolve()

  function serialize<T>(operation: () => Promise<T>) {
    const current = operationQueue.then(operation)
    operationQueue = current.then(
      () => {},
      () => {},
    )
    return current
  }

  async function load() {
    let raw: string
    try {
      if ((await fs.stat(filePath)).size > MAX_FLOOR_FILE_BYTES) {
        throw new Error('notification_report_floor_invalid')
      }
      raw = await fs.readFile(filePath, 'utf8')
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        return toFloorState({ version: 1, floors: {} })
      }
      throw error
    }
    let state: unknown
    try {
      state = JSON.parse(raw)
    } catch {
      throw new Error('notification_report_floor_invalid')
    }
    if (!validateState(state)) throw new Error('notification_report_floor_invalid')
    return state
  }

  async function save(state: FloorState) {
    const serialized = `${JSON.stringify(state)}\n`
    if (Buffer.byteLength(serialized, 'utf8') > MAX_FLOOR_FILE_BYTES) {
      throw new Error('notification_report_floor_too_large')
    }
    await fs.mkdir(directory, { recursive: true, mode: 0o700 })
    await fs.chmod(directory, 0o700)
    const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
    try {
      await fs.writeFile(temporaryPath, serialized, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      await fs.rename(temporaryPath, filePath)
      await fs.chmod(filePath, 0o600)
    } finally {
      await fs.rm(temporaryPath, { force: true }).catch(() => {})
    }
  }

  function expire(state: FloorState) {
    const threshold = nowMs() - REPORT_FLOOR_MAX_AGE_MS
    let changed = false
    for (const [eventId, entry] of Object.entries(state.floors)) {
      if (entry.updatedAtMs < threshold) {
        delete state.floors[eventId]
        changed = true
      }
    }
    return changed
  }

  // expired は期限切れの回収で state が変わったか。変わっていれば下限に変化がなくても書き戻す
  async function raiseLoaded(
    state: FloorState,
    expired: boolean,
    eventId: string,
    floor: ReportFloor,
  ) {
    const existing = state.floors[eventId]
    if (existing !== undefined && existing.kind !== floor.kind) {
      throw new Error('notification_id_conflict')
    }
    // load は MAX_FLOOR_RECORDS を超える file を拒否する。上限を超える書込みで file 全体を読めなくし、
    // 既存の下限を含む全 report・abort の配送を止めないよう、新しい ID の記録だけを拒否して再試行へ回す
    if (existing === undefined && Object.keys(state.floors).length >= MAX_FLOOR_RECORDS) {
      throw new Error('notification_report_floor_full')
    }
    const next: FloorEntry = {
      kind: floor.kind,
      createdAtMs: existing?.createdAtMs ?? floor.createdAtMs,
      title: existing === undefined ? floor.title : stronger(existing.title, floor.title),
      body: existing === undefined ? floor.body : stronger(existing.body, floor.body),
      updatedAtMs: existing?.updatedAtMs ?? nowMs(),
    }
    const changed =
      existing === undefined || existing.title !== next.title || existing.body !== next.body
    if (changed) next.updatedAtMs = nowMs()
    if (changed || expired) {
      state.floors[eventId] = next
      await save(state)
    }
    return {
      kind: next.kind,
      createdAtMs: next.createdAtMs,
      title: next.title,
      body: next.body,
    }
  }

  return {
    // 読めない・壊れている場合は reject する（呼び出し側は下限を確認できないので配送しない）
    async get(eventId: string) {
      if (!NOTIFICATION_ID_PATTERN.test(eventId)) throw new Error('notification_invalid')
      return await serialize(async () => {
        const entry = (await load()).floors[eventId]
        if (entry === undefined) return undefined
        return {
          kind: entry.kind,
          createdAtMs: entry.createdAtMs,
          title: entry.title,
          body: entry.body,
        }
      })
    },

    // 公開しようとしている title・body を下限として記録し、記録後の下限（既存と比べて各 field で
    // 伏せ字の多い側）を返す。変化がなければ書き込まない
    async raise(eventId: string, floor: ReportFloor) {
      if (
        !NOTIFICATION_ID_PATTERN.test(eventId) ||
        !NOTIFICATION_KINDS.has(floor.kind) ||
        !Number.isSafeInteger(floor.createdAtMs) ||
        floor.createdAtMs < 0 ||
        (floor.title !== null && Buffer.byteLength(floor.title, 'utf8') > 1024) ||
        Buffer.byteLength(floor.body, 'utf8') > MAX_NOTIFICATION_BODY_BYTES
      ) {
        throw new Error('notification_invalid')
      }
      return await serialize(async () => {
        const state = await load()
        return await raiseLoaded(state, expire(state), eventId, floor)
      })
    },

    async release(eventId: string) {
      if (!NOTIFICATION_ID_PATTERN.test(eventId)) throw new Error('notification_invalid')
      await serialize(async () => {
        const state = await load()
        // expire は state を書き換えるので、対象の有無より先に必ず実行する
        if (!expire(state) && state.floors[eventId] === undefined) return
        delete state.floors[eventId]
        await save(state)
      })
    },
  }
}
