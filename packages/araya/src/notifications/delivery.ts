export type NotificationKind = 'task-report' | 'task-abort' | 'progress' | 'loop'

export type NotificationEvent = {
  id: string
  kind: NotificationKind
  createdAtMs: number
  title: string | null
  body: string
  sourceItemIds?: readonly string[]
}

export const MAX_NOTIFICATION_BODY_BYTES = 64 * 1024
const NOTIFICATION_TRUNCATION_MARKER = '\n\n[…通知本文をサイズ上限に合わせて省略しました]'

export function truncateNotificationBody(body: string): string {
  if (Buffer.byteLength(body, 'utf8') <= MAX_NOTIFICATION_BODY_BYTES) return body

  const budget = MAX_NOTIFICATION_BODY_BYTES - Buffer.byteLength(NOTIFICATION_TRUNCATION_MARKER, 'utf8')
  const parts: string[] = []
  let bytes = 0
  for (const character of body) {
    const characterBytes = Buffer.byteLength(character, 'utf8')
    if (bytes + characterBytes > budget) break
    parts.push(character)
    bytes += characterBytes
  }
  return `${parts.join('')}${NOTIFICATION_TRUNCATION_MARKER}`
}

export type NotificationSink = {
  id: string
  delivery: 'immediate' | 'durable-queue'
  deliver(event: NotificationEvent, progress: NotificationSinkProgress): Promise<void>
}

export type NotificationDeliveryProgressObserver = {
  onUnitPlan(sinkId: string, planHash: string): number | void | Promise<number | void>
  onUnitDelivered(sinkId: string, planHash: string | undefined, unitIndex: number): void | Promise<void>
  onAttemptStarted?(sinkId: string): void | Promise<void>
  onAttemptSettled?(sinkId: string, outcome: 'delivered' | 'queued' | 'failed'): void | Promise<void>
  onAttemptTimedOut?(sinkId: string): void | Promise<void>
}

export type NotificationSinkProgress = {
  completedUnits: number
  prepareUnitPlan?(planHash: string): Promise<number>
  markUnitDelivered(unitIndex: number): Promise<number>
}

export class NotificationPersistenceError extends Error {
  constructor() {
    super('notification_persistence_failed')
    this.name = 'NotificationPersistenceError'
  }
}

export class NotificationAppendTimeoutError extends Error {
  constructor() {
    super('notification_append_timeout_ambiguous')
    this.name = 'NotificationAppendTimeoutError'
  }
}

const DEFAULT_SINK_TIMEOUT_MS = 30_000

function withinTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutError: () => Error = () => new Error('notification_sink_timeout'),
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<T>((_resolve, reject) => {
    timer = setTimeout(() => reject(timeoutError()), timeoutMs)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

export type NotificationDeliveryResult = {
  delivered: readonly string[]
  queued: readonly string[]
  failed: readonly string[]
}

type NotificationPersistenceFallbackInput = {
  append: () => Promise<NotificationEvent | void>
  appendTimeoutMs?: number
  isPersistenceFailure: (error: unknown) => boolean
  deliver: (event: NotificationEvent, track: boolean) => Promise<NotificationDeliveryResult>
  onPersistenceFailure: () => void | Promise<void>
  markFallbackDeliveries: (result: NotificationDeliveryResult) => Promise<void>
}

async function deliverUntrackedFallback(event: NotificationEvent, input: NotificationPersistenceFallbackInput) {
  await input.onPersistenceFailure()
  try {
    await input.markFallbackDeliveries(await input.deliver(event, false))
  } catch (error) {
    const partial = error as Partial<NotificationDeliveryResult>
    await input.markFallbackDeliveries({
      delivered: Array.isArray(partial.delivered) ? partial.delivered : [],
      queued: Array.isArray(partial.queued) ? partial.queued : [],
      failed: Array.isArray(partial.failed) ? partial.failed : [],
    })
    throw error
  }
}

async function recoverTimedOutAppend(
  append: Promise<NotificationEvent | void>,
  event: NotificationEvent,
  input: NotificationPersistenceFallbackInput,
) {
  let appended: NotificationEvent | void
  try {
    appended = await append
  } catch (error) {
    if (!input.isPersistenceFailure(error)) return
    await deliverUntrackedFallback(event, input)
    return
  }

  await input.deliver(appended ?? event, true)
}

export async function deliverWithPersistenceFallback(
  event: NotificationEvent,
  input: NotificationPersistenceFallbackInput,
): Promise<void> {
  let persistedEvent: NotificationEvent | undefined
  const append = Promise.resolve().then(input.append)

  try {
    const appended = await withinTimeout(
      append,
      input.appendTimeoutMs ?? DEFAULT_SINK_TIMEOUT_MS,
      () => new NotificationAppendTimeoutError(),
    )
    if (appended !== undefined) persistedEvent = appended
  } catch (error) {
    if (error instanceof NotificationAppendTimeoutError) {
      void recoverTimedOutAppend(append, event, input).catch(() => {})
      throw error
    }
    if (!input.isPersistenceFailure(error)) throw error
    await deliverUntrackedFallback(event, input)
    return
  }
  await input.deliver(persistedEvent ?? event, true)
}

export type NotificationSinkDeliveryState = {
  status: 'pending' | 'delivered' | 'queued'
  attempts: number
  retryAtMs: number
  completedUnits?: number
  completedUnitIndexes?: number[]
  unitPlanHash?: string
}

export type NotificationDeliveryTracker = {
  deliveryState(eventId: string, sinkId: string): Promise<NotificationSinkDeliveryState | undefined>
  markDelivered(eventId: string, sinkId: string, status: 'delivered' | 'queued'): Promise<void>
  prepareUnitPlan?(eventId: string, sinkId: string, planHash: string): Promise<number>
  markUnitDelivered(eventId: string, sinkId: string, unitIndex: number): Promise<number>
  markFailed(eventId: string, sinkId: string): Promise<void>
  pendingDeliveries(
    sinkId: string,
    limit: number,
    excludedEventIds?: ReadonlySet<string>,
  ): Promise<readonly (NotificationEvent & { sequence: number })[]>
}

export function createNotificationDispatcher(input: {
  sinks: readonly NotificationSink[]
  tracker?: NotificationDeliveryTracker
  nowMs?: () => number
  sinkTimeoutMs?: number
  log?: (entry: Record<string, unknown>) => void
}) {
  const sinkIds = new Set<string>()
  const nowMs = input.nowMs ?? Date.now
  const sinkTimeoutMs = input.sinkTimeoutMs ?? DEFAULT_SINK_TIMEOUT_MS

  if (!Number.isSafeInteger(sinkTimeoutMs) || sinkTimeoutMs < 1) {
    throw new Error('notification_sink_timeout_invalid')
  }

  for (const sink of input.sinks) {
    if (!/^[a-z][a-z0-9_-]{0,31}$/u.test(sink.id) || sinkIds.has(sink.id)) {
      throw new Error('notification_sink_id_invalid')
    }
    sinkIds.add(sink.id)
  }

  const inFlight = new Map<string, Promise<NotificationDeliveryResult>>()
  const sinkAttempts = new Set<string>()

  function withTrackerTimeout<T>(promise: Promise<T>): Promise<T> {
    return withinTimeout(promise, sinkTimeoutMs, () => new Error('notification_tracker_timeout'))
  }

  async function deliverOnce(
    event: NotificationEvent,
    track: boolean,
    progressObserver?: NotificationDeliveryProgressObserver,
    completedSinks?: ReadonlyMap<string, 'delivered' | 'queued'>,
  ): Promise<NotificationDeliveryResult> {
    const tracker = track ? input.tracker : undefined
    const results = await Promise.allSettled(
      input.sinks.map(async (sink) => {
        const completedStatus = completedSinks?.get(sink.id)
        if (completedStatus !== undefined) {
          return { sinkId: sink.id, status: completedStatus, alreadyCompleted: true as const }
        }
        const attemptKey = JSON.stringify([event.id, sink.id])
        if (sinkAttempts.has(attemptKey)) {
          // 同一sinkのattemptが実行中。失敗扱いでbackoffを延ばさず、このsinkだけ未完了のまま
          // 他のsinkの配送を続行できるようにする
          return { sinkId: sink.id, status: 'in-flight' as const, alreadyCompleted: false as const }
        }
        sinkAttempts.add(attemptKey)
        const trackerOperations: Promise<unknown>[] = []
        function withAttemptTrackerTimeout<T>(promise: Promise<T>): Promise<T> {
          const operation = Promise.resolve(promise)
          trackerOperations.push(operation)
          return withinTimeout(operation, sinkTimeoutMs, () => new Error('notification_tracker_timeout'))
        }

        const attempt = Promise.resolve().then(async () => {
          const state =
            tracker === undefined
              ? undefined
              : await withAttemptTrackerTimeout(tracker.deliveryState(event.id, sink.id))

          if (tracker !== undefined && state === undefined) {
            return { sinkId: sink.id, status: 'unregistered' as const, alreadyCompleted: false as const }
          }
          if (state?.status === 'delivered' || state?.status === 'queued') {
            // 過去の attempt で完了済み。成功ログを再出力しない
            return { sinkId: sink.id, status: state.status, alreadyCompleted: true as const }
          }
          if (state !== undefined && state.retryAtMs > nowMs()) {
            return { sinkId: sink.id, status: 'deferred' as const, alreadyCompleted: false as const }
          }

          let completedUnits = state?.completedUnits ?? 0
          let unitPlanHash: string | undefined
          const progress: NotificationSinkProgress = {
            get completedUnits() {
              return completedUnits
            },
            prepareUnitPlan: async (planHash) => {
              unitPlanHash = planHash
              const observedCompletedUnits = await progressObserver?.onUnitPlan(sink.id, planHash)
              if (tracker?.prepareUnitPlan === undefined) {
                if (observedCompletedUnits !== undefined) completedUnits = observedCompletedUnits
                return completedUnits
              }
              completedUnits = await withAttemptTrackerTimeout(tracker.prepareUnitPlan(event.id, sink.id, planHash))
              return completedUnits
            },
            markUnitDelivered: async (unitIndex) => {
              await progressObserver?.onUnitDelivered(sink.id, unitPlanHash, unitIndex)
              completedUnits =
                (tracker === undefined
                  ? undefined
                  : await withAttemptTrackerTimeout(tracker.markUnitDelivered(event.id, sink.id, unitIndex))) ??
                Math.max(completedUnits, unitIndex + 1)
              return completedUnits
            },
          }
          await progressObserver?.onAttemptStarted?.(sink.id)
          let sinkDeliveryCompleted = false
          try {
            await sink.deliver(event, progress)
            sinkDeliveryCompleted = true
          } finally {
            await progressObserver?.onAttemptSettled?.(
              sink.id,
              sinkDeliveryCompleted ? (sink.delivery === 'durable-queue' ? 'queued' : 'delivered') : 'failed',
            )
          }
          const status = sink.delivery === 'durable-queue' ? 'queued' : 'delivered'
          if (tracker !== undefined) {
            await withAttemptTrackerTimeout(tracker.markDelivered(event.id, sink.id, status))
          }
          return { sinkId: sink.id, status, alreadyCompleted: false as const }
        })
        const releaseAttempt = () => {
          void Promise.allSettled(trackerOperations).then(() => sinkAttempts.delete(attemptKey))
        }
        let attemptSettled = false
        void attempt.then(
          () => {
            attemptSettled = true
            releaseAttempt()
          },
          () => {
            attemptSettled = true
            releaseAttempt()
          },
        )
        try {
          return await withinTimeout(attempt, sinkTimeoutMs)
        } catch (error) {
          // dispatcher側のtimeoutはattempt本体の終了を意味しない。observerへ通知し、
          // event単位のin-flight追跡が恒久的に塞がれないようにする
          if (!attemptSettled && error instanceof Error && error.message === 'notification_sink_timeout') {
            await progressObserver?.onAttemptTimedOut?.(sink.id)
          }
          throw error
        }
      }),
    )
    const delivered: string[] = []
    const queued: string[] = []
    const failed: string[] = []
    const failedTrackerUpdates: Promise<void>[] = []

    for (const [index, result] of results.entries()) {
      const sink = input.sinks[index]
      if (sink === undefined) continue

      if (result.status === 'fulfilled') {
        if (result.value.status === 'queued') {
          queued.push(sink.id)
        } else if (result.value.status === 'delivered') {
          delivered.push(sink.id)
        } else if (result.value.status === 'deferred' || result.value.status === 'in-flight') {
          // deferred/in-flight は配送未了。markFailedせず（backoffを延ばさない）未完了として集約する
          failed.push(sink.id)
        }
        if (
          !result.value.alreadyCompleted &&
          (result.value.status === 'queued' || result.value.status === 'delivered')
        ) {
          input.log?.({
            type: result.value.status === 'queued' ? 'notification_queued' : 'notification_delivered',
            notificationId: event.id,
            kind: event.kind,
            sink: sink.id,
          })
        }
      } else {
        failed.push(sink.id)
        if (tracker !== undefined) {
          failedTrackerUpdates.push(withTrackerTimeout(tracker.markFailed(event.id, sink.id)).catch(() => {}))
        }
        input.log?.({
          type: 'notification_delivery_failed',
          notificationId: event.id,
          kind: event.kind,
          sink: sink.id,
        })
      }
    }

    await Promise.all(failedTrackerUpdates)
    if (failed.length > 0) {
      throw Object.assign(new Error('notification_delivery_incomplete'), {
        delivered,
        queued,
        failed,
      })
    }

    return { delivered, queued, failed }
  }

  return {
    get sinkIds() {
      return [...sinkIds]
    },
    async pending(limit = 100, excludedEventIds?: ReadonlySet<string>): Promise<readonly NotificationEvent[]> {
      if (input.tracker === undefined) return []
      if (!Number.isSafeInteger(limit) || limit < 1) {
        throw new Error('notification_pending_invalid')
      }
      // in-flight（hang を含む）な event×sink attempt を sink ごとに収集し、limit 適用前に除外する。
      // さもないと先頭の in-flight event が limit の枠を占有し続け、後続の期限到来 event が
      // 恒久的に starve する（attempt は非 settle のまま sinkAttempts に残り続けるため）
      const inFlightEventIdsBySink = new Map<string, Set<string>>()
      for (const attemptKey of sinkAttempts) {
        const [eventId, sinkId] = JSON.parse(attemptKey) as [string, string]
        let eventIds = inFlightEventIdsBySink.get(sinkId)
        if (eventIds === undefined) {
          eventIds = new Set<string>()
          inFlightEventIdsBySink.set(sinkId, eventIds)
        }
        eventIds.add(eventId)
      }
      const pending = await Promise.all(
        input.sinks.map((sink) => {
          const sinkExcludedEventIds = new Set(excludedEventIds ?? [])
          const inFlightEventIds = inFlightEventIdsBySink.get(sink.id)
          if (inFlightEventIds !== undefined) {
            for (const eventId of inFlightEventIds) {
              sinkExcludedEventIds.add(eventId)
            }
          }
          return withTrackerTimeout(
            input.tracker?.pendingDeliveries(sink.id, limit, sinkExcludedEventIds) ?? Promise.resolve([]),
          )
        }),
      )
      const events = new Map<string, NotificationEvent & { sequence: number }>()
      for (const batch of pending) {
        for (const event of batch) {
          const existing = events.get(event.id)
          if (existing === undefined || event.sequence < existing.sequence) {
            events.set(event.id, event)
          }
        }
      }
      return [...events.values()]
        .sort((left, right) => left.sequence - right.sequence)
        .slice(0, limit)
        .map(({ sequence: _sequence, ...event }) => event)
    },
    async deliver(
      event: NotificationEvent,
      options: {
        track?: boolean
        progressObserver?: NotificationDeliveryProgressObserver
        completedSinks?: ReadonlyMap<string, 'delivered' | 'queued'>
      } = {},
    ): Promise<NotificationDeliveryResult> {
      const track = options.track !== false
      const completedSignature = JSON.stringify(
        [...(options.completedSinks ?? new Map())].sort(([left], [right]) => {
          return left < right ? -1 : left > right ? 1 : 0
        }),
      )
      const key = `${event.id}:${track ? 'tracked' : 'untracked'}:${completedSignature}`
      const pending = inFlight.get(key)
      if (pending !== undefined) return await pending

      const delivery = deliverOnce(event, track, options.progressObserver, options.completedSinks)
      inFlight.set(key, delivery)
      try {
        return await delivery
      } finally {
        if (inFlight.get(key) === delivery) inFlight.delete(key)
      }
    },
  }
}
