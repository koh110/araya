/**
 * HOOT 概況の読み込み。
 *
 * HOOT の状態は `~/.araya/hoot/state.json` に永続化される (stateFile は
 * packages/araya/src/config.ts で確定)。この checkout では hoot.sqlite が
 * 存在しないため、state.json を正とする。読み取り専用で開き、書かない。
 */
import { readFileSync, existsSync } from "node:fs";

export interface HootGoalSummary {
  readonly key: string;
  readonly status: string;
  readonly objective: string;
  readonly updatedAt: string | null;
}

export interface HootProposalSummary {
  readonly key: string;
  readonly decision: string;
  readonly goalKeys: string[];
  readonly status: string;
  readonly createdAt: string | null;
  readonly expiresAt: string | null;
}

export interface HootInjectSummary {
  readonly key: string;
  readonly status: string;
  readonly decision: string;
  readonly injectedAt: string | null;
}

export interface HootOverview {
  readonly statePath: string;
  readonly available: boolean;
  readonly settings: {
    readonly enabled: boolean | null;
    readonly mode: string | null;
    readonly tickMinutes: number | null;
    readonly maxRunsPerDay: number | null;
  };
  readonly loop: {
    readonly consecutiveFailures: number | null;
    readonly failureCooldownUntil: number | null;
    readonly observationCount: number;
  };
  readonly goals: HootGoalSummary[];
  readonly pendingProposals: HootProposalSummary[];
  readonly recentRuns: { readonly count: number; readonly lastRunAt: string | null };
  readonly injectRequests: HootInjectSummary[];
  readonly warnings: string[];
}

const MAX_TEXT = 160;

function truncateText(value: unknown): string {
  if (typeof value !== "string") {
    return "";
  }
  const collapsed = value.replace(/\s+/g, " ").trim();
  return collapsed.length > MAX_TEXT ? `${collapsed.slice(0, MAX_TEXT - 1)}…` : collapsed;
}

export function hootOverview(statePath: string, now = Date.now()): HootOverview {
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
      warnings: [`HOOT state.json が見つかりません: ${statePath}`],
    };
  }
  let raw: Record<string, any>;
  try {
    raw = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, any>;
  } catch (error) {
    emptyWarnings.push(`HOOT state.json を読めません: ${error instanceof Error ? error.message : String(error)}`);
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

  const pendingProposals = proposals
    .filter((proposal) => proposal.status === "pending")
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

  const injectSummaries = injects
    .filter((inject) => inject.status !== "resolved")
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
