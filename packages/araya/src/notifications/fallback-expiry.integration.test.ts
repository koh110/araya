import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "vite-plus/test";

import { main } from "../main.ts";
import { createNotificationFallbackJournal } from "./fallback-store.ts";
import { createNotificationStore } from "./store.ts";

test("expired Paseo history is not re-appended for a fallback whose active sink is already complete", async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "araya-expired-fallback-")),
  );
  const event = {
    id: "expired-fallback-event",
    kind: "task-report" as const,
    createdAtMs: 1_700_000_000_000,
    title: null,
    body: "already queued to Paseo",
  };
  const oldStore = createNotificationStore(dataDir, { nowMs: () => event.createdAtMs });
  const original = await oldStore.append(event, ["paseo"]);
  await oldStore.markDelivered(event.id, "paseo", "queued");
  const nowMs = event.createdAtMs + 91 * 24 * 60 * 60 * 1_000;
  const expiredStore = createNotificationStore(dataDir, { nowMs: () => nowMs });
  const expiredHistory = await expiredStore.history(0, 10);
  const controller = new AbortController();
  const entries: Record<string, unknown>[] = [];
  let mainTask: Promise<number> | undefined;

  try {
    assert.equal(original.sequence, 1);
    assert.deepEqual(expiredHistory.events, []);
    assert.equal(expiredHistory.droppedThrough, 1);
    await createNotificationFallbackJournal(dataDir).replace([
      {
        event,
        retainForRetry: false,
        requiredSinks: ["discord", "paseo"],
        delivered: [],
        queued: ["paseo"],
        unitPlanHashes: {},
        completedUnitIndexes: {},
      },
    ]);

    mainTask = main({
      dataDir,
      env: { HOME: dataDir, ARAYA_FRONTEND_BRIDGE_ENABLED: "1" },
      nowMs: () => nowMs,
      stopSignal: controller.signal,
      discord: { paseoOnly: true, verifyUnit: false },
      log: (entry) => entries.push(entry),
      createChatSession: async () => ({
        async submit(_content, requestId, onAccepted) {
          onAccepted?.({ requestId, submissionId: 1, conversationId: 1 });
          return "main response";
        },
        describe: () => ({ conversationId: 1 }),
        async reset() {},
        async close() {},
      }),
    });

    const readyDeadline = Date.now() + 1_000;
    while (
      !entries.some((entry) => entry.type === "paseo_only_ready") &&
      Date.now() < readyDeadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(entries.some((entry) => entry.type === "paseo_only_ready"));

    const journal = createNotificationFallbackJournal(dataDir);
    const deadline = Date.now() + 2_000;
    let fallbackRecords = await journal.load();
    while (fallbackRecords.length > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      fallbackRecords = await journal.load();
    }
    assert.deepEqual(
      fallbackRecords,
      [],
      "an inactive sink must not keep an already queued event in fallback",
    );

    await new Promise((resolve) => setTimeout(resolve, 1_050));
    const currentHistory = await createNotificationStore(dataDir, { nowMs: () => nowMs }).history(
      0,
      10,
    );
    const persisted = JSON.parse(
      await fs.readFile(path.join(dataDir, "notifications", "history.json"), "utf8"),
    ) as { nextSequence: number; events: unknown[] };
    assert.deepEqual(currentHistory.events, []);
    assert.equal(
      persisted.nextSequence,
      2,
      "expired event identity must not be assigned a new sequence",
    );
    assert.deepEqual(persisted.events, []);

    controller.abort("test complete");
    assert.equal(await mainTask, 0);
    mainTask = undefined;
  } finally {
    controller.abort("test cleanup");
    await mainTask;
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
