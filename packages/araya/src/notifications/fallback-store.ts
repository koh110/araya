import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import path from 'node:path'

import {
  MAX_NOTIFICATION_BODY_BYTES,
  type NotificationEvent,
  type NotificationKind,
} from './delivery.ts'

export type NotificationFallbackRecord = {
  event: NotificationEvent
  retainForRetry: boolean
  requiredSinks: string[]
  delivered: string[]
  queued: string[]
  unitPlanHashes: Record<string, string>
  completedUnitIndexes: Record<string, number[]>
  // 失敗した再試行の回数と、次に試みてよい時刻。省略時は未失敗（旧 journal と互換）
  attempts?: number
  retryAtMs?: number
}

const NOTIFICATION_KINDS: ReadonlySet<string> = new Set<NotificationKind>([
  'task-report',
  'task-abort',
  'progress',
  'loop',
])
const NOTIFICATION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u
const TRANSCRIPT_ITEM_ID_PATTERN = /^\d+:\d+$/u
const SINK_ID_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/u
const UNIT_PLAN_HASH_PATTERN = /^[0-9a-f]{64}$/u
const MAX_JOURNAL_BYTES = 16 * 1024 * 1024
const MAX_FALLBACK_EVENT_BYTES = 8 * 1024 * 1024
const MAX_FALLBACK_RECORDS = 10_000

type JournalState = {
  version: 1
  records: NotificationFallbackRecord[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isFallbackRecord(value: unknown): value is NotificationFallbackRecord {
  if (!isRecord(value) || !isRecord(value.event)) return false
  const event = value.event
  const requiredSinks = value.requiredSinks
  const delivered = value.delivered
  const queued = value.queued
  const unitPlanHashes = value.unitPlanHashes
  const completedUnitIndexes = value.completedUnitIndexes
  if (
    typeof event.id !== 'string' ||
    !NOTIFICATION_ID_PATTERN.test(event.id) ||
    typeof event.kind !== 'string' ||
    !NOTIFICATION_KINDS.has(event.kind) ||
    !isNonNegativeSafeInteger(event.createdAtMs) ||
    (event.title !== null && typeof event.title !== 'string') ||
    (typeof event.title === 'string' && Buffer.byteLength(event.title, 'utf8') > 1024) ||
    (event.sourceItemIds !== undefined &&
      (!Array.isArray(event.sourceItemIds) ||
        event.sourceItemIds.length < 1 ||
        event.sourceItemIds.length > 8 ||
        !event.sourceItemIds.every((itemId) => {
          return typeof itemId === 'string' && TRANSCRIPT_ITEM_ID_PATTERN.test(itemId)
        }) ||
        new Set(event.sourceItemIds).size !== event.sourceItemIds.length)) ||
    typeof event.body !== 'string' ||
    Buffer.byteLength(event.body, 'utf8') > MAX_NOTIFICATION_BODY_BYTES ||
    typeof value.retainForRetry !== 'boolean' ||
    (value.attempts !== undefined && !isNonNegativeSafeInteger(value.attempts)) ||
    (value.retryAtMs !== undefined && !isNonNegativeSafeInteger(value.retryAtMs)) ||
    !Array.isArray(requiredSinks) ||
    !requiredSinks.every((sinkId) => {
      return typeof sinkId === 'string' && SINK_ID_PATTERN.test(sinkId)
    }) ||
    new Set(requiredSinks).size !== requiredSinks.length ||
    !Array.isArray(delivered) ||
    !delivered.every((sinkId) => {
      return typeof sinkId === 'string' && SINK_ID_PATTERN.test(sinkId)
    }) ||
    new Set(delivered).size !== delivered.length ||
    delivered.some((sinkId) => {
      return !requiredSinks.includes(sinkId)
    }) ||
    !Array.isArray(queued) ||
    !queued.every((sinkId) => {
      return typeof sinkId === 'string' && SINK_ID_PATTERN.test(sinkId)
    }) ||
    new Set(queued).size !== queued.length ||
    queued.some((sinkId) => {
      return !requiredSinks.includes(sinkId)
    }) ||
    queued.some((sinkId) => {
      return delivered.includes(sinkId)
    }) ||
    !isRecord(unitPlanHashes) ||
    !Object.entries(unitPlanHashes).every(([sinkId, hash]) => {
      return (
        SINK_ID_PATTERN.test(sinkId) &&
        requiredSinks.includes(sinkId) &&
        typeof hash === 'string' &&
        UNIT_PLAN_HASH_PATTERN.test(hash)
      )
    }) ||
    !isRecord(completedUnitIndexes) ||
    !Object.entries(completedUnitIndexes).every(([sinkId, indexes]) => {
      return (
        SINK_ID_PATTERN.test(sinkId) &&
        typeof unitPlanHashes[sinkId] === 'string' &&
        Array.isArray(indexes) &&
        indexes.every((index) => {
          return typeof index === 'number' && Number.isSafeInteger(index) && index >= 0
        }) &&
        new Set(indexes).size === indexes.length
      )
    })
  ) {
    return false
  }
  return true
}

function isFallbackRecordArray(value: unknown): value is NotificationFallbackRecord[] {
  return Array.isArray(value) && value.every(isFallbackRecord)
}

function validateState(value: unknown): value is JournalState {
  if (!isRecord(value) || value.version !== 1 || !isFallbackRecordArray(value.records)) return false
  const records = value.records
  if (records.length > MAX_FALLBACK_RECORDS) return false
  if (
    new Set(
      records.map((record) => {
        return record.event.id
      }),
    ).size !== records.length
  )
    return false
  const eventBytes = records.reduce((total, record) => {
    return (
      total +
      Buffer.byteLength(record.event.id, 'utf8') +
      Buffer.byteLength(record.event.title ?? '', 'utf8') +
      Buffer.byteLength(record.event.body, 'utf8') +
      (record.event.sourceItemIds ?? []).reduce((bytes, itemId) => {
        return bytes + Buffer.byteLength(itemId, 'utf8')
      }, 0)
    )
  }, 0)
  return eventBytes <= MAX_FALLBACK_EVENT_BYTES
}

export function createNotificationFallbackJournal(dataDir: string) {
  const directory = path.join(dataDir, 'notifications')
  const filePath = path.join(directory, 'fallback.json')
  let operationQueue = Promise.resolve()

  function serialize<T>(operation: () => Promise<T>): Promise<T> {
    const current = operationQueue.then(operation)
    operationQueue = current.then(
      () => {},
      () => {},
    )
    return current
  }

  async function load(): Promise<NotificationFallbackRecord[]> {
    return await serialize(async () => {
      let raw: string
      try {
        const stat = await fs.stat(filePath)
        if (stat.size > MAX_JOURNAL_BYTES) throw new Error('notification_fallback_journal_invalid')
        raw = await fs.readFile(filePath, 'utf8')
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
        throw error
      }
      let state: unknown
      try {
        state = JSON.parse(raw)
      } catch {
        throw new Error('notification_fallback_journal_invalid')
      }
      if (!validateState(state)) throw new Error('notification_fallback_journal_invalid')
      return state.records
    })
  }

  async function replace(records: readonly NotificationFallbackRecord[]): Promise<void> {
    await serialize(async () => {
      const state: JournalState = { version: 1, records: [...records] }
      if (!validateState(state)) throw new Error('notification_fallback_journal_invalid')
      const serialized = `${JSON.stringify(state)}\n`
      if (Buffer.byteLength(serialized, 'utf8') > MAX_JOURNAL_BYTES) {
        throw new Error('notification_fallback_journal_too_large')
      }

      await fs.mkdir(directory, { recursive: true, mode: 0o700 })
      await fs.chmod(directory, 0o700)
      const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
      try {
        await fs.writeFile(temporaryPath, serialized, {
          encoding: 'utf8',
          mode: 0o600,
          flag: 'wx',
        })
        await fs.rename(temporaryPath, filePath)
        await fs.chmod(filePath, 0o600)
      } finally {
        await fs.rm(temporaryPath, { force: true }).catch(() => {})
      }
    })
  }

  return { load, replace }
}
