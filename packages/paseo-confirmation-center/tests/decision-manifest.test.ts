import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { parseDecisionManifest } from "../shared/decision-manifest.ts";

const validBlock = `本文

\`\`\`paseo-decision-inbox-v1
{"version":1,"decisions":[{"id":"task-order","title":"タスクの着手順","question":"どちらから始めますか？","context":"候補1または2","choices":[{"id":"one","label":"候補1から","reply":"候補1から着手してください"},{"id":"two","label":"候補2から","reply":"候補2から着手してください"}],"allowFreeform":true}]}
\`\`\``;

test("parses an explicit decision manifest and preserves actionable choices", () => {
  const result = parseDecisionManifest(validBlock);
  assert.equal(result.malformed, false);
  assert.equal(result.decisions.length, 1);
  assert.equal(result.decisions[0]?.id, "task-order");
  assert.equal(result.decisions[0]?.choices[1]?.reply, "候補2から着手してください");
});

test("does not infer a decision from ordinary report prose", () => {
  const result = parseDecisionManifest("実行/保留: タスクの着手順が未指示です。");
  assert.deepEqual(result, { decisions: [], malformed: false });
});

test("fails closed on malformed structured decision data", () => {
  const result = parseDecisionManifest("\`\`\`paseo-decision-inbox-v1\n{bad json}\n\`\`\`");
  assert.deepEqual(result, { decisions: [], malformed: true });
});

test("uses the latest manifest when a report contains more than one", () => {
  const later = validBlock.replaceAll("task-order", "later-decision");
  const result = parseDecisionManifest(`${validBlock}\n\n${later}`);
  assert.equal(result.decisions.length, 1);
  assert.equal(result.decisions[0]?.id, "later-decision");
});
