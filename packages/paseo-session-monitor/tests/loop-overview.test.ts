import assert from "node:assert/strict";
import { describe, it } from "vite-plus/test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loopOverview } from "../server/core/loop-overview.ts";

const NOW = Date.parse("2026-06-01T00:00:00Z");
const LONG_OBJECTIVE = "長文の目標を最後まで表示する。".repeat(24);

describe("loopOverview", () => {
  it("state.json が無ければ available=false + warning", () => {
    const overview = loopOverview(join(tmpdir(), `missing-${Date.now()}-loop.json`, "state.json"), NOW);
    assert.equal(overview.available, false);
    assert.equal(overview.warnings.length, 1);
    assert.match(overview.warnings[0], /見つかりません/);
  });

  it("壊れた JSON では available=false + warning", () => {
    const dir = mkdtempSync(join(tmpdir(), "session-monitor-loop-"));
    try {
      const path = join(dir, "state.json");
      writeFileSync(path, "{broken", "utf8");
      const overview = loopOverview(path, NOW);
      assert.equal(overview.available, false);
      assert.match(overview.warnings[0], /読めません/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("正常な state.json から settings/goals/pending proposal/runs を取り出す", () => {
    const dir = mkdtempSync(join(tmpdir(), "session-monitor-loop-"));
    try {
      const path = join(dir, "state.json");
      writeFileSync(
        path,
        JSON.stringify({
          version: 1,
          settings: { enabled: true, mode: "propose", tickMinutes: 10, maxRunsPerDay: 24 },
          goals: [
            {
              key: "reduce-waiting",
              status: "active",
              objective: LONG_OBJECTIVE,
              scope: ["github:owner/repo"],
              constraints: ["カンマを含む条件, 引用符\"と改行\nも保持する"],
              createdAt: "2026-05-01T00:00:00Z",
              updatedAt: "2026-05-31T23:00:00Z",
              reviewAt: "2026-06-15T00:00:00Z",
              lastPatrolAt: "2026-05-31T22:00:00Z",
            },
          ],
          loop: { consecutiveFailures: 2, failureCooldownUntil: NOW + 60_000, observations: [{}, {}] },
          runs: [
            { updatedAt: "2026-05-31T22:00:00Z" },
            { updatedAt: "2026-05-31T23:30:00Z" },
          ],
          proposals: [
            { key: "p1", decision: "dispatch", goalKeys: ["reduce-waiting"], status: "open", createdAt: "2026-05-31T23:30:00Z", expiresAt: "2026-06-01T01:00:00Z", context: { questions: [{ status: "active" }] } },
            { key: "p0", decision: "request_human", goalKeys: [], status: "resolved", createdAt: "2026-05-30T10:00:00Z", expiresAt: "2026-05-30T12:00:00Z" },
            { key: "p2", decision: "investigate", goalKeys: [], status: "open", createdAt: "2026-05-29T10:00:00Z", expiresAt: "2026-05-29T12:00:00Z" },
          ],
          injectRequests: [
            { key: "i1", status: "injected", decision: "dispatch", injectedAt: "2026-05-31T23:31:00Z" },
            { key: "i0", status: "pending", decision: "investigate", injectedAt: null },
            { key: "i2", status: "failed", decision: "investigate", injectedAt: null },
          ],
        }),
        "utf8",
      );
      const overview = loopOverview(path, NOW);
      assert.equal(overview.available, true);
      assert.deepEqual(overview.settings, { enabled: true, mode: "propose", tickMinutes: 10, maxRunsPerDay: 24 });
      assert.equal(overview.goals.length, 1);
      assert.deepEqual(overview.goals[0], {
        key: "reduce-waiting",
        status: "active",
        objective: LONG_OBJECTIVE,
        scope: ["github:owner/repo"],
        constraints: ["カンマを含む条件, 引用符\"と改行\nも保持する"],
        createdAt: "2026-05-01T00:00:00Z",
        updatedAt: "2026-05-31T23:00:00Z",
        reviewAt: "2026-06-15T00:00:00Z",
        lastPatrolAt: "2026-05-31T22:00:00Z",
      });
      assert.equal(overview.pendingProposals.length, 1, "resolved / expired proposal は除外され open だけ残る");
      assert.equal(overview.pendingProposals[0]?.decision, "dispatch");
      assert.deepEqual(overview.pendingProposals[0]?.goals, [overview.goals[0]]);
      assert.equal(overview.recentRuns.count, 2);
      assert.equal(overview.recentRuns.lastRunAt, "2026-05-31T23:30:00Z");
      assert.equal(overview.loop.consecutiveFailures, 2);
      assert.equal(overview.loop.failureCooldownUntil, NOW + 60_000);
      assert.equal(overview.loop.observationCount, 2);
      assert.equal(overview.injectRequests.length, 2, "injected は除外され pending / failed が残る");
      assert.deepEqual(
        overview.injectRequests.map((inject) => {return inject.key}),
        ["i0", "i2"],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("proposal の理由と inject request の関連内容・metadata を全文で返す", () => {
    const dir = mkdtempSync(join(tmpdir(), "session-monitor-hoot-detail-"));
    try {
      const path = join(dir, "state.json");
      const proposalReason = "proposal の理由\n" + "根拠を最後まで表示する。".repeat(20);
      const lastError = "inject の失敗理由\n詳細を省略しない";
      const proposalEvidenceKeys = Array.from(
        { length: 8 },
        (_value, index) => {return `occurrence-${index + 1}`},
      );
      const relatedGoal = {
        key: "goal-1",
        status: "paused",
        objective: LONG_OBJECTIVE,
        scope: ["scope, with comma", "scope\nwith newline"],
        constraints: ["constraint \"quoted\""],
        createdAt: "2026-05-01T00:00:00Z",
        updatedAt: "2026-05-31T23:00:00Z",
        reviewAt: null,
        lastPatrolAt: "2026-05-31T22:00:00Z",
      };
      writeFileSync(
        path,
        JSON.stringify({
          goals: [relatedGoal],
          proposals: [
            {
              key: "p1",
              decision: "dispatch",
              reason: proposalReason,
              goalKeys: ["goal-1"],
              status: "open",
              createdAt: "2026-05-31T23:30:00Z",
              updatedAt: "2026-05-31T23:40:00Z",
              lastReminderAt: "2026-05-31T23:35:00Z",
              reminders: 2,
              expiresAt: "2026-06-01T01:00:00Z",
              context: { questions: [{ status: "active" }] },
              evidenceOccurrenceKeys: proposalEvidenceKeys,
            },
          ],
          injectRequests: [
            {
              key: "inject-1",
              proposalKey: "p1",
              patrolGoalKey: null,
              goalKeys: ["goal-1"],
              decision: "dispatch",
              authorizedBy: "human",
              authorizedAt: "2026-05-31T23:45:00Z",
              status: "pending",
              requestId: "request-1",
              createdAt: "2026-05-31T23:45:00Z",
              updatedAt: "2026-05-31T23:46:00Z",
              attempts: 1,
              injectedAt: null,
              lastError: null,
              deliveredEvidenceKey: null,
            },
            {
              key: "patrol-1",
              proposalKey: "",
              patrolGoalKey: "goal-1",
              goalKeys: [],
              decision: "noop",
              authorizedBy: "mode_active",
              authorizedAt: "2026-05-31T23:50:00Z",
              status: "failed",
              requestId: "patrol-1",
              createdAt: "2026-05-31T23:50:00Z",
              updatedAt: "2026-05-31T23:55:00Z",
              attempts: 2,
              injectedAt: null,
              lastError,
              deliveredEvidenceKey: null,
            },
            {
              key: "patrol-duplicate",
              proposalKey: "",
              patrolGoalKey: "goal-1",
              goalKeys: ["goal-1"],
              decision: "noop",
              authorizedBy: "mode_active",
              authorizedAt: "2026-05-31T23:50:00Z",
              status: "failed",
              requestId: "patrol-duplicate",
              createdAt: "2026-05-31T23:50:00Z",
              updatedAt: "2026-05-31T23:55:00Z",
              attempts: 2,
              injectedAt: null,
              lastError,
              deliveredEvidenceKey: null,
            },
          ],
        }),
        "utf8",
      );

      const overview = loopOverview(path, NOW);
      assert.equal(overview.pendingProposals[0]?.reason, proposalReason);
      assert.equal(overview.pendingProposals[0]?.updatedAt, "2026-05-31T23:40:00Z");
      assert.deepEqual(overview.pendingProposals[0]?.evidenceOccurrenceKeys, proposalEvidenceKeys);
      assert.deepEqual(overview.pendingProposals[0]?.goals, [relatedGoal]);
      assert.deepEqual(overview.injectRequests[0], {
        key: "inject-1",
        proposalKey: "p1",
        patrolGoalKey: null,
        goalKeys: ["goal-1"],
        decision: "dispatch",
        authorizedBy: "human",
        authorizedAt: "2026-05-31T23:45:00Z",
        status: "pending",
        requestId: "request-1",
        createdAt: "2026-05-31T23:45:00Z",
        updatedAt: "2026-05-31T23:46:00Z",
        attempts: 1,
        injectedAt: null,
        lastError: null,
        deliveredEvidenceKey: null,
        proposalReason,
        proposalEvidenceOccurrenceKeys: proposalEvidenceKeys,
        goals: [relatedGoal],
        patrolGoal: null,
      });
      assert.deepEqual(overview.injectRequests[1], {
        key: "patrol-1",
        proposalKey: "",
        patrolGoalKey: "goal-1",
        goalKeys: [],
        decision: "noop",
        authorizedBy: "mode_active",
        authorizedAt: "2026-05-31T23:50:00Z",
        status: "failed",
        requestId: "patrol-1",
        createdAt: "2026-05-31T23:50:00Z",
        updatedAt: "2026-05-31T23:55:00Z",
        attempts: 2,
        injectedAt: null,
        lastError,
        deliveredEvidenceKey: null,
        proposalReason: null,
        proposalEvidenceOccurrenceKeys: [],
        goals: [relatedGoal],
        patrolGoal: relatedGoal,
      });
      assert.deepEqual(overview.injectRequests[2]?.goals, [relatedGoal]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("cooldown 切れの failureCooldownUntil は null に正規化する", () => {
    const dir = mkdtempSync(join(tmpdir(), "session-monitor-loop-"));
    try {
      const path = join(dir, "state.json");
      writeFileSync(
        path,
        JSON.stringify({
          settings: {},
          goals: [],
          loop: { consecutiveFailures: 3, failureCooldownUntil: NOW - 1_000 },
          runs: [],
          proposals: [],
          injectRequests: [],
        }),
        "utf8",
      );
      const overview = loopOverview(path, NOW);
      assert.equal(overview.loop.consecutiveFailures, 3);
      assert.equal(overview.loop.failureCooldownUntil, null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("空オブジェクトの state.json でも crash しない", () => {
    const dir = mkdtempSync(join(tmpdir(), "session-monitor-loop-"));
    try {
      const path = join(dir, "state.json");
      writeFileSync(path, "{}", "utf8");
      const overview = loopOverview(path, NOW);
      assert.equal(overview.available, true);
      assert.equal(overview.settings.enabled, null);
      assert.deepEqual(overview.goals, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
