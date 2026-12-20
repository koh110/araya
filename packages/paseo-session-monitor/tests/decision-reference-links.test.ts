import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "vite-plus/test";

const source = readFileSync(new URL("../client/araya-home.tsx", import.meta.url), "utf8");

// 判断待ちカードのquestion・contextはhostのMarkdown rendererで描画し、
// GitHub参照などのURLをリンクとして開けるようにする。source testは表示配線の確認に限り、実hostでのリンク押下検証とは別。
describe("判断カードのGitHub参照リンク", () => {
  it("共通参照を集約した後も判断待ちのquestionとcontextをMarkdownで描画する", () => {
    const cardsStart = source.indexOf("items.map((item) =>");
    const cardsEnd = source.indexOf("{hasNextPage ? (", cardsStart);
    assert.notEqual(cardsStart, -1, "decision cards exist");
    assert.notEqual(cardsEnd, -1, "decision cards end before pagination");
    const cards = source.slice(cardsStart, cardsEnd);
    assert.ok(cards.includes("<Markdown>{displayQuestion}</Markdown>"), "question is rendered with Markdown");
    assert.ok(cards.includes("<Markdown>{displayContext}</Markdown>"), "context is rendered with Markdown");
    assert.ok(cards.includes("replaceSharedGitHubReferences(item.context, group.references)"), "shared GitHub references are shown once at group level");
    assert.ok(!cards.includes("text={displayContext}"), "context is not collapsed into plain text");
  });

  it("同じGitHub参照の確認をまとめても各判断と回答先を残す", () => {
    assert.ok(source.includes("groupDecisionInboxItemsByReference(items)"), "visible items are grouped by shared GitHub reference");
    assert.ok(source.includes("group.items.map((item) => {"), "each decision remains independently rendered");
    assert.ok(source.includes("setItemToArchive(item)"), "each original item remains the archive target");
    assert.ok(source.includes("<Markdown key={reference.key}>{reference.url}</Markdown>"), "shared reference remains navigable");
  });

  it("アーカイブ一覧のquestionとcontextをMarkdownで描画する", () => {
    const archiveStart = source.indexOf("archivedItems.map((entry) =>");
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
