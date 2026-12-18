#!/usr/bin/env node
import { readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  createAgentDecisionRequest,
  expireAgentDecisionRequest,
  readAgentDecisionRequest,
} from "./decision-requests.ts";
import { upsertInboxResultInputSchema, upsertPublishedResult } from "./published-results.ts";
import {
  describeUntraceableReferences,
  FULL_URL_REFERENCE_GUIDANCE,
  lintDecisionReferences,
  type UntraceableGitHubReference,
} from "../shared/github-reference-lint.ts";

const MAX_WAIT_MS = 6 * 60 * 60 * 1000;
const POLL_INTERVAL_MS = 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// 追跡不能なGitHub参照を含む依頼でも登録はブロックしない（非ブロック）。
// 回答がagentへ返るタイミングで、フルURLへの変換を促す注記を添える。
function referenceWarningNote(findings: readonly UntraceableGitHubReference[]): string {
  if (findings.length === 0) return "";
  return `\n\n注: この依頼には追跡不能なGitHub参照が含まれています（${describeUntraceableReferences(findings)}）。${FULL_URL_REFERENCE_GUIDANCE}今後の依頼にも同じ形式を適用してください。`;
}

function paseoHome(): string {
  return process.env.PASEO_HOME || join(homedir(), ".paseo");
}

async function resolveCurrentAgent(): Promise<{ id: string; name: string } | undefined> {
  const directory = join(paseoHome(), "agents");
  const cwd = resolve(process.cwd());
  const recordPaths: string[] = [];
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  for (const entry of entries) {
    const entryPath = join(directory, entry.name);
    if (entry.isFile() && entry.name.endsWith(".json")) recordPaths.push(entryPath);
    if (!entry.isDirectory()) continue;
    try {
      const children = await readdir(entryPath, { withFileTypes: true });
      for (const child of children) {
        if (child.isFile() && child.name.endsWith(".json")) {
          recordPaths.push(join(entryPath, child.name));
        }
      }
    } catch {
      // Agent identity is optional; an unreadable workspace must not block a decision request.
    }
  }

  const candidates: Array<{ id: string; name: string }> = [];
  for (const recordPath of recordPaths) {
    try {
      const agent: unknown = JSON.parse(await readFile(recordPath, "utf8"));
      if (!isRecord(agent)) continue;
      const record = agent;
      if (record.cwd === cwd && record.lastStatus === "running" && typeof record.id === "string") {
        candidates.push({
          id: record.id,
          name:
            typeof record.title === "string" && record.title.length > 0
              ? record.title
              : "Paseo agent",
        });
      }
    } catch {
      // Ignore unrelated or incomplete agent records.
    }
  }
  const requestedId = process.env.PASEO_AGENT_ID;
  if (requestedId) {
    const matching = candidates.filter((candidate) => {return candidate.id === requestedId});
    return matching.length === 1 ? matching[0] : undefined;
  }
  return candidates.length === 1 ? candidates[0] : undefined;
}

const server = new McpServer({ name: "paseo-confirmation-center", version: "0.1.0" });
server.registerTool(
  "upsert_inbox_result",
  {
    title: "確認センターへ実行結果を登録",
    description:
      "実行結果を確認センターに登録または更新します。source.system/type/idは結果の安定した識別子です。同じcronジョブは毎回同じsource.idを使い、session単位ならsession IDを使ってください。execution.idとstartedAtには今回の実行を指定します。新しい実行結果は同じsourceの既存結果を更新し、古い実行の遅延到着は無視します。結果本文はユーザー向けに要点をまとめてください。",
    inputSchema: {
      source: upsertInboxResultInputSchema.shape.source,
      execution: upsertInboxResultInputSchema.shape.execution,
      result: upsertInboxResultInputSchema.shape.result,
    },
  },
  async (input) => {
    const outcome = await upsertPublishedResult(input);
    return { content: [{ type: "text", text: JSON.stringify(outcome) }] };
  },
);

server.registerTool(
  "request_human_decision",
  {
    title: "人間の判断を依頼",
    description:
      "判断が必要な場合に呼びます。依頼を確認センターに登録し、人間が回答するまでこのtool callは待機します。回答前に判断対象の操作を実行してはいけません。回答はこのtoolを呼んだ同じagentへ返ります。title・question・context・choicesを具体的に渡してください。question・contextにGitHub参照（Issue・PR・run・commitなど）を書くときは、読者がそのまま開けるフルURL（例: https://github.com/<owner>/<repo>/pull/<n> ）で必ず書きます。番号やkeyだけにはしません。",
    inputSchema: {
      title: z.string().min(1).max(240),
      question: z.string().min(1).max(1200),
      context: z.string().max(6000).default(""),
      choices: z
        .array(
          z.object({
            id: z.string().min(1).max(80),
            label: z.string().min(1).max(180),
            reply: z.string().min(1).max(2000),
          }),
        )
        .max(12)
        .default([]),
    },
  },
  async (input, extra) => {
    const referenceFindings = lintDecisionReferences(input);
    const agent = await resolveCurrentAgent();
    const request = await createAgentDecisionRequest({
      ...input,
      ...(agent ? { agentId: agent.id, agentName: agent.name } : { agentName: "Hermes agent" }),
    });
    const deadline = Date.now() + MAX_WAIT_MS;
    while (Date.now() < deadline) {
      if (extra.signal.aborted) {
        await expireAgentDecisionRequest(request.id);
        throw new Error(
          "人間の判断待ちが中断されました。判断が得られるまで対象操作は実行しないでください。",
        );
      }
      const current = await readAgentDecisionRequest(request.id);
      if (current?.answer) {
        return {
          content: [
            {
              type: "text",
              text: `人間の回答を受け取りました。\n${current.answer}${referenceWarningNote(referenceFindings)}\n\n回答後の指示として扱い、実行前に現在状態を確認してください。`,
            },
          ],
        };
      }
      await new Promise((resolveDelay) => {return setTimeout(resolveDelay, POLL_INTERVAL_MS)});
    }
    await expireAgentDecisionRequest(request.id);
    const final = await readAgentDecisionRequest(request.id);
    if (final?.answer) {
      return {
        content: [
          {
            type: "text",
            text: `人間の回答を受け取りました。\n${final.answer}${referenceWarningNote(referenceFindings)}\n\n回答後の指示として扱い、実行前に現在状態を確認してください。`,
          },
        ],
      };
    }
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: "人間の回答待ちがタイムアウトしました。判断が得られるまで対象操作は実行しないでください。",
        },
      ],
    };
  },
);

await server.connect(new StdioServerTransport());
