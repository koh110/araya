import assert from "node:assert/strict";
import { describe, it } from "vite-plus/test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactSecrets, truncate } from "../server/core/redact.ts";

// GitHub push protection（secrets scanning）に弾かれないよう、
// マスキング対象のダミー値は実行時に組み立ててから検証する。
const fake = (...parts: string[]) => parts.join("");

describe("redactSecrets", () => {
  it("sk- 形式の API key をマスク", () => {
    assert.equal(redactSecrets(fake("key=sk-", "abc123456789ABCDEFGHIJKLMNOP")), "key=[REDACTED]");
  });

  it("Anthropic 形式の API key をマスク", () => {
    assert.equal(redactSecrets(fake("sk-ant-api03-", "abcdefghijklmnopqrst")), "[REDACTED]");
  });

  it("GitHub token をマスク", () => {
    assert.equal(redactSecrets(fake("ghp_", "abcdefghijklmnopqrstuvwx")), "[REDACTED]");
    assert.equal(redactSecrets(fake("github_pat_11", "ABCDEFGHIJKLmnopqrstuvwxyz")), "[REDACTED]");
  });

  it("Slack token をマスク", () => {
    assert.equal(redactSecrets(fake("xoxb-123456789012-", "abcdefghijklmnop")), "[REDACTED]");
  });

  it("JWT をマスク", () => {
    const jwt = fake("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.", "abcdefghijklmnopqrstuvwxyz12");
    assert.equal(redactSecrets(`Bearer authorization: ${jwt} end`), "Bearer authorization: [REDACTED] end");
  });

  it("token=... 形式の代入をマスク", () => {
    assert.equal(redactSecrets("token=supersecretvalue123"), "token=[REDACTED]");
    assert.equal(redactSecrets("api_key: \"another-secret-value\""), "api_key: \"[REDACTED]\"");
  });

  it("password=... 形式をマスク", () => {
    assert.equal(redactSecrets("PASSWORD=hunter2hunter2"), "PASSWORD=[REDACTED]");
  });

  it("URL userinfo をマスク", () => {
    assert.equal(redactSecrets("https://user:pass@example.com/repo"), "https://[REDACTED]@example.com/repo");
  });

  it("秘密に聞こえない本文はそのまま", () => {
    const normal = "npm test を実行してテストが通ったことを確認した";
    assert.equal(redactSecrets(normal), normal);
  });

  it("16文字未満の sk- 断片は誤検知しない", () => {
    assert.equal(redactSecrets("sk-short"), "sk-short");
  });
});

describe("truncate", () => {
  it("maxLength 以下はそのまま", () => {
    assert.equal(truncate("abc", 5), "abc");
  });

  it("超過分は … で置換", () => {
    assert.equal(truncate("abcdef", 4), "abc…");
  });
});
