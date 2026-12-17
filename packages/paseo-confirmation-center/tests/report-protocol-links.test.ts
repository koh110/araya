import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vite-plus/test";

const protocol = readFileSync(new URL("../REPORT-PROTOCOL.md", import.meta.url), "utf8");
const decisionMcp = readFileSync(new URL("../server/decision-mcp.ts", import.meta.url), "utf8");

test("decision context contract requires full GitHub URLs", () => {
  assert.match(protocol, /GitHub参照（Issue・PR・run・commit・fileなど）は、読者がそのまま開けるフルURL/u);
  assert.match(protocol, /https:\/\/github\.com\/<owner>\/<repo>\/pull\/<n>/u);
  assert.match(protocol, /番号やkeyだけにはしない/u);
});

test("request_human_decision tool description requires full GitHub URLs", () => {
  assert.match(
    decisionMcp,
    /question・contextにGitHub参照（Issue・PR・run・commitなど）を書くときは、読者がそのまま開けるフルURL/u,
  );
  assert.match(decisionMcp, /https:\/\/github\.com\/<owner>\/<repo>\/pull\/<n>/u);
  assert.match(decisionMcp, /番号やkeyだけにはしません/u);
});
