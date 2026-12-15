import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "vite-plus/test";

import { main } from "../main.ts";
import { createNotificationStore } from "./store.ts";

const discordEnv = (dataDir: string, extra: Record<string, string> = {}) => ({
  HOME: dataDir,
  ARAYA_DISCORD_BOT_TOKEN: "synthetic-token",
  ARAYA_DISCORD_APPLICATION_ID: "12345678901234567",
  ARAYA_DISCORD_GUILD_ID: "22345678901234567",
  ARAYA_DISCORD_CHANNEL_ID: "32345678901234567",
  ARAYA_DISCORD_ALLOWED_USER_IDS: "42345678901234567",
  ARAYA_FRONTEND_BRIDGE_ENABLED: "1",
  ...extra,
});

test("a changed redaction setting reuses the pinned durable report without an ID conflict", async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "araya-report-redaction-")),
  );
  const eventId = "stable-redaction-report";
  const reportText = "task result contains rotated-secret-value";
  const discordMessages: string[] = [];
  let nowMs = Date.now();

  async function runReport(extraEnv: Record<string, string> = {}) {
    const controller = new AbortController();
    const entries: Record<string, unknown>[] = [];
    let deliverReport:
      | ((
          name: string,
          text: string,
          id: string,
          kind: "task-report" | "task-abort",
        ) => Promise<void>)
      | undefined;
    let resolveReady = () => {};
    const ready = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    const task = main({
      dataDir,
      env: discordEnv(dataDir, extraEnv),
      nowMs: () => nowMs,
      stopSignal: controller.signal,
      createChatSession: async (sessionInput) => {
        deliverReport = sessionInput.deliverReport;
        return {
          describe: () => ({ conversationId: 1 }),
          async submit(_content, requestId, onAccepted) {
            onAccepted?.({ requestId, submissionId: 1, conversationId: 1 });
            return "report redaction restart test";
          },
          async reset() {},
          async close() {},
          async loopDecide() {
            return {
              text: "DECISION: wait\nREASON: report redaction restart test",
              conversationId: 1,
              conversationReads: { calls: 0, entries: 0, chars: 0 },
            };
          },
        };
      },
      log: (entry) => entries.push(entry),
      discord: {
        verifyUnit: false,
        createGateway: async (_config, handlers) => ({
          async connect() {
            await handlers.onReady("998877665544332211");
            resolveReady();
          },
          async sendText(content) {
            discordMessages.push(content);
          },
          async registerCommands() {
            return 0;
          },
          async close() {},
        }),
      },
    });

    try {
      await Promise.race([
        ready,
        new Promise<never>((_resolve, reject) =>
          setTimeout(
            () => reject(new Error(`Discord did not become ready: ${JSON.stringify(entries)}`)),
            5_000,
          ),
        ),
      ]);
      assert.ok(deliverReport);
      await deliverReport("redaction", reportText, eventId, "task-report");
    } finally {
      controller.abort("test run complete");
      assert.equal(await task, 0);
    }
  }

  try {
    await runReport();
    const firstEvent = (await createNotificationStore(dataDir).history(null, 100)).events.find(
      (event) => event.id === eventId,
    );
    assert.ok(firstEvent);
    assert.equal(firstEvent.body, reportText);
    assert.ok(discordMessages.length > 0, "the initial report must be delivered to Discord");

    nowMs += 60_000;
    await runReport({ ARAYA_ROTATED_SECRET: "rotated-secret-value" });

    const history = await createNotificationStore(dataDir).history(null, 100);
    const event = history.events.find((candidate) => candidate.id === eventId);
    assert.ok(event);
    assert.equal(event.body, "task result contains [REDACTED]");
    assert.equal(event.sequence, firstEvent.sequence);
    assert.equal(discordMessages.length, 1, "completed sinks must not receive the report again");
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
