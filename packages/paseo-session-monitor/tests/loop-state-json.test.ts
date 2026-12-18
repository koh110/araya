import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vite-plus/test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerMonitorHandlers } from "../server/monitor.ts";
import { loopStateJsonReadRpc } from "../shared/monitor.ts";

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

test("Paseo JSON RPCs use the owner Bridge for bounded state reads and writes", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "loop-state-json-"));
  const socketPath = join(dataDir, "bridge.sock");
  const expectedStatePath = join(dataDir, "loop", "state.json");
  const initialJson = '{"version":8,"settings":{},"goals":[],"loop":{},"runs":[]}';
  const revision = "a".repeat(64);
  const writes: unknown[] = [];
  const previousLoopStatePath = process.env.ARAYA_LOOP_STATE;
  const previousBridgeSocket = process.env.ARAYA_FRONTEND_BRIDGE_SOCKET;
  const previousDataDir = process.env.ARAYA_DATA_DIR;
  const bridge = createServer((socket) => {
    let frame = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      frame += chunk;
      const newline = frame.indexOf("\n");
      if (newline < 0) return;
      const request: unknown = JSON.parse(frame.slice(0, newline));
      if (!isRecord(request)) {
        socket.destroy(new Error("invalid test request"));
        return;
      }
      const matchesStatePath = request.statePath === expectedStatePath;
      if (!matchesStatePath) {
        socket.end(
          `${JSON.stringify({
            version: 1,
            id: request.id,
            ok: false,
            error: { code: "loop_state_path_mismatch", message: "Loop state と Bridge が不一致" },
          })}\n`,
        );
        return;
      }
      if (request.op === "loop.state-json.write") {
        writes.push({ statePath: request.statePath, json: request.json });
      }
      const result =
        request.op === "loop.state-json.read" ? { json: initialJson, revision } : { revision };
      socket.end(`${JSON.stringify({ version: 1, id: request.id, ok: true, result })}\n`);
    });
  });
  const handlers = new Map<string, TestServerHandler>();
  const server = createTestServerContext(handlers);

  try {
    await new Promise<void>((resolve, reject) => {
      bridge.once("error", reject);
      bridge.listen(socketPath, resolve);
    });
    process.env.ARAYA_DATA_DIR = dataDir;
    delete process.env.ARAYA_LOOP_STATE;
    process.env.ARAYA_FRONTEND_BRIDGE_SOCKET = socketPath;
    registerMonitorHandlers(server);

    const read = handlers.get("session-monitor.read-loop-state-json");
    const write = handlers.get("session-monitor.write-loop-state-json");
    assert.ok(read, "Loop state JSON read RPC is registered");
    assert.ok(write, "Loop state JSON write RPC is registered");

    const snapshot = loopStateJsonReadRpc.output.parse(await read({}));
    assert.equal(snapshot.json, initialJson);
    assert.equal(snapshot.revision, revision);

    const editedJson = `${JSON.stringify(JSON.parse(initialJson), null, 2)}\n${" ".repeat(48 * 1024)}`;
    assert.ok(Buffer.byteLength(editedJson, "utf8") > 32 * 1024);
    await write({ json: editedJson, expectedRevision: snapshot.revision });
    assert.deepEqual(writes, [{ statePath: expectedStatePath, json: editedJson }]);

    process.env.ARAYA_LOOP_STATE = join(dataDir, "other-state.json");
    await assert.rejects(() => {return Promise.resolve(read({}))}, /Loop state と Bridge/u);
  } finally {
    await new Promise<void>((resolve) => {return bridge.close(() => {return resolve()})});
    if (previousBridgeSocket === undefined) {
      delete process.env.ARAYA_FRONTEND_BRIDGE_SOCKET;
    } else {
      process.env.ARAYA_FRONTEND_BRIDGE_SOCKET = previousBridgeSocket;
    }
    if (previousDataDir === undefined) {
      delete process.env.ARAYA_DATA_DIR;
    } else {
      process.env.ARAYA_DATA_DIR = previousDataDir;
    }
    if (previousLoopStatePath === undefined) {
      delete process.env.ARAYA_LOOP_STATE;
    } else {
      process.env.ARAYA_LOOP_STATE = previousLoopStatePath;
    }
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Goals section exposes an action for editing the Loop state JSON", () => {
  const clientPath = new URL("../client/araya-home.tsx", import.meta.url);
  const source = readFileSync(clientPath, "utf8");
  assert.match(source, /Loop state JSONを編集/u);
  assert.match(source, /kind: "state-json"/u);
});
