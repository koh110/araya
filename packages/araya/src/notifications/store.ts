import * as fs from 'node:fs/promises'
import path from 'node:path'

import type { NotificationEvent, NotificationKind } from './delivery.ts'

export type StoredNotification = NotificationEvent & {
  sequence: number
  discordDelivered: boolean
  discordAttempts: number
  discordRetryAtMs: number
}
export type NotificationHistoryEvent = NotificationEvent & { sequence: number }
export type NotificationHistory = {
  events: readonly NotificationHistoryEvent[]
  nextCursor: number
  oldestCursor: number
  droppedThrough: number
  reset: boolean
}

type NotificationState = {
  version: 1
  nextSequence: number
  droppedThrough: number
  events: StoredNotification[]
}

const NOTIFICATION_KINDS = new Set<NotificationKind>([
  'task-report',
  'task-abort',
  'progress',
  'loop',
])
const PROGRESS_RETENTION_MS = 24 * 60 * 60 * 1000
const MAX_RETAINED_PROGRESS = 500
const MAX_HISTORY_PAGE_SIZE = 100
const MAX_NOTIFICATION_BODY_BYTES = 64 * 1024
const NOTIFICATION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u

function emptyState(): NotificationState {
  return { version: 1, nextSequence: 1, droppedThrough: 0, events: [] }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStoredNotification(value: unknown): value is StoredNotification {
  return (
    isRecord(value) &&
    Number.isSafeInteger(value.sequence) &&
    (value.sequence as number) > 0 &&
    typeof value.id === 'string' &&
    NOTIFICATION_ID_PATTERN.test(value.id) &&
    typeof value.kind === 'string' &&
    NOTIFICATION_KINDS.has(value.kind as NotificationKind) &&
    Number.isSafeInteger(value.createdAtMs) &&
    (value.createdAtMs as number) >= 0 &&
    (value.title === null || typeof value.title === 'string') &&
    (value.title === null || Buffer.byteLength(value.title, 'utf8') <= 1024) &&
    typeof value.body === 'string' &&
    Buffer.byteLength(value.body, 'utf8') <= MAX_NOTIFICATION_BODY_BYTES &&
    typeof value.discordDelivered === 'boolean' &&
    Number.isSafeInteger(value.discordAttempts) &&
    (value.discordAttempts as number) >= 0 &&
    Number.isSafeInteger(value.discordRetryAtMs) &&
    (value.discordRetryAtMs as number) >= 0
  )
}

function parseState(value: unknown): NotificationState {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    !Number.isSafeInteger(value.nextSequence) ||
    (value.nextSequence as number) < 1 ||
    !Number.isSafeInteger(value.droppedThrough) ||
    (value.droppedThrough as number) < 0 ||
    !Array.isArray(value.events) ||
    !value.events.every(isStoredNotification)
  ) {
    throw new Error('notification_store_invalid')
  }

  const events = value.events as StoredNotification[]
  let previousSequence = 0
  const ids = new Set<string>()

  for (const event of events) {
    if (event.sequence <= previousSequence || ids.has(event.id)) {
      throw new Error('notification_store_invalid')
    }
    previousSequence = event.sequence
    ids.add(event.id)
  }

  if (previousSequence >= (value.nextSequence as number)) {
    throw new Error('notification_store_invalid')
  }
  if ((value.droppedThrough as number) >= (value.nextSequence as number)) {
    throw new Error('notification_store_invalid')
  }

  return {
    version: 1,
    nextSequence: value.nextSequence as number,
    droppedThrough: value.droppedThrough as number,
    events,
  }
}

export function createNotificationStore(dataDir: string, options: { nowMs?: () => number } = {}) {
  const directory = path.join(dataDir, 'notifications')
  const filePath = path.join(directory, 'history.json')
  const nowMs = options.nowMs ?? Date.now
  let operationQueue: Promise<void> = Promise.resolve()

  async function load() {
    try {
      return parseState(JSON.parse(await fs.readFile(filePath, 'utf8')))
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        return emptyState()
      }
      throw error
    }
  }

  async function save(state: NotificationState) {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 })
    await fs.chmod(directory, 0o700)
    const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`

    try {
      await fs.writeFile(temporaryPath, `${JSON.stringify(state)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      })
      await fs.rename(temporaryPath, filePath)
      await fs.chmod(filePath, 0o600)
    } finally {
      await fs.rm(temporaryPath, { force: true }).catch(() => {})
    }
  }

  function serialize<T>(operation: () => Promise<T>): Promise<T> {
    const current = operationQueue.then(operation)
    operationQueue = current.then(
      () => {},
      () => {},
    )
    return current
  }

  function prune(state: NotificationState) {
    const progress = state.events.filter((event) => event.kind === 'progress')
    const pendingProgress = progress.filter((event) => !event.discordDelivered)
    const retainedDeliveredProgress = progress
      .filter(
        (event) => event.discordDelivered && nowMs() - event.createdAtMs <= PROGRESS_RETENTION_MS,
      )
      .slice(-MAX_RETAINED_PROGRESS)
    const retainProgress = new Set(
      [...pendingProgress, ...retainedDeliveredProgress].map((event) => event.sequence),
    )
    const retained = state.events.filter((event) => {
      return event.kind !== 'progress' || retainProgress.has(event.sequence)
    })
    if (retained.length !== state.events.length) {
      const retainedSequences = new Set(retained.map((event) => event.sequence))
      state.droppedThrough = Math.max(
        state.droppedThrough,
        ...state.events
          .filter((event) => !retainedSequences.has(event.sequence))
          .map((event) => event.sequence),
      )
      state.events = retained
      return true
    }
    return false
  }

  return {
    async append(event: NotificationEvent): Promise<StoredNotification> {
      if (
        !NOTIFICATION_ID_PATTERN.test(event.id) ||
        !NOTIFICATION_KINDS.has(event.kind) ||
        !Number.isSafeInteger(event.createdAtMs) ||
        event.createdAtMs < 0 ||
        (event.title !== null && Buffer.byteLength(event.title, 'utf8') > 1024) ||
        Buffer.byteLength(event.body, 'utf8') > MAX_NOTIFICATION_BODY_BYTES
      ) {
        throw new Error('notification_invalid')
      }

      return await serialize(async () => {
        const state = await load()
        const existing = state.events.find((candidate) => candidate.id === event.id)

        if (existing !== undefined) {
          if (
            existing.kind !== event.kind ||
            existing.title !== event.title ||
            existing.body !== event.body
          ) {
            throw new Error('notification_id_conflict')
          }
          return existing
        }

        const stored = {
          ...event,
          sequence: state.nextSequence,
          discordDelivered: false,
          discordAttempts: 0,
          discordRetryAtMs: event.createdAtMs,
        }
        state.nextSequence += 1
        state.events.push(stored)
        prune(state)
        await save(state)
        return stored
      })
    },

    async history(cursor: number | null, limit: number): Promise<NotificationHistory> {
      if (
        (cursor !== null && (!Number.isSafeInteger(cursor) || cursor < 0)) ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > MAX_HISTORY_PAGE_SIZE
      ) {
        throw new Error('notification_history_invalid')
      }

      return await serialize(async () => {
        const state = await load()
        if (prune(state)) {
          await save(state)
        }
        const oldestSequence = state.events[0]?.sequence ?? state.nextSequence
        const effectiveCursor = cursor ?? 0
        const reset = effectiveCursor < state.droppedThrough
        const startCursor = reset ? oldestSequence - 1 : effectiveCursor
        const storedEvents = state.events
          .filter((event) => event.sequence > startCursor)
          .slice(0, limit)
        const events: NotificationHistoryEvent[] = storedEvents.map(
          ({ sequence, id, kind, createdAtMs, title, body }) => {
            return { sequence, id, kind, createdAtMs, title, body }
          },
        )
        const lastSequence = events.at(-1)?.sequence ?? startCursor
        const nextCursor =
          events.length < limit ? Math.max(lastSequence, state.nextSequence - 1) : lastSequence
        return {
          events,
          nextCursor,
          oldestCursor: oldestSequence,
          droppedThrough: state.droppedThrough,
          reset,
        }
      })
    },

    async markDiscordDelivered(id: string) {
      await serialize(async () => {
        const state = await load()
        const event = state.events.find((candidate) => candidate.id === id)
        if (event === undefined || event.discordDelivered) return
        event.discordDelivered = true
        event.discordRetryAtMs = 0
        await save(state)
      })
    },

    async discordDelivered(id: string) {
      return await serialize(async () => {
        const state = await load()
        return state.events.find((candidate) => candidate.id === id)?.discordDelivered ?? false
      })
    },

    async markDiscordFailed(id: string) {
      await serialize(async () => {
        const state = await load()
        const event = state.events.find((candidate) => candidate.id === id)
        if (event === undefined || event.discordDelivered) return
        event.discordAttempts += 1
        const retryDelayMs = Math.min(
          60 * 60 * 1000,
          15_000 * 2 ** Math.min(event.discordAttempts - 1, 8),
        )
        event.discordRetryAtMs = nowMs() + retryDelayMs
        await save(state)
      })
    },

    async pendingDiscord(limit = 100): Promise<readonly NotificationEvent[]> {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_HISTORY_PAGE_SIZE) {
        throw new Error('notification_pending_invalid')
      }
      return await serialize(async () => {
        const state = await load()
        const now = nowMs()
        return state.events
          .filter((event) => !event.discordDelivered && event.discordRetryAtMs <= now)
          .slice(0, limit)
          .map(({ id, kind, createdAtMs, title, body }) => {
            return { id, kind, createdAtMs, title, body }
          })
      })
    },
  }
}
