// Discord message を Main 会話と Mission のどちらへ送るか決める routing と、
// Mission へ送る側の handler。Main の会話は従来どおり chat handler が担い、
// HOOT の入口はここで分離する。routing は純粋関数で、channel / prefix の設定だけを見る。
import { join } from 'node:path'
import { openStore, sqliteBackend } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'

import { createChordMissionStore } from './chord-mission-store.ts'
import { createMissionIntake, principalForAuthor, type IntakeStore } from './mission-intake.ts'
import type { MissionTransition } from './mission-reconciler.ts'
import { createMissionRuntime } from './mission-runtime.ts'
import type { RuntimePort } from './runtime-port.ts'
import { createMissionReconcileLoop } from './mission-reconcile.ts'

// 入口の message は Discord 固有の型に依存させず、必要な field だけの構造型で受ける。
// DiscordChatMessage はこの型に構造的に適合する。
export type MissionEntryMessage = {
  messageId: string
  userId: string
  channelId: string
  content: string
}

export type MissionEntryReply = (content: string, nonce: string) => Promise<void>

export type MissionRouteTarget = {
  targetKey: string
  goalId: string
}

export type MissionEntryConfig = {
  // channel ID → 対象。ここに載る channel の message は Main 会話ではなく Mission になる
  missionChannels: Readonly<Record<string, MissionRouteTarget>>
  // prefix が付いた message は channel に関係なく Mission になる。prefix 自体は本文から除く
  missionPrefix?: string
  // prefix 経由の既定の対象。未設定なら prefix は無効
  prefixTarget?: MissionRouteTarget
}

export type MissionMessageRoute =
  | { kind: 'chat' }
  | { kind: 'mission'; target: MissionRouteTarget; content: string }

export function routeMissionMessage(
  message: MissionEntryMessage,
  config: MissionEntryConfig,
): MissionMessageRoute {
  const channelTarget = config.missionChannels[message.channelId]
  if (channelTarget !== undefined) {
    return { kind: 'mission', target: channelTarget, content: message.content }
  }
  if (
    config.missionPrefix !== undefined &&
    config.prefixTarget !== undefined &&
    message.content.startsWith(config.missionPrefix)
  ) {
    return {
      kind: 'mission',
      target: config.prefixTarget,
      content: message.content.slice(config.missionPrefix.length),
    }
  }
  return { kind: 'chat' }
}

// issue / PR の参照があれば、それを衝突単位にする（番号は issue と PR で共通）。
// 参照が無い依頼は対象を特定できないので、Mission ごとに独立させる
export function targetKeyOf(content: string, base: string, messageId: string): string {
  const match =
    /github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+)/u.exec(content) ??
    /(?<![\w./-])([\w.-]+\/[\w.-]+)#(\d+)/u.exec(content)
  return match === null
    ? `${base}:message:${messageId}`
    : `github:${match[1]?.toLowerCase()}#${match[2]}`
}

export type MissionEntryDependencies<M extends MissionEntryMessage = MissionEntryMessage> = {
  config: MissionEntryConfig
  store: IntakeStore
  runtime: RuntimePort
  // chat へ回す側。省略すると chat 宛の message は無視する
  chatHandle?: (message: M, reply: MissionEntryReply) => Promise<void>
  now(): string
  leaseExpiresAt(): string
}

export function createMissionEntryHandler<M extends MissionEntryMessage = MissionEntryMessage>(
  deps: MissionEntryDependencies<M>,
) {
  const missions = createMissionRuntime(deps.store, deps.runtime)
  const intake = createMissionIntake(deps.store, missions, (authorId) => {
    return principalForAuthor(authorId, 'discord')
  })
  return {
    async handle(message: M, reply: MissionEntryReply): Promise<void> {
      const route = routeMissionMessage(message, deps.config)
      if (route.kind === 'chat') {
        await deps.chatHandle?.(message, reply)
        return
      }
      const result = await intake.intake(
        {
          messageId: message.messageId,
          authorId: message.userId,
          channelId: message.channelId,
          content: route.content,
          targetKey: targetKeyOf(route.content, route.target.targetKey, message.messageId),
          goalId: route.target.goalId,
        },
        { now: deps.now(), leaseExpiresAt: deps.leaseExpiresAt() },
      )
      if (result.ok) {
        await reply(
          `Mission を受付しました（${result.mission.id}）。実行を開始します。`,
          message.messageId,
        )
        return
      }
      if (result.reason === 'already_claimed') {
        // 順番待ちはしないので、起動されない queued を残さず閉じる
        await missions.cancel(`mission:${message.messageId}`, {
          now: deps.now(),
          principal: principalForAuthor(message.userId, 'discord'),
        })
        await reply(
          '同じ対象の Mission が実行中のため受付できませんでした。完了後に送り直してください。',
          message.messageId,
        )
        return
      }
      await reply(`Mission を受付できませんでした（${result.reason}）。`, message.messageId)
    },
  }
}

// transport が起動時に呼ぶ factory。chatHandle は chatHandlerRef を late binding で読む
// closure で渡すので、mission entry は chat handler の作成順に依存しない
export type MissionEntryFactory<M extends MissionEntryMessage = MissionEntryMessage> = (input: {
  dataDir: string
  nowMs: () => number
  chatHandle: (message: M, reply: MissionEntryReply) => Promise<void>
  notify?: (text: string, eventId: string) => Promise<void>
}) => Promise<{
  handler: ReturnType<typeof createMissionEntryHandler<M>>
  reconcileLoop: ReturnType<typeof createMissionReconcileLoop>
  // 端末の利用者（OS user の境界で人間とみなす）による停止。結果の説明を返し、失敗は throw する
  cancel(missionId: string): Promise<string>
  close(): Promise<void>
} | null>

// Pi Durable runtime の組み立て（model 解決・storage・session index）は opener に委ねる。
// mission store の Chord 開きだけ factory 側で担う
export type MissionRuntimeOpener = (input: {
  dataDir: string
  nowMs: () => number
}) => Promise<{ port: RuntimePort; close: () => Promise<void> } | null>

export function createMissionEntryFactory<
  M extends MissionEntryMessage = MissionEntryMessage,
>(deps: {
  config: MissionEntryConfig
  openRuntime: MissionRuntimeOpener
  leaseMs?: number
  reconcileIntervalMs?: number
  onMissionTransition?: (transition: MissionTransition) => Promise<void> | void
  log?: (entry: Record<string, unknown>) => void
}): MissionEntryFactory<M> {
  return async ({ dataDir, nowMs, chatHandle, notify }) => {
    const runtime = await deps.openRuntime({ dataDir, nowMs })
    if (runtime === null) {
      return null
    }
    const missionStore = await openStore(
      sqliteBackend(await openNodeSqliteDatabase(join(dataDir, 'missions.sqlite'))),
      BACKGROUND_CONTEXT,
    )
    const missions = createChordMissionStore(missionStore)
    const leaseMs = deps.leaseMs ?? 30 * 60 * 1000
    const handler = createMissionEntryHandler({
      config: deps.config,
      store: missions,
      runtime: runtime.port,
      chatHandle,
      now: () => {
        return new Date(nowMs()).toISOString()
      },
      leaseExpiresAt: () => {
        return new Date(nowMs() + leaseMs).toISOString()
      },
    })
    const reconcileLoop = createMissionReconcileLoop({
      store: missions,
      runtime: runtime.port,
      now: () => {
        return new Date(nowMs()).toISOString()
      },
      intervalMs: deps.reconcileIntervalMs,
      onTransition: deps.onMissionTransition ?? (() => {}),
      notify,
      log: deps.log,
    })
    async function cancel(missionId: string): Promise<string> {
      if (runtime === null) {
        throw new Error('mission_runtime_unavailable')
      }
      const result = await createMissionRuntime(missions, runtime.port).cancel(missionId, {
        now: new Date(nowMs()).toISOString(),
        principal: { id: 'cli', kind: 'human', scopes: [] },
      })
      if (!result.ok) {
        throw new Error(`mission_cancel_${result.reason}: ${missionId}`)
      }
      if (result.mission.state !== 'cancelled') {
        return `Mission は ${result.mission.state} のため停止していません（${missionId}）`
      }
      if (result.execution === 'unknown') {
        throw new Error(
          `mission_cancel_stop_unconfirmed: cancelled にしましたが実行の停止を確認できません。同じ command で再試行してください（${missionId}）`,
        )
      }
      return `Mission を停止しました（${missionId}）`
    }
    async function close(): Promise<void> {
      reconcileLoop.stop()
      await runtime?.close()
      await missionStore.close(BACKGROUND_CONTEXT)
    }
    return { handler, reconcileLoop, cancel, close }
  }
}
