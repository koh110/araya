import fs from 'node:fs'
import path from 'node:path'
import { dataDirHash, serviceUnitName } from '../infrastructure/systemd.ts'
import type { ChatHandler } from './chat.ts'
import type { AppHostLoopPorts } from './host.ts'
import { startResidentCliControl, startResidentFrontendBridge } from './resident-edges.ts'
import { collectSecretValues, createRedactor } from '../infrastructure/redaction.ts'
import { withBudget } from '../infrastructure/budget.ts'
import { createFrontendBridge } from '../frontend/bridge.ts'
import { createNotificationFallbackJournal } from '../notifications/fallback-store.ts'
import { createReportFloorStore } from '../notifications/floor-store.ts'
import { createNotificationStore } from '../notifications/store.ts'
import { createChatHandler } from './chat.ts'
import { createNotificationService, type NotificationService } from '../notifications/service.ts'
import type { PreparedProcess, ProcessContext, ProcessRuntime, TransportPlugin } from '../main.ts'
import type { ObservationDependencies } from '../loop/observe.ts'
import { typed } from '../typed.ts'

// Araya の常駐 process の実行部（接続口なし）。通知履歴・loop の port・Paseo bridge・shutdown を持つ。
// Discord などの接続口は、この上に自分の gateway と送信先を足す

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
export type ShutdownWaits = { [key in keyof typeof SHUTDOWN_WAIT_MS]: number }

const DEFAULT_POLL_MS = 5_000

export type ResidentOptions = {
  pollMs?: number
  cliControlPollMs?: number
  shutdownWaits?: Partial<ShutdownWaits>
  loopPollMs?: number
  loopRunCommand?: ObservationDependencies['runCommand']
  loopObservationTimeoutMs?: number
  frontendBridgeFactory?: typeof createFrontendBridge
  frontendBridgeStartTimeoutMs?: number
  notificationRetryBackoffMs?: number
  notificationStoreFactory?: typeof createNotificationStore
  notificationFallbackJournalFactory?: typeof createNotificationFallbackJournal
  reportFloorStoreFactory?: typeof createReportFloorStore
  // 環境変数の他に伏せる値
  secrets?: string[]
  // false なら systemd の unit の確認をしない（foreground 実行・test）
  verifyUnit?: boolean
}

async function verifyUnitName(
  expectedUnit: string,
  env: Readonly<Record<string, string | undefined>>,
) {
  if ((env.INVOCATION_ID ?? '') === '') {
    throw Object.assign(
      new Error(
        'service_unit_unverified: INVOCATION_ID がありません。systemd の unit として起動するか、foreground では araya service run を使ってください',
      ),
      { code: 'service_unit_unverified' },
    )
  }

  if (
    path.posix.basename(
      (await fs.promises.readFile('/proc/self/cgroup', 'utf8'))
        .trim()
        .split(/\r?\n/u)
        .map((line) => {
          return line.split(':').at(-1) ?? ''
        })
        .filter((value) => {
          return value !== ''
        })
        .at(-1) ?? '',
    ) !== expectedUnit
  ) {
    throw Object.assign(
      new Error(`service_unit_unverified: unit の名前が一致しません（期待 ${expectedUnit}）`),
      {
        code: 'service_unit_unverified',
      },
    )
  }
}

// systemd の unit として起動してよいか確かめる。foreground 実行は verify: false
export async function verifyServiceUnit(ctx: ProcessContext, verify: boolean | undefined) {
  if (verify === false) return

  await verifyUnitName(
    serviceUnitName(dataDirHash(await fs.promises.realpath(ctx.dataDir))),
    ctx.env,
  )
}

export type ResidentLoopPortDependencies = {
  chatHandler: () => ChatHandler | null
  publishNotice: NotificationService['deliverLoopNotice']
  beforeInject?: () => Promise<void>
}

export function createResidentLoopPorts(deps: ResidentLoopPortDependencies) {
  return {
    inject: async (input, reply) => {
      const handler = deps.chatHandler()

      if (handler === null) {
        throw new Error(
          input.purpose === 'notice'
            ? 'loop_notice_unavailable: chat handler がまだ ready ではありません'
            : 'loop_inject_unavailable: chat handler がまだ ready ではありません',
        )
      }

      await deps.beforeInject?.()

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
      await deps.publishNotice(text, eventId, sourceItemIds)
    },
    publishNotice: deps.publishNotice,
  } satisfies Partial<AppHostLoopPorts>
}

// transportReady の resolver が Promise の executor で差し替わるまでの初期値
function ignoreTransportReady() {}

export function createResidentPlugin(ctx: ProcessContext, options: ResidentOptions = {}) {
  const waits: ShutdownWaits = { ...SHUTDOWN_WAIT_MS, ...options.shutdownWaits }
  let redactor = createRedactor(collectSecretValues(ctx.env))
  let notifications: NotificationService | undefined
  let resolveTransportReady: (ready: boolean) => void = ignoreTransportReady
  const transportReady = new Promise<boolean>((resolve) => {
    resolveTransportReady = resolve
  })
  const chatHandlerRef: { current: ChatHandler | null } = { current: null }

  function logError(log: ProcessContext['log'], type: string, error: unknown) {
    log({
      type,
      message: redactor
        .redact(error instanceof Error ? error.message : String(error))
        .slice(0, 500),
    })
  }

  async function prepare(ctx: ProcessContext) {
    redactor = createRedactor(
      [...new Set([...collectSecretValues(ctx.env), ...(options.secrets ?? [])])].filter(
        (value) => {
          return value !== ''
        },
      ),
    )
    ctx.log({
      type: 'resident_shutdown_budget',
      notificationRetryMs: waits.notificationRetryMs,
      drainMs: waits.drainMs,
      totalMs: SHUTDOWN_BUDGET_TOTAL_MS,
    })

    try {
      await verifyServiceUnit(ctx, options.verifyUnit)
    } catch (error) {
      logError(ctx.log, 'unit_unverified', error)

      return { ok: false, exitCode: 1 } satisfies PreparedProcess
    }

    notifications = await createNotificationService({
      dataDir: ctx.dataDir,
      redactor,
      log: ctx.log,
      nowMs: ctx.nowMs,
      sleep: ctx.sleep,
      stopSignal: ctx.stopSignal,
      sinks: [],
      retryBackoffMs: options.notificationRetryBackoffMs,
      storeFactory: options.notificationStoreFactory,
      fallbackJournalFactory: options.notificationFallbackJournalFactory,
      reportFloorStoreFactory: options.reportFloorStoreFactory,
    })
    const { deliverReport, deliverProgress, releaseReport, deliverLoopNotice } = notifications

    return {
      ok: true,
      redactor,
      core: {
        transport: { deliverReport, deliverProgress, releaseReport },
        transportReady: async () => {
          return await transportReady
        },
        loop: {
          ...createResidentLoopPorts({
            chatHandler: () => {
              return chatHandlerRef.current
            },
            publishNotice: deliverLoopNotice,
          }),
          pollMs: options.loopPollMs,
          runCommand: options.loopRunCommand,
          observationTimeoutMs: options.loopObservationTimeoutMs,
        },
      },
    } satisfies PreparedProcess
  }

  async function run(ctx: ProcessContext, runtime: ProcessRuntime) {
    const { appHost, started } = runtime
    const log = ctx.log
    let frontendBridge: Awaited<ReturnType<typeof startResidentFrontendBridge>>
    let notificationRetryTask = Promise.resolve()
    let cliControl: ReturnType<typeof startResidentCliControl>
    let chatHandler: ChatHandler | undefined
    let runtimeExitCode = 0

    function stopExternalAdmission() {
      frontendBridge?.stopAccepting()
    }
    ctx.stopSignal.addEventListener('abort', stopExternalAdmission, { once: true })

    try {
      if (!started.ok) {
        logError(log, 'resident_session_unavailable', started.error)
        runtimeExitCode = 1
        return runtimeExitCode
      }

      chatHandler = createChatHandler({
        // 接続口が無いので、message の admission は使わない
        config: { guildId: '', channelId: '', allowedUserIds: [] },
        botUserId: 'paseo-local',
        session: started.session,
        dataDir: ctx.dataDir,
        nowMs: ctx.nowMs,
        env: ctx.env,
        runCommand: options.loopRunCommand,
        redactor,
        log,
      })
      chatHandlerRef.current = chatHandler

      frontendBridge = await startResidentFrontendBridge({
        dataDir: ctx.dataDir,
        session: appHost.session(),
        chatHandler: () => {
          return chatHandlerRef.current
        },
        redactor,
        log,
        stopSignal: ctx.stopSignal,
        notificationHistory: async (cursor, limit) => {
          if (notifications === undefined) {
            throw new Error('notification_store_unavailable')
          }
          return await notifications.history(cursor, limit)
        },
        factory: options.frontendBridgeFactory,
        startTimeoutMs: options.frontendBridgeStartTimeoutMs,
      })

      if (frontendBridge === undefined) {
        resolveTransportReady(false)
        runtimeExitCode = ctx.stopSignal.aborted ? 0 : 1
        return runtimeExitCode
      }

      cliControl = startResidentCliControl({
        dataDir: ctx.dataDir,
        nowMs: ctx.nowMs,
        log,
        pollMs: options.cliControlPollMs,
        redactor,
        chatHandler: () => {
          return chatHandlerRef.current
        },
        guildId: '',
        channelId: '',
      })

      log({ type: 'resident_ready' })
      resolveTransportReady(true)
      notificationRetryTask = notifications?.retryPendingNotifications() ?? Promise.resolve()

      while (!ctx.stopSignal.aborted) {
        await ctx.sleep(options.pollMs ?? DEFAULT_POLL_MS, ctx.stopSignal)
      }
    } catch (error) {
      if (ctx.stopSignal.aborted) {
        log({ type: 'resident_stopping', reason: ctx.stopSignal.reason ?? 'signal' })
      } else {
        logError(log, 'resident_runtime_failed', error)
        runtimeExitCode = 1
      }
    } finally {
      cliControl?.stop()
      stopExternalAdmission()
      ctx.stopSignal.removeEventListener('abort', stopExternalAdmission)
      resolveTransportReady(false)
      const retried = await withBudget(notificationRetryTask, waits.notificationRetryMs)
      if (retried.outcome === 'timeout') {
        log({ type: 'notification_retry_shutdown_timeout', budgetMs: waits.notificationRetryMs })
      } else if (retried.outcome === 'failed') {
        log({ type: 'notification_retry_shutdown_failed' })
      }
      const shutdownOutcome = await appHost.shutdown({
        loopBudgetMs: waits.loopMs,
        sessionBudgetMs: waits.sessionMs,
        onQuiesce: async () => {
          chatHandler?.stopAccepting()
          if (chatHandler !== undefined) {
            const drained = await withBudget(chatHandler.drain(), waits.drainMs)
            if (drained.outcome === 'timeout') {
              log({ type: 'resident_chat_drain_timeout', budgetMs: waits.drainMs })
            } else if (drained.outcome === 'failed') {
              logError(log, 'resident_chat_drain_failed', drained.error)
            }
          }
          if (frontendBridge !== undefined) {
            // Gateway を持たないので、Gateway close 用の budget を Bridge close に充てる
            const bridgeClosed = await withBudget(frontendBridge.close(), waits.gatewayMs)
            if (bridgeClosed.outcome === 'timeout') {
              log({
                type: 'resident_shutdown_timeout',
                step: 'frontend_bridge_close',
                budgetMs: waits.gatewayMs,
              })
            } else if (bridgeClosed.outcome === 'failed') {
              logError(log, 'resident_frontend_bridge_close_failed', bridgeClosed.error)
            }
          }
        },
      })
      if (shutdownOutcome.loop === 'timeout') {
        log({ type: 'resident_shutdown_timeout', step: 'loop_run' })
      }
      if (shutdownOutcome.session === 'timeout') {
        log({ type: 'resident_shutdown_timeout', step: 'agent_session_close' })
      } else if (
        shutdownOutcome.sessionError !== null &&
        shutdownOutcome.sessionError !== undefined
      ) {
        logError(log, 'resident_session_close_failed', shutdownOutcome.sessionError)
      }
      chatHandlerRef.current = null
    }

    return runtimeExitCode
  }

  return typed<TransportPlugin>({ name: 'araya', prepare, run })
}
