import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import test from "node:test";
import { answerAgentDecisionRequest, listAgentDecisionRequests } from "../server/decision-requests";

test("request_human_decision registers a request and waits until Confirmation Center answers", async (t) => {
  const root = await mkdtemp(
    join(process.env.TMPDIR ?? process.cwd(), "confirmation-center-mcp-test-"),
  );
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = root;
  const agentsDirectory = join(root, "agents", "workspace");
  await mkdir(agentsDirectory, { recursive: true });
  await writeFile(
    join(agentsDirectory, "test-agent.json"),
    JSON.stringify({
      id: "test-agent",
      cwd: process.cwd(),
      lastStatus: "running",
      title: "hermes-agent-verify",
    }),
  );
  t.after(async () => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    await rm(root, { recursive: true, force: true });
  });

  const serverPath = join(import.meta.dirname, "../server/decision-mcp.ts");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    cwd: process.cwd(),
    env: { ...process.env, PASEO_HOME: root },
  });
  const client = new Client({ name: "confirmation-center-test", version: "1.0.0" });
  await client.connect(transport);
  t.after(async () => {
    await client.close();
  });

  const responsePromise = client.callTool({
    name: "request_human_decision",
    arguments: {
      title: "local-only commitの扱い",
      question: "唯一のコピーとなっているcommitをどう扱いますか？",
      context: "hermes-agent-verifyにはlocal-only commitがあります。",
      choices: [{ id: "preserve", label: "保全する", reply: "保全してください。" }],
    },
  });
  let requests = await listAgentDecisionRequests();
  for (let attempt = 0; requests.length === 0 && attempt < 50; attempt += 1) {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
    requests = await listAgentDecisionRequests();
  }
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.agentId, "test-agent");
  assert.equal(requests[0]?.agentName, "hermes-agent-verify");
  await answerAgentDecisionRequest(requests[0]!.id, "保全してください");
  const response = await responsePromise;
  assert.equal(response.isError, undefined);
  assert.match(JSON.stringify(response.content), /保全してください/u);

  await writeFile(
    join(agentsDirectory, "second-agent.json"),
    JSON.stringify({
      id: "second-agent",
      cwd: process.cwd(),
      lastStatus: "running",
      title: "別のagent",
    }),
  );
  const ambiguousResponsePromise = client.callTool({
    name: "request_human_decision",
    arguments: {
      title: "同一workspace内の複数agent",
      question: "このtool callは呼び出し元へ回答を返せますか？",
    },
  });
  requests = await listAgentDecisionRequests();
  for (let attempt = 0; requests.length === 0 && attempt < 50; attempt += 1) {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
    requests = await listAgentDecisionRequests();
  }
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.agentId, undefined);
  assert.equal(requests[0]?.agentName, "Hermes agent");
  await answerAgentDecisionRequest(requests[0]!.id, "はい");
  const ambiguousResponse = await ambiguousResponsePromise;
  assert.equal(ambiguousResponse.isError, undefined);
  assert.match(JSON.stringify(ambiguousResponse.content), /はい/u);
});
