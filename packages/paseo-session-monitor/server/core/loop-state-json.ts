import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { isAbsolute } from "node:path";

const BRIDGE_PROTOCOL_VERSION = 1;
const MAX_JSON_BYTES = 5 * 1024 * 1024;
const MAX_BRIDGE_FRAME_BYTES = 12 * 1024 * 1024;
const MAX_SOCKET_PATH_BYTES = 100;
const BRIDGE_TIMEOUT_MS = 15_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function requestBridge(
  socketPath: string,
  operation: "loop.state-json.read" | "loop.state-json.write",
  statePath: string,
  payload: { json?: string; expectedRevision?: string } = {},
): Promise<{ json?: string; revision: string }> {
  if (!isAbsolute(socketPath) || Buffer.byteLength(socketPath, "utf8") > MAX_SOCKET_PATH_BYTES) {
    throw new Error("Araya Bridge の socket path が不正です");
  }
  if (payload.json !== undefined && Buffer.byteLength(payload.json, "utf8") > MAX_JSON_BYTES) {
    throw new Error("Loop state JSON は5 MiB以内にしてください");
  }

  const requestId = randomUUID();
  const frame = `${JSON.stringify({
    version: BRIDGE_PROTOCOL_VERSION,
    id: requestId,
    op: operation,
    statePath,
    ...payload,
  })}\n`;
  if (Buffer.byteLength(frame, "utf8") > MAX_BRIDGE_FRAME_BYTES) {
    throw new Error("Loop state JSON の要求が Araya Bridge の上限を超えています");
  }

  return await new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    const chunks: Buffer[] = [];
    let responseBytes = 0;
    let settled = false;
    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error(message));
    };

    socket.setTimeout(BRIDGE_TIMEOUT_MS, () => {return fail("Araya Bridge の応答がタイムアウトしました")});
    socket.once("connect", () => {return socket.write(frame)});
    socket.on("data", (chunk: Buffer) => {
      responseBytes += chunk.byteLength;
      if (responseBytes > MAX_BRIDGE_FRAME_BYTES) {
        fail("Araya Bridge の応答が上限を超えています");
        return;
      }
      chunks.push(chunk);
    });
    socket.once("error", (error) => {return fail(`Araya Bridge に接続できませんでした: ${error.message}`)});
    socket.once("end", () => {
      if (settled) return;
      let response: unknown;
      try {
        response = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        fail("Araya Bridge の応答を読み取れませんでした");
        return;
      }
      if (
        !isRecord(response) ||
        response.version !== BRIDGE_PROTOCOL_VERSION ||
        response.id !== requestId ||
        typeof response.ok !== "boolean"
      ) {
        fail("Araya Bridge の応答形式が不正です");
        return;
      }
      if (!response.ok) {
        const error = isRecord(response.error) ? response.error : null;
        fail(
          error !== null && typeof error.message === "string"
            ? error.message
            : "Loop state JSON の操作に失敗しました",
        );
        return;
      }
      if (
        !isRecord(response.result) ||
        typeof response.result.revision !== "string" ||
        !/^[0-9a-f]{64}$/u.test(response.result.revision)
      ) {
        fail("Araya Bridge の応答形式が不正です");
        return;
      }
      if (operation === "loop.state-json.read" && typeof response.result.json !== "string") {
        fail("Araya Bridge の応答形式が不正です");
        return;
      }
      settled = true;
      resolve({
        ...(typeof response.result.json === "string" ? { json: response.result.json } : {}),
        revision: response.result.revision,
      });
    });
  });
}

export async function readLoopStateJsonThroughBridge(
  socketPath: string,
  statePath: string,
): Promise<{ json: string; revision: string }> {
  const snapshot = await requestBridge(socketPath, "loop.state-json.read", statePath);
  if (snapshot.json === undefined) throw new Error("Araya Bridge の応答形式が不正です");
  return { json: snapshot.json, revision: snapshot.revision };
}

export async function writeLoopStateJsonThroughBridge(
  socketPath: string,
  statePath: string,
  json: string,
  expectedRevision: string,
): Promise<{ revision: string }> {
  const snapshot = await requestBridge(socketPath, "loop.state-json.write", statePath, {
    json,
    expectedRevision,
  });
  return { revision: snapshot.revision };
}
