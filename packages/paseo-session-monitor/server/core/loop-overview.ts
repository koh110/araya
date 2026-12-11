/**
 * loop 概況の読み込み。
 *
 * loop の状態は `~/.araya/loop/state.json` に永続化される (stateFile は
 * packages/araya/src/config.ts で確定)。この checkout では loop.sqlite が
 * 存在しないため、state.json を正とする。読み取り専用で開き、書かない。
 */
import { readFileSync, existsSync } from "node:fs";
import type {
  LoopGoalSummary,
  LoopInjectSummary,
  LoopOverview,
  LoopProposalSummary,
} from "../../shared/core/types.ts";

export type { LoopGoalSummary, LoopInjectSummary, LoopOverview, LoopProposalSummary };

const MAX_TEXT = 160;

function truncateText(value: unknown): string {
  if (typeof value !== "string") {
    return "";
  }
  const collapsed = value.replace(/\s+/g, " ").trim();
  return collapsed.length > MAX_TEXT ? `${collapsed.slice(0, MAX_TEXT - 1)}…` : collapsed;
}

export function loopOverview(statePath: string, now = Date.now()): LoopOverview {
  const emptyWarnings: string[] = [];
  if (!existsSync(statePath)) {
    return {
      statePath,
      available: false,
      settings: { enabled: null, mode: null, tickMinutes: null, maxRunsPerDay: null },
      loop: { consecutiveFailures: null, failureCooldownUntil: null, observationCount: 0 },
      goals: [],
      pendingProposals: [],
      recentRuns: { count: 0, lastRunAt: null },
      injectRequests: [],
      warnings: [`loop state.json が見つかりません: ${statePath}`],
    };
  }
  let raw: Record<string, any>;
  try {
    raw = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, any>;
  } catch (error) {
    emptyWarnings.push(`loop state.json を読めません: ${error instanceof Error ? error.message : String(error)}`);
    return {
      statePath,
      available: false,
      settings: { enabled: null, mode: null, tickMinutes: null, maxRunsPerDay: null },
      loop: { consecutiveFailures: null, failureCooldownUntil: null, observationCount: 0 },
      goals: [],
      pendingProposals: [],
      recentRuns: { count: 0, lastRunAt: null },
      injectRequests: [],
      warnings: emptyWarnings,
    };
  }

  const settings = (raw.settings ?? {}) as Record<string, unknown>;
  const loop = (raw.loop ?? {}) as Record<string, unknown>;
  const goals = Array.isArray(raw.goals) ? (raw.goals as Array<Record<string, unknown>>) : [];
  const proposals = Array.isArray(raw.proposals) ? (raw.proposals as Array<Record<string, unknown>>) : [];
  const runs = Array.isArray(raw.runs) ? (raw.runs as Array<Record<string, unknown>>) : [];
  const injects = Array.isArray(raw.injectRequests) ? (raw.injectRequests as Array<Record<string, unknown>>) : [];

  // proposal の status 語彙は open / resolved / expired（araya 側 LOOP_PROPOSAL_STATUSES）。
  // 「承認待ち」は open。"pending" は inject の語彙で proposal には存在しない
  const pendingProposals = proposals
    .filter((proposal) => proposal.status === "open")
    .map((proposal) => ({
      key: String(proposal.key ?? ""),
      decision: String(proposal.decision ?? ""),
      goalKeys: Array.isArray(proposal.goalKeys) ? proposal.goalKeys.map(String) : [],
      status: String(proposal.status ?? ""),
      createdAt: typeof proposal.createdAt === "string" ? proposal.createdAt : null,
      expiresAt: typeof proposal.expiresAt === "string" ? proposal.expiresAt : null,
    }));

  const lastRunAt = runs.length > 0 ? runs[runs.length - 1]?.updatedAt : null;
  const lastRun = runs.length > 0 ? runs[runs.length - 1] : undefined;

  // inject の status 語彙は pending / injected / failed（araya 側 LOOP_INJECT_STATUSES）。
  // 未解決 = まだ main 会話へ届いていない（pending か failed）。"resolved" は proposal の語彙
  const injectSummaries = injects
    .filter((inject) => inject.status === "pending" || inject.status === "failed")
    .slice(-10)
    .map((inject) => ({
      key: String(inject.key ?? ""),
      status: String(inject.status ?? ""),
      decision: String(inject.decision ?? ""),
      injectedAt: typeof inject.injectedAt === "string" ? inject.injectedAt : null,
    }));

  return {
    statePath,
    available: true,
    settings: {
      enabled: typeof settings.enabled === "boolean" ? settings.enabled : null,
      mode: typeof settings.mode === "string" ? settings.mode : null,
      tickMinutes: typeof settings.tickMinutes === "number" ? settings.tickMinutes : null,
      maxRunsPerDay: typeof settings.maxRunsPerDay === "number" ? settings.maxRunsPerDay : null,
    },
    loop: {
      consecutiveFailures: typeof loop.consecutiveFailures === "number" ? loop.consecutiveFailures : null,
      failureCooldownUntil:
        typeof loop.failureCooldownUntil === "number" && loop.failureCooldownUntil > now
          ? loop.failureCooldownUntil
          : null,
      observationCount: Array.isArray(loop.observations) ? loop.observations.length : 0,
    },
    goals: goals.map((goal) => ({
      key: truncateText(goal.key),
      status: truncateText(goal.status),
      objective: truncateText(goal.objective),
      updatedAt: typeof goal.updatedAt === "string" ? goal.updatedAt : null,
    })),
    pendingProposals,
    recentRuns: {
      count: runs.length,
      lastRunAt: typeof lastRun?.updatedAt === "string" ? lastRun.updatedAt : (typeof lastRunAt === "string" ? lastRunAt : null),
    },
    injectRequests: injectSummaries,
    warnings: [],
  };
}
