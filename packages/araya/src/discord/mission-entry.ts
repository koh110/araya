// Discord message を Main 会話と Mission のどちらへ送るか決める routing と、
// Mission へ送る側の handler。Main の会話は従来どおり chat handler が担い、
// HOOT の入口はここで分離する。routing は純粋関数で、channel / prefix の設定だけを見る。
import type { DiscordChatMessage, DiscordChatReply } from './chat.ts'
import { MissionIntake, type IntakeStore } from '../core/mission-intake.ts'
import { MissionRuntime } from '../core/mission-runtime.ts'
import type { RuntimePort } from '../core/runtime-port.ts'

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

export type DiscordMessageRoute =
  | { kind: 'chat' }
  | { kind: 'mission'; target: MissionRouteTarget; content: string }

export function routeDiscordMessage(message: DiscordChatMessage, config: MissionEntryConfig): DiscordMessageRoute {
  const channelTarget = config.missionChannels[message.channelId]
  if (channelTarget !== undefined) {
    return { kind: 'mission', target: channelTarget, content: message.content }
  }
  if (config.missionPrefix !== undefined && config.prefixTarget !== undefined && message.content.startsWith(config.missionPrefix)) {
    return { kind: 'mission', target: config.prefixTarget, content: message.content.slice(config.missionPrefix.length) }
  }
  return { kind: 'chat' }
}

export type MissionEntryDependencies = {
  config: MissionEntryConfig
  store: IntakeStore
  runtime: RuntimePort
  // chat へ回す側。省略すると chat 宛の message は無視する
  chatHandle?: (message: DiscordChatMessage, reply: DiscordChatReply) => Promise<void>
  now(): string
  leaseExpiresAt(): string
}

export function createMissionEntryHandler(deps: MissionEntryDependencies) {
  const intake = new MissionIntake(deps.store, new MissionRuntime(deps.store, deps.runtime))
  return {
    async handle(message: DiscordChatMessage, reply: DiscordChatReply): Promise<void> {
      const route = routeDiscordMessage(message, deps.config)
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
          targetKey: route.target.targetKey,
          goalId: route.target.goalId,
        },
        { now: deps.now(), leaseExpiresAt: deps.leaseExpiresAt() },
      )
      if (result.ok) {
        await reply(`Mission を受付しました（${result.mission.id}）。実行を開始します。`, message.messageId)
        return
      }
      await reply(`Mission を受付できませんでした（${result.reason}）。`, message.messageId)
    },
  }
}

// transport が起動時に呼ぶ factory。chatHandle は chatHandlerRef を late binding で読む
// closure で渡すので、mission entry は chat handler の作成順に依存しない
export type MissionEntryFactory = (input: {
  dataDir: string
  nowMs: () => number
  chatHandle: (message: DiscordChatMessage, reply: DiscordChatReply) => Promise<void>
}) => Promise<ReturnType<typeof createMissionEntryHandler> | null>
