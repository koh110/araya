import assert from "node:assert/strict";
import { createServer } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { test } from "vite-plus/test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerMainConversationHandlers } from "../server/core/main-conversation.ts";
import { insertUserEntry, insertConversation, insertTask, createFixtureDb } from "./fixture.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isHistoryPage(value: unknown): value is {
  conversationId: number;
  instanceId: string;
  hasMore: boolean;
  entries: Array<{ entryId: number }>;
} {
  return (
    isRecord(value) &&
    typeof value.conversationId === "number" &&
    typeof value.instanceId === "string" &&
    typeof value.hasMore === "boolean" &&
    Array.isArray(value.entries) &&
    value.entries.every((entry) => {
      return isRecord(entry) && typeof entry.entryId === "number";
    })
  );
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

const identity = { conversationId: 7, instanceId: "instance-main" };

async function withBridge(
  handler: (request: Record<string, unknown>) => unknown,
  run: (socketPath: string, requests: Record<string, unknown>[]) => Promise<void>,
) {
  const fixture = createFixtureDb();
  const socketPath = join(dirname(fixture.path), "bridge.sock");
  const requests: Record<string, unknown>[] = [];
  const bridge = createServer((socket) => {
    let frame = "";
    socket.on("data", (chunk) => {
      frame += chunk.toString("utf8");
      if (!frame.includes("\n")) return;
      const request: unknown = JSON.parse(frame);
      if (!isRecord(request) || typeof request.id !== "string") {
        socket.destroy(new Error("invalid test request"));
        return;
      }
      requests.push(request);
      socket.end(
        `${JSON.stringify({
          version: 1,
          id: request.id,
          ok: true,
          result: handler(request),
        })}\n`,
      );
    });
  });
  await new Promise<void>((resolve, reject) => {
    bridge.once("error", reject);
    bridge.listen(socketPath, resolve);
  });
  try {
    await run(socketPath, requests);
  } finally {
    await new Promise<void>((resolve) => {
      return bridge.close(() => {
        return resolve();
      });
    });
    fixture.close();
  }
}

function registeredHandlers(socketPath: string, dbPath: string) {
  const handlers = new Map<string, TestServerHandler>();
  const server = createTestServerContext(handlers);
  registerMainConversationHandlers(server, socketPath, dbPath);
  return handlers;
}

test("main conversation history is paged from the attached Araya conversation", async () => {
  const fixture = createFixtureDb();
  const db = new DatabaseSync(fixture.path);
  try {
    insertConversation(db, identity.conversationId);
    for (let id = 1; id <= 42; id++) {
      insertUserEntry(db, {
        id,
        conversationId: identity.conversationId,
        timestamp: id,
        text: `message-${id}`,
      });
    }
  } finally {
    db.close();
  }

  await withBridge(
    (request) => {
      assert.equal(request.op, "conversation.attach");
      return { sessionId: "araya:main", ...identity };
    },
    async (socketPath) => {
      const handlers = registeredHandlers(socketPath, fixture.path);
      const history = handlers.get("session-monitor.main-conversation-history");
      assert.ok(history);
      const first = await history({});
      assert.ok(isHistoryPage(first));
      assert.equal(first.conversationId, identity.conversationId);
      assert.equal(first.instanceId, identity.instanceId);
      assert.equal(first.hasMore, true);
      assert.deepEqual(
        first.entries.map((entry: { entryId: number }) => {
          return entry.entryId;
        }),
        Array.from({ length: 40 }, (_, i) => {
          return i + 3;
        }),
      );

      const older = await history({
        conversationId: identity.conversationId,
        instanceId: identity.instanceId,
        beforeEntryId: first.entries[0].entryId,
      });
      assert.ok(isHistoryPage(older));
      assert.equal(older.hasMore, false);
      assert.deepEqual(
        older.entries.map((entry: { entryId: number }) => {
          return entry.entryId;
        }),
        [1, 2],
      );
    },
  );
  fixture.close();
});

test("main conversation submit is fenced by the attached conversation identity", async () => {
  await withBridge(
    (request) => {
      if (request.op === "conversation.attach") return { sessionId: "araya:main", ...identity };
      if (request.op === "conversation.submit") return { accepted: true };
      throw new Error(`unexpected operation: ${String(request.op)}`);
    },
    async (socketPath, requests) => {
      const handlers = registeredHandlers(socketPath, "/unused/agent.sqlite");
      const submit = handlers.get("session-monitor.main-conversation-submit");
      assert.ok(submit);
      await assert.rejects(async () => {
        return submit({
          ...identity,
          conversationId: identity.conversationId + 1,
          requestId: "request-1",
          content: "hello",
        });
      }, /conversation が切り替わりました/u);
      assert.equal(
        requests.some((request) => {
          return request.op === "conversation.submit";
        }),
        false,
      );

      const result = await submit({ ...identity, requestId: "request-2", content: "続けて" });
      assert.deepEqual(result, { accepted: true });
      const sent = requests.find((request) => {
        return request.op === "conversation.submit";
      });
      assert.equal(sent?.content, "続けて");
      assert.equal(sent?.conversationId, identity.conversationId);
    },
  );
});

test("main conversation stop is fenced by identity and dispatches Araya stop outside the turn queue", async () => {
  await withBridge(
    (request) => {
      if (request.op === "conversation.attach") return { sessionId: "araya:main", ...identity };
      if (request.op === "control.execute") return { text: "停止を要求しました" };
      throw new Error(`unexpected operation: ${String(request.op)}`);
    },
    async (socketPath, requests) => {
      const handlers = registeredHandlers(socketPath, "/unused/agent.sqlite");
      const stop = handlers.get("session-monitor.main-conversation-stop");
      assert.ok(stop);
      await assert.rejects(async () => {
        await stop({ ...identity, conversationId: identity.conversationId + 1 });
      }, /conversation が切り替わりました。停止を中止しました。/u);
      assert.equal(
        requests.some((request) => {
          return request.op === "control.execute";
        }),
        false,
      );

      const result = await stop(identity);
      assert.deepEqual(result, { stopped: true });
      const sent = requests.find((request) => {
        return request.op === "control.execute";
      });
      assert.equal(sent?.commandName, "araya");
      assert.equal(sent?.subcommandGroup, null);
      assert.equal(sent?.subcommand, "stop");
      assert.deepEqual(sent?.options, {});
      assert.equal(sent?.conversationId, identity.conversationId);
      assert.equal(typeof sent?.requestId, "string");
    },
  );
});

test("session stop only dispatches an active child owned by the requested main conversation", async () => {
  const fixture = createFixtureDb();
  const db = new DatabaseSync(fixture.path);
  try {
    insertConversation(db, 7);
    insertConversation(db, 8, { conversationId: 7, taskId: "report-worker" });
    insertTask(db, {
      id: "report-worker",
      conversationId: 8,
      kind: "araya-task-report",
      status: "running",
      record: { input: { name: "worker", childConversationId: 8, mainConversationId: 7 } },
    });
  } finally {
    db.close();
  }

  try {
    await withBridge(
      (request) => {
        assert.equal(request.op, "conversation.stop-child");
        return { stopped: true };
      },
      async (socketPath, requests) => {
        const handlers = registeredHandlers(socketPath, fixture.path);
        const stop = handlers.get("session-monitor.session-stop");
        assert.ok(stop);

        await assert.rejects(async () => {
          await stop({ conversationId: 8, parentConversationId: 6 });
        }, /停止対象のchild session/u);
        assert.equal(requests.length, 0, "parent identity mismatch does not reach the Bridge");

        assert.deepEqual(await stop({ conversationId: 8, parentConversationId: 7 }), {
          stopped: true,
        });
        assert.deepEqual(
          requests.map(({ op, conversationId, ownerConversationId }) => {
            return { op, conversationId, ownerConversationId };
          }),
          [{ op: "conversation.stop-child", conversationId: 8, ownerConversationId: 7 }],
        );
      },
    );
  } finally {
    fixture.close();
  }
});
