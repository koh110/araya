// Discord の Mission 入口の組み立て。env で変えられるのは利用者の好み（書き出しと専用 channel）だけ
import { createMissionEntryFactory } from '../core/mission-entry.ts'
import type { DiscordChatMessage } from './chat.ts'
import { createMissionRuntimeOpener, type MissionModelResolver } from './mission-runtime-opener.ts'

export function createDiscordMissionEntry(
  env: Readonly<Record<string, string | undefined>>,
  // test が差し替える依存。省略時は本番の model 解決と既定の照合間隔
  deps: { resolveModel?: MissionModelResolver; reconcileIntervalMs?: number } = {},
) {
  const missionChannels = (env.ARAYA_MISSION_CHANNEL_IDS ?? '')
    .split(',')
    .map((value) => {
      return value.trim()
    })
    .filter((value) => {
      return value !== ''
    })
  return createMissionEntryFactory<DiscordChatMessage>({
    config: {
      missionChannels,
      // 空の prefix は全 message が Mission になるので既定に戻す
      missionPrefix: env.ARAYA_MISSION_PREFIX || '/mission ',
    },
    openRuntime: createMissionRuntimeOpener({ env, resolveModel: deps.resolveModel }),
    reconcileIntervalMs: deps.reconcileIntervalMs,
  })
}
