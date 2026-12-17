import assert from "node:assert/strict";
import { describe, it } from "vite-plus/test";
import { classifySessionState, DEFAULT_THRESHOLDS } from "../shared/core/classify.ts";

const NOW = 1_000_000_000_000;

describe("classifySessionState", () => {
  it("running/pending/completing task があれば running", () => {
    for (const status of ["pending", "running", "completing"]) {
      assert.equal(
        classifySessionState({ taskStatuses: [status], lastActivityAt: null, now: NOW }),
        "running",
        `${status} は running のはず`,
      );
    }
  });

  it("waiting/sleeping task があれば waiting (running task が無く)", () => {
    for (const status of ["waiting", "sleeping"]) {
      assert.equal(
        classifySessionState({ taskStatuses: [status], lastActivityAt: null, now: NOW }),
        "waiting",
        `${status} は waiting のはず`,
      );
    }
  });

  it("running task と waiting task が混在していても running が勝つ", () => {
    assert.equal(classifySessionState({ taskStatuses: ["waiting", "running"], lastActivityAt: null, now: NOW }), "running");
  });

  it("task が無くても activeWindow 内の活動なら running", () => {
    assert.equal(
      classifySessionState({ taskStatuses: [], lastActivityAt: NOW - DEFAULT_THRESHOLDS.activeWindowMs + 1_000, now: NOW }),
      "running",
    );
  });

  it("task が無く、活動も古いなら idle", () => {
    assert.equal(classifySessionState({ taskStatuses: [], lastActivityAt: NOW - 1_000_000, now: NOW }), "idle");
  });

  it("全 task が terminal で活動が idleWindow 超なら finished", () => {
    assert.equal(
      classifySessionState({ taskStatuses: ["terminal", "terminal"], lastActivityAt: NOW - DEFAULT_THRESHOLDS.idleWindowMs, now: NOW }),
      "finished",
    );
  });

  it("全 task が terminal でも活動が recent なら idle (ちょうど終わった)", () => {
    assert.equal(
      classifySessionState({ taskStatuses: ["terminal"], lastActivityAt: NOW - 10_000, now: NOW }),
      "idle",
    );
  });

  it("terminal task があり活動時刻不明なら finished", () => {
    assert.equal(classifySessionState({ taskStatuses: ["terminal"], lastActivityAt: null, now: NOW }), "finished");
  });

  it("境界値: activeWindow きっかり後は running にならない", () => {
    assert.equal(
      classifySessionState({ taskStatuses: [], lastActivityAt: NOW - DEFAULT_THRESHOLDS.activeWindowMs, now: NOW }),
      "idle",
    );
  });
});
