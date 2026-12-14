import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { isAbsolute } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { mainConversationHistoryRpc, mainConversationSubmitRpc } from "../../shared/monitor.ts";
import type { TailEntry } from "../../shared/core/types.ts";
import { tailSession } from "./agent-db.ts";

const BRIDGE_PROTOCOL_VERSION = 1;
const MAX_BRIDGE_REQUEST_BYTES = 32 * 1024;
const MAX_BRIDGE_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_SOCKET_PATH_BYTES = 100;
const BRIDGE_TIMEOUT_MS = 15_000;
const HISTORY_PAGE_SIZE = 40;
const MAX_CONTENT_BYTES = 6 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function requestBridge(
  socketPath: string,
  operation: Record<string, unknown>,
): Promise<unknown> {
  if (!isAbsolute(socketPath) || Buffer.byteLength(socketPath, "utf8") > MAX_SOCKET_PATH_BYTES) {
    throw new Error("Araya Bridge socket path が不正です");
  }
  const id = randomUUID();
  const frame = `${JSON.stringify({ version: BRIDGE_PROTOCOL_VERSION, id, ...operation })}\n`;
  if (Buffer.byteLength(frame, "utf8") > MAX_BRIDGE_REQUEST_BYTES) {
    throw new Error("Araya Bridge の要求上限を超えています");
  }

  return await new Promise<unknown>((resolve, reject) => {
    const socket = createConnection(socketPath);
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error(message));
    };
    socket.setTimeout(BRIDGE_TIMEOUT_MS, () => fail("Araya Bridge の応答がタイムアウトしました"));
    socket.once("connect", () => socket.write(frame));
    socket.on("data", (chunk: Buffer) => {
      bytes += chunk.byteLength;
      if (bytes > MAX_BRIDGE_RESPONSE_BYTES) return fail("Araya Bridge の応答上限を超えています");
      chunks.push(chunk);
    });
    socket.once("end", () => {
      if (settled) return;
      let response: unknown;
      try {
        response = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
      } catch {
        return fail("Araya Bridge の応答を読み取れませんでした");
      }
      if (
        !isRecord(response) ||
        response.version !== BRIDGE_PROTOCOL_VERSION ||
        response.id !== id ||
        typeof response.ok !== "boolean"
      ) {
        return fail("Araya Bridge の応答形式が不正です");
      }
      if (!response.ok) {
        const error =
          isRecord(response.error) && typeof response.error.code === "string"
            ? response.error.code
            : "bridge_request_failed";
        return fail(error.slice(0, 1_000));
      }
      settled = true;
      resolve(response.result);
    });
    socket.once("error", () => fail("Araya Bridge に接続できませんでした"));
    socket.once("close", () => fail("Araya Bridge が応答前に接続を閉じました"));
  });
}

async function attachMainConversation(
  socketPath: string,
): Promise<{ conversationId: number; instanceId: string }> {
  const result = await requestBridge(socketPath, { op: "conversation.attach" });
  if (
    !isRecord(result) ||
    result.sessionId !== "araya:main" ||
    !Number.isSafeInteger(result.conversationId) ||
    typeof result.instanceId !== "string" ||
    result.instanceId === ""
  ) {
    throw new Error("Araya Bridge が有効な main conversation identity を返しませんでした");
  }
  return { conversationId: result.conversationId as number, instanceId: result.instanceId };
}

export function registerMainConversationHandlers(
  server: PluginServerContext,
  socketPath: string,
  dbPath: string,
): void {
  server.handle(mainConversationHistoryRpc, async (input) => {
    const identity = await attachMainConversation(socketPath);
    if (
      (input.conversationId !== undefined && input.conversationId !== identity.conversationId) ||
      (input.instanceId !== undefined && input.instanceId !== identity.instanceId)
    ) {
      throw new Error("Araya main conversation が切り替わりました。履歴を再読み込みしてください。");
    }
    const { entries: fetchedEntries, warnings } = tailSession(dbPath, identity.conversationId, {
      limit: HISTORY_PAGE_SIZE + 1,
      beforeEntryId: input.beforeEntryId,
    });
    const hasMore = fetchedEntries.length > HISTORY_PAGE_SIZE;
    const entries = hasMore ? fetchedEntries.slice(1) : fetchedEntries;
    return { ...identity, entries, hasMore, warnings };
  });
  server.handle(mainConversationSubmitRpc, async (input) => {
    if (
      Buffer.byteLength(input.content, "utf8") > MAX_CONTENT_BYTES ||
      !/^[A-Za-z0-9._:-]{1,128}$/u.test(input.requestId)
    ) {
      throw new Error("メッセージが長すぎるか、要求IDが不正です");
    }
    const identity = await attachMainConversation(socketPath);
    if (
      identity.conversationId !== input.conversationId ||
      identity.instanceId !== input.instanceId
    ) {
      throw new Error("Araya main conversation が切り替わりました。送信を中止しました。");
    }
    await requestBridge(socketPath, {
      op: "conversation.submit",
      requestId: input.requestId,
      content: input.content,
      conversationId: identity.conversationId,
    });
    return { accepted: true };
  });
}

export type MainConversationEntry = TailEntry;
