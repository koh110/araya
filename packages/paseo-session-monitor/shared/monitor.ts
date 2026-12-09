/**
 * server ↔ client で共有する RPC 定義。
 * @getpaseo/plugin の defineRpc + zod スキーマ (確認センター plugin と同 way)。
 */
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import type { SessionState } from "../core/classify.ts";
import type { HootGoalSummary, HootInjectSummary, HootOverview, HootProposalSummary } from "../core/hoot-overview.ts";
import type { SessionSummary, TailEntry, TailEntryKind } from "../core/agent-db.ts";

const sessionStateSchema = z.enum(["running", "waiting", "idle", "finished"]);
const sessionRoleSchema = z.enum(["main", "child"]);
const tailEntryKindSchema = z.enum([
  "assistant",
  "user",
  "tool-result",
  "compaction",
  "reset",
  "system",
  "unknown",
]);

export const sessionSummarySchema = z.object({
  conversationId: z.number().int(),
  role: sessionRoleSchema,
  name: z.string().nullable(),
  parentConversationId: z.number().int().nullable(),
  state: sessionStateSchema,
  lastActivityAt: z.number().int().nullable(),
  activeTaskCount: z.number().int(),
  waitingTaskCount: z.number().int(),
  terminalTaskCount: z.number().int(),
});

export const tailEntrySchema = z.object({
  entryId: z.number().int(),
  conversationId: z.number().int(),
  timestamp: z.number().int().nullable(),
  kind: tailEntryKindSchema,
  summary: z.string(),
  toolName: z.string().nullable(),
  isError: z.boolean().nullable(),
});

export const hootGoalSummarySchema = z.object({
  key: z.string(),
  status: z.string(),
  objective: z.string(),
  updatedAt: z.string().nullable(),
});

export const hootProposalSummarySchema = z.object({
  key: z.string(),
  decision: z.string(),
  goalKeys: z.array(z.string()),
  status: z.string(),
  createdAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
});

export const hootInjectSummarySchema = z.object({
  key: z.string(),
  status: z.string(),
  decision: z.string(),
  injectedAt: z.string().nullable(),
});

export const listSessionsRpc = defineRpc({
  name: "session-monitor.list-sessions",
  input: z.object({}),
  output: z.object({
    sessions: z.array(sessionSummarySchema),
    warnings: z.array(z.string()),
  }),
});

export const tailSessionRpc = defineRpc({
  name: "session-monitor.tail-session",
  input: z.object({
    conversationId: z.number().int(),
    limit: z.number().int().positive().max(200).optional(),
    beforeEntryId: z.number().int().positive().optional(),
  }),
  output: z.object({
    entries: z.array(tailEntrySchema),
    warnings: z.array(z.string()),
  }),
});

export const hootOverviewRpc = defineRpc({
  name: "session-monitor.hoot-overview",
  input: z.object({}),
  output: z.object({
    overview: z.object({
      statePath: z.string(),
      available: z.boolean(),
      settings: z.object({
        enabled: z.boolean().nullable(),
        mode: z.string().nullable(),
        tickMinutes: z.number().nullable(),
        maxRunsPerDay: z.number().nullable(),
      }),
      loop: z.object({
        consecutiveFailures: z.number().nullable(),
        failureCooldownUntil: z.number().nullable(),
        observationCount: z.number().int(),
      }),
      goals: z.array(hootGoalSummarySchema),
      pendingProposals: z.array(hootProposalSummarySchema),
      recentRuns: z.object({
        count: z.number().int(),
        lastRunAt: z.string().nullable(),
      }),
      injectRequests: z.array(hootInjectSummarySchema),
      warnings: z.array(z.string()),
    }),
  }),
});

export type SessionStateType = SessionState;
export type SessionSummaryType = SessionSummary;
export type TailEntryType = TailEntry;
export type TailEntryKindType = TailEntryKind;
export type HootOverviewType = HootOverview;
export type HootGoalSummaryType = HootGoalSummary;
export type HootProposalSummaryType = HootProposalSummary;
export type HootInjectSummaryType = HootInjectSummary;
