/**
 * RPC handler の登録。データは core module 経由でのみ読み、常に read-only。
 *
 * パス設定:
 * - `ARAYA_AGENT_DB` … agent DB (既定: ~/.araya/agent/agent.sqlite)
 * - `ARAYA_HOOT_STATE` … HOOT state.json (既定: ~/.araya/hoot/state.json)
 */
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { hootOverviewRpc, listSessionsRpc, tailSessionRpc } from "../shared/monitor.ts";
import { listSessions, tailSession } from "../shared/core/agent-db.ts";
import { hootOverview } from "../shared/core/hoot-overview.ts";

export function defaultAgentDbPath(): string {
  return process.env.ARAYA_AGENT_DB?.trim() || join(homedir(), ".araya", "agent", "agent.sqlite");
}

export function defaultHootStatePath(): string {
  return process.env.ARAYA_HOOT_STATE?.trim() || join(homedir(), ".araya", "hoot", "state.json");
}

export function registerMonitorHandlers(server: PluginServerContext): void {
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
  server.handle(hootOverviewRpc, () => {
    const overview = hootOverview(defaultHootStatePath(), Date.now());
    return { overview };
  });
}
