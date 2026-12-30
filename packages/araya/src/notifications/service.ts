import type { NotificationSink } from './delivery.ts'
import type { Redactor } from '../infrastructure/redaction.ts'
import { countRedactionMarkers } from '../infrastructure/redaction.ts'
import {
  createNotificationDispatcher,
  createNotificationPersistenceError,
  deliverWithPersistenceFallback,
  isNotificationDeliveryIncomplete,
  isNotificationPersistenceError,
  notificationDeliveryFailureResult,
  truncateNotificationBody,
  truncateNotificationTitle,
  type NotificationDeliveryResult,
  type NotificationEvent,
  type NotificationDeliveryProgressObserver,
} from './delivery.ts'
import {
  createNotificationFallbackJournal,
  type NotificationFallbackRecord,
} from './fallback-store.ts'
import { createReportFloorStore } from './floor-store.ts'
import { createNotificationStore, type StoredNotification } from './store.ts'
import { typed } from '../typed.ts'

export function withinTransportTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutError: () => Error = () => {
    return new Error('notification_transport_timeout')
  },
) {
  let timer: ReturnType<typeof setTimeout> | undefined
  return typed<Promise<T>>(
    Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => {
          return reject(timeoutError())
        }, timeoutMs)
      }),
    ]).finally(() => {
      if (timer !== undefined) clearTimeout(timer)
    }),
  )
}

// 履歴・journal など local file の読み書きの期限
const NOTIFICATION_STORE_TIMEOUT_MS = 5_000
// 送信先への 1 回の配送の期限。名前解決の packet が失われると resolver は 5 秒後に再試行するため、
// 5 秒で打ち切ると直後に届く送信まで失敗にする。再試行 2 回分と送信時間を見込む
const NOTIFICATION_SINK_TIMEOUT_MS = 15_000
const MAX_PENDING_FALLBACK_NOTIFICATION_BYTES = 8 * 1024 * 1024
const MAX_PENDING_FALLBACK_NOTIFICATION_COUNT = 10_000
// 登録されない sink（縮退起動・設定削除）の配送義務を fallback journal に保持する期間
const FALLBACK_DORMANT_SINK_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
// fallback journal の容量計算。fallback-store.ts の validateState と同じ集計（sourceItemIds も算入）
// に揃える。過小だと事前判定は通過するのに replace だけが容量エラーになり、拒否された record が
// journal 全件の再保存を恒久的に壊すため
function fallbackEventBytes(event: NotificationEvent) {
  return (
    Buffer.byteLength(event.id, 'utf8') +
    Buffer.byteLength(event.title ?? '', 'utf8') +
    Buffer.byteLength(event.body, 'utf8') +
    (event.sourceItemIds ?? []).reduce((total, itemId) => {
      return total + Buffer.byteLength(itemId, 'utf8')
    }, 0)
  )
}

// 指定がない・正の有限値でないときは 15 秒
function retryBaseMs(configured: number | undefined) {
  return typeof configured === 'number' && Number.isFinite(configured) && configured > 0
    ? configured
    : 15_000
}

export type NotificationServiceDependencies = {
  dataDir: string
  redactor: Redactor
  log: (entry: Record<string, unknown>) => void
  nowMs: () => number
  sleep: (ms: number, signal: AbortSignal) => Promise<void>
  stopSignal: AbortSignal
  // Paseo 以外の送信先（接続口の adapter が足す）。planHash は分割送信する sink だけが持つ
  sinks: readonly (NotificationSink & { planHash?: (event: NotificationEvent) => string })[]
  retryBackoffMs?: number
  // 送信先への 1 回の配送の期限（ms）。既定 15000。test で短くする
  sinkTimeoutMs?: number
  storeFactory?: typeof createNotificationStore
  fallbackJournalFactory?: typeof createNotificationFallbackJournal
  reportFloorStoreFactory?: typeof createReportFloorStore
}

export type NotificationService = Awaited<ReturnType<typeof createNotificationService>>

// 通知の受付・履歴への保存・失敗時の退避と再送を持つ。transport には依存しない
export async function createNotificationService(deps: NotificationServiceDependencies) {
  const { redactor, nowMs } = deps
  const logSafe = deps.log
  const notificationStore = (deps.storeFactory ?? createNotificationStore)(deps.dataDir, { nowMs })
  const notificationFallbackJournal = (
    deps.fallbackJournalFactory ?? createNotificationFallbackJournal
  )(deps.dataDir)
  const reportFloorStore = (deps.reportFloorStoreFactory ?? createReportFloorStore)(deps.dataDir, {
    nowMs,
  })
  let notificationFallbackJournalLoaded = false
  // journal の保存に失敗した状態。成功するまで retry worker が再保存し、record を破棄しない
  let notificationFallbackJournalDirty = false
  let notificationFallbackJournalLoadFailedLogged = false
  let notificationFallbackJournalLoadTask: Promise<boolean> | undefined
  let fallbackRetryCursor: string | undefined
  type PendingFallbackNotification = {
    event: NotificationEvent
    retainForRetry: boolean
    requiredSinks: Set<string>
    delivered: Set<string>
    queued: Set<string>
    unitPlanHashes: Map<string, string>
    completedUnitIndexes: Map<string, Set<number>>
    // 失敗した再試行の回数と、次に試みてよい時刻（backoff）
    attempts: number
    retryAtMs: number
    inFlightSinks: Set<string>
    inProgress: boolean
    bytes: number
  }
  type CachedReportNotification = {
    event: NotificationEvent
    delivered: Set<string>
    queued: Set<string>
    unitPlanHashes: Map<string, string>
    completedUnitIndexes: Map<string, Set<number>>
  }
  const pendingFallbackNotifications = new Map<string, PendingFallbackNotification>()
  const cachedReportNotifications = new Map<string, CachedReportNotification>()
  let pendingFallbackNotificationBytes = 0

  function toFallbackJournalRecord(fallback: PendingFallbackNotification) {
    return {
      event: fallback.event,
      retainForRetry: fallback.retainForRetry,
      requiredSinks: [...fallback.requiredSinks],
      delivered: [...fallback.delivered],
      queued: [...fallback.queued],
      unitPlanHashes: Object.fromEntries(fallback.unitPlanHashes),
      completedUnitIndexes: Object.fromEntries(
        [...fallback.completedUnitIndexes].map(([sinkId, indexes]) => {
          return [sinkId, [...indexes]]
        }),
      ),
      attempts: fallback.attempts,
      retryAtMs: fallback.retryAtMs,
    } satisfies NotificationFallbackRecord
  }

  async function ensureFallbackJournalLoaded() {
    const journal = notificationFallbackJournal
    if (notificationFallbackJournalLoaded) return true
    if (journal === undefined) return false
    if (notificationFallbackJournalLoadTask !== undefined) {
      return await notificationFallbackJournalLoadTask
    }

    const loadTask = (async () => {
      try {
        const records = await withinTransportTimeout(journal.load(), NOTIFICATION_STORE_TIMEOUT_MS)
        const restoredBytes = records.reduce((total, record) => {
          return total + fallbackEventBytes(record.event)
        }, 0)
        if (
          records.length > MAX_PENDING_FALLBACK_NOTIFICATION_COUNT ||
          restoredBytes > MAX_PENDING_FALLBACK_NOTIFICATION_BYTES
        ) {
          throw new Error('notification_fallback_journal_invalid')
        }

        const restored = new Map<string, PendingFallbackNotification>()
        for (const record of records) {
          restored.set(record.event.id, {
            event: record.event,
            retainForRetry: record.retainForRetry,
            requiredSinks: new Set(record.requiredSinks),
            delivered: new Set(record.delivered),
            queued: new Set(record.queued),
            unitPlanHashes: new Map(Object.entries(record.unitPlanHashes)),
            completedUnitIndexes: new Map(
              Object.entries(record.completedUnitIndexes).map(([sinkId, indexes]) => {
                return [sinkId, new Set(indexes)]
              }),
            ),
            attempts: record.attempts ?? 0,
            retryAtMs: record.retryAtMs ?? 0,
            inFlightSinks: new Set(),
            inProgress: false,
            bytes: fallbackEventBytes(record.event),
          })
        }
        pendingFallbackNotifications.clear()
        for (const [eventId, fallback] of restored) {
          pendingFallbackNotifications.set(eventId, fallback)
        }
        pendingFallbackNotificationBytes = restoredBytes
        notificationFallbackJournalLoaded = true
        notificationFallbackJournalLoadFailedLogged = false
        return true
      } catch {
        if (!notificationFallbackJournalLoadFailedLogged) {
          logSafe({ type: 'notification_fallback_journal_load_failed' })
          notificationFallbackJournalLoadFailedLogged = true
        }
        return false
      }
    })()
    notificationFallbackJournalLoadTask = loadTask
    try {
      return await loadTask
    } finally {
      if (notificationFallbackJournalLoadTask === loadTask) {
        notificationFallbackJournalLoadTask = undefined
      }
    }
  }

  async function persistFallbackJournal(eventId?: string, kind?: NotificationEvent['kind']) {
    if (notificationFallbackJournal === undefined) return false
    // 読込に失敗した journal を、未読込（空）の集合で上書きして既存 record を失わせない
    if (!notificationFallbackJournalLoaded) return false
    try {
      await withinTransportTimeout(
        notificationFallbackJournal.replace(
          [...pendingFallbackNotifications.values()].map(toFallbackJournalRecord),
        ),
        NOTIFICATION_STORE_TIMEOUT_MS,
      )
      notificationFallbackJournalDirty = false
      return true
    } catch {
      notificationFallbackJournalDirty = true
      logSafe({
        type: 'notification_fallback_journal_write_failed',
        ...(eventId === undefined ? {} : { notificationId: eventId }),
        ...(kind === undefined ? {} : { kind }),
      })
      return false
    }
  }

  async function forgetFallbackNotification(
    eventId: string,
    fallback: PendingFallbackNotification,
  ) {
    if (pendingFallbackNotifications.get(eventId) !== fallback) return true
    pendingFallbackNotifications.delete(eventId)
    pendingFallbackNotificationBytes -= fallback.bytes
    if (await persistFallbackJournal(eventId, fallback.event.kind)) return true
    pendingFallbackNotifications.set(eventId, fallback)
    pendingFallbackNotificationBytes += fallback.bytes
    return false
  }

  // 縮退起動などで登録されていない sink の配送義務は、受付時の記録のまま保持する。現在の登録状況で
  // 義務を削除も追加もしない（削除すると後で Discord が復帰しても配送されず、追加すると過去の
  // 通知が新しい sink へ送られる）。event の生成から保持期間（7 日）を過ぎた義務だけ回収する
  // （sink が登録されない期間は数えない）
  async function expireDormantFallbackSinks(
    eventId: string,
    fallback: PendingFallbackNotification,
    registered: ReadonlySet<string>,
  ) {
    if (nowMs() - fallback.event.createdAtMs <= FALLBACK_DORMANT_SINK_RETENTION_MS) return false
    let changed = false
    for (const sinkId of fallback.requiredSinks) {
      if (registered.has(sinkId)) continue
      fallback.requiredSinks.delete(sinkId)
      fallback.delivered.delete(sinkId)
      fallback.queued.delete(sinkId)
      fallback.unitPlanHashes.delete(sinkId)
      fallback.completedUnitIndexes.delete(sinkId)
      changed = true
    }
    if (!changed) return false
    logSafe({
      type: 'notification_fallback_dormant_sink_expired',
      notificationId: eventId,
      kind: fallback.event.kind,
    })
    if (!(await persistFallbackJournal(eventId, fallback.event.kind))) {
      throw createNotificationPersistenceError()
    }
    return true
  }

  // 失敗した再試行の backoff（15 秒から倍々で最大 1 時間）。history 側の markFailed と同じ間隔にする
  function scheduleFallbackRetry(fallback: PendingFallbackNotification) {
    fallback.attempts += 1
    fallback.retryAtMs =
      nowMs() +
      Math.min(
        60 * 60 * 1000,
        retryBaseMs(deps.retryBackoffMs) * 2 ** Math.min(fallback.attempts - 1, 8),
      )
  }

  // retry 時の再 redaction や下限との照合で本文がより強く伏せられたら、journal の event も同じ内容に揃える。
  // history と journal の本文が食い違うと、以降の append が ID 衝突になり回収できなくなる
  async function adoptFallbackEvent(
    eventId: string,
    fallback: PendingFallbackNotification,
    event: NotificationEvent,
  ) {
    if (fallback.event.title === event.title && fallback.event.body === event.body) return
    const adopted = { ...fallback.event, title: event.title, body: event.body }
    const bytes = fallbackEventBytes(adopted)
    const updatedTotal = pendingFallbackNotificationBytes - fallback.bytes + bytes
    if (updatedTotal > MAX_PENDING_FALLBACK_NOTIFICATION_BYTES)
      throw createNotificationPersistenceError()
    const previous = { event: fallback.event, bytes: fallback.bytes }
    fallback.event = adopted
    fallback.bytes = bytes
    pendingFallbackNotificationBytes = updatedTotal
    if (!(await persistFallbackJournal(eventId, adopted.kind))) {
      fallback.event = previous.event
      fallback.bytes = previous.bytes
      pendingFallbackNotificationBytes = pendingFallbackNotificationBytes - bytes + previous.bytes
      throw createNotificationPersistenceError()
    }
  }

  async function restoreFallbackProgress(eventId: string, fallback: PendingFallbackNotification) {
    const store = notificationStore
    const dispatcher = notificationDispatcher
    if (store === undefined || dispatcher === undefined) {
      throw createNotificationPersistenceError()
    }
    // 登録されている sink のうち、受付時に義務を負った sink だけが対象
    const allowed = new Set(
      dispatcher.sinkIds.filter((sinkId) => {
        return fallback.requiredSinks.has(sinkId)
      }),
    )
    let changed = false
    for (const sink of deps.sinks) {
      const previousPlanHash = fallback.unitPlanHashes.get(sink.id)
      if (sink.planHash === undefined || previousPlanHash === undefined) continue
      if (!allowed.has(sink.id)) continue
      const currentPlanHash = sink.planHash(fallback.event)
      if (previousPlanHash !== currentPlanHash) {
        fallback.unitPlanHashes.set(sink.id, currentPlanHash)
        fallback.completedUnitIndexes.set(sink.id, new Set())
        changed = true
      }
    }
    if (changed && !(await persistFallbackJournal(eventId, fallback.event.kind))) {
      throw createNotificationPersistenceError()
    }
    try {
      await Promise.all([
        ...[...fallback.delivered]
          .filter((sinkId) => {
            return allowed.has(sinkId)
          })
          .map((sinkId) => {
            return store.markDelivered(eventId, sinkId, 'delivered')
          }),
        ...[...fallback.queued]
          .filter((sinkId) => {
            return allowed.has(sinkId)
          })
          .map((sinkId) => {
            return store.markDelivered(eventId, sinkId, 'queued')
          }),
      ])
      for (const [sinkId, planHash] of fallback.unitPlanHashes) {
        if (!allowed.has(sinkId)) continue
        if (fallback.delivered.has(sinkId) || fallback.queued.has(sinkId)) continue
        await store.prepareUnitPlan(eventId, sinkId, planHash)
        const unitIndexes = [...(fallback.completedUnitIndexes.get(sinkId) ?? [])].sort(
          (left, right) => {
            return left - right
          },
        )
        for (const unitIndex of unitIndexes) {
          await store.markUnitDelivered(eventId, sinkId, unitIndex)
        }
      }
    } catch {
      throw createNotificationPersistenceError()
    }
  }

  function rememberStoredReport(stored: StoredNotification) {
    if (stored.retainForRetry !== true) return
    const previous = cachedReportNotifications.get(stored.id)
    const delivered = new Set(previous?.delivered ?? [])
    const queued = new Set(previous?.queued ?? [])
    const unitPlanHashes = new Map(previous?.unitPlanHashes ?? [])
    const completedUnitIndexes = new Map<string, Set<number>>()
    for (const [sinkId, indexes] of previous?.completedUnitIndexes ?? []) {
      completedUnitIndexes.set(sinkId, new Set(indexes))
    }

    for (const [sinkId, state] of Object.entries(stored.deliveries)) {
      if (state.status === 'delivered') delivered.add(sinkId)
      if (state.status === 'queued') queued.add(sinkId)
      if (state.unitPlanHash !== undefined && unitPlanHashes.get(sinkId) !== state.unitPlanHash) {
        unitPlanHashes.set(sinkId, state.unitPlanHash)
        completedUnitIndexes.set(sinkId, new Set())
      }
      if (state.unitPlanHash !== undefined) {
        const indexes = completedUnitIndexes.get(sinkId) ?? new Set<number>()
        for (let index = 0; index < (state.completedUnits ?? 0); index += 1) indexes.add(index)
        for (const index of state.completedUnitIndexes ?? []) indexes.add(index)
        completedUnitIndexes.set(sinkId, indexes)
      }
    }

    cachedReportNotifications.set(stored.id, {
      event: {
        id: stored.id,
        kind: stored.kind,
        createdAtMs: stored.createdAtMs,
        title: stored.title,
        body: stored.body,
      },
      delivered,
      queued,
      unitPlanHashes,
      completedUnitIndexes,
    })
  }

  function rememberReportDelivery(
    eventId: string,
    result: Pick<NotificationDeliveryResult, 'delivered' | 'queued'>,
  ) {
    const cached = cachedReportNotifications.get(eventId)
    if (cached === undefined) return
    for (const sinkId of result.delivered) cached.delivered.add(sinkId)
    for (const sinkId of result.queued) cached.queued.add(sinkId)
  }

  function seedFallbackWithCachedReport(
    fallback: PendingFallbackNotification,
    cached: CachedReportNotification | undefined,
  ) {
    if (cached === undefined) return
    fallback.event = { ...fallback.event, createdAtMs: cached.event.createdAtMs }
    for (const sinkId of cached.delivered) fallback.delivered.add(sinkId)
    for (const sinkId of cached.queued) fallback.queued.add(sinkId)
    for (const [sinkId, planHash] of cached.unitPlanHashes) {
      fallback.unitPlanHashes.set(sinkId, planHash)
    }
    for (const [sinkId, indexes] of cached.completedUnitIndexes) {
      const completed = fallback.completedUnitIndexes.get(sinkId) ?? new Set<number>()
      for (const index of indexes) completed.add(index)
      fallback.completedUnitIndexes.set(sinkId, completed)
    }
  }

  function redactStoredEvent(event: NotificationEvent) {
    return {
      ...event,
      title: event.title === null ? null : truncateNotificationTitle(redactor.redact(event.title)),
      body: truncateNotificationBody(redactor.redact(event.body)),
    } satisfies NotificationEvent
  }

  // field の候補から redaction マーカーが最も多いものを選ぶ。同数は下限（retained）を優先する。通常の retry では
  // 下限と incoming は同一内容で挙動は変わらず、秘密設定の追加と削除が同時に起きて数が揃っても、すでに伏せた
  // 範囲を失わない。retained 同士の同数は先に並べた側（floor）を残す
  function strongestRedactedField<T extends string | null>(retained: readonly T[], incoming: T) {
    let best: T | undefined
    for (const value of retained) {
      if (best === undefined || countRedactionMarkers(value) > countRedactionMarkers(best))
        best = value
    }
    if (best === undefined) return incoming
    return countRedactionMarkers(incoming) > countRedactionMarkers(best) ? incoming : best
  }

  // 現在の redaction 結果に、すでに公開・退避した内容（下限）を重ねる。下限にも現在の秘密設定を適用してから
  // field ごとに伏せ字が多い側を残す。下限が伏せた範囲と現在の秘密設定の範囲の両方が結果で伏せられ、
  // 下限の側にだけ平文で残る新しい秘密も伏せる
  function strongestEvent(
    incoming: NotificationEvent,
    retained: readonly (Pick<NotificationEvent, 'title' | 'body'> | undefined)[],
  ) {
    const current = retained.flatMap((candidate) => {
      return candidate === undefined
        ? []
        : [redactStoredEvent({ ...incoming, title: candidate.title, body: candidate.body })]
    })
    return redactStoredEvent({
      ...incoming,
      title: strongestRedactedField(
        current.map((candidate) => {
          return candidate.title
        }),
        incoming.title,
      ),
      body: strongestRedactedField(
        current.map((candidate) => {
          return candidate.body
        }),
        incoming.body,
      ),
    })
  }

  // report・abort の redaction 下限の読み書き。読めない・書けない・期限内に終わらない場合は
  // 公開できる下限が確定しないので、配送せず NotificationPersistenceError にして再試行へ回す
  async function withReportFloor<T>(operation: Promise<T>) {
    try {
      return await withinTransportTimeout(operation, NOTIFICATION_STORE_TIMEOUT_MS)
    } catch (error) {
      if (error instanceof Error && error.message === 'notification_id_conflict') throw error
      throw createNotificationPersistenceError()
    }
  }

  // observer の帰属は event×sink 単位の排他で担保する。dispatcher は同一 (event, sink) の
  // attempt を最大1つだけ走らせ、settlement callback は attempt の slot 解放前に必ず発火する
  // ため、遅延 settle した callback も当該 sink の現行 attempt に帰属する。event 全体の
  // generation で gate すると、retry が走った後に settle する正当な成功や unit 進捗が
  // discard され、journal に配送済み progress が残らなくなる
  function createFallbackProgressObserver(eventId: string, fallback: PendingFallbackNotification) {
    return {
      onAttemptStarted: (sinkId) => {
        fallback.inFlightSinks.add(sinkId)
      },
      onAttemptSettled: async (sinkId, outcome) => {
        fallback.inFlightSinks.delete(sinkId)
        if (outcome === 'delivered') fallback.delivered.add(sinkId)
        if (outcome === 'queued') fallback.queued.add(sinkId)
        if (fallback.inFlightSinks.size === 0) fallback.inProgress = false
        await persistFallbackJournal(eventId, fallback.event.kind)
      },
      onAttemptTimedOut: (sinkId) => {
        // dispatcher側のtimeoutはattempt本体の終了を意味しない。当該sinkのin-flight追跡だけ
        // 解除し、他sinkのretryが恒久的に塞がれないようにする
        fallback.inFlightSinks.delete(sinkId)
        if (fallback.inFlightSinks.size === 0) fallback.inProgress = false
      },
      // chunk の計画・完了を journal へ保存できないまま次の chunk を送ると、再起動後に送信済みの
      // chunk を再送する。保存に失敗したら配送 attempt を失敗させ、後続 chunk の送信を止める
      onUnitPlan: async (sinkId, planHash) => {
        if (fallback.unitPlanHashes.get(sinkId) !== planHash) {
          fallback.unitPlanHashes.set(sinkId, planHash)
          fallback.completedUnitIndexes.set(sinkId, new Set())
          if (!(await persistFallbackJournal(eventId, fallback.event.kind))) {
            throw createNotificationPersistenceError()
          }
        }
        const completed = fallback.completedUnitIndexes.get(sinkId)
        let completedPrefix = 0
        while (completed?.has(completedPrefix)) completedPrefix += 1
        return completedPrefix
      },
      onUnitDelivered: async (sinkId, planHash, unitIndex) => {
        if (planHash === undefined || fallback.unitPlanHashes.get(sinkId) !== planHash) {
          return
        }
        const completed = fallback.completedUnitIndexes.get(sinkId) ?? new Set<number>()
        completed.add(unitIndex)
        fallback.completedUnitIndexes.set(sinkId, completed)
        if (!(await persistFallbackJournal(eventId, fallback.event.kind))) {
          throw createNotificationPersistenceError()
        }
      },
    } satisfies NotificationDeliveryProgressObserver
  }

  function sinkCompletionCheck(fallback: PendingFallbackNotification) {
    return function isComplete(sinkId: string) {
      return fallback.delivered.has(sinkId) || fallback.queued.has(sinkId)
    }
  }

  // history へ書いた fallback の行を配送し、結果を journal に反映する。
  // 停止を検出したら 'stopped' を返し、呼び出し側の retry worker はそこで終える
  async function deliverStoredFallback(
    stored: StoredNotification,
    eventId: string,
    fallback: PendingFallbackNotification,
  ) {
    if (deps.stopSignal.aborted) {
      fallback.inProgress = fallback.inFlightSinks.size > 0
      return 'stopped'
    }
    await restoreFallbackProgress(eventId, fallback)
    if (deps.stopSignal.aborted) {
      fallback.inProgress = fallback.inFlightSinks.size > 0
      return 'stopped'
    }
    try {
      await markFallbackDeliveries(
        eventId,
        await notificationDispatcher.deliver(stored, {
          sinkIds: fallback.requiredSinks,
        }),
      )
    } catch (error) {
      await markFallbackDeliveries(eventId, notificationDeliveryFailureResult(error))
      throw error
    }
    if (![...fallback.requiredSinks].every(sinkCompletionCheck(fallback))) {
      fallback.inProgress = fallback.inFlightSinks.size > 0
      await persistFallbackJournal(eventId, fallback.event.kind)
    } else {
      await forgetFallbackNotification(eventId, fallback)
    }
    return 'settled'
  }

  // journal に無い history の未配送を、現在の redaction を通して再送する
  async function redeliverPending(pending: readonly NotificationEvent[]) {
    if (deps.stopSignal.aborted) return 'stopped'
    await Promise.allSettled(
      pending.map(async (event) => {
        const redacted = redactStoredEvent(event)
        let toDeliver = event
        if (redacted.title !== event.title || redacted.body !== event.body) {
          toDeliver =
            (notificationStore === undefined
              ? undefined
              : await notificationStore.reconcileStoredEvent(redacted)) ?? redacted
        }
        // 再 redaction の I/O 中に停止した場合、新しい配送 attempt を始めない
        if (deps.stopSignal.aborted) return undefined
        return await notificationDispatcher?.deliver(toDeliver)
      }),
    )
    return 'settled'
  }

  async function deliverNotification(
    event: NotificationEvent,
    options: { retainForRetry?: boolean } = {},
  ) {
    const dispatcher = notificationDispatcher
    if (dispatcher === undefined) {
      throw new Error('notification_dispatcher_unavailable')
    }
    const store = notificationStore
    if (store === undefined) {
      throw new Error('notification_store_unavailable')
    }
    const retain = options.retainForRetry === true
    // fallback journal は history への受付が失敗したときの退避先。読めなくても history への受付は試みる。
    // 退避が必要になった時点で、読めていない journal を空の集合で上書きせず失敗させる
    const existingFallback = (await ensureFallbackJournalLoaded())
      ? pendingFallbackNotifications.get(event.id)
      : undefined
    const redactedEvent = redactStoredEvent(event)
    const cachedReport = retain ? cachedReportNotifications.get(redactedEvent.id) : undefined
    if (
      existingFallback !== undefined &&
      (existingFallback.event.kind !== redactedEvent.kind ||
        ((!retain || !existingFallback.retainForRetry) &&
          (existingFallback.event.title !== redactedEvent.title ||
            existingFallback.event.body !== redactedEvent.body)))
    ) {
      throw new Error('notification_id_conflict')
    }
    // 同じ ID の report は伏せ字の強さだけが変わり得る（秘密設定の追加・削除後の再試行）ので、
    // 本文の一致は要求しない。別の種類の通知が同じ ID を使うことだけを衝突とする
    if (cachedReport !== undefined && cachedReport.event.kind !== redactedEvent.kind) {
      throw new Error('notification_id_conflict')
    }

    const floorStore = reportFloorStore
    if (retain && floorStore === undefined) throw createNotificationPersistenceError()
    const floor =
      retain && floorStore !== undefined
        ? await withReportFloor(floorStore.get(redactedEvent.id))
        : undefined
    if (floor !== undefined && floor.kind !== redactedEvent.kind) {
      throw new Error('notification_id_conflict')
    }
    const floorEvent = strongestEvent(redactedEvent, [
      floor,
      existingFallback?.event,
      cachedReport?.event,
    ])
    // pin の照合は best-effort。history を読めない間も、下限（floor）が公開内容を弱めない。
    // timeout は照合を skip するだけで、他の error は従来どおり伝搬する
    const pinnedReport = retain
      ? await withinTransportTimeout(
          store.reconcilePinnedReport(floorEvent),
          NOTIFICATION_STORE_TIMEOUT_MS,
        ).catch((error: unknown) => {
          if (error instanceof Error && error.message === 'notification_transport_timeout') {
            return undefined
          }
          throw error
        })
      : undefined
    // 照合で得た配送完了状態を記憶する。直後の append が失敗しても、完了済み sink を再配送しない
    if (pinnedReport !== undefined) rememberStoredReport(pinnedReport)
    const knownReport = retain ? cachedReportNotifications.get(redactedEvent.id) : undefined
    const safeEvent: NotificationEvent =
      pinnedReport !== undefined
        ? {
            id: pinnedReport.id,
            kind: pinnedReport.kind,
            createdAtMs: pinnedReport.createdAtMs,
            title: pinnedReport.title,
            body: pinnedReport.body,
            ...(pinnedReport.sourceItemIds === undefined
              ? {}
              : { sourceItemIds: pinnedReport.sourceItemIds }),
          }
        : {
            ...floorEvent,
            createdAtMs:
              existingFallback?.event.createdAtMs ??
              knownReport?.event.createdAtMs ??
              floor?.createdAtMs ??
              redactedEvent.createdAtMs,
          }
    if (retain && floorStore !== undefined) {
      // 公開する内容を、配送より前に下限として記録する
      await withReportFloor(
        floorStore.raise(safeEvent.id, {
          kind: safeEvent.kind,
          createdAtMs: safeEvent.createdAtMs,
          title: safeEvent.title,
          body: safeEvent.body,
        }),
      )
    }
    if (existingFallback !== undefined && retain && existingFallback.retainForRetry) {
      const fallbackEvent = { ...safeEvent, createdAtMs: existingFallback.event.createdAtMs }
      const bytes = fallbackEventBytes(fallbackEvent)
      const updatedTotal = pendingFallbackNotificationBytes - existingFallback.bytes + bytes
      if (updatedTotal > MAX_PENDING_FALLBACK_NOTIFICATION_BYTES) {
        throw createNotificationPersistenceError()
      }
      pendingFallbackNotificationBytes = updatedTotal
      existingFallback.bytes = bytes
      existingFallback.event = fallbackEvent
      if (!(await persistFallbackJournal(redactedEvent.id, fallbackEvent.kind))) {
        throw createNotificationPersistenceError()
      }
    }
    await deliverWithPersistenceFallback(safeEvent, {
      append: async () => {
        // 受付時の配送義務。journal に record があるときはその requiredSinks に従い、現在の登録 sink で
        // 義務を増やさない（Paseo-only で受け付けた通知が、後から有効化した Discord へ送られない）
        const fallbackAtAppend = pendingFallbackNotifications.get(safeEvent.id)
        const stored = await store.append(
          safeEvent,
          fallbackAtAppend === undefined ? dispatcher.sinkIds : [...fallbackAtAppend.requiredSinks],
          options,
        )
        rememberStoredReport(stored)
        const fallback = pendingFallbackNotifications.get(safeEvent.id)
        if (fallback !== undefined) await restoreFallbackProgress(safeEvent.id, fallback)
        return stored
      },
      appendTimeoutMs: NOTIFICATION_STORE_TIMEOUT_MS,
      isPersistenceFailure: (error) => {
        return (
          isNotificationPersistenceError(error) ||
          error instanceof SyntaxError ||
          (error instanceof Error && error.message === 'notification_store_invalid')
        )
      },
      deliver: async (eventToDeliver, track) => {
        const fallback = pendingFallbackNotifications.get(eventToDeliver.id)
        if (fallback === undefined) {
          try {
            const result = await dispatcher.deliver(eventToDeliver, { track })
            rememberReportDelivery(eventToDeliver.id, result)
            return result
          } catch (error) {
            const partial = notificationDeliveryFailureResult(error)
            rememberReportDelivery(eventToDeliver.id, {
              delivered: partial.delivered,
              queued: partial.queued,
            })
            throw error
          }
        }
        fallback.inProgress = true
        try {
          const completedSinks = new Map<string, 'delivered' | 'queued'>()
          for (const sinkId of fallback.delivered) completedSinks.set(sinkId, 'delivered')
          for (const sinkId of fallback.queued) completedSinks.set(sinkId, 'queued')
          const result = await dispatcher.deliver(eventToDeliver, {
            track,
            progressObserver: createFallbackProgressObserver(eventToDeliver.id, fallback),
            completedSinks,
            sinkIds: fallback.requiredSinks,
          })
          rememberReportDelivery(eventToDeliver.id, result)
          if (track) {
            await markFallbackDeliveries(eventToDeliver.id, result, false)
            fallback.inProgress = fallback.inFlightSinks.size > 0
          }
          return result
        } catch (error) {
          if (track) {
            const partial = notificationDeliveryFailureResult(error)
            rememberReportDelivery(eventToDeliver.id, {
              delivered: partial.delivered,
              queued: partial.queued,
            })
            await markFallbackDeliveries(eventToDeliver.id, partial, false)
            fallback.inProgress = fallback.inFlightSinks.size > 0
          }
          throw error
        }
      },
      onPersistenceFailure: async () => {
        // journal を読めていない間は退避先がない。読めない journal を空の集合で上書きしない
        if (!(await ensureFallbackJournalLoaded())) throw createNotificationPersistenceError()
        const existing = pendingFallbackNotifications.get(safeEvent.id)
        // この呼び出しで初めて fallback を登録した場合のみ記憶し、journal 保存失敗時に巻き戻せるようにする
        let addedFallback: PendingFallbackNotification | undefined
        if (existing !== undefined) {
          if (
            existing.event.kind !== safeEvent.kind ||
            existing.event.title !== safeEvent.title ||
            existing.event.body !== safeEvent.body
          ) {
            throw new Error('notification_id_conflict')
          }
          existing.retainForRetry ||= retain
          // requiredSinks は受付時に決めた義務。現在の登録 sink で追加しない
          seedFallbackWithCachedReport(existing, knownReport)
        } else {
          const bytes = fallbackEventBytes(safeEvent)
          if (
            pendingFallbackNotifications.size < MAX_PENDING_FALLBACK_NOTIFICATION_COUNT &&
            pendingFallbackNotificationBytes + bytes <= MAX_PENDING_FALLBACK_NOTIFICATION_BYTES
          ) {
            const fallback: PendingFallbackNotification = {
              event: safeEvent,
              retainForRetry: retain,
              requiredSinks: new Set(dispatcher.sinkIds),
              delivered: new Set(),
              queued: new Set(),
              unitPlanHashes: new Map(),
              completedUnitIndexes: new Map(),
              attempts: 0,
              retryAtMs: 0,
              inFlightSinks: new Set(),
              inProgress: false,
              bytes,
            }
            seedFallbackWithCachedReport(fallback, knownReport)
            pendingFallbackNotifications.set(safeEvent.id, fallback)
            pendingFallbackNotificationBytes += bytes
            addedFallback = fallback
          } else {
            logSafe({
              type: 'notification_fallback_capacity_exceeded',
              notificationId: safeEvent.id,
              kind: safeEvent.kind,
            })
          }
        }
        logSafe({
          type: 'notification_store_write_failed',
          notificationId: safeEvent.id,
          kind: safeEvent.kind,
        })
        if (!pendingFallbackNotifications.has(safeEvent.id)) {
          throw createNotificationPersistenceError()
        }
        if (!(await persistFallbackJournal(safeEvent.id, safeEvent.kind))) {
          // journal 保存が拒否されたら、追加したばかりの record を巻き戻す。集合に残したままにすると
          // 以降の全件 replace ごとに混ざり、他の収容可能なイベントの保存まで恒久的に失敗させる
          if (
            addedFallback !== undefined &&
            pendingFallbackNotifications.get(safeEvent.id) === addedFallback
          ) {
            pendingFallbackNotifications.delete(safeEvent.id)
            pendingFallbackNotificationBytes -= addedFallback.bytes
          }
          throw createNotificationPersistenceError()
        }
      },
      markFallbackDeliveries: (result) => {
        return markFallbackDeliveries(safeEvent.id, result)
      },
      isStopped: () => {
        return deps.stopSignal.aborted
      },
    })
  }

  async function markFallbackDeliveries(
    eventId: string,
    result: NotificationDeliveryResult,
    clearInProgress = true,
  ) {
    const fallback = pendingFallbackNotifications.get(eventId)
    const allowed = new Set(notificationDispatcher?.sinkIds ?? [])
    for (const sinkId of result.delivered) {
      if (allowed.has(sinkId)) fallback?.delivered.add(sinkId)
    }
    for (const sinkId of result.queued) {
      if (allowed.has(sinkId)) fallback?.queued.add(sinkId)
    }
    rememberReportDelivery(eventId, result)

    if (fallback !== undefined) {
      if (clearInProgress) fallback.inProgress = fallback.inFlightSinks.size > 0
      // 失敗した sink があれば最初の失敗から backoff を置き、1 秒ごとの worker が即座に再試行しない
      if (result.failed.length > 0) {
        scheduleFallbackRetry(fallback)
      } else {
        fallback.attempts = 0
        fallback.retryAtMs = 0
      }
      await persistFallbackJournal(eventId, fallback.event.kind)
    }
  }

  async function deliverReport(
    name: string,
    text: string,
    eventId: string,
    kind: 'task-report' | 'task-abort',
    sourceItemIds?: readonly string[],
  ) {
    await deliverNotification(
      {
        id: eventId,
        kind,
        createdAtMs: nowMs(),
        title: kind === 'task-report' ? `task[${name}] の報告` : null,
        body: text,
        ...(sourceItemIds === undefined ? {} : { sourceItemIds }),
      },
      { retainForRetry: true },
    )
  }

  async function releaseReport(eventId: string) {
    const fallback = pendingFallbackNotifications.get(eventId)
    if (fallback !== undefined) {
      fallback.retainForRetry = false
      await persistFallbackJournal(eventId, fallback.event.kind)
    }
    cachedReportNotifications.delete(eventId)
    // history の pin と redaction の下限は別々に解除する。片方が失敗しても他方は解除し、
    // 残った分は保持期間（どちらも 180 日）で回収される
    const failed = (
      await Promise.allSettled([
        notificationStore?.releaseForRetry(eventId),
        reportFloorStore?.release(eventId),
      ])
    ).find((outcome) => {
      return outcome.status === 'rejected'
    })
    if (failed?.status === 'rejected') throw failed.reason
  }

  async function deliverProgress(text: string, eventId: string) {
    await deliverNotification({
      id: eventId,
      kind: 'progress',
      createdAtMs: nowMs(),
      title: null,
      body: text,
    })
  }

  // loop の通知は main 会話へ注入済みの内容の写し。履歴または fallback journal へ永続受付できた時点で
  // loop 側の配送は完了とし、sink 別の未配送は outbox・fallback の再試行へ委ねる。永続受付できなかった
  // 失敗だけを呼び出し側へ返し、loop が通知を送信済みにせず再試行できるようにする
  async function deliverLoopNotice(
    text: string,
    eventId: string,
    sourceItemIds?: readonly string[],
  ) {
    try {
      await deliverNotification({
        id: eventId,
        kind: 'loop',
        createdAtMs: nowMs(),
        title: null,
        body: text,
        ...(sourceItemIds === undefined ? {} : { sourceItemIds }),
      })
    } catch (error) {
      if (!isNotificationDeliveryIncomplete(error)) throw error
      logSafe({ type: 'loop_notice_delivery_deferred', notificationId: eventId })
    }
  }

  async function retryPendingNotifications() {
    while (!deps.stopSignal.aborted) {
      try {
        if (
          notificationStore !== undefined &&
          notificationDispatcher !== undefined &&
          (await ensureFallbackJournalLoaded())
        ) {
          // 保存に失敗した journal は、成功するまで毎周回再保存する（record は破棄しない）
          if (notificationFallbackJournalDirty) await persistFallbackJournal()
          const fallbackEntries = [...pendingFallbackNotifications.entries()]
          const previousCursorIndex = fallbackEntries.findIndex(([eventId]) => {
            return eventId === fallbackRetryCursor
          })
          const startIndex =
            fallbackEntries.length === 0 || previousCursorIndex < 0
              ? 0
              : (previousCursorIndex + 1) % fallbackEntries.length
          const rotatedEntries = [
            ...fallbackEntries.slice(startIndex),
            ...fallbackEntries.slice(0, startIndex),
          ]
          for (const [eventId, fallback] of rotatedEntries
            .filter(([, candidate]) => {
              // 失敗後の backoff が明けるまで再試行しない
              if ((candidate.retryAtMs ?? 0) > nowMs()) return false
              // 1sinkのattemptがhangしても他sinkのretryを止めない。required sinks全体が
              // in-flightの時のみskipする
              if (candidate.inFlightSinks.size === 0) return !candidate.inProgress
              return (
                !candidate.inProgress ||
                [...candidate.requiredSinks].some((sinkId) => {
                  return !candidate.inFlightSinks.has(sinkId)
                })
              )
            })
            .slice(0, 25)) {
            if (deps.stopSignal.aborted) return
            fallbackRetryCursor = eventId
            fallback.inProgress = true
            // retry worker は progressObserver を持たず、配送結果から直接 fallback progress を
            // 更新する。path1 observer の帰属は dispatcher の sink 単位排他で担保されるため、
            // coordination 用の generation は持たない
            try {
              const registered = new Set(notificationDispatcher.sinkIds)
              const isComplete = sinkCompletionCheck(fallback)

              // 義務は受付時に決まっている。登録されている sink のうち義務を負うものだけを配送し、
              // 登録されていない（縮退・設定削除中の）sink の義務は保持して期限まで待つ
              if (
                fallback.inFlightSinks.size === 0 &&
                [...fallback.requiredSinks]
                  .filter((sinkId) => {
                    return registered.has(sinkId)
                  })
                  .every(isComplete)
              ) {
                fallback.inProgress = false
                // 成功済み配送をhistory rowに反映してからjournalを破棄する。先に破棄すると
                // 通常outboxが配送済み通知をpendingとみなし、二重配送する
                await restoreFallbackProgress(eventId, fallback)
                await expireDormantFallbackSinks(eventId, fallback, registered)
                if ([...fallback.requiredSinks].every(isComplete)) {
                  await forgetFallbackNotification(eventId, fallback)
                }
                continue
              }
              // history へ書く前に、保存済みの行を現在の秘密設定と整合させる。行がすでにあり
              // 本文の伏せ字が異なると append が ID 衝突になり、この通知が永久に回収されない
              const redactedFallbackEvent = redactStoredEvent(fallback.event)
              const reconciledRow =
                await notificationStore.reconcileStoredEvent(redactedFallbackEvent)
              if (deps.stopSignal.aborted) {
                fallback.inProgress = fallback.inFlightSinks.size > 0
                return
              }
              const historyEvent =
                reconciledRow === undefined
                  ? redactedFallbackEvent
                  : {
                      ...redactedFallbackEvent,
                      title: reconciledRow.title,
                      body: reconciledRow.body,
                    }
              await adoptFallbackEvent(eventId, fallback, historyEvent)
              if (
                (await deliverStoredFallback(
                  await notificationStore.append(historyEvent, [...fallback.requiredSinks], {
                    retainForRetry: fallback.retainForRetry,
                  }),
                  eventId,
                  fallback,
                )) === 'stopped'
              ) {
                return
              }
            } catch {
              // 保存・配送障害は backoff を置いて次回の bounded retry で再試行する。本文と例外内容は記録しない
              fallback.inProgress = fallback.inFlightSinks.size > 0
              scheduleFallbackRetry(fallback)
            }
          }
          if (deps.stopSignal.aborted) return
          if (
            (await redeliverPending(
              await notificationDispatcher.pending(
                25,
                new Set(pendingFallbackNotifications.keys()),
              ),
            )) === 'stopped'
          ) {
            return
          }
        }
      } catch {
        logSafe({ type: 'notification_retry_failed' })
      }

      try {
        await deps.sleep(1_000, deps.stopSignal)
      } catch {
        if (deps.stopSignal.aborted) return
        throw new Error('notification_retry_sleep_failed')
      }
    }
  }

  async function history(
    cursor: Parameters<ReturnType<typeof createNotificationStore>['history']>[0],
    limit: Parameters<ReturnType<typeof createNotificationStore>['history']>[1],
  ) {
    const history = await notificationStore.history(cursor, limit)
    // 保存済み本文は登録時の redaction 設定で伏せられている。秘密の設定が増えたあとでも
    // Paseo への公開境界では現在の redactor で伏せ直して漏らさない。伏せ字は元の値より長く
    // なり得るので、伏せ直した後も title・body の上限（provider が検証する値）に収める。
    // 上限を超えたまま渡すと provider が page 全体を無効とし、cursor が進まなくなる
    return {
      ...history,
      events: history.events.map((event) => {
        return {
          ...event,
          title:
            event.title === null ? null : truncateNotificationTitle(redactor.redact(event.title)),
          body: truncateNotificationBody(redactor.redact(event.body)),
        }
      }),
    }
  }

  await ensureFallbackJournalLoaded()
  const notificationDispatcher = createNotificationDispatcher({
    sinks: [
      ...deps.sinks,
      {
        id: 'paseo',
        delivery: 'durable-queue' as const,
        deliver: async (event: NotificationEvent) => {
          if (notificationStore === undefined) {
            throw new Error('notification_store_unavailable')
          }
          // fallback journal に受付時の配送義務がある通知は、その requiredSinks で履歴行を作る。
          // 現在の登録 sink で義務を増やさない（Paseo-only で受け付けた通知が、後から有効化した
          // Discord へ outbox 経由で送られる）
          const fallback = pendingFallbackNotifications.get(event.id)
          await notificationStore.append(
            event,
            fallback === undefined
              ? (notificationDispatcher?.sinkIds ?? [])
              : [...fallback.requiredSinks],
          )
        },
      },
    ],
    tracker: notificationStore,
    nowMs,
    sinkTimeoutMs: deps.sinkTimeoutMs ?? NOTIFICATION_SINK_TIMEOUT_MS,
    trackerTimeoutMs: NOTIFICATION_STORE_TIMEOUT_MS,
    log: logSafe,
  })

  return {
    deliverReport,
    releaseReport,
    deliverProgress,
    deliverLoopNotice,
    retryPendingNotifications,
    history,
  }
}
