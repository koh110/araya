import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { fauxProvider, type Model, type Api } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { streamSimple as codexStream } from "@earendil-works/pi-ai/api/openai-codex-responses";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

import { withAgentModelFallbacks } from "./model.ts";

function setup() {
  const faux = fauxProvider({ models: [{ id: "primary" }, { id: "fallback" }] });
  const models = faux.models.map((model) => ({
    ...model,
    api: "openai-completions" as const,
    provider: "test",
    baseUrl: "https://example.invalid/v1",
  }));
  const runtime = {
    getModel: (_provider: string, id: string) => models.find((model) => model.id === id),
    hasConfiguredAuth: () => true,
    getAvailableSnapshot: () => models,
    streamSimple,
    stream: streamSimple,
  } as unknown as ModelRuntime;
  const wrapped = withAgentModelFallbacks(
    runtime,
    models.map(({ provider, id }) => ({ provider, id })),
  );
  return { wrapped, primary: models[0] as Model<Api> };
}

test("Pi OpenAI HTTP 429 は構造化 status で次候補に切り替える", async () => {
  const { wrapped, primary } = setup();
  const calls: string[] = [];
  const fetchStub: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    calls.push(body.model);
    if (body.model === "primary")
      return new Response(
        JSON.stringify({ error: { code: "rate_limit_exceeded", message: "x" } }),
        { status: 429, headers: { "content-type": "application/json" } },
      );
    const chunk = {
      id: "test",
      object: "chat.completion.chunk",
      created: 1,
      model: "fallback",
      choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }],
    };
    const end = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
    return new Response(
      `data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`,
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  };
  const result = await wrapped
    .streamSimple(
      primary,
      { messages: [{ role: "user", content: "hello", timestamp: 1 }] },
      { apiKey: "test", fetch: fetchStub, maxRetries: 0 },
    )
    .result();
  assert.deepEqual(calls, ["primary", "fallback"]);
  assert.equal(result.model, "fallback");
  assert.equal(result.stopReason, "stop");
});

test("Pi OpenAI HTTP 404 の構造化 model_not_found を認識する", async () => {
  const { wrapped, primary } = setup();
  const calls: string[] = [];
  const fetchStub: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    calls.push(body.model);
    return new Response(
      JSON.stringify({
        error: {
          code: body.model === "primary" ? "model_not_found" : "invalid_request_error",
          message: "x",
        },
      }),
      {
        status: body.model === "primary" ? 404 : 400,
        headers: { "content-type": "application/json" },
      },
    );
  };
  await wrapped
    .streamSimple(
      primary,
      { messages: [{ role: "user", content: "hello", timestamp: 1 }] },
      { apiKey: "test", fetch: fetchStub, maxRetries: 0 },
    )
    .result();
  assert.deepEqual(calls, ["primary", "fallback"]);
});

test("キャンセルされた場合は保存済み429でも次候補を実行しない", async () => {
  const { wrapped, primary } = setup();
  const controller = new AbortController();
  let calls = 0;
  const fetchStub: typeof fetch = async () => {
    calls += 1;
    controller.abort();
    return new Response(JSON.stringify({ error: { code: "rate_limit_exceeded" } }), {
      status: 429,
      headers: { "content-type": "application/json" },
    });
  };
  await wrapped
    .streamSimple(
      primary,
      { messages: [{ role: "user", content: "hello", timestamp: 1 }] },
      { apiKey: "test", fetch: fetchStub, maxRetries: 0, signal: controller.signal },
    )
    .result();
  assert.equal(calls, 1);
});

test("Pi Codex は既定のSSEでHTTP 429を捕捉して次候補を試す", async () => {
  const faux = fauxProvider({ models: [{ id: "primary" }, { id: "fallback" }] });
  const models = faux.models.map((model) => ({
    ...model,
    api: "openai-codex-responses" as const,
    provider: "test",
    baseUrl: "https://example.invalid",
  }));
  const runtime = {
    getModel: (_provider: string, id: string) => models.find((model) => model.id === id),
    hasConfiguredAuth: () => true,
    getAvailableSnapshot: () => models,
    streamSimple: codexStream,
    stream: codexStream,
  } as unknown as ModelRuntime;
  const wrapped = withAgentModelFallbacks(
    runtime,
    models.map(({ provider, id }) => ({ provider, id })),
  );
  let calls = 0;
  const fetchStub: typeof fetch = async () => {
    calls += 1;
    return new Response(
      JSON.stringify({
        error: { code: calls === 1 ? "rate_limit_exceeded" : "invalid_request_error" },
      }),
      { status: calls === 1 ? 429 : 400, headers: { "content-type": "application/json" } },
    );
  };
  const payload = Buffer.from(
    JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } }),
  ).toString("base64url");
  await wrapped
    .streamSimple(
      models[0] as Model<Api>,
      { messages: [{ role: "user", content: "hello", timestamp: 1 }] },
      { apiKey: `fixture.${payload}.fixture`, fetch: fetchStub, maxRetries: 0 },
    )
    .result();
  assert.equal(calls, 2);
});

test("Pi OpenAI HTTP 400 は message が rate limit でも切り替えない", async () => {
  const { wrapped, primary } = setup();
  let calls = 0;
  const fetchStub: typeof fetch = async () => {
    calls += 1;
    return new Response(
      JSON.stringify({ error: { code: "invalid_request_error", message: "rate limit" } }),
      { status: 400, headers: { "content-type": "application/json" } },
    );
  };
  const result = await wrapped
    .streamSimple(
      primary,
      { messages: [{ role: "user", content: "hello", timestamp: 1 }] },
      { apiKey: "test", fetch: fetchStub, maxRetries: 0 },
    )
    .result();
  assert.equal(calls, 1);
  assert.equal(result.model, "primary");
  assert.equal(result.stopReason, "error");
});
