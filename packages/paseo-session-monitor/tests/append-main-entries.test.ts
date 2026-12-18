import assert from "node:assert/strict";
import { describe, it } from "vite-plus/test";
import { appendMainConversationEntries } from "../shared/core/append-main-entries.ts";

type Entry = {
  readonly entryId: number;
}

type Page = {
  readonly entries: ReadonlyArray<Entry>;
  readonly hasMore?: boolean;
}

describe("appendMainConversationEntries", () => {
  it("新着 entry を最新ページ末尾に追加し、他フィールドを維持する", () => {
    const pages: Page[] = [
      { entries: [{ entryId: 3 }, { entryId: 4 }], hasMore: true },
      { entries: [{ entryId: 1 }, { entryId: 2 }], hasMore: false },
    ];
    const { pages: next, appended } = appendMainConversationEntries(pages, [
      { entryId: 5 },
      { entryId: 6 },
    ]);
    assert.equal(appended, true);
    assert.deepEqual(
      next[0].entries.map((entry) => {return entry.entryId}),
      [3, 4, 5, 6],
    );
    assert.equal(next[0].hasMore, true);
    assert.deepEqual(
      next[1].entries.map((entry) => {return entry.entryId}),
      [1, 2],
    );
    // 入力の pages は変更しない
    assert.deepEqual(
      pages[0].entries.map((entry) => {return entry.entryId}),
      [3, 4],
    );
  });

  it("既知の entryId は重複として除外する", () => {
    const pages: Page[] = [{ entries: [{ entryId: 2 }, { entryId: 4 }] }];
    const { pages: next, appended } = appendMainConversationEntries(pages, [
      { entryId: 4 },
      { entryId: 5 },
    ]);
    assert.equal(appended, true);
    assert.deepEqual(
      next[0].entries.map((entry) => {return entry.entryId}),
      [2, 4, 5],
    );
  });

  it("すべて重複・incoming 空・pages 空では appended=false で同内容の配列を返す", () => {
    const pages: Page[] = [{ entries: [{ entryId: 1 }] }];
    const allDuplicate = appendMainConversationEntries(pages, [{ entryId: 1 }]);
    assert.equal(allDuplicate.appended, false);
    assert.deepEqual(allDuplicate.pages, pages);

    const emptyIncoming = appendMainConversationEntries<Entry, Page>(pages, []);
    assert.equal(emptyIncoming.appended, false);
    assert.deepEqual(emptyIncoming.pages, pages);

    const emptyPages = appendMainConversationEntries<Entry, Page>([], [{ entryId: 1 }]);
    assert.equal(emptyPages.appended, false);
    assert.deepEqual(emptyPages.pages, []);
  });
});
