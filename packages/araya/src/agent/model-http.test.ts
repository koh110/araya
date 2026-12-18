import assert from "node:assert/strict";
import { test, vi } from "vite-plus/test";
import { fauxProvider, normalizeContext, type Model, type Api } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { streamSimple as codexStream } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

import { withAgentModelFallbacks } from "./model.ts";

function modelFromRequest(init: RequestInit | undefined) {
  const body: unknown = JSON.parse(String(init?.body));

  if (
    typeof body !== "object" ||
    body === null ||
    !("model" in body) ||
    typeof body.model !== "string"
  ) {
    throw new TypeError("Request body must contain a model string");
  }

  return body.model;
}

async function createModelRuntime(
  models: readonly Model<Api>[],
  streamSimple: ModelRuntime["streamSimple"],
) {
  const runtime = await ModelRuntime.create({
    allowModelNetwork: false,
    modelsPath: null,
    refreshOnCreate: false,
  });
  vi.spyOn(runtime, "getModel").mockImplementation((_provider, id) => {
    return models.find((model) => {return model.id === id});
  });
  vi.spyOn(runtime, "hasConfiguredAuth").mockReturnValue(true);
  vi.spyOn(runtime, "getAvailableSnapshot").mockReturnValue(models);
  vi.spyOn(runtime, "stream").mockImplementation(() => {
    throw new Error("The test only exercises streamSimple");
  });
  vi.spyOn(runtime, "streamSimple").mockImplementation(streamSimple);

  return runtime;
}

function isCompletionsModel(
  model: Model<Api>,
): model is Model<"openai-completions"> {
  return model.api === "openai-completions";
}

function isCodexModel(model: Model<Api>): model is Model<"openai-codex-responses"> {
  return model.api === "openai-codex-responses";
}

async function setup() {
  const faux = fauxProvider({ models: [{ id: "primary" }, { id: "fallback" }] });
  const models = faux.models.map((model) => {return {
    ...model,
    api: "openai-completions" as const,
    provider: "test",
    baseUrl: "https://example.invalid/v1",
  }});
  const runtime = await createModelRuntime(
    models,
    (
      model,
      context,
      options?: Parameters<ModelRuntime["streamSimple"]>[2],
    ) => {
      if (!isCompletionsModel(model)) {
        throw new Error("Unexpected model API for OpenAI completions test");
      }

      return streamSimple(model, normalizeContext(context), options);
    },
  );
  const wrapped = withAgentModelFallbacks(
    runtime,
    models.map(({ provider, id }) => {return { provider, id }}),
  );
  const primary = models.find((model) => {
    return model.id === "primary";
  });

  if (primary === undefined) {
    throw new Error("Faux provider did not return the primary model");
  }

  return { wrapped, primary };
}

test("Pi OpenAI HTTP 429 は構造化 status で次候補に切り替える", async () => {
  const { wrapped, primary } = await setup();
  const calls: string[] = [];
  const fetchStub: typeof fetch = async (_input, init) => {
    const model = modelFromRequest(init);
    calls.push(model);
    if (model === "primary")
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
  const { wrapped, primary } = await setup();
  const calls: string[] = [];
  const fetchStub: typeof fetch = async (_input, init) => {
    const model = modelFromRequest(init);
    calls.push(model);
    return new Response(
      JSON.stringify({
        error: {
          code: model === "primary" ? "model_not_found" : "invalid_request_error",
          message: "x",
        },
      }),
      {
        status: model === "primary" ? 404 : 400,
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
  const { wrapped, primary } = await setup();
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
  const models = faux.models.map((model) => {return {
    ...model,
    api: "openai-codex-responses" as const,
    provider: "test",
    baseUrl: "https://example.invalid",
  }});
  const runtime = await createModelRuntime(
    models,
    (
      model,
      context,
      options?: Parameters<ModelRuntime["streamSimple"]>[2],
    ) => {
      if (!isCodexModel(model)) {
        throw new Error("Unexpected model API for Codex responses test");
      }

      return codexStream(model, normalizeContext(context), options);
    },
  );
  const wrapped = withAgentModelFallbacks(
    runtime,
    models.map(({ provider, id }) => {return { provider, id }}),
  );
  const primary = models.find((model) => {
    return model.id === "primary";
  });

  if (primary === undefined) {
    throw new Error("Faux provider did not return the primary model");
  }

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
      primary,
      { messages: [{ role: "user", content: "hello", timestamp: 1 }] },
      { apiKey: `fixture.${payload}.fixture`, fetch: fetchStub, maxRetries: 0 },
    )
    .result();
  assert.equal(calls, 2);
});

test("Pi OpenAI HTTP 400 は message が rate limit でも切り替えない", async () => {
  const { wrapped, primary } = await setup();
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
