import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

const inboxSource = await readFile(join(process.cwd(), "client/inbox.tsx"), "utf8");

test("confirmation-center freeform input uses Paseo's keyboard-aware modal input", () => {
  assert.match(inboxSource, /\bModal\b/);
  assert.match(inboxSource, /TextInput as PaseoTextInput/);
  assert.match(inboxSource, /<Modal\.Content>/);
  assert.match(inboxSource, /<PaseoTextInput[\s\S]*?accessibilityLabel="回答内容"/);
  assert.match(inboxSource, /accessibilityLabel=\{`\$\{permissionEditor\.title\} の自由入力`\}/);
  assert.doesNotMatch(inboxSource, /import\s*\{[^}]*\bTextInput\b[^}]*\}\s*from\s*"react-native"/);
});

test("new-agent schedule results render automatically and the inbox refreshes periodically", () => {
  assert.match(inboxSource, /function NewAgentReportCard/);
  assert.match(inboxSource, /newAgentReports\.map/);
  assert.match(inboxSource, /refetchInterval:\s*60_000/);
});
