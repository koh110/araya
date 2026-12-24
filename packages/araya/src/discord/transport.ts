// Discord を 1 つの transport adapter として実装する file。process の組み立て
// （prepare → createAppHost → start → runtime の呼び出し順）は src/main.ts（composition root）
// が所有し、ここは Discord 固有の prepare（config・unit・state の検証と core port の
// 組み立て）と run（gateway・handlers・backfill・CLI control・shutdown loop）だけを持つ。
// logger・lock・signal・plugin の registry は src/main.ts（composition root）が所有する。
// この file は Discord plugin（createDiscordPlugin）を 1 つ定義するだけで、main の組み立て手順
// （prepare → createAppHost → start → runtime）は transport が何を問わず同じまま。
//
// log type 名・shutdown 順序・終了 code は transport 移管前と同一動作を保つ

import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  collectSecretValues,
  countRedactionMarkers,
  createRedactor,
} from '../infrastructure/redaction.ts'
import { dataDirHash, discordUnitName } from '../infrastructure/systemd.ts'
import { withBudget } from '../infrastructure/budget.ts'
import { createFrontendBridge, frontendBridgeErrorCode } from '../frontend/bridge.ts'
import { openWorkGroupStore } from '../agent/work-groups.ts'
import {
  answerDecisionInboxQuestion,
  archiveDecisionInboxItem,
  listPaseoDecisionInbox,
  listPaseoDecisionInboxArchive,
} from '../decision-inbox.ts'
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
  type NotificationSinkProgress,
} from '../notifications/delivery.ts'
import {
  createNotificationFallbackJournal,
  type NotificationFallbackRecord,
} from '../notifications/fallback-store.ts'
import { createReportFloorStore } from '../notifications/floor-store.ts'
import { createNotificationStore, type StoredNotification } from '../notifications/store.ts'
import { isFrontendBridgeEnabled, loadDiscordConfig, type DiscordConfig } from './config.ts'
import {
  CHAT_SHUTDOWN_ABANDONED_REPLY,
  CHAT_SHUTDOWN_UNPROCESSED_REPLY,
  CHAT_UNAVAILABLE_REPLY,
  createDiscordChatHandler,
  splitDiscordChatReply,
  type DiscordChatMessage,
} from './chat.ts'
import { ARAYA_SLASH_COMMANDS, SESSION_COMMAND_NAME, validateArayaSlashCommands } from './slash.ts'
import type { MissionEntryFactory } from '../core/mission-entry.ts'
import { CLI_CONTROL_POLL_MS, createCliControlLoop } from './cli-control.ts'
import type { PreparedProcess, ProcessContext, ProcessRuntime, TransportPlugin } from '../main.ts'
import type { ObservationDependencies } from '../loop/observe.ts'
import {
  loopStateFilePath,
  readLoopState,
  readLoopStateJson,
  replaceLoopStateJson,
} from '../loop/store.ts'
import {
  createDiscordGateway,
  type DiscordGateway,
  type DiscordGatewayHandlers,
} from './gateway.ts'
import {
  isDiscordMessageIdNewer,
  canAdvanceCursorPast,
  idsBehindCursor,
  newState,
  noteDiscordSeenMessageId,
  readDiscordBotState,
  writeDiscordBotState,
  type DiscordBotState,
} from './state.ts'
import { runDiscordRestartBackfill } from './backfill.ts'
import {
  discordRestartStartedText,
  postDiscordRestartNotice,
  type RestartNoticeFetch,
} from './restart-notice.ts'

const DEFAULT_POLL_MS = 5_000
const FRONTEND_BRIDGE_START_TIMEOUT_MS = 5_000
// durable task report の event ID（agent/host.ts の reportEventId）。32 桁の 16 進数を持つ
const REPORT_EVENT_ID_PATTERN = /^araya-report-([0-9a-f]{32})$/u
const NOTIFICATION_SINK_TIMEOUT_MS = 5_000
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
// #36: shutdown は budget 付きで進める。unit の TimeoutStopSec=30 に収まる合計にする（越えた分は SIGKILL になり、
// 残留 lock（#37）と message を受信できない時間を増やす）。drain を無制限に待つことが 67 s の取りこぼしの一方の要因だった
export const SHUTDOWN_WAIT_MS = {
  // loop 判断 run。判断 state は durable なので、待てなくても次の tick で resume する
  loopMs: 5_000,
  // notification retry worker は gateway/store I/O を含むため、短い budget で待って先へ進む
  notificationRetryMs: 1_000,
  // 受理済みの conversation turn と reply 送信
  drainMs: 10_000,
  // drain を待たずに置き去りにすると決めたとき、置き去り notice の送信を待つ上限（gateway を閉じる前に送る）
  drainNoticeMs: 2_000,
  // gateway close
  gatewayMs: 5_000,
  // agent session close
  sessionMs: 5_000,
} as const
// drain の待ちと置き去り notice は同じ shutdown で両方は走らない（待つ / 待たない のどちらか一方）。
// だから total は drain と drainNotice の max。unit の TimeoutStopSec と launcher の stop wait はこの total に
// 締めている（infrastructure/child-launcher.test.ts の invariant）
export const SHUTDOWN_BUDGET_TOTAL_MS =
  SHUTDOWN_WAIT_MS.loopMs +
  SHUTDOWN_WAIT_MS.notificationRetryMs +
  Math.max(SHUTDOWN_WAIT_MS.drainMs, SHUTDOWN_WAIT_MS.drainNoticeMs) +
  SHUTDOWN_WAIT_MS.gatewayMs +
  SHUTDOWN_WAIT_MS.sessionMs
type DiscordShutdownWaits = { [key in keyof typeof SHUTDOWN_WAIT_MS]: number }

// #69: 実行中の conversation turn を drain budget だけ待って救えるのは「終わりかけの turn」だけ。
// production の discord.log で置き去りにした turn の経過時間は 2026-11-24〜11-29 の 14 件で
// 5,705〜60,684 s（中央値 5,753 s）で、budget を延らせても終われない。これ以上続いている turn は
// 待たずに置き去りにし、resume（durable run の resume と backfill）に任せる
export const SHUTDOWN_DRAIN_GIVE_UP_AFTER_MS = 20_000
// env で上から押すときの上限。これを超えると「常に budget を使い切る」になるのでここで止める
export const SHUTDOWN_DRAIN_GIVE_UP_MAX_MS = 5 * 60_000
// bot process に渡す設定名。systemd unit の Environment= は `araya discord install` が ARAYA_DISCORD_* を unit に
// 書かない設計なので、`systemctl edit --user <unit>` の drop-in で渡す（runner の allowlist を通る）
const SHUTDOWN_DRAIN_GIVE_UP_ENV_NAME = 'ARAYA_DISCORD_SHUTDOWN_GIVE_UP_MS'

// env が読める形の shutdown policy。不正値は default に落として起動は止めない（log に source を出す）
export function shutdownDrainGiveUpAfterMs(env: Readonly<Record<string, string | undefined>>): {
  giveUpAfterMs: number
  source: 'default' | 'env' | 'env_clamped' | 'env_invalid'
} {
  const raw = env[SHUTDOWN_DRAIN_GIVE_UP_ENV_NAME]

  if (raw === undefined || raw === '') {
    return { giveUpAfterMs: SHUTDOWN_DRAIN_GIVE_UP_AFTER_MS, source: 'default' }
  }

  const parsed = Number(raw)

  if (!Number.isFinite(parsed) || parsed < 0) {
    return { giveUpAfterMs: SHUTDOWN_DRAIN_GIVE_UP_AFTER_MS, source: 'env_invalid' }
  }

  if (parsed > SHUTDOWN_DRAIN_GIVE_UP_MAX_MS) {
    return { giveUpAfterMs: SHUTDOWN_DRAIN_GIVE_UP_MAX_MS, source: 'env_clamped' }
  }

  return { giveUpAfterMs: Math.floor(parsed), source: 'env' }
}

export type DiscordChatPending = { queued: number; processing: number; elapsedMs: number | null }

// drain を待つか置き去りにするかの判定。実行中の turn が無いなら待つ（queue を閉じる側の notice 送信は待つ）
export function decideChatDrainWait(
  pending: DiscordChatPending,
  giveUpAfterMs: number,
): { wait: boolean; reason: 'no_turn' | 'turn_within_give_up' | 'turn_too_old' } {
  if (pending.processing === 0) {
    return { wait: true, reason: 'no_turn' }
  }

  if (pending.elapsedMs !== null && pending.elapsedMs > giveUpAfterMs) {
    return { wait: false, reason: 'turn_too_old' }
  }

  return { wait: true, reason: 'turn_within_give_up' }
}

// CLI の control request を bot 内部で処理するときの user 識別子（Discord の user ではない。log と session に残す name）
const CLI_CONTROL_USER = 'cli'

// main の deps（dataDir・env・log・nowMs・sleep・stopSignal・createChatSession）之外の
// Discord 固有 knobs。plugin options として main に渡され、createDiscordPlugin が受け取る。
// process 単位の値は ProcessContext（main が組み立てて渡す）から来るのでここには持たない
export type DiscordPluginOptions = {
  // Discordを使わず、同じmain sessionをPaseo Bridgeだけで公開する foreground mode。
  paseoOnly?: boolean
  // systemd の unit として起動したことを確かめる。foreground（araya discord run）と test では false を渡す
  verifyUnit?: boolean
  pollMs?: number
  frontendBridgeStartTimeoutMs?: number
  // fallback journal の再試行 backoff の初項（ms）。既定 15000。test で短くする
  notificationRetryBackoffMs?: number
  // 通知投稿の REST fetch を test で差し替える。既定は global fetch
  fetch?: RestartNoticeFetch
  frontendBridgeFactory?: typeof createFrontendBridge
  notificationStoreFactory?: typeof createNotificationStore
  notificationFallbackJournalFactory?: typeof createNotificationFallbackJournal
  reportFloorStoreFactory?: typeof createReportFloorStore
  // Mission の入口（HOOT 専用 routing）。未設定なら全 message が Main 会話へ行く従来の挙動
  missionEntryFactory?: MissionEntryFactory<DiscordChatMessage>
  createGateway?: (
    config: DiscordConfig,
    handlers: DiscordGatewayHandlers,
  ) => Promise<DiscordGateway>
  // test で shutdown budget を短くする。既定は SHUTDOWN_WAIT_MS（production 値）
  shutdownWaits?: Partial<DiscordShutdownWaits>
  // loop の poll 間隔（test で短くする）。既定 60000
  loopPollMs?: number
  // CLI の control request を拾う poll 間隔（test で短くする）。既定 1000
  cliControlPollMs?: number
  // loop 観測の command 実行（test で fake を入れる）。既定は runBoundedCommand での gh 実行
  loopRunCommand?: ObservationDependencies['runCommand']
  loopObservationTimeoutMs?: number
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

// systemd unit process であることを INVOCATION_ID と cgroup で確かめる
async function verifyDiscordUnit(
  expectedUnit: string,
  env: Readonly<Record<string, string | undefined>>,
) {
  const invocationId = env.INVOCATION_ID ?? ''

  if (invocationId === '') {
    throw Object.assign(
      new Error(
        'discord_unit_unverified: INVOCATION_ID がありません。systemd の unit として起動するか、foreground では araya discord run を使ってください',
      ),
      { code: 'discord_unit_unverified' },
    )
  }

  const cgroup = await fs.promises.readFile('/proc/self/cgroup', 'utf8')
  const lines = cgroup.trim().split(/\r?\n/u)
  const unitPathValue =
    lines
      .map((line) => {
        return line.split(':').at(-1) ?? ''
      })
      .filter((value) => {
        return value !== ''
      })
      .at(-1) ?? ''
  const unitName = path.posix.basename(unitPathValue)

  if (unitName !== expectedUnit) {
    throw Object.assign(
      new Error(`discord_unit_unverified: unit の名前が一致しません（期待 ${expectedUnit}）`),
      {
        code: 'discord_unit_unverified',
      },
    )
  }
}

// budget 付き待機は infrastructure/budget.ts の shared helper を使う
// （app/host.ts の shutdown と同一 semantics: budget 超過で timeout、task の throw は failed）
const waitWithBudget = withBudget

function withinTransportTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutError: () => Error = () => {
    return new Error('notification_transport_timeout')
  },
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<T>((_resolve, reject) => {
    timer = setTimeout(() => {
      return reject(timeoutError())
    }, timeoutMs)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

// Discord plugin。main.ts の registry（TRANSPORT_PLUGINS）から transport 名で読み込まれ、
// ProcessContext（main が所有する logger・lock・signal 込みの process 値）と options（knobs）で
// 生成する。prepare で確定した値（config・state など）を run で共有する
export function createDiscordPlugin(
  ctx: ProcessContext,
  options: DiscordPluginOptions = {},
): TransportPlugin {
  // prepare で確定する値（run でも使う）。ctx は prepare / run の最初に受け取ったものを指す
  let processCtx: ProcessContext
  let config: DiscordConfig
  let state: DiscordBotState
  let paseoOnlyMode = options.paseoOnly === true
  let unit = ''
  let readyId = ''
  let redactor = createRedactor(collectSecretValues(ctx.env))
  let notificationDispatcher: ReturnType<typeof createNotificationDispatcher> | undefined
  let notificationStore: ReturnType<typeof createNotificationStore> | undefined
  let notificationFallbackJournal: ReturnType<typeof createNotificationFallbackJournal> | undefined
  let reportFloorStore: ReturnType<typeof createReportFloorStore> | undefined
  let notificationFallbackJournalLoaded = false
  // journal の保存に失敗した状態。成功するまで retry worker が再保存し、record を破棄しない
  let notificationFallbackJournalDirty = false
  let notificationFallbackJournalLoadFailedLogged = false
  let notificationFallbackJournalLoadTask: Promise<boolean> | undefined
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
  let resolveTransportReady: (ready: boolean) => void = () => {}
  let transportReady = new Promise<boolean>((resolve) => {
    resolveTransportReady = resolve
  })
  let paseoBridgeReady = false
  let nowMs = Date.now
  const waits: DiscordShutdownWaits = { ...SHUTDOWN_WAIT_MS, ...options.shutdownWaits }
  const shutdownPolicy = shutdownDrainGiveUpAfterMs(ctx.env)
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS

  const chatHandlerRef: { current: ReturnType<typeof createDiscordChatHandler> | null } = {
    current: null,
  }
  const missionEntryRef: {
    current: ReturnType<MissionEntryFactory> extends Promise<infer T> ? T : never
  } = {
    current: null,
  }
  // report の deliver は gateway 作成後でないと送れないので、late binding で参照する。
  // 作成失敗時は reject とし、配送待ちの reporter が close を止めない
  type GatewaySettlement = { ok: true; gateway: DiscordGateway } | { ok: false; error: Error }
  let settleGatewayReady: (settlement: GatewaySettlement) => void = () => {}
  let gatewayReady: Promise<GatewaySettlement>

  function resetGatewayReady() {
    gatewayReady = new Promise<GatewaySettlement>((resolve) => {
      settleGatewayReady = resolve
    })
  }

  resetGatewayReady()

  function logSafe(entry: Record<string, unknown>) {
    processCtx.log(entry)
  }

  function logError(type: string, error: unknown, extra: Record<string, unknown> = {}) {
    logSafe({ type, ...extra, message: redactor.redact(errorMessage(error)).slice(0, 500) })
  }

  function toFallbackJournalRecord(
    fallback: PendingFallbackNotification,
  ): NotificationFallbackRecord {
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
    }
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
        const records = await withinTransportTimeout(journal.load(), NOTIFICATION_SINK_TIMEOUT_MS)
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
          const bytes = fallbackEventBytes(record.event)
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
            bytes,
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
        NOTIFICATION_SINK_TIMEOUT_MS,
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

  function discordNonce(eventId: string, chunkIndex: number) {
    const suffix = chunkIndex === 0 ? '' : `-${chunkIndex.toString(36)}`
    // 旧版は durable task report の event ID（araya-report-<16 進 8 桁>）をそのまま nonce にしていた。
    // event ID は衝突しにくい 32 桁になったが、更新を挟んだ再送でも Discord の nonce による重複抑止が
    // 効くよう、先頭 8 桁を使った旧版と同じ nonce を送る
    const report = REPORT_EVENT_ID_PATTERN.exec(eventId)

    if (report?.[1] !== undefined) return `araya-report-${report[1].slice(0, 8)}${suffix}`

    const candidate = `${eventId}${suffix}`

    if (candidate.length <= 25) return candidate

    const digest = createHash('sha256').update(eventId).digest('hex').slice(0, 20)
    return `${digest}${suffix}`.slice(0, 25)
  }

  function discordNotificationPlan(event: NotificationEvent) {
    const content = [event.title, event.body]
      .filter((part) => {
        return part !== null && part !== ''
      })
      .join('\n')
    const chunks = splitDiscordChatReply(redactor.redact(content))
    return { chunks, planHash: createHash('sha256').update(JSON.stringify(chunks)).digest('hex') }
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
    const baseMs =
      typeof options.notificationRetryBackoffMs === 'number' &&
      Number.isFinite(options.notificationRetryBackoffMs) &&
      options.notificationRetryBackoffMs > 0
        ? options.notificationRetryBackoffMs
        : 15_000
    fallback.retryAtMs =
      nowMs() + Math.min(60 * 60 * 1000, baseMs * 2 ** Math.min(fallback.attempts - 1, 8))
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
    const previousPlanHash = fallback.unitPlanHashes.get('discord')
    if (allowed.has('discord') && previousPlanHash !== undefined) {
      const currentPlanHash = discordNotificationPlan(fallback.event).planHash
      if (previousPlanHash !== currentPlanHash) {
        fallback.unitPlanHashes.set('discord', currentPlanHash)
        fallback.completedUnitIndexes.set('discord', new Set())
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

  async function deliverDiscordNotification(
    event: NotificationEvent,
    progress: NotificationSinkProgress,
  ) {
    if (notificationStore === undefined) throw new Error('notification_store_unavailable')
    const settlement = await gatewayReady
    if (!settlement.ok) throw settlement.error

    const { chunks, planHash } = discordNotificationPlan(event)
    const completedUnits = (await progress.prepareUnitPlan?.(planHash)) ?? progress.completedUnits

    for (let index = completedUnits; index < chunks.length; index += 1) {
      const chunk = chunks[index]
      if (chunk === undefined) continue
      await settlement.gateway.sendText(chunk, discordNonce(event.id, index))
      await progress.markUnitDelivered(index)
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

  function redactStoredEvent(event: NotificationEvent): NotificationEvent {
    return {
      ...event,
      title: event.title === null ? null : truncateNotificationTitle(redactor.redact(event.title)),
      body: truncateNotificationBody(redactor.redact(event.body)),
    }
  }

  // field の候補から redaction マーカーが最も多いものを選ぶ。同数は下限（retained）を優先する。通常の retry では
  // 下限と incoming は同一内容で挙動は変わらず、秘密設定の追加と削除が同時に起きて数が揃っても、すでに伏せた
  // 範囲を失わない。retained 同士の同数は先に並べた側（floor）を残す
  function strongestRedactedField<T extends string | null>(retained: readonly T[], incoming: T): T {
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
  ): NotificationEvent {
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
  async function withReportFloor<T>(operation: Promise<T>): Promise<T> {
    try {
      return await withinTransportTimeout(operation, NOTIFICATION_SINK_TIMEOUT_MS)
    } catch (error) {
      if (error instanceof Error && error.message === 'notification_id_conflict') throw error
      throw createNotificationPersistenceError()
    }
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
    const journalReady = await ensureFallbackJournalLoaded()
    const redactedEvent = redactStoredEvent(event)
    const existingFallback = journalReady
      ? pendingFallbackNotifications.get(redactedEvent.id)
      : undefined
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
          NOTIFICATION_SINK_TIMEOUT_MS,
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
    const createdAtMs =
      pinnedReport?.createdAtMs ??
      existingFallback?.event.createdAtMs ??
      knownReport?.event.createdAtMs ??
      floor?.createdAtMs ??
      redactedEvent.createdAtMs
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
        : { ...floorEvent, createdAtMs }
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
      appendTimeoutMs: NOTIFICATION_SINK_TIMEOUT_MS,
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
        // observer の帰属は event×sink 単位の排他で担保する。dispatcher は同一 (event, sink) の
        // attempt を最大1つだけ走らせ、settlement callback は attempt の slot 解放前に必ず発火する
        // ため、遅延 settle した callback も当該 sink の現行 attempt に帰属する。event 全体の
        // generation で gate すると、retry が走った後に settle する正当な成功や unit 進捗が
        // discard され、journal に配送済み progress が残らなくなる
        const progressObserver: NotificationDeliveryProgressObserver = {
          onAttemptStarted: (sinkId) => {
            fallback.inFlightSinks.add(sinkId)
          },
          onAttemptSettled: async (sinkId, outcome) => {
            fallback.inFlightSinks.delete(sinkId)
            if (outcome === 'delivered') fallback.delivered.add(sinkId)
            if (outcome === 'queued') fallback.queued.add(sinkId)
            if (fallback.inFlightSinks.size === 0) fallback.inProgress = false
            await persistFallbackJournal(eventToDeliver.id, fallback.event.kind)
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
              if (!(await persistFallbackJournal(eventToDeliver.id, fallback.event.kind))) {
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
            if (!(await persistFallbackJournal(eventToDeliver.id, fallback.event.kind))) {
              throw createNotificationPersistenceError()
            }
          },
        }
        try {
          const completedSinks = new Map<string, 'delivered' | 'queued'>()
          for (const sinkId of fallback.delivered) completedSinks.set(sinkId, 'delivered')
          for (const sinkId of fallback.queued) completedSinks.set(sinkId, 'queued')
          const result = await dispatcher.deliver(eventToDeliver, {
            track,
            progressObserver,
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
        return processCtx.stopSignal.aborted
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
    const outcomes = await Promise.allSettled([
      notificationStore?.releaseForRetry(eventId),
      reportFloorStore?.release(eventId),
    ])
    const failed = outcomes.find((outcome) => {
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

  async function prepare(ctx: ProcessContext): Promise<PreparedProcess> {
    processCtx = ctx
    const dataDir = ctx.dataDir
    nowMs = ctx.nowMs
    let paseoOnly = paseoOnlyMode
    const bridgeEnabled = isFrontendBridgeEnabled(ctx.env)
    const disabledConfig: DiscordConfig = {
      botToken: '',
      applicationId: '',
      guildId: '',
      channelId: '',
      allowedUserIds: [],
    }

    if (paseoOnly) {
      // Discord専用handlerの共通queue/control codeを再利用するための無効な値。
      // Paseo-only modeではDiscord Gatewayを生成せず、Discord message admissionも呼ばない。
      config = disabledConfig
    } else {
      let source: Awaited<ReturnType<typeof loadDiscordConfig>> | undefined
      try {
        source = await loadDiscordConfig(dataDir, ctx.env)
      } catch (error) {
        logError('discord_config_failed', error)
        if (!bridgeEnabled) return { ok: false, exitCode: 1 }
        paseoOnly = true
      }

      if (!paseoOnly && source !== undefined && !source.enabled) {
        logSafe({ type: 'discord_disabled', reason: 'not_configured' })
        if (!bridgeEnabled) return { ok: false, exitCode: 1 }
        paseoOnly = true
      }

      if (paseoOnly) {
        config = disabledConfig
        paseoOnlyMode = true
        logSafe({
          type: 'discord_degraded',
          reason: 'discord_configuration_unavailable',
          paseoBridge: 'configured',
        })
      } else if (source?.enabled === true) {
        config = source.config
      } else {
        return { ok: false, exitCode: 1 }
      }
    }

    // .env から読んだ bot token も ledger、reply、notification の全経路で伏せる
    const secretValues = [...new Set([...collectSecretValues(ctx.env), config.botToken])].filter(
      (value) => {
        return value !== ''
      },
    )
    redactor = createRedactor(secretValues)
    notificationStore = (options.notificationStoreFactory ?? createNotificationStore)(dataDir, {
      nowMs: ctx.nowMs,
    })
    notificationFallbackJournal = (
      options.notificationFallbackJournalFactory ?? createNotificationFallbackJournal
    )(dataDir)
    reportFloorStore = (options.reportFloorStoreFactory ?? createReportFloorStore)(dataDir, {
      nowMs: ctx.nowMs,
    })
    await ensureFallbackJournalLoaded()
    const dataHash = dataDirHash(await fs.promises.realpath(dataDir))
    unit = discordUnitName(dataHash)
    readyId = randomUUID()

    // shutdown budget の実効値を起動ごとに残す。#69 の drain 判定は env で絞れるので、
    // 「今この process が何秒待つつもりか」を log から読めるようにする
    logSafe({
      type: paseoOnly ? 'paseo_only_shutdown_budget' : 'discord_shutdown_budget',
      notificationRetryMs: waits.notificationRetryMs,
      drainMs: waits.drainMs,
      drainNoticeMs: waits.drainNoticeMs,
      drainGiveUpAfterMs: shutdownPolicy.giveUpAfterMs,
      giveUpMsSource: shutdownPolicy.source,
      totalMs: SHUTDOWN_BUDGET_TOTAL_MS,
    })

    if (options.verifyUnit !== false) {
      try {
        await verifyDiscordUnit(unit, ctx.env)
      } catch (error) {
        logError('discord_unit_unverified', error)

        return { ok: false, exitCode: 1 }
      }
    }

    if (paseoOnly) {
      state = newState()
    } else {
      try {
        // 旧 version が残した既知 key 以外（通知 retry 用の cursor・backoff など）は state へ引き込まない。
        // ここで log に出すので、次の state 書き込みで file から消える（unknown key を理由に起動は止めない）
        state =
          readDiscordBotState(dataDir, (keys) => {
            logSafe({ type: 'discord_state_extra_keys', keys })
          }) ?? newState()
      } catch (error) {
        logError('discord_state_failed', error)
        if (!bridgeEnabled) return { ok: false, exitCode: 1 }
        paseoOnly = true
        paseoOnlyMode = true
        state = newState()
        logSafe({
          type: 'discord_degraded',
          reason: 'discord_state_unavailable',
          paseoBridge: 'configured',
        })
      }
    }

    // State読み込み後にsinkを確定する。Discord state破損時はPaseo-onlyへ縮退するため、
    // その状態にDiscord sinkを残すと全通知が存在しないGatewayへ配送されて失敗する。
    const sinks = [
      ...(!paseoOnly
        ? [{ id: 'discord', delivery: 'immediate' as const, deliver: deliverDiscordNotification }]
        : []),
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
    ]
    notificationDispatcher = createNotificationDispatcher({
      sinks,
      tracker: notificationStore,
      nowMs: ctx.nowMs,
      sinkTimeoutMs: NOTIFICATION_SINK_TIMEOUT_MS,
      log: logSafe,
    })

    // core port（配送・loop・readiness gate）の組み立て。app host の assembly は
    // main がここから得た port だけで行う。loop のロジック自体は viewer を知らない
    return {
      ok: true,
      redactor,
      core: {
        transport: { deliverReport, deliverProgress, releaseReport },
        // Discord接続成功、またはPaseo Bridge準備完了をtransportReadyとして伝え、coreがloopを自動起動する。
        // Discord障害時もBridgeが利用可能なら共有main sessionとloopを維持する。
        transportReady: async () => {
          return await transportReady
        },
        loop: {
          inject: async (input, reply) => {
            const handler = chatHandlerRef.current

            if (handler === null) {
              throw new Error(
                input.purpose === 'notice'
                  ? 'loop_notice_unavailable: chat handler がまだ ready ではありません'
                  : 'loop_inject_unavailable: chat handler がまだ ready ではありません',
              )
            }

            if (!paseoOnly && !paseoBridgeReady) {
              const settlement = await gatewayReady

              if (!settlement.ok) {
                throw settlement.error
              }
            }

            return await handler.inject(
              {
                content: input.content,
                notice: input.notice,
                requestId: input.requestId,
                purpose: input.purpose,
              },
              async (answerText, answerNonce, sourceItemIds) => {
                await reply(answerText, answerNonce, sourceItemIds)
              },
            )
          },
          pushToViewer: async (text, eventId, sourceItemIds) => {
            // sourceItemIds を落とすと provider 側で transcript item と notification card の
            // 二重投影になる。安定 ID はそのまま伝搬する
            await deliverLoopNotice(text, eventId, sourceItemIds)
          },
          publishNotice: deliverLoopNotice,
          pollMs: options.loopPollMs,
          runCommand: options.loopRunCommand,
          observationTimeoutMs: options.loopObservationTimeoutMs,
        },
      },
    }
  }

  async function run(ctx: ProcessContext, runtime: ProcessRuntime) {
    processCtx = ctx
    const { appHost, started } = runtime
    const dataDir = ctx.dataDir
    const nowMs = ctx.nowMs
    const sleep = ctx.sleep

    if (started.ok) {
      logSafe({ type: 'discord_chat_ready' })
    } else {
      logError('discord_chat_unavailable', started.error)
    }

    if (!paseoOnlyMode && started.ok) {
      chatHandlerRef.current = createDiscordChatHandler({
        config,
        botUserId: '',
        session: started.session,
        dataDir,
        nowMs,
        redactor,
        log: logSafe,
      })
      if (options.missionEntryFactory !== undefined) {
        try {
          missionEntryRef.current = await options.missionEntryFactory({
            dataDir,
            nowMs,
            notify: deliverLoopNotice,
            chatHandle: async (message, reply) => {
              const handler = chatHandlerRef.current
              if (handler !== null) {
                await handler.handle(message, reply)
              }
            },
          })
          missionEntryRef.current?.reconcileLoop.start()
        } catch (error) {
          logError('discord_mission_entry_unavailable', error)
        }
      }
    }

    // 起動通知を「再起動しました」「起動しました」に分ける基準。onReady が state を更新する前の値を使う
    const previousLastReadyAt = state.lastReadyAt

    let frontendBridge: ReturnType<typeof createFrontendBridge> | undefined
    let notificationRetryTask = Promise.resolve()
    let fallbackRetryCursor: string | undefined
    let gatewayConnected = false
    let gatewayConnectCompleted = false
    let shuttingDown = false
    function stopExternalAdmission() {
      shuttingDown = true
      // Bridge 側だけを先に閉じ、loop が停止する前の内部 inject は onQuiesce まで妨げない
      frontendBridge?.stopAccepting()
    }
    if (ctx.stopSignal.aborted) {
      stopExternalAdmission()
    } else {
      ctx.stopSignal.addEventListener('abort', stopExternalAdmission, { once: true })
    }

    async function retryPendingNotifications() {
      while (!ctx.stopSignal.aborted) {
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
                const idleSinks = [...candidate.requiredSinks].filter((sinkId) => {
                  return !candidate.inFlightSinks.has(sinkId)
                })
                return !candidate.inProgress || idleSinks.length > 0
              })
              .slice(0, 25)) {
              if (ctx.stopSignal.aborted) return
              fallbackRetryCursor = eventId
              fallback.inProgress = true
              // retry worker は progressObserver を持たず、配送結果から直接 fallback progress を
              // 更新する。path1 observer の帰属は dispatcher の sink 単位排他で担保されるため、
              // coordination 用の generation は持たない
              try {
                const registered = new Set(notificationDispatcher.sinkIds)
                function isComplete(sinkId: string) {
                  return fallback.delivered.has(sinkId) || fallback.queued.has(sinkId)
                }

                // 義務は受付時に決まっている。登録されている sink のうち義務を負うものだけを配送し、
                // 登録されていない（縮退・設定削除中の）sink の義務は保持して期限まで待つ
                const activeSinks = [...fallback.requiredSinks].filter((sinkId) => {
                  return registered.has(sinkId)
                })
                if (fallback.inFlightSinks.size === 0 && activeSinks.every(isComplete)) {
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
                if (ctx.stopSignal.aborted) {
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
                const stored = await notificationStore.append(
                  historyEvent,
                  [...fallback.requiredSinks],
                  {
                    retainForRetry: fallback.retainForRetry,
                  },
                )
                if (ctx.stopSignal.aborted) {
                  fallback.inProgress = fallback.inFlightSinks.size > 0
                  return
                }
                await restoreFallbackProgress(eventId, fallback)
                if (ctx.stopSignal.aborted) {
                  fallback.inProgress = fallback.inFlightSinks.size > 0
                  return
                }
                try {
                  await markFallbackDeliveries(
                    eventId,
                    await notificationDispatcher.deliver(stored, {
                      sinkIds: fallback.requiredSinks,
                    }),
                  )
                } catch (error) {
                  const partial = notificationDeliveryFailureResult(error)
                  await markFallbackDeliveries(eventId, partial)
                  throw error
                }
                if (![...fallback.requiredSinks].every(isComplete)) {
                  fallback.inProgress = fallback.inFlightSinks.size > 0
                  await persistFallbackJournal(eventId, fallback.event.kind)
                } else {
                  await forgetFallbackNotification(eventId, fallback)
                }
              } catch {
                // 保存・配送障害は backoff を置いて次回の bounded retry で再試行する。本文と例外内容は記録しない
                fallback.inProgress = fallback.inFlightSinks.size > 0
                scheduleFallbackRetry(fallback)
              }
            }
            if (ctx.stopSignal.aborted) return
            const fallbackEventIds = new Set(pendingFallbackNotifications.keys())
            const pending = await notificationDispatcher.pending(25, fallbackEventIds)
            if (ctx.stopSignal.aborted) return
            await Promise.allSettled(
              pending.map(async (event) => {
                const redacted = redactStoredEvent(event)
                let toDeliver = event
                if (redacted.title !== event.title || redacted.body !== event.body) {
                  const reconciled =
                    notificationStore === undefined
                      ? undefined
                      : await notificationStore.reconcileStoredEvent(redacted)
                  toDeliver = reconciled ?? redacted
                }
                // 再 redaction の I/O 中に停止した場合、新しい配送 attempt を始めない
                if (ctx.stopSignal.aborted) return undefined
                return await notificationDispatcher?.deliver(toDeliver)
              }),
            )
          }
        } catch {
          logSafe({ type: 'notification_retry_failed' })
        }

        try {
          await sleep(1_000, ctx.stopSignal)
        } catch {
          if (ctx.stopSignal.aborted) return
          throw new Error('notification_retry_sleep_failed')
        }
      }
    }

    let notificationRetryStarted = false
    function startNotificationRetryWorker() {
      if (notificationRetryStarted) return
      notificationRetryStarted = true
      notificationRetryTask = retryPendingNotifications()
    }

    async function settleNotificationRetryTask() {
      const outcome = await waitWithBudget(notificationRetryTask, waits.notificationRetryMs)
      if (outcome.outcome === 'timeout') {
        logSafe({
          type: 'notification_retry_shutdown_timeout',
          budgetMs: waits.notificationRetryMs,
        })
      } else if (outcome.outcome === 'failed') {
        logSafe({ type: 'notification_retry_shutdown_failed' })
      }
    }

    async function startFrontendBridge(force = false) {
      if (!force && !isFrontendBridgeEnabled(ctx.env)) {
        return false
      }

      const chatSession = appHost.session()

      if (chatSession === null) {
        logSafe({ type: 'frontend_bridge_skipped', reason: 'chat_session_unavailable' })

        return false
      }

      const bridge = (options.frontendBridgeFactory ?? createFrontendBridge)({
        dataDir,
        session: chatSession,
        loopHistory: async () => {
          return (await readLoopState(dataDir)).runs
        },
        loopStateJson: {
          statePath: loopStateFilePath(dataDir),
          read: () => {
            return readLoopStateJson(dataDir)
          },
          write: ({ json, expectedRevision }) => {
            return replaceLoopStateJson(dataDir, json, expectedRevision)
          },
        },
        decisionInbox: async ({ cursor, limit }) => {
          return await listPaseoDecisionInbox(dataDir, { nowMs: Date.now(), cursor, limit })
        },
        decisionInboxArchive: async ({ itemId }) => {
          return await archiveDecisionInboxItem(dataDir, itemId)
        },
        // 回答の自由記述は source に記録する前に秘密を伏せる（Main 会話へ渡すときも伏せ直す）
        decisionInboxAnswer: async (input) => {
          return await answerDecisionInboxQuestion(dataDir, {
            ...input,
            text: redactor.redact(input.text),
            nowMs: Date.now(),
          })
        },
        workGroupDecisionList: async () => {
          const store = await openWorkGroupStore(
            path.join(dataDir, 'decision-inbox', 'work-groups.sqlite'),
          )
          try {
            return store.listPendingDecisions().map((group) => {
              return {
                ...group,
                questions: group.questions.map((question) => {
                  return {
                    ...question,
                    question: redactor.redact(question.question),
                    context: redactor.redact(question.context),
                    choices: question.choices.map((choice) => {
                      return {
                        ...choice,
                        label: redactor.redact(choice.label),
                        meaning: redactor.redact(choice.meaning),
                      }
                    }),
                  }
                }),
              }
            })
          } finally {
            store.close()
          }
        },
        workGroupDecisionAnswer: async (input) => {
          const store = await openWorkGroupStore(
            path.join(dataDir, 'decision-inbox', 'work-groups.sqlite'),
          )
          try {
            const result = store.answer({
              groupId: input.workGroupId,
              expectedRevision: input.expectedRevision,
              answerRequestId: input.answerRequestId,
              answers: input.answers.map((answer) => {
                return {
                  ...answer,
                  text: answer.text === null ? null : redactor.redact(answer.text),
                }
              }),
              now: Date.now(),
            })
            return { answerSetId: result.answerSet.id, created: result.created }
          } finally {
            store.close()
          }
        },
        decisionInboxArchiveList: async ({ cursor, limit }) => {
          return await listPaseoDecisionInboxArchive(dataDir, { nowMs: Date.now(), cursor, limit })
        },
        notificationHistory: async (cursor, limit) => {
          if (notificationStore === undefined) {
            throw new Error('notification_store_unavailable')
          }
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
                  event.title === null
                    ? null
                    : truncateNotificationTitle(redactor.redact(event.title)),
                body: truncateNotificationBody(redactor.redact(event.body)),
              }
            }),
          }
        },
        control: async (input) => {
          const chatHandler = chatHandlerRef.current

          if (chatHandler === null) {
            throw new Error('frontend_bridge_control_unavailable')
          }

          return await chatHandler.runControl(
            {
              interactionId: input.requestId,
              commandName: input.commandName,
              userId: 'paseo-local',
              guildId: null,
              channelId: null,
              subcommandGroup: input.subcommandGroup,
              subcommand: input.subcommand,
              options: input.options,
            },
            input.conversationId,
            { propagateErrors: true },
          )
        },
        submit: (input, onAccepted, onCompleted) => {
          const chatHandler = chatHandlerRef.current

          if (chatHandler === null) {
            return Promise.reject(new Error('frontend_bridge_chat_handler_unavailable'))
          }

          return chatHandler.submitExternal(input, onAccepted, onCompleted)
        },
        onError: (code) => {
          logSafe({ type: 'frontend_bridge_runtime_error', code })
        },
      })

      const startController = new AbortController()
      const configuredTimeoutMs = options.frontendBridgeStartTimeoutMs
      const timeoutMs =
        configuredTimeoutMs !== undefined &&
        Number.isSafeInteger(configuredTimeoutMs) &&
        configuredTimeoutMs > 0
          ? configuredTimeoutMs
          : FRONTEND_BRIDGE_START_TIMEOUT_MS
      let timeout: ReturnType<typeof setTimeout> | undefined
      let stopListener: (() => void) | undefined
      let bridgeCloseStarted = false
      function closeAbandonedBridge() {
        if (bridgeCloseStarted) return
        bridgeCloseStarted = true
        void bridge.close().catch((error: unknown) => {
          logSafe({ type: 'frontend_bridge_close_failed', code: frontendBridgeErrorCode(error) })
        })
      }
      const stopped = new Promise<never>((_resolve, reject) => {
        stopListener = () => {
          const error = Object.assign(new Error('frontend_bridge_start_stopped'), {
            code: 'FRONTEND_BRIDGE_START_STOPPED',
          })
          startController.abort(error)
          reject(error)
        }
        if (ctx.stopSignal.aborted) {
          stopListener()
        } else {
          ctx.stopSignal.addEventListener('abort', stopListener, { once: true })
        }
      })
      const timedOut = new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          const error = Object.assign(new Error('frontend_bridge_start_timeout'), {
            code: 'FRONTEND_BRIDGE_START_TIMEOUT',
          })
          startController.abort(error)
          reject(error)
        }, timeoutMs)
      })
      const starting = Promise.resolve().then(() => {
        return bridge.start(startController.signal)
      })
      let abandoned = false
      void starting.then(
        () => {
          if (abandoned) closeAbandonedBridge()
        },
        () => {
          return undefined
        },
      )

      try {
        await Promise.race([starting, stopped, timedOut])
        if (ctx.stopSignal.aborted) {
          throw Object.assign(new Error('frontend_bridge_start_stopped'), {
            code: 'FRONTEND_BRIDGE_START_STOPPED',
          })
        }
        frontendBridge = bridge
        paseoBridgeReady = true
        logSafe({ type: 'frontend_bridge_started' })
        return true
      } catch (error) {
        abandoned = true
        startController.abort(error)
        closeAbandonedBridge()
        paseoBridgeReady = false
        logSafe({ type: 'frontend_bridge_start_failed', code: frontendBridgeErrorCode(error) })
        return false
      } finally {
        if (timeout !== undefined) clearTimeout(timeout)
        if (stopListener !== undefined) ctx.stopSignal.removeEventListener('abort', stopListener)
      }
    }

    if (paseoOnlyMode) {
      let runtimeExitCode = 0
      let chatHandler: ReturnType<typeof createDiscordChatHandler> | undefined

      try {
        if (!started.ok) {
          logError('paseo_only_session_unavailable', started.error)
          runtimeExitCode = 1
          return runtimeExitCode
        }

        chatHandler = createDiscordChatHandler({
          config,
          botUserId: 'paseo-local',
          session: started.session,
          dataDir,
          nowMs,
          redactor,
          log: logSafe,
        })
        chatHandlerRef.current = chatHandler

        if (!(await startFrontendBridge(true))) {
          resolveTransportReady(false)
          runtimeExitCode = ctx.stopSignal.aborted ? 0 : 1
          return runtimeExitCode
        }

        logSafe({ type: 'paseo_only_ready' })
        resolveTransportReady(true)
        startNotificationRetryWorker()

        while (!ctx.stopSignal.aborted) {
          await sleep(options.pollMs ?? DEFAULT_POLL_MS, ctx.stopSignal)
        }
      } catch (error) {
        if (ctx.stopSignal.aborted) {
          logSafe({ type: 'paseo_only_stopping', reason: ctx.stopSignal.reason ?? 'signal' })
        } else {
          logError('paseo_only_runtime_failed', error)
          runtimeExitCode = 1
        }
      } finally {
        stopExternalAdmission()
        ctx.stopSignal.removeEventListener('abort', stopExternalAdmission)
        resolveTransportReady(false)
        await settleNotificationRetryTask()
        const shutdownOutcome = await appHost.shutdown({
          loopBudgetMs: waits.loopMs,
          sessionBudgetMs: waits.sessionMs,
          onQuiesce: async () => {
            chatHandler?.stopAccepting()
            if (chatHandler !== undefined) {
              const drained = await waitWithBudget(chatHandler.drain(), waits.drainMs)
              if (drained.outcome === 'timeout') {
                logSafe({ type: 'paseo_only_chat_drain_timeout', budgetMs: waits.drainMs })
              } else if (drained.outcome === 'failed') {
                logError('paseo_only_chat_drain_failed', drained.error)
              }
            }
            if (frontendBridge !== undefined) {
              // Paseo-only は Gateway を持たないので、Gateway close 用の budget を Bridge close に充てる
              const bridgeClosed = await waitWithBudget(frontendBridge.close(), waits.gatewayMs)
              if (bridgeClosed.outcome === 'timeout') {
                logSafe({
                  type: 'paseo_only_shutdown_timeout',
                  step: 'frontend_bridge_close',
                  budgetMs: waits.gatewayMs,
                })
              } else if (bridgeClosed.outcome === 'failed') {
                logError('paseo_only_frontend_bridge_close_failed', bridgeClosed.error)
              }
            }
          },
        })
        if (shutdownOutcome.loop === 'timeout') {
          logSafe({ type: 'paseo_only_shutdown_timeout', step: 'loop_run' })
        }
        if (shutdownOutcome.session === 'timeout') {
          logSafe({ type: 'paseo_only_shutdown_timeout', step: 'agent_session_close' })
        } else if (
          shutdownOutcome.sessionError !== null &&
          shutdownOutcome.sessionError !== undefined
        ) {
          logError('paseo_only_session_close_failed', shutdownOutcome.sessionError)
        }
        chatHandlerRef.current = null
        try {
          await missionEntryRef.current?.close()
        } catch (error) {
          logError('discord_mission_entry_close_failed', error)
        }
        missionEntryRef.current = null
      }

      return runtimeExitCode
    }

    // #36: この process が処理を終えた (turn を完走・破棄した / backfill が処理を始めた) message id。
    // backfill は cursor とこの Set で重複を飛ばす。受理しただけの id はここへ書かない（次へ）
    const liveMessageIds = new Set<string>()
    // 受理して turn が実行中の ids。live と backfill が同じ message を二重に走らせないための排他で、
    // backfill はこの id を discord_backfill_ignored reason:"live_processing" で飛ばす。
    // 受理の事実を liveMessageIds に書いて gate にすると、unfinished の id が live gate で止まって
    // backfill が取り直せなくなる（at-least-once）。実行中である事実だけを書く
    const liveProcessingMessageIds = new Set<string>()
    // #36: 受理したが turn が終わっていない id。cursor をこの Set より新しい所へ進めると、
    // 実行中に kill された message が backfill の対象から消えて二度と処理されない（at-least-once の gate）。
    // memory だけだと restart で消える（2026-11-24 の incident で 08:00 の shutdown 後に unfinished が無いまま
    // Araya 自身の message で cursor が unfinished より後ろへ進み、3 件が恒久的に処理されなかった）ので
    // state.json に書き、起動時にここへ復元する
    const unfinishedMessageIds = new Set<string>(state.unfinishedMessageIds ?? [])
    // turn を終えて実応答を送れたが、cursor がより古い unfinished で止まっている ids。Discord は同じ author +
    // 同じ nonce を過去数分のあいだ 1 通にまとめるだけなので、restart 後の再応答は nonce では止められない。
    // state.json に残して再応答を抑える（answered だけに依存する択は state.ts の field comment に書いた）
    const answeredMessageIds = new Set<string>(state.answeredMessageIds ?? [])
    // shutdown signal は上で同期的に shuttingDown へ反映し、後続の message を unfinished に残す
    // 起動時の backfill が 1 回走り終わったかどうか。走るまでの state 書き込みでは、state.json から復元した
    // cursor より古い unfinished を prune しない（prune すると backfill が読む前に取り直し対象が消える）
    let startupBackfillSettled = false
    // 復元時点で cursor より古い側の unfinished（invariant 壊れの candidate）。prune の例外はこの id だけ
    const restoredUnfinishedBehindCursor = new Set<string>()

    if (unfinishedMessageIds.size > 0) {
      const restoredCursor = state.lastSeenMessageId ?? null
      // cursor の invariant は「この id より古い message を全て処理し終えた」位置。state file 上の unfinished が
      // cursor より古い側にある = invariant が壊れた state（cursor gate の無い build が書いた・state file を
      // 手で編集した）。backfill は cursor を戻さずにこれらの id だけ history から取り直す
      const behindCursor = sortedMessageIds(unfinishedMessageIds).filter((messageId) => {
        return restoredCursor !== null && !isDiscordMessageIdNewer(messageId, restoredCursor)
      })

      for (const messageId of behindCursor) {
        restoredUnfinishedBehindCursor.add(messageId)
      }

      // state.json から復元した unfinished。取り直し（backfill）が走る前に「何が置き去りだったか」を出しておく
      logSafe({
        type: 'discord_unfinished_restored',
        count: unfinishedMessageIds.size,
        messageIds: sortedMessageIds(unfinishedMessageIds).slice(0, 20),
        cursor: restoredCursor,
        behindCursor: behindCursor.length,
      })
    }

    // id 集合は古い順に並べて state file へ書く（log・diff で読みやすい形に固定する）
    function sortedMessageIds(ids: Iterable<string>) {
      return [...ids].sort((a, b) => {
        return isDiscordMessageIdNewer(a, b) ? 1 : -1
      })
    }

    // cursor が越えた ids を state file から落とす（集合が無制限に膨れないため）。answered は cursor が届いた
    // 側では backfill が見ないので持っても意味が無く、unfinished も cursor が越えた時点で取り直し対象から外れる
    // （持ち続けると cursor が恒久的に止まる）。unfinished を cursor より新しい間（まだ取り直し対象）は残す。
    // 復元した unfinished は、起動時の backfill が読む前に消さない（startupBackfillSettled まで keep）。
    // Set は中身だけ塗り替える（backfill と共有している object への参照は保つ）
    function pruneIdsBehindCursor(cursor: string | null) {
      if (cursor === null) {
        return
      }

      for (const id of idsBehindCursor(answeredMessageIds, cursor)) {
        answeredMessageIds.delete(id)
      }

      const droppedUnfinished: string[] = []

      for (const id of idsBehindCursor(unfinishedMessageIds, cursor)) {
        if (!startupBackfillSettled && restoredUnfinishedBehindCursor.has(id)) {
          continue
        }

        unfinishedMessageIds.delete(id)
        droppedUnfinished.push(id)
      }

      // cursor が unfinished を越えた（＝その id はこの先 backfill で取り直さない）ことを黙らせない。
      // 越えた理由が Discord 側で unknown な case（fetch 範囲（新しい 100 件）の外にある unfinished などを over_limit で落とし、
      // その間に cursor が進んだ）はここに載る
      if (droppedUnfinished.length > 0) {
        logSafe({
          type: 'discord_unfinished_pruned',
          count: droppedUnfinished.length,
          messageIds: droppedUnfinished.slice(0, 20),
          cursor,
        })
      }
    }

    function saveDiscordState(next: DiscordBotState) {
      // unfinished / answered の集合は memory の Set が正。書く直前に state へ写し込む。state file の書き込み
      // 失敗（discord_state_write_failed）はここで log して握り潰す：state が書けないのは observability の
      // 問題で、受理済みの会話を止める理由にはしない（noteLiveMessageReceived も同じ経由なので会話は続く）
      pruneIdsBehindCursor(next.lastSeenMessageId ?? null)
      state = {
        ...next,
        unfinishedMessageIds: sortedMessageIds(unfinishedMessageIds),
        answeredMessageIds: sortedMessageIds(answeredMessageIds),
      }

      try {
        writeDiscordBotState(dataDir, state)
      } catch (error) {
        logError('discord_state_write_failed', error)
      }
    }

    // 受理した ids を cursor より古い unfinished に加える。処理中である事実だけ liveProcessingMessageIds に書き、
    // turn が終わるまで liveMessageIds には書かない（受理の事実だけで live gate を作ると unfinished の id が
    // backfill の取り直しから外れる）。unfinished は受理の時点で state file へ書く（ここで書いておかないと
    // SIGKILL で失われる）
    function noteLiveMessageReceived(messageId: string) {
      liveProcessingMessageIds.add(messageId)
      unfinishedMessageIds.add(messageId)
      saveDiscordState(state)
    }

    // cursor は「この id より古い message を全て処理し終えた」位置なので、turn 中の message より先へ
    // 進めると、そこで kill された message は restart 後の backfill で取り直せません。
    // 古い unfinished が無くなってから cursor を進める（state.json から復元した unfinished も含む）
    function canAdvanceCursor(messageId: string) {
      return canAdvanceCursorPast(unfinishedMessageIds, messageId)
    }

    // sentAnswer: chat.ts が案内ではなく実応答の chunk を 1 つ以上送れたかどうか（onMessage で reply を
    // 追跡して数える）。案内だけ送った turn を answered にすると、Discord 側への送信結果に処理の完了を
    // 依存させることになる
    function commitLiveMessageSeen(messageId: string, sentAnswer: boolean) {
      liveProcessingMessageIds.delete(messageId)

      if (shuttingDown) {
        // 置き去りにした turn の id は unfinished に残す（discord_shutdown_unfinished に載る）。drain が送る
        // 「今回は処理できませんでした。」（self notice）は送信結果であって処理の完了ではない。2026-11-24 の
        // incident ではこの案内自体が Discord に届いていない（1574692480371392604 で
        // discord_chat_reply_failed）ので、notice の送信記録を取り直しの skip 条件にしない
        return
      }

      // turn を完走した id は liveMessageIds（この process が処理を終えた id）に書く。Discord が同じ message を
      // 2 度配信したとき（echo・再接続後の再 delivery）、live 側が同じ id に 2 度 turn を走らせないための記録。
      // 受理しただけの id はここに書かない（noteLiveMessageReceived は liveProcessingMessageIds だけ）
      liveMessageIds.add(messageId)

      // turn を完走した id は unfinished から出す（unfinished に残すと cursor がその id で止まり続ける）。
      // answered に記録するのは実応答を送れた場合だけ。会話 session が無くて CHAT_UNAVAILABLE_REPLY だけを
      // 送った turn などは answered にならないので、cursor がその id に届いていなければ次の restart の
      // backfill が取り直す
      unfinishedMessageIds.delete(messageId)

      if (sentAnswer) {
        answeredMessageIds.add(messageId)
      }

      if (!canAdvanceCursor(messageId)) {
        // unfinished が残る間は cursor を進めない。取り直した側が cursor を動かすまで待つ。
        // 応答を送った事実だけは state に残す（restart 後の二度応答を防ぐ）
        saveDiscordState(state)

        return
      }

      saveDiscordState(noteDiscordSeenMessageId(state, messageId))
    }

    // 会話にしない message（admission 失敗など）。turn を走らせないので受理した時点で完了扱い
    function noteLiveMessageDiscarded(messageId: string) {
      liveMessageIds.add(messageId)
      unfinishedMessageIds.delete(messageId)
      answeredMessageIds.delete(messageId)

      if (!canAdvanceCursor(messageId)) {
        // 2026-11-24 の incident の入口。unfinished が memory 上に無い状態で self message（bot の応答の echo）
        // がここを通り、cursor が unfinished より後ろへ進んだ。unfinished が残っている間は
        // 破棄した message でも cursor を進めない
        saveDiscordState(state)

        return
      }

      saveDiscordState(noteDiscordSeenMessageId(state, messageId))
    }
    let discordReady = false
    const handlers: DiscordGatewayHandlers = {
      onReady: (botUserId) => {
        const currentGateway = gateway
        if (currentGateway === null) {
          logSafe({ type: 'discord_ready_ignored', reason: 'gateway_unavailable' })
          return
        }
        discordReady = true
        const currentHandler = chatHandlerRef.current
        if (currentHandler === null) {
          chatHandlerRef.current = createDiscordChatHandler({
            config,
            botUserId: botUserId ?? '',
            session: appHost.session(),
            redactor,
            log: logSafe,
            // Discord の message から会話 session と loop を操作する control command（Issue #33）
            dataDir,
            nowMs,
          })
        } else {
          currentHandler.setBotUserId(botUserId ?? '')
        }
        state.unit = unit
        state.readyId = readyId
        state.lastReadyAt = new Date(nowMs()).toISOString()

        // install の ready 判定は state file を読む（unfinished / answered の集合もここで state の形へ揃える）
        saveDiscordState(state)
        logSafe({ type: 'discord_ready', unit })
        settleGatewayReady({ ok: true, gateway: currentGateway })
        resolveTransportReady(true)

        // channel からの操作は slash command に統一する（Issue #33）。guild へ bulk overwrite で登録し、
        // 失敗しても会話機能は止めない（command が出ない状態は log で見られる）
        void (async () => {
          const problems = validateArayaSlashCommands(ARAYA_SLASH_COMMANDS)

          if (problems.length > 0) {
            logSafe({ type: 'discord_commands_invalid', problems: problems.slice(0, 10) })

            return
          }

          try {
            const registered = await currentGateway.registerCommands(ARAYA_SLASH_COMMANDS)
            logSafe({ type: 'discord_commands_registered', commands: registered })
          } catch (error) {
            logError('discord_commands_register_failed', error)
          }
        })()

        // #36: gateway が閉じている間に投稿された message は Discord が再配信しないので、cursor より新しい
        // history だけを古い順に会話 queue へ流し込む。ready 後の 1 回だけ。失敗しても会話機能は止めない
        void (async () => {
          const chatHandler = chatHandlerRef.current

          if (chatHandler === null) {
            logSafe({ type: 'discord_backfill_skipped', reason: 'chat_handler_unavailable' })

            return
          }

          const outcome = await runDiscordRestartBackfill({
            config,
            botUserId: botUserId ?? '',
            gateway: currentGateway,
            chatHandler,
            log: logSafe,
            nowMs,
            state,
            saveState: (next) => {
              // backfill は ready 時の state を参照しているので、live 側で cursor が先に進んでいることがある。
              // 今の state にマージしてから保存し、cursor を後ろへ戻さない。
              // merge にも live と同じ unfinished gate を通す。backfill 側の cursor が unfinished を越えていれば
              // ここで止める（越えた unfinished は次の state 書き込みの prune で state file から消えるため）。
              // 現在の配線では unfinished の Set を backfill と共有しているので live 側の per-message gate が
              // 先に効く。ここは defense の gate（backfill に別の集合を渡す変更を入れたときに最初の gate になる）
              const nextCursor = next.lastSeenMessageId ?? null
              const advanced =
                nextCursor === null ? state : noteDiscordSeenMessageId(state, nextCursor)

              if (advanced === state) {
                // cursor は進まない（backfill 側の cursor が今より後ろに無い）。id 集合だけ書き直す
                saveDiscordState(state)

                return
              }

              if (!canAdvanceCursorPast(unfinishedMessageIds, advanced.lastSeenMessageId ?? '')) {
                logSafe({
                  type: 'discord_backfill_cursor_merge_blocked',
                  cursor: state.lastSeenMessageId ?? null,
                  requestedCursor: advanced.lastSeenMessageId ?? null,
                  unfinishedMessageIds: sortedMessageIds(unfinishedMessageIds).slice(0, 20),
                })
                saveDiscordState(state)

                return
              }

              saveDiscordState(advanced)
            },
            isHandled: (messageId) =>
              // live gate は「受理した事実」ではない。飛ばすのは (1) この process が処理中
              // （liveProcessingMessageIds）、(2) この process が処理を終えた（liveMessageIds: turn 完走・破棄 /
              // backfill が処理を始めた）、(3) 前回の process で実応答を送った（answeredMessageIds）id だけ。
              // unfinished の id は unfinished 側を優先する（案内だけ送った id が answered に混ざった state file
              // でも取り直される）。Discord が同じ author + 同じ nonce を 1 通にまとめるのは過去数分のあいだだけ
              // なので、(3) は state.json の記録で止めている

              {
                return (
                  liveMessageIds.has(messageId) ||
                  liveProcessingMessageIds.has(messageId) ||
                  (answeredMessageIds.has(messageId) && !unfinishedMessageIds.has(messageId))
                )
              },
            markHandled: (messageId) => {
              liveMessageIds.add(messageId)
            },
            markAnswered: (messageId) => {
              answeredMessageIds.add(messageId)
            },
            // state.json から復元した unfinished。backfill はこの id を age 上限を無視して取り直し、
            // 取り直す間は cursor をその id より後ろへ進めない
            unfinishedMessageIds,
            // live で受理して turn が実行中の ids。backfill はこれを reason:"live_processing" で飛ばす
            // （live 側が終わってから同じ id を取り直す）
            liveProcessingMessageIds,
          })
          // history を読めた起動なら、以降の state 書き込みで cursor が越えた unfinished を prune してよい
          // （取り直せなかった unfinished を持ち続けると集合と cursor が膨れっ放しになる。落とした事は
          // discord_unfinished_pruned に出す）。history を読めなかった起動では prune しない：次の restart で
          // 取り直せたはずの id を黙って落とす方を選ぶ。fetch 失敗の繰り返しの間は log
          // （discord_unfinished_restored）に載り続ける
          startupBackfillSettled = outcome.historyFetched
          saveDiscordState(state)
        })().catch((error: unknown) => {
          logError('discord_backfill_failed', error)
        })
      },
      onMessage: async (message, reply) => {
        // #36: cursor は turn が終わった後に進める。drain budget で置き去りにされた message は cursor が
        // 動いていないので、restart 後の backfill が同じ id から取り直します（at-least-once）
        // 排他: backfill が処理を始めた／終えた id を live で再び走らせない（Discord が同じ message を 2 度
        // 配信したときの二重応答もここで止める）
        if (
          liveMessageIds.has(message.messageId) ||
          liveProcessingMessageIds.has(message.messageId)
        ) {
          logSafe({
            type: 'discord_chat_duplicate_skipped',
            messageId: message.messageId,
            reason: liveMessageIds.has(message.messageId)
              ? 'already_processed'
              : 'already_processing',
          })

          return
        }

        if (shuttingDown) {
          // shutdown開始後のmessageは処理済みにせず、次回起動のbackfill対象として保存する
          logSafe({
            type: 'discord_chat_ignored',
            messageId: message.messageId,
            reason: 'shutting_down',
          })
          unfinishedMessageIds.add(message.messageId)
          saveDiscordState(state)

          return
        }

        // onReady より前に message を受け取った形。turn を走らせていないのに処理完了扱いに
        // すると、unfinished から出て answered にも入らないまま cursor だけが進む（discord_chat_received
        // も discord_chat_ignored にも載らない）。受理したが未処理なので unfinished に書き、cursor は進めない
        // （liveProcessingMessageIds には書かない：実行中の id ではないので backfill の取り直しを止める）
        const chatHandler = chatHandlerRef.current

        if (!discordReady || chatHandler === null) {
          logSafe({
            type: 'discord_chat_ignored',
            messageId: message.messageId,
            reason: 'handler_not_ready',
          })
          unfinishedMessageIds.add(message.messageId)
          saveDiscordState(state)

          return
        }

        noteLiveMessageReceived(message.messageId)
        // chat.ts が送る reply を数える。self notice（CHAT_SHUTDOWN_UNPROCESSED_REPLY・#69 の
        // CHAT_SHUTDOWN_ABANDONED_REPLY）と会話機能不可の案内（CHAT_UNAVAILABLE_REPLY）は Discord 側への
        // 送信結果であって処理の完了ではないので、これだけ送った turn を answered に記録しない。置き去りを
        // 伝える案内を answered にすると、restart 後の backfill が同じ message を取り直せなくなる（#69）。
        // 会話を実行して失敗した旨の案内（CHAT_ERROR_REPLY）は turn が走った結果なので answered に数える
        // （失敗した message を restart ごとに試し直さない）
        let answerChunks = 0

        try {
          const missionEntry = missionEntryRef.current
          const handle = missionEntry !== null ? missionEntry.handler.handle : chatHandler.handle
          await handle(message, async (content, nonce) => {
            if (
              content !== CHAT_SHUTDOWN_UNPROCESSED_REPLY &&
              content !== CHAT_SHUTDOWN_ABANDONED_REPLY &&
              content !== CHAT_UNAVAILABLE_REPLY
            ) {
              answerChunks += 1
            }

            await reply(content, nonce)
          })
        } finally {
          commitLiveMessageSeen(message.messageId, answerChunks > 0)
        }
      },
      // slash command（/araya ... / /loop ...）。queue を通さないので会話の実行中でも効く
      onInteraction: async (request, reply) => {
        const chatHandler = chatHandlerRef.current

        if (shuttingDown || !discordReady || chatHandler === null) {
          await reply(CHAT_UNAVAILABLE_REPLY).catch(() => {
            return undefined
          })

          return
        }

        await chatHandler.handleCommand(request, reply)
      },
      onError: (message) => {
        logSafe({ type: 'discord_error', message: redactor.redact(message).slice(0, 500) })
      },
      // 取りこぼし診断: messageId・IDs・拒否理由だけを discord.log に残す（本文は渡さない）
      onIgnored: (metadata, failures) => {
        noteLiveMessageDiscarded(metadata.messageId)
        logSafe({
          type: 'discord_message_ignored',
          messageId: metadata.messageId,
          guildId: metadata.guildId,
          channelId: metadata.channelId,
          userId: metadata.userId,
          failures,
        })
      },
    }

    let gateway: DiscordGateway | null = null
    let gatewayGeneration = 0

    async function waitForGatewayOperation<T>(
      operation: Promise<T>,
      stage: 'create' | 'connect',
    ): Promise<T> {
      let abortListener: (() => void) | undefined
      const stopped = new Promise<never>((_resolve, reject) => {
        abortListener = () => {
          return reject(new Error('discord_gateway_stopped'))
        }

        if (ctx.stopSignal.aborted) {
          abortListener()
        } else {
          ctx.stopSignal.addEventListener('abort', abortListener, { once: true })
        }
      })
      // 正常 shutdown で stop が operation の完了と同時に発火しても、完了した
      // operation の結果を discard しない。outcome を別捕まえておき、catch 側で
      // stop を接続失敗（discord_connect_failed / exit 1）として扱わない。
      type OperationOutcome =
        | { status: 'pending' }
        | { status: 'fulfilled'; value: T }
        | { status: 'rejected'; reason: unknown }
      let operationOutcome: OperationOutcome = { status: 'pending' }
      // closure 内での代入を TS の narrowing が追跡しないため、読み出しは明示的な
      // 戻り値型の getter 経由にする（直接読くと初期値 'pending' で narrowed され、
      // 'fulfilled' comparison が TS2367 になる）
      function readOperationOutcome(): OperationOutcome {
        return operationOutcome
      }

      operation.then(
        (value) => {
          operationOutcome = { status: 'fulfilled', value }
        },
        (reason) => {
          operationOutcome = { status: 'rejected', reason }
        },
      )
      try {
        return await withinTransportTimeout(
          Promise.race([operation, stopped]),
          waits.gatewayMs,
          () => {
            return new Error(`discord_gateway_${stage}_timeout`)
          },
        )
      } catch (error) {
        if (error instanceof Error && error.message === 'discord_gateway_stopped') {
          if (readOperationOutcome().status === 'pending') {
            // operation の settle handler がまだ走っていない場合に備える
            await Promise.resolve()
          }
          const outcome = readOperationOutcome()
          if (outcome.status === 'fulfilled') {
            return outcome.value
          }
        }
        throw error
      } finally {
        if (abortListener !== undefined) {
          ctx.stopSignal.removeEventListener('abort', abortListener)
        }
      }
    }

    function scopedGatewayHandlers(): DiscordGatewayHandlers {
      const generation = ++gatewayGeneration
      return {
        onReady: (botUserId) => {
          if (generation === gatewayGeneration) return handlers.onReady(botUserId)
        },
        onMessage: (message, reply) => {
          if (generation === gatewayGeneration) return handlers.onMessage(message, reply)
        },
        onInteraction:
          handlers.onInteraction === undefined
            ? undefined
            : (request, reply) => {
                if (generation === gatewayGeneration)
                  return handlers.onInteraction?.(request, reply)
              },
        onError: (message) => {
          if (generation === gatewayGeneration) handlers.onError(message)
        },
        onIgnored: (metadata, failures) => {
          if (generation === gatewayGeneration) handlers.onIgnored?.(metadata, failures)
        },
      }
    }

    async function createGatewayWithinBudget(): Promise<DiscordGateway> {
      const creation = Promise.resolve().then(() => {
        return (options.createGateway ?? createDiscordGateway)(config, scopedGatewayHandlers())
      })
      try {
        return await waitForGatewayOperation(creation, 'create')
      } catch (error) {
        if (
          error instanceof Error &&
          (error.message === 'discord_gateway_create_timeout' ||
            error.message === 'discord_gateway_stopped')
        ) {
          gatewayGeneration += 1
          void creation.then(
            (lateGateway) => {
              return closeGatewayForRetry(lateGateway)
            },
            () => {
              return undefined
            },
          )
        }
        throw error
      }
    }

    async function connectGatewayWithinBudget(target: DiscordGateway) {
      gatewayConnectCompleted = false
      const connecting = Promise.resolve().then(() => {
        return target.connect()
      })
      try {
        await waitForGatewayOperation(connecting, 'connect')
        gatewayConnectCompleted = true
      } catch (error) {
        if (
          error instanceof Error &&
          (error.message === 'discord_gateway_connect_timeout' ||
            error.message === 'discord_gateway_stopped')
        ) {
          gatewayGeneration += 1
        }
        throw error
      }
    }

    await startFrontendBridge()

    try {
      gateway = await createGatewayWithinBudget()
    } catch (error) {
      if (!ctx.stopSignal.aborted) logError('discord_gateway_failed', error)
      settleGatewayReady({
        ok: false,
        error: new Error('discord_gateway_unavailable'),
      })
    }

    // loop の wakeup。state が無効なら model も gh も呼ばない。
    // 起動は main が assembly した app host の transportReady gate（gatewayReady）が
    // 解決したあとに core が発火する。loop の組み立て・起動タイミング・lifecycle はすべて
    // app/host.ts が所有し、transport 側は adapter（handler.inject + gatewayReady /
    // gateway.sendText）と readiness を差し込むだけ。loop のロジック自体は viewer を知らない

    // CLI からの control request（`araya status・stop・reset`）。slash command と同じ chat handler の runControl を
    // 呼ぶので operation は Discord 側と 1:1。local file を書ける OS user が許可の境界（Discord の allowlist は通さない）
    let cliControl: ReturnType<typeof createCliControlLoop> | undefined

    try {
      cliControl = createCliControlLoop({
        dataDir,
        nowMs,
        log: logSafe,
        pollMs: options.cliControlPollMs,
        redact: (text) => {
          return redactor.redact(text)
        },
        run: async (command, requestId, missionId) => {
          if (command === 'mission-cancel') {
            const missionEntry = missionEntryRef.current
            if (missionEntry === null) {
              throw new Error('mission_entry_unavailable: Mission の入口が有効ではありません')
            }
            return missionEntry.cancel(missionId ?? '')
          }
          const chatHandler = chatHandlerRef.current

          if (chatHandler === null) {
            if (command === 'status') {
              // 読み取りの status だけは startup 中でも答える（session が無いので会話の状態は出せない）
              return '会話 session はまだ ready ではありません（bot の startup 中）。unit の稼働は araya discord status で確かめてください'
            }

            throw new Error('chat_session_unavailable: 会話 session がまだ ready ではありません')
          }

          const result = await chatHandler.runControl({
            interactionId: requestId,
            commandName: SESSION_COMMAND_NAME,
            userId: CLI_CONTROL_USER,
            guildId: config.guildId,
            channelId: config.channelId,
            subcommandGroup: null,
            subcommand: command,
            options: {},
          })

          // CLI は text 契約のみを使う（card は Paseo などの構造化 edge 向け）
          return result.text
        },
      })
      cliControl.start()
      logSafe({
        type: 'discord_cli_control_started',
        pollMs: options.cliControlPollMs ?? CLI_CONTROL_POLL_MS,
      })
    } catch (error) {
      logError('discord_cli_control_failed', error)
    }

    async function closeGatewayForRetry(staleGateway: DiscordGateway) {
      try {
        const outcome = await waitWithBudget(staleGateway.close(), waits.gatewayMs)
        if (outcome.outcome !== 'done') {
          logSafe({ type: 'discord_gateway_close_deferred', outcome: outcome.outcome })
        }
      } catch {
        logSafe({ type: 'discord_gateway_close_deferred', outcome: 'failed' })
      }
    }

    async function retryGatewayConnection() {
      const staleGateway = gateway
      gateway = null
      gatewayConnected = false
      discordReady = false
      gatewayGeneration += 1
      settleGatewayReady({ ok: false, error: new Error('discord_gateway_unavailable') })
      resetGatewayReady()

      if (staleGateway !== null) await closeGatewayForRetry(staleGateway)

      try {
        const nextGateway = await createGatewayWithinBudget()
        gateway = nextGateway
        await connectGatewayWithinBudget(nextGateway)
        gatewayConnected = true
        settleGatewayReady({ ok: true, gateway: nextGateway })
        resolveTransportReady(true)
        logSafe({ type: 'discord_reconnected' })
        return true
      } catch (error) {
        if (!ctx.stopSignal.aborted) logError('discord_reconnect_failed', error)
        const failedGateway = gateway
        gateway = null
        gatewayConnected = false
        discordReady = false
        settleGatewayReady({ ok: false, error: new Error('discord_gateway_unavailable') })
        if (failedGateway !== null) await closeGatewayForRetry(failedGateway)
        return false
      }
    }

    async function waitInDegradedMode(reason: 'gateway_creation' | 'gateway_connect') {
      // 停止中は loop を起動させない（Gateway 生成・接続中に停止した場合も ready にしない）
      const bridgeReady = frontendBridge !== undefined && !ctx.stopSignal.aborted
      resolveTransportReady(bridgeReady)

      if (!bridgeReady) return ctx.stopSignal.aborted

      startNotificationRetryWorker()
      logSafe({ type: 'discord_degraded', reason, paseoBridge: 'ready' })
      while (!ctx.stopSignal.aborted) {
        try {
          await sleep(pollMs, ctx.stopSignal)
        } catch {
          if (ctx.stopSignal.aborted) break
          throw new Error('discord_reconnect_wait_failed')
        }
        if (!ctx.stopSignal.aborted && (await retryGatewayConnection())) return true
      }
      return true
    }

    try {
      if (gateway === null) {
        if (!(await waitInDegradedMode('gateway_creation'))) return 1
      } else {
        try {
          await connectGatewayWithinBudget(gateway)
          gatewayConnected = true
          settleGatewayReady({ ok: true, gateway })
          resolveTransportReady(true)
        } catch (error) {
          if (ctx.stopSignal.aborted) {
            gatewayConnected = discordReady
            settleGatewayReady(
              gatewayConnected
                ? { ok: true, gateway }
                : { ok: false, error: new Error('discord_gateway_stopped') },
            )
            // 停止中に transport を ready にすると、app host が loop を起動して inject・tick を始めてしまう
            resolveTransportReady(false)
          } else {
            logError('discord_connect_failed', error)
            settleGatewayReady({ ok: false, error: new Error('discord_gateway_unavailable') })

            if (!(await waitInDegradedMode('gateway_connect'))) return 1
          }
        }
      }

      if (gatewayConnected) {
        startNotificationRetryWorker()
        logSafe({ type: 'discord_started', unit, pollMs })

        // #36: 起動完了をユーザーへ可視化する。投稿失敗は稼働を止めない（postDiscordRestartNotice は throw しない）。
        // READY 後でも connect 自体がまだ完了していない間に停止したら投稿しない。
        // connect が完了した直後の停止は、起動が成立した通知を取り消さない。
        if (gatewayConnectCompleted) {
          void postDiscordRestartNotice({
            botToken: config.botToken,
            channelId: config.channelId,
            text: discordRestartStartedText(previousLastReadyAt),
            fetchImpl: options.fetch,
          }).then((ok) => {
            logSafe({ type: 'discord_restart_notice', ok })
          })
        }

        // report 配送は agent host の durable task 側で進む。bot loop は stop まで待つ。
        // 待っているだけの区間で chat の停滞検査だけを動かす（実行中の turn が CHAT_STALL_WARN_MS を
        // 超えたら main_conversation_turn_stalled に 1 回残る。status を開いていない停滞もここで可視化する）
        while (!ctx.stopSignal.aborted) {
          chatHandlerRef.current?.tick()
          await sleep(pollMs, ctx.stopSignal)
        }
      }
    } finally {
      // CLI control を最初に止める（shutdown の途中で新しい stop / reset を受け取らない）
      const shutdownStartedAtMs = nowMs()
      stopExternalAdmission()
      ctx.stopSignal.removeEventListener('abort', stopExternalAdmission)

      // 外部からの入口（CLI control と Bridge）は、retry task の完了待ちより前に閉じ始める。
      // Discord の会話受付は loop 停止の後に止める（loop の inject を最後の tick まで通すため）
      cliControl?.stop()

      // Bridge の受付停止は close() の呼び出しで始まる。socket の片付けが終わるまでの待機は gateway close と
      // 並行して同じ budget（gatewayMs）に収め、宣言済みの shutdown 全体の上限を延ばさない
      const bridgeClosing =
        frontendBridge === undefined
          ? undefined
          : (async () => {
              try {
                await frontendBridge.close()
                logSafe({ type: 'frontend_bridge_stopped' })
              } catch (error) {
                logSafe({
                  type: 'frontend_bridge_close_failed',
                  code: frontendBridgeErrorCode(error),
                })
              }
            })()

      await settleNotificationRetryTask()

      // shutdown 順（loop stop → settle → viewer quiesce → session close）は app/host.ts が所有する。
      // gateway を閉じる前に loop を止める（送信先の gateway が無くなった後の deliver を避ける）。
      // quiesce（viewer 側の shutdown 作業: handler drain・unfinished 保存・gateway close）は
      // Discord 固有なので port として core に渡す
      async function quiesceViewer() {
        const chatHandler = chatHandlerRef.current
        chatHandler?.stopAccepting()
        const pending = chatHandler?.pendingCount() ?? {
          queued: 0,
          processing: 0,
          elapsedMs: null,
        }
        const drainDecision = decideChatDrainWait(pending, shutdownPolicy.giveUpAfterMs)
        // drain がどこまで進んだかの実測できる証跡（#36: graceful drain が動いているかを log で確かめる）
        logSafe({
          type: 'discord_stopping',
          queued: pending.queued,
          processing: pending.processing,
          elapsedMs: Math.max(0, nowMs() - shutdownStartedAtMs),
        })

        if (chatHandler !== null && chatHandler !== undefined) {
          if (drainDecision.wait) {
            const waited = await waitWithBudget(chatHandler.drain(), waits.drainMs)

            if (waited.outcome === 'timeout') {
              logSafe({
                type: 'discord_shutdown_timeout',
                step: 'chat_drain',
                budgetMs: waits.drainMs,
                queued: pending.queued,
                processing: pending.processing,
              })
            } else if (waited.outcome === 'failed') {
              logError('discord_drain_failed', waited.error)
            }
          } else {
            // #69: 実行中の turn が give-up 基準まで続いていれば、budget を待たせても終われない。
            // 待たずに閉じ、gateway が生きているうちに「中断した・再起動後に読み直す」を送る。
            // 置き去りの ids はそのまま state に残り、restart 後の backfill と durable resume が同じ message を
            // 取り直す（at-least-once の約束は変えない）。budget を待つ代わりに resume が 10 s 早くなる
            logSafe({
              type: 'discord_shutdown_drain_skipped',
              step: 'chat_drain',
              reason: drainDecision.reason,
              budgetMs: waits.drainMs,
              giveUpAfterMs: shutdownPolicy.giveUpAfterMs,
              queued: pending.queued,
              processing: pending.processing,
              turnElapsedMs: pending.elapsedMs,
            })

            const notified = await waitWithBudget(chatHandler.abandon(), waits.drainNoticeMs)

            if (notified.outcome === 'timeout') {
              logSafe({
                type: 'discord_shutdown_timeout',
                step: 'chat_abandon_notice',
                budgetMs: waits.drainNoticeMs,
                queued: pending.queued,
                processing: pending.processing,
              })
            } else if (notified.outcome === 'failed') {
              logError('discord_abandon_notice_failed', notified.error)
            }
          }

          // #36: 実行中に置き去りにした ids。cursor が動いていないので restart 後の backfill が同じ id から
          // 取り直します。黙って捨てていないことを log に残し、state.json にも残す（memory だけの状態で
          // process が消えると restart 後に取り直せない。2026-11-24 の incident）
          if (unfinishedMessageIds.size > 0) {
            const ids = sortedMessageIds(unfinishedMessageIds)

            saveDiscordState(state)
            logSafe({
              type: 'discord_shutdown_unfinished',
              count: ids.length,
              messageIds: ids.slice(0, 20),
              cursor: state.lastSeenMessageId ?? null,
            })
          }
        }

        const closeGateway = async () => {
          if (gateway === null) return
          const gatewayWaited = await waitWithBudget(gateway.close(), waits.gatewayMs)

          if (gatewayWaited.outcome === 'timeout') {
            logSafe({
              type: 'discord_shutdown_timeout',
              step: 'gateway_close',
              budgetMs: waits.gatewayMs,
            })
          } else if (gatewayWaited.outcome === 'failed') {
            logError('discord_gateway_close_failed', gatewayWaited.error)
          }
        }
        const settleBridgeClose = async () => {
          if (bridgeClosing === undefined) return
          const bridgeWaited = await waitWithBudget(bridgeClosing, waits.gatewayMs)

          if (bridgeWaited.outcome === 'timeout') {
            logSafe({
              type: 'discord_shutdown_timeout',
              step: 'frontend_bridge_close',
              budgetMs: waits.gatewayMs,
            })
          }
        }

        await Promise.all([closeGateway(), settleBridgeClose()])
      }
      const shutdownOutcome = await appHost.shutdown({
        loopBudgetMs: waits.loopMs,
        sessionBudgetMs: waits.sessionMs,
        onQuiesce: quiesceViewer,
      })

      if (shutdownOutcome.loop === 'timeout') {
        logSafe({ type: 'discord_shutdown_timeout', step: 'loop_run', budgetMs: waits.loopMs })
      }

      if (shutdownOutcome.session === 'timeout') {
        logSafe({
          type: 'discord_shutdown_timeout',
          step: 'agent_session_close',
          budgetMs: waits.sessionMs,
        })
      } else if (
        shutdownOutcome.sessionError !== null &&
        shutdownOutcome.sessionError !== undefined
      ) {
        logError('discord_chat_close_failed', shutdownOutcome.sessionError)
      }

      logSafe({
        type: 'discord_stopped',
        elapsedMs: Math.max(0, nowMs() - shutdownStartedAtMs),
      })
    }

    return 0
  }

  return { name: 'discord', prepare, run }
}
