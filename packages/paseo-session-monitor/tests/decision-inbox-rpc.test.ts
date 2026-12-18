import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vite-plus/test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerMonitorHandlers } from "../server/monitor.ts";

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

test("session monitor exposes archive RPCs and routes them through the Araya Bridge", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dirm-"));
  const socketPath = join(directory, "frontend", "bridge.sock");
  const itemId = "agent-decision:a0b59013-21e5-4b26-9aa6-a2d68846cf3a";
  const previous = {
    dataDir: process.env.ARAYA_DATA_DIR,
    bridgePath: process.env.ARAYA_FRONTEND_BRIDGE_SOCKET,
  };
  const received: unknown[] = [];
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
      received.push(request);
      const result =
        request.op === "decision.inbox.archive"
          ? { archived: true }
          : {
              items: [],
              totalArchived: 0,
              nextCursor: null,
              checkedAt: "2026-12-13T12:00:00.000Z",
            };
      socket.end(
        `${JSON.stringify({
          version: 1,
          id: request.id,
          ok: true,
          result,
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
    registerMonitorHandlers(server);

    const archiveHandler = handlers.get("session-monitor.decision-inbox-archive");
    assert.ok(archiveHandler);
    assert.deepEqual(await Promise.resolve(archiveHandler({ itemId })), { archived: true });
    const listHandler = handlers.get("session-monitor.decision-inbox-archive-list");
    assert.ok(listHandler);
    assert.deepEqual(await Promise.resolve(listHandler({ cursor: null, limit: 20 })), {
      snapshot: {
        items: [],
        totalArchived: 0,
        nextCursor: null,
        checkedAt: "2026-12-13T12:00:00.000Z",
      },
    });
    assert.equal(received.length, 2);
    assert.ok(isRecord(received[0]));
    assert.equal(received[0].op, "decision.inbox.archive");
    assert.equal(received[0].itemId, itemId);
    assert.ok(isRecord(received[1]));
    assert.equal(received[1].op, "decision.inbox.archive.list");
    assert.equal(received[1].limit, 20);
  } finally {
    if (previous.dataDir === undefined) delete process.env.ARAYA_DATA_DIR;
    else process.env.ARAYA_DATA_DIR = previous.dataDir;
    if (previous.bridgePath === undefined) delete process.env.ARAYA_FRONTEND_BRIDGE_SOCKET;
    else process.env.ARAYA_FRONTEND_BRIDGE_SOCKET = previous.bridgePath;
    await new Promise<void>((resolve, reject) => {
      bridge.close((error) => {
        if (error !== undefined) reject(error);
        else resolve();
      });
    });
    await rm(directory, { recursive: true, force: true });
  }
});
