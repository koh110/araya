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
const normalizedExpandableText = expandableText.replace(/\s+/g, " ");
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
      expandableText.includes("accessibilityLabel={fullText ?? text}"),
      "screen readers receive the full summary as the button label",
    );
    assert.ok(
      normalizedExpandableText.includes(
        'accessibilityHint={ loadFailed ? "全文の取得を再試行する" : expanded ? "全文を閉じる" : "全文を開く" }',
      ),
      "screen readers receive the retry, expand, or collapse action as a hint",
    );
  });

  it("省略表示から開いたとき、全文 RPC の結果を表示する", () => {
    const homeScreen = source.slice(homeScreenStart);
    assert.ok(
      normalizedSummaryElement.includes("loadFullText={() => loadEntryText(entry)}"),
      "the session summary element loads its own full entry",
    );
    assert.ok(expandableText.includes("loadFullText"));
    assert.ok(expandableText.includes("await loadFullText()"));
    assert.ok(expandableText.includes("全文を読み込み中"));
    assert.ok(expandableText.includes("全文を表示"));
    assert.ok(homeScreen.includes("tailEntryTextRpc"));
    assert.ok(homeScreen.includes("conversationId: entry.conversationId"));
    assert.ok(homeScreen.includes("entryId: entry.entryId"));
  });
});
