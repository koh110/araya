import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loopOverview } from "../server/core/loop-overview.ts";

const NOW = Date.parse("2026-06-01T00:00:00Z");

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
            { key: "reduce-waiting", status: "active", objective: "waiting session を減らす", updatedAt: "2026-05-31T23:00:00Z" },
          ],
          loop: { consecutiveFailures: 2, failureCooldownUntil: NOW + 60_000, observations: [{}, {}] },
          runs: [
            { updatedAt: "2026-05-31T22:00:00Z" },
            { updatedAt: "2026-05-31T23:30:00Z" },
          ],
          proposals: [
            { key: "p1", decision: "dispatch", goalKeys: ["reduce-waiting"], status: "open", createdAt: "2026-05-31T23:30:00Z", expiresAt: "2026-06-01T01:00:00Z" },
            { key: "p0", decision: "request_human", goalKeys: [], status: "resolved", createdAt: "2026-05-30T10:00:00Z", expiresAt: "2026-05-30T12:00:00Z" },
            { key: "p2", decision: "investigate", goalKeys: [], status: "expired", createdAt: "2026-05-29T10:00:00Z", expiresAt: "2026-05-29T12:00:00Z" },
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
      assert.equal(overview.goals[0]?.key, "reduce-waiting");
      assert.equal(overview.pendingProposals.length, 1, "resolved / expired proposal は除外され open だけ残る");
      assert.equal(overview.pendingProposals[0]?.decision, "dispatch");
      assert.equal(overview.recentRuns.count, 2);
      assert.equal(overview.recentRuns.lastRunAt, "2026-05-31T23:30:00Z");
      assert.equal(overview.loop.consecutiveFailures, 2);
      assert.equal(overview.loop.failureCooldownUntil, NOW + 60_000);
      assert.equal(overview.loop.observationCount, 2);
      assert.equal(overview.injectRequests.length, 2, "injected は除外され pending / failed が残る");
      assert.deepEqual(
        overview.injectRequests.map((inject) => inject.key),
        ["i0", "i2"],
      );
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
