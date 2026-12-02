import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { createConnection } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "vite-plus/test";

import { createFrontendBridge, frontendBridgeSocketPath } from "./bridge.ts";

const session = { describe: () => ({ conversationId: 1 }) };

async function requestFrame(socketPath: string, frame: string) {
  return await new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    const chunks: Buffer[] = [];

    socket.on("connect", () => socket.write(frame));
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.once("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown);
      } catch (error) {
        reject(error);
      }
    });
    socket.once("error", reject);
    socket.setTimeout(5_000, () => socket.destroy(new Error("bridge response timeout")));
  });
}

test("frontend bridge: forwards a structured Paseo control command to the injected kernel", async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "araya-bridge-control-")),
  );
  const socketPath = frontendBridgeSocketPath(dataDir);
  const calls: unknown[] = [];
  const bridge = createFrontendBridge({
    dataDir,
    session,
    control: async (request) => {
      calls.push(request);
      return "Araya is idle";
    },
  });

  try {
    await bridge.start();
    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({
          version: 1,
          id: "rpc-1",
          op: "control.execute",
          requestId: "paseo-client-command-1",
          commandName: "araya",
          subcommandGroup: null,
          subcommand: "status",
          options: {},
        })}\n`,
      ),
      {
        version: 1,
        id: "rpc-1",
        ok: true,
        result: { text: "Araya is idle", truncated: false },
      },
    );
    assert.deepEqual(calls, [
      {
        requestId: "paseo-client-command-1",
        commandName: "araya",
        subcommandGroup: null,
        subcommand: "status",
        options: {},
      },
    ]);
  } finally {
    await bridge.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
