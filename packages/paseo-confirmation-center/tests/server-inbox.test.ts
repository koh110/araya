import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile as readTextFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { answerAgentDecisionRpc, answerLegacyReportRpc, dismissInboxItemRpc, listInboxRpc, respondPermissionRpc } from "../shared/inbox";
import { registerInboxHandlers } from "../server/inbox";
import { createAgentDecisionRequest, listAgentDecisionRequests, readAgentDecisionRequest } from "../server/decision-requests";

const agentId = "22222222-2222-4222-8222-222222222222";
const scheduleId = "33333333-3333-4333-8333-333333333333";
const runId = "44444444-4444-4444-8444-444444444444";

type Handler = (input: never, context: never) => Promise<unknown>;

function makeHarness(agent: Record<string, unknown>) {
  const handlers = new Map<string, Handler>();
  const server = {
    handle(contract: { name: string }, handler: Handler) {
      handlers.set(contract.name, handler);
    },
  } as unknown as PluginServerContext;
  registerInboxHandlers(server);
  const sent: string[] = [];
  const permissions: unknown[] = [];
  const context = {
    paseo: {
      agents: {
        list: async () => ({ entries: [{ agent }] }),
        ref: () => ({
          send: async (message: string) => { sent.push(message); },
          respondToPermission: async (response: unknown) => { permissions.push(response); },
        }),
      },
    },
  };
  return { handlers, context, sent, permissions };
}

async function createHome(t: { after(callback: () => void | Promise<void>): void }, schedules: unknown[]) {
  const root = await mkdtemp(join(process.env.TMPDIR ?? process.cwd(), "confirmation-center-test-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = root;
  await mkdir(join(root, "schedules"), { recursive: true });
  for (const [index, schedule] of schedules.entries()) {
    await writeFile(join(root, "schedules", `${scheduleId}-${index}.json`), JSON.stringify(schedule));
  }
  t.after(async () => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

function makeSchedule(output: string, id = scheduleId, scheduledRunId = runId) {
  return {
    id,
    name: "巡回報告",
    status: "active",
    target: { type: "agent", agentId },
    runs: [{ id: scheduledRunId, startedAt: "2026-12-04T00:00:00.000Z", status: "succeeded", agentId, output }],
  };
}

function makeAgent(pendingPermissions: unknown[] = []) {
  return { id: agentId, title: "巡回エージェント", status: "idle", pendingPermissions };
}

test("inbox lists a legacy completed report without inferring a pending decision", async (t) => {
  await createHome(t, [makeSchedule("## 巡回報告\n\n判断待ちの項目があります。")]);
  const harness = makeHarness(makeAgent());
  const result = await harness.handlers.get(listInboxRpc.name)?.({} as never, harness.context as never) as { items: Array<{ kind: string; runId?: string }> };
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0]?.kind, "legacy-report");
  assert.equal(result.items[0]?.runId, runId);
});

test("dismiss hides a report from this inbox without deleting its schedule or hiding a native permission", async (t) => {
  const output = "legacy report output";
  const decisionOutput = `\`\`\`paseo-decision-inbox-v1\n{"version":1,"decisions":[{"id":"dismiss-me","title":"判断","question":"続けますか？","context":"","choices":[{"id":"yes","label":"はい","reply":"続ける"}],"allowFreeform":false}]}\n\`\`\``;
  const root = await createHome(t, [makeSchedule(output), makeSchedule(decisionOutput, "decision-schedule", "decision-run")]);
  const permission = { id: "permission-1", name: "shell", kind: "tool", actions: [{ id: "allow-once", label: "許可", behavior: "allow" }] };
  const harness = makeHarness(makeAgent([permission]));
  const listHandler = harness.handlers.get(listInboxRpc.name);
  const dismissHandler = harness.handlers.get(dismissInboxItemRpc.name);
  assert.ok(listHandler);
  assert.ok(dismissHandler);
  const before = await listHandler({} as never, harness.context as never) as { items: Array<{ id: string; kind: string }> };
  const report = before.items.find((item) => item.kind === "legacy-report");
  const decision = before.items.find((item) => item.kind === "decision");
  const permissionItem = before.items.find((item) => item.kind === "permission");
  assert.ok(report);
  assert.ok(decision);
  assert.ok(permissionItem);
  await assert.rejects(dismissHandler({ id: permissionItem.id } as never, harness.context as never), /Paseoの承認待ちは削除できません/u);
  await dismissHandler({ id: report.id } as never, harness.context as never);
  await dismissHandler({ id: decision.id } as never, harness.context as never);
  const after = await listHandler({} as never, harness.context as never) as { items: Array<{ id: string; kind: string }> };
  assert.deepEqual(after.items.map((item) => item.kind), ["permission"]);
  assert.equal(after.items[0]?.id, permissionItem.id);
  const storedSchedule = JSON.parse(await readTextFile(join(root, "schedules", `${scheduleId}-0.json`), "utf8")) as { runs: Array<{ output: string }> };
  const storedDecisionSchedule = JSON.parse(await readTextFile(join(root, "schedules", `${scheduleId}-1.json`), "utf8")) as { runs: Array<{ output: string }> };
  assert.equal(storedSchedule.runs[0]?.output, output);
  assert.equal(storedDecisionSchedule.runs[0]?.output, decisionOutput);
});

test("inbox lists only validated structured decisions for user action", async (t) => {
  const output = `\`\`\`paseo-decision-inbox-v1\n{"version":1,"decisions":[{"id":"task-order","title":"タスクの着手順","question":"どちらから？","context":"2候補","choices":[{"id":"one","label":"候補1から","reply":"候補1を先に実施"}],"allowFreeform":true}]}\n\`\`\``;
  await createHome(t, [makeSchedule(output)]);
  const harness = makeHarness(makeAgent());
  const result = await harness.handlers.get(listInboxRpc.name)?.({} as never, harness.context as never) as { items: Array<{ kind: string; decisionId?: string }> };
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0]?.kind, "decision");
  assert.equal(result.items[0]?.decisionId, "task-order");
});

test("agent decision tool requests appear in the inbox and the human answer resolves the waiting request", async (t) => {
  await createHome(t, []);
  const request = await createAgentDecisionRequest({
    agentName: "hermes-agent-verify",
    title: "local-only commit の扱い",
    question: "唯一のコピーとなっているcommitをどう扱いますか？",
    context: "hermes-agent-verify はdumpではなく、local-only commitの唯一のコピーです。",
    choices: [{ id: "preserve", label: "保全する", reply: "commitを保全してください。" }],
  });
  const harness = makeHarness(makeAgent());
  const listHandler = harness.handlers.get(listInboxRpc.name);
  const answerHandler = harness.handlers.get(answerAgentDecisionRpc.name);
  assert.ok(listHandler);
  assert.ok(answerHandler);
  const listed = await listHandler({} as never, harness.context as never) as { items: Array<{ kind: string; requestId?: string; agentName?: string; question?: string }> };
  const item = listed.items.find((candidate) => candidate.kind === "agent-decision");
  assert.equal(item?.requestId, request.id);
  assert.equal(item?.agentName, "hermes-agent-verify");
  assert.match(item?.question ?? "", /唯一のコピー/u);
  await answerHandler({ requestId: request.id, answer: "保全してください" } as never, harness.context as never);
  assert.equal((await readAgentDecisionRequest(request.id))?.answer, "保全してください");
  assert.deepEqual(await listAgentDecisionRequests(), []);
  await assert.rejects(answerHandler({ requestId: request.id, answer: "別の回答" } as never, harness.context as never), /解決済み/u);
});

test("legacy report reply sends a follow-up to the same agent and suppresses duplicate answers", async (t) => {
  await createHome(t, [makeSchedule("legacy report output")]);
  const harness = makeHarness(makeAgent());
  const handler = harness.handlers.get(answerLegacyReportRpc.name);
  assert.ok(handler);
  const request = { scheduleId, runId, agentId, answer: "候補1から進めてください" };
  await handler(request as never, harness.context as never);
  assert.equal(harness.sent.length, 1);
  assert.match(harness.sent[0] ?? "", /候補1から進めてください/u);
  assert.match(harness.sent[0] ?? "", /これはrunの再開ではなく/u);
  await assert.rejects(handler(request as never, harness.context as never), /すでに回答済み/u);
});

test("permission response is tied to a still-pending request", async (t) => {
  await createHome(t, []);
  const permission = { id: "permission-1", name: "Question", kind: "question", title: "候補の選択", input: { questions: [{ header: "priority", question: "どちらから？", options: [{ label: "候補1" }, { label: "候補2" }], multiSelect: false }] }, actions: [] };
  const harness = makeHarness(makeAgent([permission]));
  const handler = harness.handlers.get(respondPermissionRpc.name);
  assert.ok(handler);
  await handler({ agentId, permissionId: "permission-1", behavior: "allow", updatedInput: { answers: { priority: "候補1" } } } as never, harness.context as never);
  assert.deepEqual(harness.permissions, [{ requestId: "permission-1", response: { behavior: "allow", updatedInput: { answers: { priority: "候補1" } } } }]);
});
