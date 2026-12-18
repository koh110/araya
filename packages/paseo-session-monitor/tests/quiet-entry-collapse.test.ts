import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "vite-plus/test";

const source = readFileSync(new URL("../client/araya-home.tsx", import.meta.url), "utf8");

function sliceBetween(startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `${startMarker} exists`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `${endMarker} follows ${startMarker}`);
  return source.slice(start, end);
}

function normalize(text: string): string {
  return text.replace(/\s+/g, " ").replace(/=> \{return ([^{}]+)\}/g, "=> $1");
}

// React Native renderer は未導入のため、既存 UI への配線を source で確認する。
// 実 host 上の表示・タップ操作はこの test の対象外。
describe("畳んだ entry の行", () => {
  function quietRowSource(): string {
    return normalize(sliceBetween("function QuietEntryRow(", "function ExpandableText("));
  }

  it("既定では閉じ、タップで開閉できる", () => {
    const row = quietRowSource();
    assert.ok(row.includes("const [expanded, setExpanded] = useState(false);"));
    assert.ok(row.includes("onPress={() => void toggleExpanded()}"));
    assert.ok(row.includes('accessibilityRole="button"'));
    assert.ok(row.includes("accessibilityState={{ expanded }}"));
    assert.ok(
      row.includes('accessibilityHint={expanded ? "内容を閉じる" : "内容を開く"}'),
      "screen readers receive the open or close action as a hint",
    );
  });

  it("閉じている間は見出し・時刻・開く案内だけを出し、開いたときだけ全文または要約を出す", () => {
    const row = quietRowSource();
    assert.ok(row.includes("const heading = `${label} · ${formatClock(entry.timestamp)}`;"));
    assert.ok(
      row.includes(
        '{heading} · {expanded ? "内容を表示中 · タップして折り畳む" : "タップして内容を表示"}',
      ),
      "wording follows ExpandableText",
    );
    assert.ok(
      row.includes("loadFullText?: () => Promise<string | null>;"),
      "full text loader is an optional prop",
    );

    const bodyStart = row.indexOf("{expanded ? (");
    assert.notEqual(bodyStart, -1, "body lives in the expanded branch");
    const body = row.slice(bodyStart);
    assert.ok(body.includes("全文を読み込み中…"), "loading state while fetching full text");
    assert.ok(body.includes("{fullText}"), "loaded full text is the expanded body");
    assert.ok(
      body.includes("全文を取得できませんでした。要約を表示します。"),
      "failed loads fall back to the summary with a warning",
    );
    assert.ok(
      body.includes("{entry.summary}"),
      "summary is the body without a loader or when the load fails",
    );
    assert.ok(
      !row.slice(0, bodyStart).includes("{entry.summary}"),
      "summary is not rendered while closed",
    );
  });
});

describe("畳む対象の振り分け", () => {
  it("Main 会話は system・compaction・reset・tool-call・tool-result を畳んだ行にし、他は従来の本文カードで出す", () => {
    const mainView = normalize(
      sliceBetween("function MainConversationView(", "export function ArayaHomeScreen("),
    );
    const quietBranch = mainView.indexOf("quietEntryLabel(entry)");
    const card = mainView.indexOf("<Markdown>{entry.fullText}</Markdown>");

    assert.notEqual(quietBranch, -1, "kind is routed through quietEntryLabel");
    assert.notEqual(card, -1, "regular entries keep the full-text card");
    assert.ok(quietBranch < card, "quiet kinds are handled before the card is built");
    assert.ok(mainView.includes("<QuietEntryRow"));
    assert.ok(
      mainView.includes(
        "const loadFullText = isToolExecutionEntry(entry) ? () => loadEntryText(entry) : undefined;",
      ),
      "tool-call and tool-result fetch full text when expanded",
    );
    assert.ok(!mainView.includes("<ExpandableText"), "main chat text is not collapsed");
  });

  it("セッション詳細も system・compaction・reset・tool-call・tool-result を畳んだ行にする", () => {
    const sessionsView = normalize(
      sliceBetween("function SessionsView({", "export function ArayaHomeScreen("),
    );
    const quietBranch = sessionsView.indexOf("quietEntryLabel(entry)");
    const expandable = sessionsView.indexOf("<ExpandableText");

    assert.notEqual(quietBranch, -1, "kind is routed through quietEntryLabel");
    assert.ok(sessionsView.includes("<QuietEntryRow"));
    assert.ok(
      sessionsView.includes(
        "const loadFullText = isToolExecutionEntry(entry) ? () => loadEntryText(entry) : undefined;",
      ),
      "tool-call and tool-result fetch full text when expanded",
    );
    assert.ok(quietBranch < expandable, "quiet kinds are handled before the summary element");
  });

  it("畳む対象の全文取得 RPC は Main 会話の読み込み時に発行しない", () => {
    const queries = normalize(
      sliceBetween(
        "const mainConversationTextQueries = useQueries({",
        "const mainConversationEntriesWithText",
      ),
    );
    assert.ok(
      queries.includes(
        'enabled: activeView === "main" && mainConversationIdentity !== null && !isQuietEntry(entry),',
      ),
      "quiet entries are skipped while the existing guards stay in place",
    );
  });
});
