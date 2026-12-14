/** RPC handler を登録し、Loop Goal の更新は Araya Bridge 経由で委譲する。 */
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  decisionInboxRpc,
  decisionInboxArchiveListRpc,
  decisionInboxArchiveItemRpc,
  loopGoalDeletePrepareRpc,
  loopGoalDeletePurgeRpc,
  loopGoalDeleteRetireRpc,
  loopGoalUpdateRpc,
  loopOverviewRpc,
  findArayaMainAgentRpc,
  loopStateJsonReadRpc,
  loopStateJsonWriteRpc,
  listSessionsRpc,
  tailEntryTextRpc,
  tailSessionRpc,
} from "../shared/monitor.ts";
import { listSessions, readTailEntryText, tailSession } from "./core/agent-db.ts";
import {
  defaultAgentDbPath,
  defaultFrontendBridgeSocketPath,
  defaultLoopStatePath,
  loopGoalEditingEnabled,
} from "./config.ts";
import {
  prepareLoopGoalDeletionThroughBridge,
  purgeLoopGoalThroughBridge,
  retireLoopGoalThroughBridge,
  updateLoopGoalThroughBridge,
} from "./core/loop-control.ts";
import {
  readLoopStateJsonThroughBridge,
  writeLoopStateJsonThroughBridge,
} from "./core/loop-state-json.ts";
import {
  archiveDecisionInboxThroughBridge,
  readDecisionInboxThroughBridge,
  readDecisionInboxArchiveThroughBridge,
} from "./core/decision-inbox.ts";
import { loopOverview } from "./core/loop-overview.ts";

export { defaultAgentDbPath, defaultLoopStatePath } from "./config.ts";

function assertLoopGoalMutationEnabled(): void {
  if (!loopGoalEditingEnabled()) {
    throw new Error(
      "明示的な Loop state path または Bridge socket path が設定されているため、Goal の編集・削除を無効にしています",
    );
  }
}

export function registerMonitorHandlers(server: PluginServerContext): void {
  server.handle(findArayaMainAgentRpc, async (_input, { paseo }) => {
    const { entries } = await paseo.agents.list();
    const matching = entries.filter((entry) => entry.agent.provider === "araya-main");
    return { agentId: matching.length === 1 ? matching[0]!.agent.id : null };
  });

  server.handle(listSessionsRpc, () => {
    const { sessions, warnings } = listSessions(defaultAgentDbPath(), { now: Date.now() });
    return { sessions, warnings };
  });
  server.handle(tailSessionRpc, (input) => {
    const { entries, warnings } = tailSession(defaultAgentDbPath(), input.conversationId, {
      limit: input.limit,
      beforeEntryId: input.beforeEntryId,
    });
    return { entries, warnings };
  });
  server.handle(tailEntryTextRpc, (input) => {
    return readTailEntryText(defaultAgentDbPath(), input.conversationId, input.entryId);
  });
  server.handle(loopOverviewRpc, () => {
    const overview = loopOverview(defaultLoopStatePath(), Date.now(), loopGoalEditingEnabled());
    return { overview };
  });
  server.handle(loopStateJsonReadRpc, () =>
    readLoopStateJsonThroughBridge(defaultFrontendBridgeSocketPath(), defaultLoopStatePath()),
  );
  server.handle(loopStateJsonWriteRpc, async (input) => {
    const snapshot = await writeLoopStateJsonThroughBridge(
      defaultFrontendBridgeSocketPath(),
      defaultLoopStatePath(),
      input.json,
      input.expectedRevision,
    );
    return { revision: snapshot.revision };
  });
  server.handle(decisionInboxRpc, async (input) => {
    const snapshot = await readDecisionInboxThroughBridge(defaultFrontendBridgeSocketPath(), {
      cursor: input.cursor ?? null,
      limit: input.limit ?? 20,
    });
    return { snapshot };
  });
  server.handle(decisionInboxArchiveListRpc, async (input) => {
    const snapshot = await readDecisionInboxArchiveThroughBridge(
      defaultFrontendBridgeSocketPath(),
      { cursor: input.cursor ?? null, limit: input.limit ?? 20 },
    );
    return { snapshot };
  });
  server.handle(decisionInboxArchiveItemRpc, async (input) => {
    await archiveDecisionInboxThroughBridge(defaultFrontendBridgeSocketPath(), input.itemId);
    return { archived: true as const };
  });
  server.handle(loopGoalUpdateRpc, async (input) => {
    assertLoopGoalMutationEnabled();
    await updateLoopGoalThroughBridge(defaultFrontendBridgeSocketPath(), input);
    return { updated: true as const };
  });
  server.handle(loopGoalDeletePrepareRpc, async (input) => {
    assertLoopGoalMutationEnabled();
    return await prepareLoopGoalDeletionThroughBridge(defaultFrontendBridgeSocketPath(), input.key);
  });
  server.handle(loopGoalDeleteRetireRpc, async (input) => {
    assertLoopGoalMutationEnabled();
    return await retireLoopGoalThroughBridge(defaultFrontendBridgeSocketPath(), input);
  });
  server.handle(loopGoalDeletePurgeRpc, async (input) => {
    assertLoopGoalMutationEnabled();
    return await purgeLoopGoalThroughBridge(defaultFrontendBridgeSocketPath(), input);
  });
}
