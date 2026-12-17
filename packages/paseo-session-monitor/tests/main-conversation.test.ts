import assert from "node:assert/strict";
import { createServer } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { test } from "vite-plus/test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerMainConversationHandlers } from "../server/core/main-conversation.ts";
import { insertUserEntry, insertConversation, createFixtureDb } from "./fixture.ts";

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
      const request = JSON.parse(frame) as Record<string, unknown>;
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
    await new Promise<void>((resolve) => bridge.close(() => resolve()));
    fixture.close();
  }
}

function registeredHandlers(socketPath: string, dbPath: string) {
  const handlers = new Map<string, (input: any) => Promise<any>>();
  const server = {
    handle: (rpc: { name: string }, callback: (input: any) => Promise<any>) => {
      handlers.set(rpc.name, callback);
    },
  } as unknown as PluginServerContext;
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
      assert.equal(first.conversationId, identity.conversationId);
      assert.equal(first.instanceId, identity.instanceId);
      assert.equal(first.hasMore, true);
      assert.deepEqual(
        first.entries.map((entry: { entryId: number }) => entry.entryId),
        Array.from({ length: 40 }, (_, i) => i + 3),
      );

      const older = await history({
        conversationId: identity.conversationId,
        instanceId: identity.instanceId,
        beforeEntryId: first.entries[0].entryId,
      });
      assert.equal(older.hasMore, false);
      assert.deepEqual(
        older.entries.map((entry: { entryId: number }) => entry.entryId),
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
      await assert.rejects(
        () =>
          submit({
            ...identity,
            conversationId: identity.conversationId + 1,
            requestId: "request-1",
            content: "hello",
          }),
        /conversation が切り替わりました/u,
      );
      assert.equal(
        requests.some((request) => request.op === "conversation.submit"),
        false,
      );

      const result = await submit({ ...identity, requestId: "request-2", content: "続けて" });
      assert.deepEqual(result, { accepted: true });
      const sent = requests.find((request) => request.op === "conversation.submit");
      assert.equal(sent?.content, "続けて");
      assert.equal(sent?.conversationId, identity.conversationId);
    },
  );
});
