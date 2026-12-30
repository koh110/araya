import { typed } from '../typed.ts'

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
const MAX_NOTIFICATION_TITLE_BYTES = 1024
const NOTIFICATION_TRUNCATION_MARKER = '\n\n[…通知本文をサイズ上限に合わせて省略しました]'

// 全 sink へ渡す共通イベントの投影。保存レコード（sequence・deliveries・retainForRetry など
// 内部状態を持つ StoredNotification）が渡されても、sink には共通の項目だけを見せる。
// 初回配送・通常 outbox の再送・fallback の再送で sink が受け取る契約を同一にする
function projectNotificationEvent(event: NotificationEvent) {
  return {
    id: event.id,
    kind: event.kind,
    createdAtMs: event.createdAtMs,
    title: event.title,
    body: event.body,
    ...(event.sourceItemIds === undefined ? {} : { sourceItemIds: [...event.sourceItemIds] }),
  } satisfies NotificationEvent
}

export function truncateNotificationBody(body: string) {
  if (Buffer.byteLength(body, 'utf8') <= MAX_NOTIFICATION_BODY_BYTES) return body

  const budget =
    MAX_NOTIFICATION_BODY_BYTES - Buffer.byteLength(NOTIFICATION_TRUNCATION_MARKER, 'utf8')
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

// title は切り詰め marker を付けず、UTF-8 の文字境界で上限に収める
export function truncateNotificationTitle(title: string) {
  if (Buffer.byteLength(title, 'utf8') <= MAX_NOTIFICATION_TITLE_BYTES) return title

  const parts: string[] = []
  let bytes = 0
  for (const character of title) {
    const characterBytes = Buffer.byteLength(character, 'utf8')
    if (bytes + characterBytes > MAX_NOTIFICATION_TITLE_BYTES) break
    parts.push(character)
    bytes += characterBytes
  }
  return parts.join('')
}

export type NotificationSink = {
  id: string
  delivery: 'immediate' | 'durable-queue'
  deliver(event: NotificationEvent, progress: NotificationSinkProgress): Promise<void>
}

export type NotificationDeliveryProgressObserver = {
  onUnitPlan(sinkId: string, planHash: string): number | void | Promise<number | void>
  onUnitDelivered(
    sinkId: string,
    planHash: string | undefined,
    unitIndex: number,
  ): void | Promise<void>
  onAttemptStarted?(sinkId: string): void | Promise<void>
  onAttemptSettled?(
    sinkId: string,
    outcome: 'delivered' | 'queued' | 'failed',
  ): void | Promise<void>
  onAttemptTimedOut?(sinkId: string): void | Promise<void>
}

export type NotificationSinkProgress = {
  completedUnits: number
  prepareUnitPlan?(planHash: string): Promise<number>
  markUnitDelivered(unitIndex: number): Promise<number>
}

export type NotificationPersistenceError = Error & { kind: 'NotificationPersistenceError' }

export function createNotificationPersistenceError() {
  const error: NotificationPersistenceError = Object.assign(
    new Error('notification_persistence_failed'),
    { kind: 'NotificationPersistenceError' as const },
  )
  error.name = 'NotificationPersistenceError'
  return error
}

export function isNotificationPersistenceError(
  error: unknown,
): error is NotificationPersistenceError {
  return error instanceof Error && 'kind' in error && error.kind === 'NotificationPersistenceError'
}

// 履歴または fallback journal へ永続受付済みで、一部の sink の配送だけが未完了（再試行対象）の失敗。
// 受付できなかった失敗（NotificationPersistenceError・append timeout・ID 衝突）とは区別する
export function isNotificationDeliveryIncomplete(error: unknown) {
  return error instanceof Error && error.message === 'notification_delivery_incomplete'
}

type NotificationAppendTimeoutError = Error & { kind: 'NotificationAppendTimeoutError' }

function createNotificationAppendTimeoutError() {
  const error: NotificationAppendTimeoutError = Object.assign(
    new Error('notification_append_timeout_ambiguous'),
    { kind: 'NotificationAppendTimeoutError' as const },
  )
  error.name = 'NotificationAppendTimeoutError'
  return error
}

function isNotificationAppendTimeoutError(error: unknown): error is NotificationAppendTimeoutError {
  return (
    error instanceof Error && 'kind' in error && error.kind === 'NotificationAppendTimeoutError'
  )
}

const DEFAULT_SINK_TIMEOUT_MS = 30_000

function withinTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutError: () => Error = () => {
    return new Error('notification_sink_timeout')
  },
) {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      timer = setTimeout(() => {
        return reject(timeoutError())
      }, timeoutMs)
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

export type NotificationDeliveryResult = {
  delivered: readonly string[]
  queued: readonly string[]
  failed: readonly string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isString(value: unknown): value is string {
  return typeof value === 'string'
}

function stringArray(value: unknown) {
  return Array.isArray(value) ? value.filter(isString) : []
}

export function notificationDeliveryFailureResult(error: unknown) {
  const partial = isRecord(error) ? error : {}
  return typed<NotificationDeliveryResult>({
    delivered: stringArray(partial.delivered),
    queued: stringArray(partial.queued),
    failed: stringArray(partial.failed),
  })
}

type NotificationPersistenceFallbackInput = {
  append: () => Promise<NotificationEvent | void>
  appendTimeoutMs?: number
  isPersistenceFailure: (error: unknown) => boolean
  deliver: (event: NotificationEvent, track: boolean) => Promise<NotificationDeliveryResult>
  onPersistenceFailure: () => void | Promise<void>
  markFallbackDeliveries: (result: NotificationDeliveryResult) => Promise<void>
  // 停止後は、timeout した append の遅延 recovery が新しい配送 attempt を始めない。
  // 受付済みの history row・journal record は再起動後の retry が引き継ぐ
  isStopped?: () => boolean
}

async function deliverUntrackedFallback(
  event: NotificationEvent,
  input: NotificationPersistenceFallbackInput,
  options: { skipDeliveryWhenStopped?: boolean } = {},
) {
  await input.onPersistenceFailure()
  if (options.skipDeliveryWhenStopped === true && input.isStopped?.() === true) return
  try {
    await input.markFallbackDeliveries(await input.deliver(event, false))
  } catch (error) {
    await input.markFallbackDeliveries(notificationDeliveryFailureResult(error))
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
    await deliverUntrackedFallback(event, input, { skipDeliveryWhenStopped: true })
    return
  }

  if (input.isStopped?.() === true) return
  await input.deliver(appended ?? event, true)
}

export async function deliverWithPersistenceFallback(
  event: NotificationEvent,
  input: NotificationPersistenceFallbackInput,
) {
  let persistedEvent: NotificationEvent | undefined
  const append = Promise.resolve().then(input.append)

  try {
    const appended = await withinTimeout(
      append,
      input.appendTimeoutMs ?? DEFAULT_SINK_TIMEOUT_MS,
      () => {
        return createNotificationAppendTimeoutError()
      },
    )
    if (appended !== undefined) persistedEvent = appended
  } catch (error) {
    if (isNotificationAppendTimeoutError(error)) {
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

// log に残す失敗の分類。例外本文は秘密や通知本文を含み得るので残さない
function deliveryFailureReason(error: unknown) {
  if (!(error instanceof Error)) return 'error'
  if (error.message === 'notification_sink_timeout') return 'timeout'
  if (error.message === 'notification_tracker_timeout') return 'tracker_timeout'

  return 'error'
}

// 同じ event の in-flight な配送を共有してよいかを分ける key の一部。順序の違いは同じ値にそろえる
function completedSinksSignature(completed?: ReadonlyMap<string, 'delivered' | 'queued'>) {
  return JSON.stringify(
    [...(completed ?? new Map())].sort(([left], [right]) => {
      return left < right ? -1 : left > right ? 1 : 0
    }),
  )
}

function targetSinksSignature(sinkIds?: ReadonlySet<string>) {
  return JSON.stringify([...(sinkIds ?? [])].sort())
}

export function createNotificationDispatcher(input: {
  sinks: readonly NotificationSink[]
  tracker?: NotificationDeliveryTracker
  nowMs?: () => number
  sinkTimeoutMs?: number
  // 配送状態の読み書き（local file）の期限。既定は sinkTimeoutMs と同じ
  trackerTimeoutMs?: number
  log?: (entry: Record<string, unknown>) => void
}) {
  const sinkIds = new Set<string>()
  const nowMs = input.nowMs ?? Date.now
  const sinkTimeoutMs = input.sinkTimeoutMs ?? DEFAULT_SINK_TIMEOUT_MS

  if (!Number.isSafeInteger(sinkTimeoutMs) || sinkTimeoutMs < 1) {
    throw new Error('notification_sink_timeout_invalid')
  }

  const trackerTimeoutMs = input.trackerTimeoutMs ?? sinkTimeoutMs

  if (!Number.isSafeInteger(trackerTimeoutMs) || trackerTimeoutMs < 1) {
    throw new Error('notification_tracker_timeout_invalid')
  }

  for (const sink of input.sinks) {
    if (!/^[a-z][a-z0-9_-]{0,31}$/u.test(sink.id) || sinkIds.has(sink.id)) {
      throw new Error('notification_sink_id_invalid')
    }
    sinkIds.add(sink.id)
  }

  const inFlight = new Map<string, Promise<NotificationDeliveryResult>>()
  const sinkAttempts = new Map<string, { eventId: string; sinkId: string }>()

  function withTrackerTimeout<T>(promise: Promise<T>) {
    return withinTimeout(promise, trackerTimeoutMs, () => {
      return new Error('notification_tracker_timeout')
    })
  }

  async function deliverOnce(
    event: NotificationEvent,
    track: boolean,
    progressObserver?: NotificationDeliveryProgressObserver,
    completedSinks?: ReadonlyMap<string, 'delivered' | 'queued'>,
    obligatedSinkIds?: ReadonlySet<string>,
  ) {
    const tracker = track ? input.tracker : undefined
    // 受付時の配送義務に含まれない sink は試行も失敗扱いもしない（義務の追加・削除をしない）
    const targetSinks =
      obligatedSinkIds === undefined
        ? input.sinks
        : input.sinks.filter((sink) => {
            return obligatedSinkIds.has(sink.id)
          })
    const results = await Promise.allSettled(
      targetSinks.map(async (sink) => {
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
        sinkAttempts.set(attemptKey, { eventId: event.id, sinkId: sink.id })
        const trackerOperations: Promise<unknown>[] = []
        function withAttemptTrackerTimeout<T>(promise: Promise<T>) {
          const operation = Promise.resolve(promise)
          trackerOperations.push(operation)
          return withinTimeout(operation, trackerTimeoutMs, () => {
            return new Error('notification_tracker_timeout')
          })
        }

        const attempt = Promise.resolve().then(async () => {
          const state =
            tracker === undefined
              ? undefined
              : await withAttemptTrackerTimeout(tracker.deliveryState(event.id, sink.id))

          if (tracker !== undefined && state === undefined) {
            return {
              sinkId: sink.id,
              status: 'unregistered' as const,
              alreadyCompleted: false as const,
            }
          }
          if (state?.status === 'delivered' || state?.status === 'queued') {
            // 過去の attempt で完了済み。成功ログを再出力しない
            return { sinkId: sink.id, status: state.status, alreadyCompleted: true as const }
          }
          if (state !== undefined && state.retryAtMs > nowMs()) {
            return {
              sinkId: sink.id,
              status: 'deferred' as const,
              alreadyCompleted: false as const,
            }
          }

          let completedUnits = state?.completedUnits ?? 0
          let unitPlanHash: string | undefined
          await progressObserver?.onAttemptStarted?.(sink.id)
          let sinkDeliveryCompleted = false
          try {
            await sink.deliver(event, {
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
                completedUnits = await withAttemptTrackerTimeout(
                  tracker.prepareUnitPlan(event.id, sink.id, planHash),
                )
                return completedUnits
              },
              markUnitDelivered: async (unitIndex) => {
                await progressObserver?.onUnitDelivered(sink.id, unitPlanHash, unitIndex)
                completedUnits =
                  (tracker === undefined
                    ? undefined
                    : await withAttemptTrackerTimeout(
                        tracker.markUnitDelivered(event.id, sink.id, unitIndex),
                      )) ?? Math.max(completedUnits, unitIndex + 1)
                return completedUnits
              },
            })
            sinkDeliveryCompleted = true
          } finally {
            await progressObserver?.onAttemptSettled?.(
              sink.id,
              sinkDeliveryCompleted
                ? sink.delivery === 'durable-queue'
                  ? 'queued'
                  : 'delivered'
                : 'failed',
            )
          }
          const status = sink.delivery === 'durable-queue' ? 'queued' : 'delivered'
          if (tracker !== undefined) {
            await withAttemptTrackerTimeout(tracker.markDelivered(event.id, sink.id, status))
          }
          return { sinkId: sink.id, status, alreadyCompleted: false as const }
        })
        function releaseAttempt() {
          void Promise.allSettled(trackerOperations).then(() => {
            return sinkAttempts.delete(attemptKey)
          })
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
          if (
            !attemptSettled &&
            error instanceof Error &&
            error.message === 'notification_sink_timeout'
          ) {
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
      const sink = targetSinks[index]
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
            type:
              result.value.status === 'queued' ? 'notification_queued' : 'notification_delivered',
            notificationId: event.id,
            kind: event.kind,
            sink: sink.id,
          })
        }
      } else {
        failed.push(sink.id)
        if (tracker !== undefined) {
          failedTrackerUpdates.push(
            withTrackerTimeout(tracker.markFailed(event.id, sink.id)).catch(() => {}),
          )
        }
        input.log?.({
          type: 'notification_delivery_failed',
          notificationId: event.id,
          kind: event.kind,
          sink: sink.id,
          reason: deliveryFailureReason(result.reason),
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

    return { delivered, queued, failed } satisfies NotificationDeliveryResult
  }

  return {
    get sinkIds() {
      return [...sinkIds]
    },
    async pending(limit = 100, excludedEventIds?: ReadonlySet<string>) {
      if (input.tracker === undefined) return typed<readonly NotificationEvent[]>([])
      if (!Number.isSafeInteger(limit) || limit < 1) {
        throw new Error('notification_pending_invalid')
      }
      // in-flight（hang を含む）な event×sink attempt を sink ごとに収集し、limit 適用前に除外する。
      // さもないと先頭の in-flight event が limit の枠を占有し続け、後続の期限到来 event が
      // 恒久的に starve する（attempt は非 settle のまま sinkAttempts に残り続けるため）
      const inFlightEventIdsBySink = new Map<string, Set<string>>()
      for (const { eventId, sinkId } of sinkAttempts.values()) {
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
            input.tracker?.pendingDeliveries(sink.id, limit, sinkExcludedEventIds) ??
              Promise.resolve([]),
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
      return typed<readonly NotificationEvent[]>(
        [...events.values()]
          .sort((left, right) => {
            return left.sequence - right.sequence
          })
          .slice(0, limit)
          .map(({ sequence: _sequence, ...event }) => {
            return event
          }),
      )
    },
    async deliver(
      event: NotificationEvent,
      options: {
        track?: boolean
        progressObserver?: NotificationDeliveryProgressObserver
        completedSinks?: ReadonlyMap<string, 'delivered' | 'queued'>
        // 受付時に決めた配送義務。指定した sink だけを試行し、後から登録された sink へ過去の通知を
        // 新たに配送しない。未指定なら登録済みの全 sink が対象
        sinkIds?: ReadonlySet<string>
      } = {},
    ) {
      const track = options.track !== false
      const publicEvent = projectNotificationEvent(event)
      const key = `${publicEvent.id}:${track ? 'tracked' : 'untracked'}:${completedSinksSignature(options.completedSinks)}:${targetSinksSignature(options.sinkIds)}`
      const pending = inFlight.get(key)
      if (pending !== undefined) return await pending

      const delivery = deliverOnce(
        publicEvent,
        track,
        options.progressObserver,
        options.completedSinks,
        options.sinkIds,
      )
      inFlight.set(key, delivery)
      try {
        return await delivery
      } finally {
        if (inFlight.get(key) === delivery) inFlight.delete(key)
      }
    },
  }
}
