/** RPC handler を登録し、Loop Goal の更新は Araya Bridge 経由で委譲する。 */
import type { PluginServerContext } from '@getpaseo/plugin/server'
import {
  decisionInboxRpc,
  decisionInboxArchiveListRpc,
  decisionInboxArchiveItemRpc,
  decisionInboxAnswerRpc,
  decisionWorkGroupAnswerRpc,
  decisionWorkGroupListRpc,
  loopGoalDeletePrepareRpc,
  loopGoalDeletePurgeRpc,
  loopGoalDeleteRetireRpc,
  loopGoalSwitchRpc,
  loopGoalUpdateRpc,
  loopOverviewRpc,
  loopStateJsonReadRpc,
  loopStateJsonWriteRpc,
  listSessionsRpc,
  tailEntryTextRpc,
  tailSessionRpc,
} from '../shared/monitor.ts'
import { listSessions, readTailEntryText, tailSession } from './core/agent-db.ts'
import { pageSessions, SESSION_LIST_LIMIT } from './core/session-list-page.ts'
import {
  defaultAgentDbPath,
  defaultFrontendBridgeSocketPath,
  defaultLoopStatePath,
  loopGoalEditingEnabled,
} from './config.ts'
import {
  prepareLoopGoalDeletionThroughBridge,
  purgeLoopGoalThroughBridge,
  retireLoopGoalThroughBridge,
  switchLoopGoalThroughBridge,
  updateLoopGoalThroughBridge,
} from './core/loop-control.ts'
import {
  readLoopStateJsonThroughBridge,
  writeLoopStateJsonThroughBridge,
} from './core/loop-state-json.ts'
import {
  archiveDecisionInboxThroughBridge,
  answerDecisionInboxThroughBridge,
  readDecisionInboxThroughBridge,
  readDecisionInboxArchiveThroughBridge,
} from './core/decision-inbox.ts'
import {
  answerWorkGroupDecisionThroughBridge,
  readWorkGroupDecisionsThroughBridge,
} from './core/work-group-decisions.ts'
import { registerMainConversationHandlers } from './core/main-conversation.ts'
import { loopOverview } from './core/loop-overview.ts'

export { defaultAgentDbPath, defaultLoopStatePath } from './config.ts'

function assertLoopGoalMutationEnabled() {
  if (!loopGoalEditingEnabled()) {
    throw new Error(
      '明示的な Loop state path または Bridge socket path が設定されているため、Goal の操作を無効にしています',
    )
  }
}

export function registerMonitorHandlers(server: PluginServerContext) {
  registerMainConversationHandlers(server, defaultFrontendBridgeSocketPath(), defaultAgentDbPath())

  server.handle(listSessionsRpc, () => {
    const { sessions, warnings } = listSessions(defaultAgentDbPath(), {
      now: Date.now(),
    })
    const page = pageSessions(sessions, SESSION_LIST_LIMIT)
    return { sessions: page.sessions, total: page.total, warnings }
  })
  server.handle(tailSessionRpc, (input) => {
    const { entries, warnings } = tailSession(defaultAgentDbPath(), input.conversationId, {
      limit: input.limit,
      beforeEntryId: input.beforeEntryId,
    })
    return { entries, warnings }
  })
  server.handle(tailEntryTextRpc, (input) => {
    return readTailEntryText(defaultAgentDbPath(), input.conversationId, input.entryId)
  })
  server.handle(loopOverviewRpc, () => {
    return { overview: loopOverview(defaultLoopStatePath(), Date.now(), loopGoalEditingEnabled()) }
  })
  server.handle(loopStateJsonReadRpc, () => {
    return readLoopStateJsonThroughBridge(defaultFrontendBridgeSocketPath(), defaultLoopStatePath())
  })
  server.handle(loopStateJsonWriteRpc, async (input) => {
    const { revision } = await writeLoopStateJsonThroughBridge(
      defaultFrontendBridgeSocketPath(),
      defaultLoopStatePath(),
      input.json,
      input.expectedRevision,
    )
    return { revision }
  })
  server.handle(decisionInboxRpc, async (input) => {
    return {
      snapshot: await readDecisionInboxThroughBridge(defaultFrontendBridgeSocketPath(), {
        cursor: input.cursor ?? null,
        limit: input.limit ?? 20,
      }),
    }
  })
  server.handle(decisionInboxArchiveListRpc, async (input) => {
    return {
      snapshot: await readDecisionInboxArchiveThroughBridge(defaultFrontendBridgeSocketPath(), {
        cursor: input.cursor ?? null,
        limit: input.limit ?? 20,
      }),
    }
  })
  server.handle(decisionInboxArchiveItemRpc, async (input) => {
    await archiveDecisionInboxThroughBridge(defaultFrontendBridgeSocketPath(), input.itemId)
    return { archived: true as const }
  })
  server.handle(decisionInboxAnswerRpc, async (input) => {
    const result = await answerDecisionInboxThroughBridge(defaultFrontendBridgeSocketPath(), input)
    return { answerId: result.answerId, deliveryStatus: result.deliveryStatus }
  })
  server.handle(decisionWorkGroupListRpc, async () => {
    return await readWorkGroupDecisionsThroughBridge(defaultFrontendBridgeSocketPath())
  })
  server.handle(decisionWorkGroupAnswerRpc, async (input) => {
    return await answerWorkGroupDecisionThroughBridge(defaultFrontendBridgeSocketPath(), input)
  })
  server.handle(loopGoalUpdateRpc, async (input) => {
    assertLoopGoalMutationEnabled()
    await updateLoopGoalThroughBridge(defaultFrontendBridgeSocketPath(), input)
    return { updated: true as const }
  })
  server.handle(loopGoalSwitchRpc, async (input) => {
    assertLoopGoalMutationEnabled()
    return await switchLoopGoalThroughBridge(defaultFrontendBridgeSocketPath(), input)
  })
  server.handle(loopGoalDeletePrepareRpc, async (input) => {
    assertLoopGoalMutationEnabled()
    return await prepareLoopGoalDeletionThroughBridge(defaultFrontendBridgeSocketPath(), input.key)
  })
  server.handle(loopGoalDeleteRetireRpc, async (input) => {
    assertLoopGoalMutationEnabled()
    return await retireLoopGoalThroughBridge(defaultFrontendBridgeSocketPath(), input)
  })
  server.handle(loopGoalDeletePurgeRpc, async (input) => {
    assertLoopGoalMutationEnabled()
    return await purgeLoopGoalThroughBridge(defaultFrontendBridgeSocketPath(), input)
  })
}
