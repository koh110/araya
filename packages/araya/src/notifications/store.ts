import * as fs from 'node:fs/promises'
import path from 'node:path'
import { countRedactionMarkers } from '../infrastructure/redaction.ts'
import { MAX_NOTIFICATION_BODY_BYTES, createNotificationPersistenceError } from './delivery.ts'

import type {
  NotificationEvent,
  NotificationKind,
  NotificationSinkDeliveryState,
} from './delivery.ts'

export type StoredNotification = NotificationEvent & {
  sequence: number
  storedAtMs: number
  deliveries: Record<string, NotificationSinkDeliveryState>
  retainForRetry?: boolean
  historyVisible?: boolean
}
type NotificationHistoryEvent = NotificationEvent & { sequence: number }
export type NotificationHistory = {
  events: readonly NotificationHistoryEvent[]
  nextCursor: number
  oldestCursor: number
  droppedThrough: number
  reset: boolean
}

type NotificationState = {
  version: 2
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
const NOTIFICATION_RETENTION_MS = 90 * 24 * 60 * 60 * 1000
// releaseReport が失敗しても pin が残り続けないよう、保存からこの期間を過ぎた retainForRetry は
// 通常の保持規則へ戻す。履歴の保持期間（90 日）を越えて durable reporter が再試行する場合に備え、
// その 2 倍を上限にする
const RETAINED_REPORT_PIN_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000
const MAX_RETAINED_NOTIFICATIONS = 1_000
const MAX_HISTORY_PAGE_SIZE = 100
const NOTIFICATION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u
const TRANSCRIPT_ITEM_ID_PATTERN = /^\d+:\d+$/u

function isSourceItemIds(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 8 &&
    value.every((itemId) => {
      return typeof itemId === 'string' && TRANSCRIPT_ITEM_ID_PATTERN.test(itemId)
    }) &&
    new Set(value).size === value.length
  )
}

function emptyState(): NotificationState {
  return { version: 2, nextSequence: 1, droppedThrough: 0, events: [] }
}

function isFileSystemError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isPositiveSafeInteger(value: unknown): value is number {
  return isNonNegativeSafeInteger(value) && value > 0
}

function isNotificationKind(value: unknown): value is NotificationKind {
  return (
    typeof value === 'string' &&
    [...NOTIFICATION_KINDS].some((kind) => {
      return kind === value
    })
  )
}

function isDeliveryState(value: unknown): value is NotificationSinkDeliveryState {
  return (
    isRecord(value) &&
    (value.status === 'pending' || value.status === 'delivered' || value.status === 'queued') &&
    isNonNegativeSafeInteger(value.attempts) &&
    isNonNegativeSafeInteger(value.retryAtMs) &&
    (value.completedUnits === undefined || isNonNegativeSafeInteger(value.completedUnits)) &&
    (value.completedUnitIndexes === undefined ||
      (Array.isArray(value.completedUnitIndexes) &&
        value.completedUnitIndexes.every((index) => {
          return typeof index === 'number' && Number.isSafeInteger(index) && index >= 0
        }) &&
        new Set(value.completedUnitIndexes).size === value.completedUnitIndexes.length)) &&
    (value.unitPlanHash === undefined ||
      (typeof value.unitPlanHash === 'string' && /^[0-9a-f]{64}$/u.test(value.unitPlanHash)))
  )
}

function isStoredNotification(value: unknown): value is StoredNotification {
  const deliveries = isRecord(value) ? value.deliveries : null
  return (
    isRecord(value) &&
    isPositiveSafeInteger(value.sequence) &&
    isNonNegativeSafeInteger(value.storedAtMs) &&
    (value.retainForRetry === undefined || typeof value.retainForRetry === 'boolean') &&
    (value.historyVisible === undefined || typeof value.historyVisible === 'boolean') &&
    typeof value.id === 'string' &&
    NOTIFICATION_ID_PATTERN.test(value.id) &&
    typeof value.kind === 'string' &&
    isNotificationKind(value.kind) &&
    isNonNegativeSafeInteger(value.createdAtMs) &&
    (value.title === null || typeof value.title === 'string') &&
    (value.title === null || Buffer.byteLength(value.title, 'utf8') <= 1024) &&
    typeof value.body === 'string' &&
    Buffer.byteLength(value.body, 'utf8') <= MAX_NOTIFICATION_BODY_BYTES &&
    (value.sourceItemIds === undefined || isSourceItemIds(value.sourceItemIds)) &&
    isRecord(deliveries) &&
    Object.entries(deliveries).every(([sinkId, state]) => {
      return /^[a-z][a-z0-9_-]{0,31}$/u.test(sinkId) && isDeliveryState(state)
    })
  )
}

function migrateV1Event(value: unknown, nowMs: () => number): StoredNotification {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    !isNotificationKind(value.kind) ||
    typeof value.body !== 'string' ||
    typeof value.discordDelivered !== 'boolean' ||
    !isNonNegativeSafeInteger(value.discordAttempts) ||
    !isNonNegativeSafeInteger(value.discordRetryAtMs)
  ) {
    throw new Error('notification_store_invalid')
  }
  const sequence = value.sequence
  const createdAtMs = value.createdAtMs
  const title = value.title
  if (
    !isPositiveSafeInteger(sequence) ||
    !isNonNegativeSafeInteger(createdAtMs) ||
    (title !== null && typeof title !== 'string')
  ) {
    throw new Error('notification_store_invalid')
  }
  return {
    id: value.id,
    kind: isNotificationKind(value.kind) ? value.kind : 'progress',
    createdAtMs,
    title,
    body: value.body,
    sequence,
    storedAtMs: createdAtMs || nowMs(),
    deliveries: {
      discord: {
        status: value.discordDelivered ? 'delivered' : 'pending',
        attempts: value.discordAttempts,
        retryAtMs: value.discordRetryAtMs,
        completedUnits: 0,
      },
      paseo: { status: 'queued', attempts: 0, retryAtMs: 0, completedUnits: 0 },
    },
  }
}

function parseState(value: unknown, nowMs: () => number): NotificationState {
  if (
    !isRecord(value) ||
    (value.version !== 1 && value.version !== 2) ||
    !isPositiveSafeInteger(value.nextSequence) ||
    !isNonNegativeSafeInteger(value.droppedThrough) ||
    !Array.isArray(value.events)
  ) {
    throw new Error('notification_store_invalid')
  }

  const events =
    value.version === 1
      ? value.events.map((event) => {
          return migrateV1Event(event, nowMs)
        })
      : value.events
  const storedEvents = events.map((event) => {
    if (!isStoredNotification(event)) throw new Error('notification_store_invalid')
    return event
  })
  let previousSequence = 0
  const ids = new Set<string>()

  for (const event of storedEvents) {
    if (event.sequence <= previousSequence || ids.has(event.id)) {
      throw new Error('notification_store_invalid')
    }
    previousSequence = event.sequence
    ids.add(event.id)
  }

  if (previousSequence >= value.nextSequence) {
    throw new Error('notification_store_invalid')
  }
  if (value.droppedThrough >= value.nextSequence) {
    throw new Error('notification_store_invalid')
  }

  return {
    version: 2,
    nextSequence: value.nextSequence,
    droppedThrough: value.droppedThrough,
    events: storedEvents,
  }
}

export function createNotificationStore(dataDir: string, options: { nowMs?: () => number } = {}) {
  const directory = path.join(dataDir, 'notifications')
  const filePath = path.join(directory, 'history.json')
  const nowMs = options.nowMs ?? Date.now
  let operationQueue: Promise<void> = Promise.resolve()

  async function load() {
    try {
      return parseState(JSON.parse(await fs.readFile(filePath, 'utf8')), nowMs)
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

  // 期限内の pin だけを保持対象にする
  function isPinned(event: StoredNotification) {
    return (
      event.retainForRetry === true && nowMs() - event.storedAtMs <= RETAINED_REPORT_PIN_MAX_AGE_MS
    )
  }

  function prune(state: NotificationState) {
    const progress = state.events.filter((event) => {
      return event.kind === 'progress'
    })
    const pendingProgress = progress.filter((event) => {
      return Object.values(event.deliveries).some((delivery) => {
        return delivery.status === 'pending'
      })
    })
    const retainedDeliveredProgress = progress
      .filter((event) => {
        return (
          !pendingProgress.includes(event) && nowMs() - event.storedAtMs <= PROGRESS_RETENTION_MS
        )
      })
      .slice(-MAX_RETAINED_PROGRESS)
    const retainProgress = new Set(
      [...pendingProgress, ...retainedDeliveredProgress].map((event) => {
        return event.sequence
      }),
    )
    let retained = state.events.filter((event) => {
      return event.kind !== 'progress' || retainProgress.has(event.sequence)
    })
    retained = retained.filter((event) => {
      const hasPendingDelivery = Object.values(event.deliveries).some((delivery) => {
        return delivery.status === 'pending'
      })
      return (
        isPinned(event) ||
        nowMs() - event.storedAtMs <= NOTIFICATION_RETENTION_MS ||
        hasPendingDelivery
      )
    })
    const pending = retained.filter((event) => {
      return Object.values(event.deliveries).some((delivery) => {
        return delivery.status === 'pending'
      })
    })
    const pinned = retained.filter((event) => {
      return (
        isPinned(event) &&
        !Object.values(event.deliveries).some((delivery) => {
          return delivery.status === 'pending'
        })
      )
    })
    const completed = retained
      .filter((event) => {
        return (
          !isPinned(event) &&
          !Object.values(event.deliveries).some((delivery) => {
            return delivery.status === 'pending'
          })
        )
      })
      .slice(-MAX_RETAINED_NOTIFICATIONS)
    retained = [...pending, ...pinned, ...completed].sort((left, right) => {
      return left.sequence - right.sequence
    })
    if (retained.length !== state.events.length) {
      const retainedSequences = new Set(
        retained.map((event) => {
          return event.sequence
        }),
      )
      state.droppedThrough = Math.max(
        state.droppedThrough,
        ...state.events
          .filter((event) => {
            return !retainedSequences.has(event.sequence)
          })
          .map((event) => {
            return event.sequence
          }),
      )
      state.events = retained
      return true
    }
    return false
  }

  function historyEvents(state: NotificationState) {
    const now = nowMs()
    const retainedProgress = new Set(
      state.events
        .filter((event) => {
          return event.kind === 'progress' && now - event.storedAtMs <= PROGRESS_RETENTION_MS
        })
        .slice(-MAX_RETAINED_PROGRESS)
        .map((event) => {
          return event.sequence
        }),
    )
    const candidates = state.events
      .filter((event) => {
        return (
          event.historyVisible !== false &&
          now - event.storedAtMs <= NOTIFICATION_RETENTION_MS &&
          (event.kind !== 'progress' || retainedProgress.has(event.sequence))
        )
      })
      .slice(-MAX_RETAINED_NOTIFICATIONS)
    const retainedSequences = new Set(
      candidates.map((event) => {
        return event.sequence
      }),
    )
    let visibilityChanged = false
    for (const event of state.events) {
      if (event.historyVisible !== false && !retainedSequences.has(event.sequence)) {
        event.historyVisible = false
        visibilityChanged = true
      }
    }
    return { events: candidates, visibilityChanged }
  }

  return {
    async append(
      event: NotificationEvent,
      sinkIds: readonly string[] = [],
      options: { retainForRetry?: boolean } = {},
    ): Promise<StoredNotification> {
      if (
        !NOTIFICATION_ID_PATTERN.test(event.id) ||
        !NOTIFICATION_KINDS.has(event.kind) ||
        !Number.isSafeInteger(event.createdAtMs) ||
        event.createdAtMs < 0 ||
        (event.title !== null && Buffer.byteLength(event.title, 'utf8') > 1024) ||
        (event.sourceItemIds !== undefined && !isSourceItemIds(event.sourceItemIds)) ||
        Buffer.byteLength(event.body, 'utf8') > MAX_NOTIFICATION_BODY_BYTES
      ) {
        throw new Error('notification_invalid')
      }
      if (
        sinkIds.some((sinkId) => {
          return !/^[a-z][a-z0-9_-]{0,31}$/u.test(sinkId)
        }) ||
        new Set(sinkIds).size !== sinkIds.length
      ) {
        throw new Error('notification_sink_id_invalid')
      }

      return await serialize(async () => {
        let state: NotificationState
        try {
          state = await load()
        } catch (error) {
          if (isFileSystemError(error)) throw createNotificationPersistenceError()
          throw error
        }
        const existing = state.events.find((candidate) => {
          return candidate.id === event.id
        })

        if (existing !== undefined) {
          if (
            existing.kind !== event.kind ||
            existing.title !== event.title ||
            existing.body !== event.body ||
            (existing.sourceItemIds !== undefined &&
              event.sourceItemIds !== undefined &&
              JSON.stringify(existing.sourceItemIds) !== JSON.stringify(event.sourceItemIds))
          ) {
            throw new Error('notification_id_conflict')
          }
          let changed = false
          if (existing.sourceItemIds === undefined && event.sourceItemIds !== undefined) {
            existing.sourceItemIds = [...event.sourceItemIds]
            changed = true
          }
          if (options.retainForRetry === true && existing.retainForRetry !== true) {
            existing.retainForRetry = true
            changed = true
          }
          // 配送義務（sink）は行を作った受付時に決まる。再試行時の登録 sink で追加しない
          // （後から有効化した sink へ、過去に受け付けた通知を新たに配送しないため）
          if (changed) {
            try {
              await save(state)
            } catch (error) {
              if (isFileSystemError(error)) throw createNotificationPersistenceError()
              throw error
            }
          }
          return existing
        }

        const stored = {
          ...event,
          sequence: state.nextSequence,
          storedAtMs: nowMs(),
          ...(options.retainForRetry === true ? { retainForRetry: true } : {}),
          deliveries: Object.fromEntries(
            sinkIds.map((sinkId) => {
              return [
                sinkId,
                {
                  status: 'pending' as const,
                  attempts: 0,
                  retryAtMs: event.createdAtMs,
                  completedUnits: 0,
                },
              ]
            }),
          ),
        }
        state.nextSequence += 1
        state.events.push(stored)
        prune(state)
        try {
          await save(state)
        } catch (error) {
          if (isFileSystemError(error)) throw createNotificationPersistenceError()
          throw error
        }
        return stored
      })
    },

    async reconcilePinnedReport(event: NotificationEvent): Promise<StoredNotification | undefined> {
      if (
        !NOTIFICATION_ID_PATTERN.test(event.id) ||
        !NOTIFICATION_KINDS.has(event.kind) ||
        !Number.isSafeInteger(event.createdAtMs) ||
        event.createdAtMs < 0 ||
        (event.title !== null && Buffer.byteLength(event.title, 'utf8') > 1024) ||
        (event.sourceItemIds !== undefined && !isSourceItemIds(event.sourceItemIds)) ||
        Buffer.byteLength(event.body, 'utf8') > MAX_NOTIFICATION_BODY_BYTES
      ) {
        throw new Error('notification_invalid')
      }

      return await serialize(async () => {
        let state: NotificationState
        try {
          state = await load()
        } catch {
          return undefined
        }
        const existing = state.events.find((candidate) => {
          return candidate.id === event.id
        })
        if (existing?.retainForRetry !== true) return undefined
        if (existing.kind !== event.kind) throw new Error('notification_id_conflict')

        const sourceItemIds = event.sourceItemIds ?? existing.sourceItemIds
        // 保存済み redaction をより弱い内容（秘密設定削除後の再 redaction 等）で上書きしない。
        // 各 field で redaction マーカーが多い側を残す。通常の retry では両者同一で挙動は不変
        const title =
          countRedactionMarkers(existing.title) > countRedactionMarkers(event.title)
            ? existing.title
            : event.title
        const body =
          countRedactionMarkers(existing.body) > countRedactionMarkers(event.body)
            ? existing.body
            : event.body
        const changed =
          existing.title !== title ||
          existing.body !== body ||
          JSON.stringify(existing.sourceItemIds) !== JSON.stringify(sourceItemIds)
        if (!changed) return existing

        existing.title = title
        existing.body = body
        if (sourceItemIds === undefined) {
          delete existing.sourceItemIds
        } else {
          existing.sourceItemIds = [...sourceItemIds]
        }
        try {
          await save(state)
        } catch (error) {
          if (isFileSystemError(error)) throw createNotificationPersistenceError()
          throw error
        }
        return existing
      })
    },

    async reconcileStoredEvent(event: NotificationEvent): Promise<StoredNotification | undefined> {
      if (
        !NOTIFICATION_ID_PATTERN.test(event.id) ||
        !NOTIFICATION_KINDS.has(event.kind) ||
        !Number.isSafeInteger(event.createdAtMs) ||
        event.createdAtMs < 0 ||
        (event.title !== null && Buffer.byteLength(event.title, 'utf8') > 1024) ||
        (event.sourceItemIds !== undefined && !isSourceItemIds(event.sourceItemIds)) ||
        Buffer.byteLength(event.body, 'utf8') > MAX_NOTIFICATION_BODY_BYTES
      ) {
        throw new Error('notification_invalid')
      }

      return await serialize(async () => {
        let state: NotificationState
        try {
          state = await load()
        } catch {
          return undefined
        }
        const existing = state.events.find((candidate) => {
          return candidate.id === event.id
        })
        if (existing === undefined) return undefined
        if (existing.kind !== event.kind) throw new Error('notification_id_conflict')

        const sourceItemIds = event.sourceItemIds ?? existing.sourceItemIds
        // 保存済み redaction をより弱い内容で上書きしない（reconcilePinnedReport と同じ照合）
        const title =
          countRedactionMarkers(existing.title) > countRedactionMarkers(event.title)
            ? existing.title
            : event.title
        const body =
          countRedactionMarkers(existing.body) > countRedactionMarkers(event.body)
            ? existing.body
            : event.body
        const changed =
          existing.title !== title ||
          existing.body !== body ||
          JSON.stringify(existing.sourceItemIds) !== JSON.stringify(sourceItemIds)
        if (!changed) return existing

        existing.title = title
        existing.body = body
        if (sourceItemIds === undefined) {
          delete existing.sourceItemIds
        } else {
          existing.sourceItemIds = [...sourceItemIds]
        }
        try {
          await save(state)
        } catch (error) {
          if (isFileSystemError(error)) throw createNotificationPersistenceError()
          throw error
        }
        return existing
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
        const { events: retainedEvents, visibilityChanged } = historyEvents(state)
        if (visibilityChanged) {
          await save(state)
        }
        const retainedSequences = new Set(
          retainedEvents.map((event) => {
            return event.sequence
          }),
        )
        const droppedThrough = Math.max(
          state.droppedThrough,
          ...state.events
            .filter((event) => {
              return !retainedSequences.has(event.sequence)
            })
            .map((event) => {
              return event.sequence
            }),
        )
        const oldestSequence = retainedEvents[0]?.sequence ?? state.nextSequence
        const effectiveCursor = cursor ?? 0
        const reset = effectiveCursor < droppedThrough
        const startCursor = reset ? Math.max(effectiveCursor, oldestSequence - 1) : effectiveCursor
        const storedEvents = retainedEvents
          .filter((event) => {
            return event.sequence > startCursor
          })
          .slice(0, limit)
        const events: NotificationHistoryEvent[] = storedEvents.map(
          ({ sequence, id, kind, createdAtMs, title, body, sourceItemIds }) => {
            return {
              sequence,
              id,
              kind,
              createdAtMs,
              title,
              body,
              ...(sourceItemIds === undefined ? {} : { sourceItemIds }),
            }
          },
        )
        const lastSequence = events.at(-1)?.sequence ?? startCursor
        const nextCursor =
          events.length < limit ? Math.max(lastSequence, state.nextSequence - 1) : lastSequence
        return {
          events,
          nextCursor,
          oldestCursor: oldestSequence,
          droppedThrough,
          reset,
        }
      })
    },

    async deliveryState(eventId: string, sinkId: string) {
      return await serialize(async () => {
        const state = await load()
        return state.events.find((event) => {
          return event.id === eventId
        })?.deliveries[sinkId]
      })
    },

    async markDelivered(eventId: string, sinkId: string, status: 'delivered' | 'queued') {
      await serialize(async () => {
        const state = await load()
        const delivery = state.events.find((event) => {
          return event.id === eventId
        })?.deliveries[sinkId]
        if (
          delivery === undefined ||
          delivery.status === 'delivered' ||
          delivery.status === 'queued'
        ) {
          return
        }
        delivery.status = status
        delivery.retryAtMs = 0
        await save(state)
      })
    },

    async markUnitDelivered(eventId: string, sinkId: string, unitIndex: number) {
      if (!Number.isSafeInteger(unitIndex) || unitIndex < 0) {
        throw new Error('notification_unit_index_invalid')
      }
      return await serialize(async () => {
        const state = await load()
        const delivery = state.events.find((event) => {
          return event.id === eventId
        })?.deliveries[sinkId]
        if (delivery === undefined || delivery.status !== 'pending') {
          return delivery?.completedUnits ?? 0
        }
        const completedUnits = delivery.completedUnits ?? 0
        if (unitIndex < completedUnits) return completedUnits
        const completedUnitIndexes = new Set(delivery.completedUnitIndexes ?? [])
        completedUnitIndexes.add(unitIndex)
        let nextCompletedUnits = completedUnits
        while (completedUnitIndexes.delete(nextCompletedUnits)) nextCompletedUnits += 1
        delivery.completedUnits = nextCompletedUnits
        delivery.completedUnitIndexes = [...completedUnitIndexes].sort((left, right) => {
          return left - right
        })
        await save(state)
        return delivery.completedUnits
      })
    },

    async prepareUnitPlan(eventId: string, sinkId: string, planHash: string) {
      if (!/^[0-9a-f]{64}$/u.test(planHash)) {
        throw new Error('notification_unit_plan_invalid')
      }
      return await serialize(async () => {
        const state = await load()
        const delivery = state.events.find((event) => {
          return event.id === eventId
        })?.deliveries[sinkId]
        if (delivery === undefined || delivery.status !== 'pending') {
          return delivery?.completedUnits ?? 0
        }
        if (delivery.unitPlanHash === planHash) {
          return delivery.completedUnits ?? 0
        }
        delivery.unitPlanHash = planHash
        delivery.completedUnits = 0
        delivery.completedUnitIndexes = []
        await save(state)
        return 0
      })
    },

    async releaseForRetry(eventId: string) {
      await serialize(async () => {
        const state = await load()
        const event = state.events.find((candidate) => {
          return candidate.id === eventId
        })
        if (event?.retainForRetry !== true) return
        event.retainForRetry = false
        prune(state)
        await save(state)
      })
    },

    async markFailed(eventId: string, sinkId: string) {
      await serialize(async () => {
        const state = await load()
        const delivery = state.events.find((event) => {
          return event.id === eventId
        })?.deliveries[sinkId]
        if (delivery === undefined || delivery.status !== 'pending') return
        delivery.attempts += 1
        const retryDelayMs = Math.min(
          60 * 60 * 1000,
          15_000 * 2 ** Math.min(delivery.attempts - 1, 8),
        )
        delivery.retryAtMs = nowMs() + retryDelayMs
        await save(state)
      })
    },

    async pendingDeliveries(sinkId: string, limit = 100, excludedEventIds?: ReadonlySet<string>) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_HISTORY_PAGE_SIZE) {
        throw new Error('notification_pending_invalid')
      }
      return await serialize(async () => {
        const state = await load()
        if (prune(state)) await save(state)
        const now = nowMs()
        return state.events
          .filter((event) => {
            const delivery = event.deliveries[sinkId]
            return (
              !excludedEventIds?.has(event.id) &&
              delivery?.status === 'pending' &&
              delivery.retryAtMs <= now
            )
          })
          .slice(0, limit)
          .map(({ sequence, id, kind, createdAtMs, title, body, sourceItemIds }) =>
          // sourceItemIds は transcript dedup key であり retry 後に同一イベントとして復元するために必須。
          // 未定義のときだけ key を省き、内部状態（storedAtMs/deliveries/retainForRetry）は流さない
          {
            return {
              sequence,
              id,
              kind,
              createdAtMs,
              title,
              body,
              ...(sourceItemIds === undefined ? {} : { sourceItemIds: [...sourceItemIds] }),
            }
          })
      })
    },
  }
}
