import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const source = readFileSync(new URL("../client/araya-home.tsx", import.meta.url), "utf8");
const sessionsViewStart = source.indexOf("function SessionsView({");
const homeScreenStart = source.indexOf("export function ArayaHomeScreen(", sessionsViewStart);
const sessionsView = source.slice(sessionsViewStart, homeScreenStart);
const expandableTextStart = source.indexOf("function ExpandableText(");
const metadataRowStart = source.indexOf("function MetadataRow(", expandableTextStart);
const expandableText = source.slice(expandableTextStart, metadataRowStart);
const summaryElementStart = sessionsView.indexOf("<ExpandableText");
const summaryElementEnd = sessionsView.indexOf("/>", summaryElementStart);
const summaryElement = sessionsView.slice(summaryElementStart, summaryElementEnd + 2);
const normalizedSummaryElement = summaryElement.replace(/\s+/g, " ");

// React Native renderer は未導入のため、既存の展開UIへの接続をsourceで確認する。
describe("セッションの直近アクション", () => {
  it("要約を展開可能なテキストとして表示する", () => {
    assert.notEqual(sessionsViewStart, -1, "SessionsView exists");
    assert.notEqual(homeScreenStart, -1, "ArayaHomeScreen follows SessionsView");
    assert.notEqual(expandableTextStart, -1, "ExpandableText exists");
    assert.notEqual(metadataRowStart, -1, "ExpandableText ends before MetadataRow");
    assert.ok(normalizedSummaryElement.startsWith("<ExpandableText "));
    assert.ok(normalizedSummaryElement.includes("text={entry.summary}"));
    assert.ok(normalizedSummaryElement.includes("lines={3}"));
    assert.ok(
      normalizedSummaryElement.includes(
        "color={ entry.isError === true ? theme.colors.statusDanger : theme.colors.foreground }",
      ),
      "error summaries retain their danger color",
    );
    assert.ok(
      expandableText.includes("accessibilityLabel={text}"),
      "screen readers receive the full summary as the button label",
    );
    assert.ok(
      expandableText.includes('accessibilityHint={expanded ? "全文を閉じる" : "全文を開く"}'),
      "screen readers receive the expand or collapse action as a hint",
    );
  });
});
