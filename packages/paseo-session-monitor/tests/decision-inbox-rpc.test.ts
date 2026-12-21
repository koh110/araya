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

// Araya Bridge の fake を立て、request ごとの応答で session monitor の handler を呼ぶ。
// 受け取った request は received に残す。
async function withFakeBridge(
  respond: (request: Record<string, unknown>) => Record<string, unknown>,
  run: (handlers: Map<string, TestServerHandler>, received: unknown[]) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "dirm-"));
  const socketPath = join(directory, "frontend", "bridge.sock");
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
      socket.end(`${JSON.stringify({ version: 1, id: request.id, ...respond(request) })}\n`);
    });
  });
  const handlers = new Map<string, TestServerHandler>();

  try {
    await mkdir(join(directory, "frontend"), { recursive: true });
    await new Promise<void>((resolve, reject) => {
      bridge.once("error", reject);
      bridge.listen(socketPath, resolve);
    });
    process.env.ARAYA_DATA_DIR = directory;
    delete process.env.ARAYA_FRONTEND_BRIDGE_SOCKET;
    registerMonitorHandlers(createTestServerContext(handlers));
    await run(handlers, received);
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
}

const answerInput = {
  itemId: "loop-proposal:answer:2026-12-20T08:00:00.000Z",
  questionId: "question-1",
  choiceId: "merge",
  text: "",
  correctsAnswerId: null,
  requestId: "paseo-answer:rpc-test",
};

test("session monitor returns a decision inbox that lists answered items", async () => {
  const answeredItem = {
    id: "loop-proposal:answer:2026-12-20T08:00:00.000Z",
    source: "loop-proposal",
    sourceKey: "answer",
    owner: null,
    status: "answered",
    title: "PRのマージ判断",
    question: "",
    context: "",
    choices: [],
    createdAt: "2026-12-20T08:00:00.000Z",
    updatedAt: "2026-12-20T09:00:00.000Z",
    dueAt: null,
    goalKeys: [],
    evidenceOccurrenceKeys: [],
    questions: [
      {
        id: "question-1",
        number: 1,
        ask: "このPRをマージしてよいか",
        choices: [{ id: "merge", meaning: "マージする" }],
        answer: {
          id: "answer-1",
          choiceId: "merge",
          text: "",
          answeredAt: "2026-12-20T09:00:00.000Z",
          supersedes: null,
          delivery: {
            status: "pending",
            attempts: 0,
            deliveredAt: null,
            lastError: null,
            responseItemId: null,
          },
        },
      },
    ],
  };
  await withFakeBridge(
    () => {
      return {
        ok: true,
        result: {
          items: [],
          answered: [answeredItem],
          totalUnresolved: 0,
          nextCursor: null,
          checkedAt: "2026-12-20T09:01:00.000Z",
          complete: true,
          sources: [],
        },
      };
    },
    async (handlers) => {
      const listHandler = handlers.get("session-monitor.decision-inbox");
      assert.ok(listHandler);
      const output = await Promise.resolve(listHandler({ cursor: null, limit: 20 }));
      assert.ok(isRecord(output) && isRecord(output.snapshot));
      assert.ok(Array.isArray(output.snapshot.answered));
      const [answered] = output.snapshot.answered;
      assert.ok(isRecord(answered));
      assert.equal(answered.status, "answered");
      assert.equal(output.snapshot.totalUnresolved, 0);
    },
  );
});

test("session monitor routes an answer through the Araya Bridge and returns its delivery status", async () => {
  await withFakeBridge(
    () => {
      return { ok: true, result: { answerId: "answer-1", deliveryStatus: "pending" } };
    },
    async (handlers, received) => {
      const answerHandler = handlers.get("session-monitor.decision-inbox-answer");
      assert.ok(answerHandler);
      assert.deepEqual(await Promise.resolve(answerHandler(answerInput)), {
        answerId: "answer-1",
        deliveryStatus: "pending",
      });
      assert.equal(received.length, 1);
      assert.ok(isRecord(received[0]));
      assert.equal(received[0].op, "decision.inbox.answer");
      assert.equal(received[0].itemId, answerInput.itemId);
      assert.equal(received[0].requestId, answerInput.requestId);
    },
  );
});

test("session monitor rejects malformed decision answer RPC results", async () => {
  const invalidResults: unknown[] = [
    { deliveryStatus: "pending" },
    { answerId: 1, deliveryStatus: "pending" },
    { answerId: "answer-1" },
    { answerId: "answer-1", deliveryStatus: 1 },
    { answerId: "answer-1", deliveryStatus: "unknown" },
  ];

  for (const result of invalidResults) {
    await withFakeBridge(
      () => {
        const response: Record<string, unknown> = { ok: true, result }
        return response
      },
      async (handlers) => {
        const answerHandler = handlers.get("session-monitor.decision-inbox-answer");
        assert.ok(answerHandler);
        await assert.rejects(
          async () => {
            return await Promise.resolve(answerHandler(answerInput))
          },
          { message: "回答結果が不正です" },
        );
      },
    );
  }
});

test("session monitor accepts every shared decision answer delivery status", async () => {
  for (const deliveryStatus of ["pending", "delivered", "failed", "superseded"] as const) {
    await withFakeBridge(
      () => {
        return { ok: true, result: { answerId: "answer-1", deliveryStatus } }
      },
      async (handlers) => {
        const answerHandler = handlers.get("session-monitor.decision-inbox-answer");
        assert.ok(answerHandler);
        assert.deepEqual(await Promise.resolve(answerHandler(answerInput)), {
          answerId: "answer-1",
          deliveryStatus,
        });
      },
    );
  }
});

test("session monitor keeps the reason code when the Araya Bridge rejects an answer", async () => {
  await withFakeBridge(
    () => {
      return {
        ok: false,
        error: { code: "decision_changed", message: "質問が更新されています。一覧を読み直して確認してください" },
      };
    },
    async (handlers) => {
      const answerHandler = handlers.get("session-monitor.decision-inbox-answer");
      assert.ok(answerHandler);
      await assert.rejects(
        async () => {
          return await Promise.resolve(answerHandler(answerInput));
        },
        { message: "decision_changed" },
      );
    },
  );
});

test("session monitor reports a generic reason when the Araya Bridge rejects an answer without one", async () => {
  await withFakeBridge(
    () => {
      return { ok: false, error: {} };
    },
    async (handlers) => {
      const answerHandler = handlers.get("session-monitor.decision-inbox-answer");
      assert.ok(answerHandler);
      await assert.rejects(
        async () => {
          return await Promise.resolve(answerHandler(answerInput));
        },
        { message: "decision_inbox_answer_failed" },
      );
    },
  );
});
