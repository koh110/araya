import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vite-plus/test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerMonitorHandlers } from "../server/monitor.ts";
import { decisionInboxRpc } from "../shared/monitor.ts";
import { createFixtureDb, insertAssistantEntry, insertConversation } from "./fixture.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type TestServerHandler = (input: unknown, context?: unknown) => unknown;

function createTestServerContext(handlers: Map<string, TestServerHandler>): PluginServerContext {
  return {
    addHook: () => {
      return () => {};
    },
    on: () => {
      return () => {};
    },
    before: () => {
      return () => {};
    },
    registerSettings: () => {
      throw new Error("Settings are not used by this test harness");
    },
    handle(contract: { name: string }, registeredHandler: unknown) {
      if (typeof registeredHandler !== "function") {
        throw new TypeError(`Handler for ${contract.name} must be a function`);
      }
      handlers.set(contract.name, (input, context) => {
        const args = context === undefined ? [input] : [input, context];
        return Reflect.apply(registeredHandler, undefined, args);
      });
    },
    registerProvider: () => {},
    registerUsageSource: () => {},
    registerWorktreeManager: () => {
      return () => {};
    },
    registerTunnelProvider: () => {
      return () => {};
    },
    notifications: {
      send: async () => {
        throw new Error("Notifications are not used by this test harness");
      },
    },
  } satisfies PluginServerContext;
}

test("session monitor registers its read and Goal lifecycle RPCs", () => {
  const handlers = new Map<string, TestServerHandler>();
  const server = createTestServerContext(handlers);

  registerMonitorHandlers(server);

  assert.ok(handlers.has("session-monitor.tail-entry-text"));
  assert.ok(handlers.has("session-monitor.main-conversation-history"));
  assert.ok(handlers.has("session-monitor.main-conversation-submit"));
  assert.ok(handlers.has("session-monitor.main-conversation-stop"));
  assert.ok(handlers.has("session-monitor.update-loop-goal"));
  assert.ok(handlers.has("session-monitor.prepare-loop-goal-deletion"));
  assert.ok(handlers.has("session-monitor.retire-loop-goal"));
  assert.ok(handlers.has("session-monitor.purge-loop-goal"));
});

test("session monitor serves the full entry text from the configured agent DB", async () => {
  const fixture = createFixtureDb();
  const db = new DatabaseSync(fixture.path);
  const previousAgentDb = process.env.ARAYA_AGENT_DB;
  const handlers = new Map<string, TestServerHandler>();
  const server = createTestServerContext(handlers);
  try {
    insertConversation(db, 1);
    const fullText = `${"本文".repeat(150)}終端マーカー`;
    insertAssistantEntry(db, {
      id: 1,
      conversationId: 1,
      timestamp: Date.now(),
      content: [{ type: "text", text: fullText }],
    });
    process.env.ARAYA_AGENT_DB = fixture.path;
    registerMonitorHandlers(server);

    const handler = handlers.get("session-monitor.tail-entry-text");
    assert.ok(handler);
    const result = await Promise.resolve(handler({ conversationId: 1, entryId: 1 }));
    assert.deepEqual(result, { text: fullText, warnings: [] });
  } finally {
    db.close();
    fixture.close();
    if (previousAgentDb === undefined) {
      delete process.env.ARAYA_AGENT_DB;
    } else {
      process.env.ARAYA_AGENT_DB = previousAgentDb;
    }
  }
});

test("session monitor refuses goal edits when an explicit Loop state path is configured", async () => {
  const previous = {
    dataDir: process.env.ARAYA_DATA_DIR,
    bridgePath: process.env.ARAYA_FRONTEND_BRIDGE_SOCKET,
    loopPath: process.env.ARAYA_LOOP_STATE,
  };
  const handlers = new Map<string, TestServerHandler>();
  const server = createTestServerContext(handlers);
  try {
    delete process.env.ARAYA_DATA_DIR;
    delete process.env.ARAYA_FRONTEND_BRIDGE_SOCKET;
    process.env.ARAYA_LOOP_STATE = "/tmp/other-araya/loop/state.json";
    registerMonitorHandlers(server);
    const update = handlers.get("session-monitor.update-loop-goal");
    assert.ok(update);
    await assert.rejects(
      () =>
        {return Promise.resolve(
          update({
            key: "goal",
            objective: "objective",
            scope: [],
            constraints: [],
            reviewAt: null,
          }),
        )},
      /明示的な Loop state path/u,
    );
    const expectation = {
      key: "goal",
      identity: "4c145ad8-646c-4c58-9102-16dd8959d25b",
      revision: "a".repeat(64),
    };
    for (const name of [
      "session-monitor.prepare-loop-goal-deletion",
      "session-monitor.retire-loop-goal",
      "session-monitor.purge-loop-goal",
    ]) {
      const handler = handlers.get(name);
      assert.ok(handler);
      await assert.rejects(
        () =>
          {return Promise.resolve(
            handler(name.endsWith("prepare-loop-goal-deletion") ? { key: "goal" } : expectation),
          )},
        /Goal の編集・削除を無効/u,
      );
    }
  } finally {
    for (const [key, value] of [
      ["ARAYA_DATA_DIR", previous.dataDir],
      ["ARAYA_FRONTEND_BRIDGE_SOCKET", previous.bridgePath],
      ["ARAYA_LOOP_STATE", previous.loopPath],
    ] as const) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
});

test("session monitor rejects the legacy text-only acknowledgement from a protocol v1 Bridge", async () => {
  const directory = await mkdtemp(join(tmpdir(), "session-monitor-loop-control-"));
  const socketPath = join(directory, "frontend", "bridge.sock");
  const previous = {
    dataDir: process.env.ARAYA_DATA_DIR,
    bridgePath: process.env.ARAYA_FRONTEND_BRIDGE_SOCKET,
    loopPath: process.env.ARAYA_LOOP_STATE,
  };
  let received: unknown;
  const bridge = createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline < 0) {
        return;
      }

      const request: unknown = JSON.parse(buffer.slice(0, newline));
      if (!isRecord(request) || typeof request.id !== "string") {
        socket.destroy(new Error("invalid test request"));
        return;
      }

      received = request;
      socket.end(
        `${JSON.stringify({ version: 1, id: request.id, ok: true, result: { text: "updated" } })}\n`,
      );
    });
  });
  const handlers = new Map<string, TestServerHandler>();
  const server = createTestServerContext(handlers);

  try {
    await mkdir(join(directory, "frontend"), { recursive: true });
    await new Promise<void>((resolve, reject) => {
      bridge.once("error", reject);
      bridge.listen(socketPath, resolve);
    });
    delete process.env.ARAYA_FRONTEND_BRIDGE_SOCKET;
    delete process.env.ARAYA_LOOP_STATE;
    process.env.ARAYA_DATA_DIR = directory;
    registerMonitorHandlers(server);

    const update = handlers.get("session-monitor.update-loop-goal");
    assert.ok(update);
    const scope = ["github:owner/repo"];
    const constraints = ['comma, quote " and newline\nremain one value'];
    await assert.rejects(
      () =>
        {return Promise.resolve(
          update({
            key: "araya-quality",
            objective: "編集後の objective",
            scope,
            constraints,
            reviewAt: null,
          }),
        )},
      /Loop goal の永続化確認に対応/u,
    );

    assert.ok(isRecord(received));
    assert.equal(received.version, 1);
    assert.equal(received.op, "control.execute");
    assert.equal(received.commandName, "loop");
    assert.equal(received.subcommandGroup, "goal");
    assert.equal(received.subcommand, "update");
    assert.equal(received.requiredCapability, "loop.goal.update.receipt.v1");
    assert.ok(typeof received.requestId === "string");
    assert.ok(isRecord(received.options));
    assert.deepEqual(received.options, {
      key: "araya-quality",
      objective: "編集後の objective",
      scope: JSON.stringify(scope),
      constraint: JSON.stringify(constraints),
      "review-at": "none",
    });
  } finally {
    for (const [key, value] of [
      ["ARAYA_DATA_DIR", previous.dataDir],
      ["ARAYA_FRONTEND_BRIDGE_SOCKET", previous.bridgePath],
      ["ARAYA_LOOP_STATE", previous.loopPath],
    ] as const) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await new Promise<void>((resolve, reject) => {
      bridge.close((error) => {
        if (error !== undefined) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
    await rm(directory, { recursive: true, force: true });
  }
});

test("session monitor rejects legacy Bridge Goal edits before command dispatch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "session-monitor-loop-legacy-"));
  const socketPath = join(directory, "frontend", "bridge.sock");
  const previous = {
    dataDir: process.env.ARAYA_DATA_DIR,
    bridgePath: process.env.ARAYA_FRONTEND_BRIDGE_SOCKET,
    loopPath: process.env.ARAYA_LOOP_STATE,
  };
  const legacyRequestKeys = new Set([
    "version",
    "id",
    "op",
    "requestId",
    "commandName",
    "conversationId",
    "subcommandGroup",
    "subcommand",
    "options",
  ]);
  let received: unknown;
  let dispatched = false;
  const bridge = createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline < 0) {
        return;
      }

      const request: unknown = JSON.parse(buffer.slice(0, newline));
      if (!isRecord(request) || typeof request.id !== "string") {
        socket.destroy(new Error("invalid test request"));
        return;
      }

      received = request;
      if (Object.keys(request).some((key) => {return !legacyRequestKeys.has(key)})) {
        socket.end(
          `${JSON.stringify({
            version: 1,
            id: request.id,
            ok: false,
            error: { code: "invalid_request" },
          })}\n`,
        );
        return;
      }

      dispatched = true;
      socket.end(
        `${JSON.stringify({ version: 1, id: request.id, ok: true, result: { text: "updated" } })}\n`,
      );
    });
  });
  const handlers = new Map<string, TestServerHandler>();
  const server = createTestServerContext(handlers);

  try {
    await mkdir(join(directory, "frontend"), { recursive: true });
    await new Promise<void>((resolve, reject) => {
      bridge.once("error", reject);
      bridge.listen(socketPath, resolve);
    });
    delete process.env.ARAYA_FRONTEND_BRIDGE_SOCKET;
    delete process.env.ARAYA_LOOP_STATE;
    process.env.ARAYA_DATA_DIR = directory;
    registerMonitorHandlers(server);

    const update = handlers.get("session-monitor.update-loop-goal");
    assert.ok(update);
    await assert.rejects(() =>
      {return Promise.resolve(
        update({
          key: "paused-goal",
          objective: "編集後の objective",
          scope: [],
          constraints: [],
          reviewAt: null,
        }),
      )},
    );

    assert.equal(dispatched, false);
    assert.ok(isRecord(received));
    assert.equal(received.requiredCapability, "loop.goal.update.receipt.v1");
  } finally {
    for (const [key, value] of [
      ["ARAYA_DATA_DIR", previous.dataDir],
      ["ARAYA_FRONTEND_BRIDGE_SOCKET", previous.bridgePath],
      ["ARAYA_LOOP_STATE", previous.loopPath],
    ] as const) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await new Promise<void>((resolve, reject) => {
      bridge.close((error) => {
        if (error !== undefined) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
    await rm(directory, { recursive: true, force: true });
  }
});

test("session monitor handlers read environment values through config", () => {
  const source = readFileSync(new URL("../server/monitor.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /process\.env/u);
});

test("session monitor reads the unified decision inbox through the Araya Bridge", async () => {
  const directory = await mkdtemp(join(tmpdir(), "session-monitor-decision-inbox-"));
  const socketPath = join(directory, "frontend", "bridge.sock");
  const previous = {
    dataDir: process.env.ARAYA_DATA_DIR,
    bridgePath: process.env.ARAYA_FRONTEND_BRIDGE_SOCKET,
    loopPath: process.env.ARAYA_LOOP_STATE,
  };
  let received: unknown;
  const bridge = createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      const request: unknown = JSON.parse(buffer.slice(0, newline));
      if (!isRecord(request) || typeof request.id !== "string") {
        socket.destroy(new Error("invalid test request"));
        return;
      }
      received = request;
      socket.end(
        `${JSON.stringify({
          version: 1,
          id: request.id,
          ok: true,
          result: {
            items: [],
            totalUnresolved: 0,
            nextCursor: null,
            checkedAt: "2026-12-13T00:00:00.000Z",
            complete: false,
            sources: [
              {
                source: "loop",
                available: false,
                checkedAt: "2026-12-13T00:00:00.000Z",
                warnings: ["unreadable"],
              },
              {
                source: "agent-decision",
                available: true,
                checkedAt: "2026-12-13T00:00:00.000Z",
                warnings: [],
              },
            ],
          },
        })}\n`,
      );
    });
  });
  const handlers = new Map<string, TestServerHandler>();
  const server = createTestServerContext(handlers);

  try {
    await mkdir(join(directory, "frontend"), { recursive: true });
    await new Promise<void>((resolve, reject) => {
      bridge.once("error", reject);
      bridge.listen(socketPath, resolve);
    });
    process.env.ARAYA_DATA_DIR = directory;
    delete process.env.ARAYA_FRONTEND_BRIDGE_SOCKET;
    delete process.env.ARAYA_LOOP_STATE;
    registerMonitorHandlers(server);
    const handler = handlers.get("session-monitor.decision-inbox");
    assert.ok(handler);
    const response = decisionInboxRpc.output.parse(await handler({ cursor: null, limit: 10 }));
    assert.equal(response.snapshot.complete, false);
    assert.equal(response.snapshot.totalUnresolved, 0);
    assert.ok(isRecord(received));
    assert.equal(received.op, "decision.inbox");
    assert.equal(received.limit, 10);
  } finally {
    for (const [key, value] of [
      ["ARAYA_DATA_DIR", previous.dataDir],
      ["ARAYA_FRONTEND_BRIDGE_SOCKET", previous.bridgePath],
      ["ARAYA_LOOP_STATE", previous.loopPath],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await new Promise<void>((resolve, reject) => {
      bridge.close((error) => {return (error === undefined ? resolve() : reject(error))});
    });
    await rm(directory, { recursive: true, force: true });
  }
});
