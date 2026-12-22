import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "vite-plus/test";

const source = readFileSync(new URL("../client/araya-home.tsx", import.meta.url), "utf8");
const sessionsViewStart = source.indexOf("function SessionsView({");
const homeScreenStart = source.indexOf("export function ArayaHomeScreen(", sessionsViewStart);
const sessionsView = source.slice(sessionsViewStart, homeScreenStart);
const expandableTextStart = source.indexOf("function ExpandableText(");
const metadataRowStart = source.indexOf("function MetadataRow(", expandableTextStart);
const expandableText = source.slice(expandableTextStart, metadataRowStart);
function normalize(text: string): string {
  return text.replace(/\s+/g, " ").replace(/=>\s*\{\s*return\s+([^{};]+);?\s*\}/g, "=> $1");
}

const normalizedExpandableText = normalize(expandableText);
const summaryElementStart = sessionsView.indexOf("<ExpandableText");
const summaryElementEnd = sessionsView.indexOf("/>", summaryElementStart);
const summaryElement = sessionsView.slice(summaryElementStart, summaryElementEnd + 2);
const normalizedSummaryElement = normalize(summaryElement);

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
    assert.match(
      normalizedSummaryElement,
      /color=\{\s*entry\.isError === true \? theme\.colors\.statusDanger : theme\.colors\.foreground\s*\}/u,
      "error summaries retain their danger color",
    );
    assert.ok(
      expandableText.includes("accessibilityLabel={fullText ?? text}"),
      "screen readers receive the full summary as the button label",
    );
    assert.ok(
      normalizedExpandableText.includes(
        'accessibilityHint={loadFailed ? "全文の取得を再試行する" : expanded ? "全文を閉じる" : "全文を開く"}',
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

describe("セッション一覧の停止操作", () => {
  it("カード全体がタップ可能で、停止ボタンは内側の Pressable として残る", () => {
    const rowStart = source.indexOf("function SessionRow({");
    const rowEnd = source.indexOf("function ViewTabs({", rowStart);
    const row = source.slice(rowStart, rowEnd);
    assert.ok(row.includes("style={({ pressed }) => {"));
    assert.ok(row.includes("return {"));
    assert.ok(row.includes("opacity: pressed ? 0.85 : 1"));
    assert.ok(row.includes("if (!confirmingStop)"));
    assert.ok(row.includes("accessibilityLabel={`セッション ${session.conversationId} を停止`}"));
  });

  it("各行に状態に応じた停止ボタンと対象を明示した確認を表示する", () => {
    assert.ok(source.includes("accessibilityLabel={`セッション ${session.conversationId} を停止`}"));
    assert.ok(source.includes('session.state === "running" || session.state === "waiting"'));
    assert.ok(source.includes("session.parentConversationId === mainConversationId"));
    assert.ok(source.includes("accessibilityLabel={`セッション ${session.conversationId} の停止を確認`}"));
    assert.ok(source.includes("Discordと共有中のAraya Mainで、実行中の処理と実行待ちの依頼を停止します。"));
    assert.ok(source.includes("`${sessionLabel} (#${session.conversationId}) の実行中の処理を停止します。`"));
  });

  it("Mainはidentityを照合し、childはsession-stop RPCへconversation identityを渡す", () => {
    const screen = source.slice(homeScreenStart);
    assert.ok(screen.includes("useRpc(sessionStopRpc)"));
    assert.ok(screen.includes("mainConversationIdentity.conversationId !== session.conversationId"));
    assert.ok(screen.includes("parentConversationId: session.parentConversationId"));
    assert.ok(screen.includes("listedSessionStopMutation.mutateAsync(session)"));
  });
});

describe("Main conversation view", () => {
  it("会話本文を全文取得してPaseoのMarkdown rendererで表示する", () => {
    const mainViewStart = source.indexOf("function MainConversationView(");
    const mainViewEnd = source.indexOf("export function ArayaHomeScreen(", mainViewStart);
    const mainView = source.slice(mainViewStart, mainViewEnd);
    const screen = source.slice(homeScreenStart);

    assert.ok(mainView.includes("<Markdown>{entry.fullText}</Markdown>"));
    assert.ok(mainView.includes("<Markdown>{entry.summary}</Markdown>"));
    assert.ok(!mainView.includes("<ExpandableText"), "main chat text is not collapsed");
    assert.ok(mainView.includes("全文を読み込み中…"));
    assert.ok(screen.includes("useQueries({"));
    assert.ok(screen.includes('"main-conversation-entry-text"'));
    assert.ok(screen.includes("staleTime: Infinity"));
  });

  it("初回表示で履歴を読み終えたら最新発言までスクロールする", () => {
    const mainViewStart = source.indexOf("function MainConversationView(");
    const mainViewEnd = source.indexOf("export function ArayaHomeScreen(", mainViewStart);
    const mainView = source.slice(mainViewStart, mainViewEnd);

    assert.ok(mainView.includes("onContentSizeChange={scrollToLatest}"));
    assert.ok(mainView.includes("entries.length === 0 || isFetchingOlder"));
    assert.ok(mainView.includes("didScrollToLatest.current && !isAtLatest.current"));
    assert.ok(mainView.includes("scrollView.scrollToEnd({ animated: false })"));
  });

  it("Araya Main の履歴と送信RPCを plugin page 内から使う", () => {
    const mainViewStart = source.indexOf("function MainConversationView(");
    const screen = source.slice(homeScreenStart);
    assert.notEqual(mainViewStart, -1, "main conversation view exists");
    assert.ok(source.includes('id: "main", label: "Main"'));
    assert.ok(screen.includes("useRpc(mainConversationHistoryRpc)"));
    assert.ok(screen.includes("useRpc(mainConversationSubmitRpc)"));
    assert.ok(screen.includes("useRpc(mainConversationStopRpc)"));
    assert.ok(screen.includes("onSend={sendMainMessage}"));
    assert.ok(source.includes('accessibilityLabel="進行中のAraya Mainを停止"'));
    assert.ok(source.includes("実行中の処理と実行待ちの依頼を停止します。"));
    assert.ok(screen.includes('activeView === "main"'));
    assert.ok(!screen.includes("navigation?.openAgent"), "no separate Paseo agent is opened");
    assert.ok(source.includes("defaultValue={field.value}"), "composer does not control the web input value");
    assert.ok(source.includes("pendingRequest.current.requestId"), "retries reuse the same request ID");
  });
});
