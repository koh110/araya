import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  describeUntraceableReferences,
  findUntraceableGitHubReferences,
  lintDecisionReferences,
} from "../shared/github-reference-lint";

test("detects bare issue/PR numbers as untraceable references", () => {
  assert.deepEqual(findUntraceableGitHubReferences("PR #199とissue #123 を確認"), ["#199", "#123"]);
});

test("detects owner/repo#num short strings as untraceable references", () => {
  assert.deepEqual(findUntraceableGitHubReferences("koh110/araya#199 を参照"), ["koh110/araya#199"]);
});

test("treats full GitHub URLs as traceable", () => {
  assert.deepEqual(
    findUntraceableGitHubReferences(
      "https://github.com/koh110/araya/pull/199 と https://github.com/koh110/araya/issues/123#issuecomment-456 を確認",
    ),
    [],
  );
});

test("treats Markdown links with URLs as traceable even when link text contains a number", () => {
  assert.deepEqual(
    findUntraceableGitHubReferences("[PR #199](https://github.com/koh110/araya/pull/199) を確認"),
    [],
  );
});

test("flags only bare references when URLs and bare references are mixed", () => {
  assert.deepEqual(
    findUntraceableGitHubReferences("https://github.com/koh110/araya/pull/199 はマージ済み。残りは #77 のみ。"),
    ["#77"],
  );
});

test("deduplicates repeated bare references", () => {
  assert.deepEqual(findUntraceableGitHubReferences("#199 と #199 と #199"), ["#199"]);
});

test("does not flag Markdown headings", () => {
  assert.deepEqual(findUntraceableGitHubReferences("# 見出し\n## 概要"), []);
});

test("lintDecisionReferences maps findings to question/context/choices fields", () => {
  const findings = lintDecisionReferences({
    question: "#199 をどうしますか？",
    context: "詳細は https://github.com/koh110/araya/pull/199 を参照。koh110/araya#200 も関連。",
    choices: [
      { label: "#199 をマージ", reply: "https://github.com/koh110/araya/pull/199 をマージしてください。" },
      { label: "保留", reply: "保留です" },
    ],
  });
  assert.deepEqual(findings, [
    { field: "question", tokens: ["#199"] },
    { field: "context", tokens: ["koh110/araya#200"] },
    { field: "choices[0].label", tokens: ["#199"] },
  ]);
});

test("returns no findings for clean text", () => {
  assert.deepEqual(
    lintDecisionReferences({
      question: "続けますか？",
      context: "https://github.com/koh110/araya/pull/199 の状態です。",
      choices: [],
    }),
    [],
  );
});

test("describeUntraceableReferences formats field and tokens", () => {
  assert.equal(
    describeUntraceableReferences([
      { field: "context", tokens: ["#199", "araya#5"] },
      { field: "choices[0].label", tokens: ["#7"] },
    ]),
    "context: #199, araya#5 / choices[0].label: #7",
  );
});