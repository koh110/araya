import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "vite-plus/test";

const source = readFileSync(new URL("../client/araya-home.tsx", import.meta.url), "utf8");

// 判断待ちカードのquestion・contextはhostのMarkdown rendererで描画し、
// GitHub参照などのURLをリンクとして開けるようにする。source testは表示配線の確認に限り、実hostでのリンク押下検証とは別。
describe("判断カードのGitHub参照リンク", () => {
  it("判断待ち一覧のquestionとcontextをMarkdownで描画する", () => {
    const cardsStart = source.indexOf("{items.map((item) => (");
    const cardsEnd = source.indexOf("{hasNextPage ? (", cardsStart);
    assert.notEqual(cardsStart, -1, "decision cards exist");
    assert.notEqual(cardsEnd, -1, "decision cards end before pagination");
    const cards = source.slice(cardsStart, cardsEnd);
    assert.ok(cards.includes("<Markdown>{item.question}</Markdown>"), "question is rendered with Markdown");
    assert.ok(cards.includes("<Markdown>{item.context}</Markdown>"), "context is rendered with Markdown");
    assert.ok(!cards.includes("text={item.context}"), "context is not collapsed into plain text");
  });

  it("アーカイブ一覧のquestionとcontextをMarkdownで描画する", () => {
    const archiveStart = source.indexOf("{archivedItems.map((entry) => {");
    const archiveEnd = source.indexOf("{archiveQuery.hasNextPage ? (", archiveStart);
    assert.notEqual(archiveStart, -1, "archived decision cards exist");
    assert.notEqual(archiveEnd, -1, "archived cards end before pagination");
    const archive = source.slice(archiveStart, archiveEnd);
    assert.ok(
      archive.includes("<Markdown>{entry.item.question}</Markdown>"),
      "archived question is rendered with Markdown",
    );
    assert.ok(
      archive.includes("<Markdown>{entry.item.context}</Markdown>"),
      "archived context is rendered with Markdown",
    );
    assert.ok(
      !archive.includes("text={entry.item.context}"),
      "archived context is not collapsed into plain text",
    );
  });

  it("判断本文のMarkdown描画がhost SDKのMarkdown componentを使う", () => {
    assert.ok(
      source.includes('import { Icon, Markdown, Modal, TextInput as PaseoTextInput, useToast } from "@getpaseo/plugin/client/ui"'),
      "Markdown comes from the host-provided plugin UI module",
    );
  });
});
