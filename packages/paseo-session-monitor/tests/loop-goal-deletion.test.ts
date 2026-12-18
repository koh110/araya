import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vite-plus/test";

import {
  prepareLoopGoalDeletionThroughBridge,
  purgeLoopGoalThroughBridge,
  retireLoopGoalThroughBridge,
} from "../server/core/loop-control.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function withBridgeStub(
  responseFor: (request: Record<string, unknown>) => Record<string, unknown>,
  run: (socketPath: string, requests: Record<string, unknown>[]) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "session-monitor-goal-delete-"));
  const socketPath = join(directory, "bridge.sock");
  const requests: Record<string, unknown>[] = [];
  const server = createServer((socket) => {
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
      requests.push(request);
      socket.end(
        `${JSON.stringify({
          version: 1,
          id: request.id,
          ok: true,
          result: responseFor(request),
        })}\n`,
      );
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
    await run(socketPath, requests);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {return (error ? reject(error) : resolve())});
    });
    await rm(directory, { recursive: true, force: true });
  }
}

const goal = {
  identity: "4c145ad8-646c-4c58-9102-16dd8959d25b",
  key: "araya-quality",
  objective: "CI品質を保つ",
  scope: ["github:koh110/araya"],
  constraints: [],
  status: "retired",
  createdAt: "2026-11-19T00:00:00.000Z",
  updatedAt: "2026-12-14T00:00:00.000Z",
  reviewAt: null,
  lastPatrolAt: null,
};
const revision = "a".repeat(64);
const expectation = { key: goal.key, identity: goal.identity, revision };
const references = {
  runs: 1,
  proposals: 2,
  injectRequests: 1,
  pendingInjectRequests: 0,
  injectedDeliveries: 1,
};

test("Goal deletion Bridge client validates preview and persisted retire/purge receipts", async () => {
  await withBridgeStub(
    (request) => {
      if (request.op === "loop.goal.delete.prepare") return { goal, revision };
      if (request.op === "loop.goal.delete.retire") {
        return { goalRetiredPersisted: true, key: goal.key, identity: goal.identity };
      }
      return {
        goalPurgedPersisted: true,
        key: goal.key,
        identity: goal.identity,
        purge: { key: goal.key, status: "retired", goalsBefore: 1, goalsAfter: 0, references },
      };
    },
    async (socketPath, requests) => {
      const preview = await prepareLoopGoalDeletionThroughBridge(socketPath, goal.key);
      assert.equal(preview.goal.identity, goal.identity);
      assert.equal(preview.revision, revision);
      assert.deepEqual(await retireLoopGoalThroughBridge(socketPath, expectation), { retired: true });
      assert.deepEqual(await purgeLoopGoalThroughBridge(socketPath, expectation), {
        purged: true,
        references,
      });
      assert.deepEqual(
        requests.map(({ op, requiredCapability }) => {return { op, requiredCapability }}),
        [
          { op: "loop.goal.delete.prepare", requiredCapability: "loop.goal.delete.receipt.v1" },
          { op: "loop.goal.delete.retire", requiredCapability: "loop.goal.delete.receipt.v1" },
          { op: "loop.goal.delete.purge", requiredCapability: "loop.goal.delete.receipt.v1" },
        ],
      );
      assert.deepEqual(requests[1], {
        version: 1,
        id: requests[1]?.id,
        op: "loop.goal.delete.retire",
        requiredCapability: "loop.goal.delete.receipt.v1",
        ...expectation,
      });
    },
  );
});

test("Goal deletion Bridge client rejects a legacy success without the persisted receipt", async () => {
  await withBridgeStub(
    () => {return { text: "ok" }},
    async (socketPath) => {
      await assert.rejects(
        () => {return retireLoopGoalThroughBridge(socketPath, expectation)},
        /退役確認に対応していません/u,
      );
    },
  );
});

test("Goal deletion Bridge client rejects a purge receipt for another identity", async () => {
  await withBridgeStub(
    () => {return {
      goalPurgedPersisted: true,
      key: goal.key,
      identity: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      purge: { references },
    }},
    async (socketPath) => {
      await assert.rejects(
        () => {return purgeLoopGoalThroughBridge(socketPath, expectation)},
        /削除確認に対応していません/u,
      );
    },
  );
});
