import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import { createFallbackEvidence } from "./fallback-evidence.ts";

test("HTTP の status と構造化 error code だけで fallback を判断する", async () => {
  const evidence = createFallbackEvidence(
    async () =>
      {return new Response(JSON.stringify({ error: { code: "model_not_found", message: "ignored" } }), {
        status: 404,
        headers: { "content-type": "application/json" },
      })},
  );
  const response = await evidence.fetch("https://example.invalid");
  assert.equal(response.status, 404);
  assert.equal(evidence.shouldFallback(), true);
  assert.equal((await response.json()).error.code, "model_not_found");
});

test("400 の本文や通信例外の message は判断に使わない", async () => {
  const evidence = createFallbackEvidence(
    async () =>
      {return new Response(
        JSON.stringify({ error: { code: "invalid_request_error", message: "rate limit 429" } }),
        { status: 400, headers: { "content-type": "application/json" } },
      )},
  );
  await evidence.fetch("https://example.invalid");
  assert.equal(evidence.shouldFallback(), false);
  const unknown = createFallbackEvidence(async () => {
    throw new Error("HTTP 429 rate limit");
  });
  await assert.rejects(unknown.fetch("https://example.invalid"));
  assert.equal(unknown.shouldFallback(), false);
});

test("ネットワークの構造化 code と HTTP 429 を判断に使う", async () => {
  const network = createFallbackEvidence(async () => {
    throw Object.assign(new Error("x"), { cause: { code: "ECONNREFUSED" } });
  });
  await assert.rejects(network.fetch("https://example.invalid"));
  assert.equal(network.shouldFallback(), true);
  const rateLimit = createFallbackEvidence(async () => {return new Response("", { status: 429 })});
  await rateLimit.fetch("https://example.invalid");
  assert.equal(rateLimit.shouldFallback(), true);
});
