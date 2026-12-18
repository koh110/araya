/**
 * watch subscription の新着 entry を、ロード済み履歴ページへのマージに変換する。
 * entry は append-only (entryId が単調増加) なので、最新ページ (pages[0]) の末尾へ
 * 追加し、entryId で重複を除く。ページ構造・hasNextPage などの other fields は維持する。
 * 過去ページは新しい方から読めないためマージ対象外。
 */
export type MainHistoryEntryLike = {
  readonly entryId: number;
}

export function appendMainConversationEntries<
  Entry extends MainHistoryEntryLike,
  Page extends { readonly entries: ReadonlyArray<Entry> },
>(pages: readonly Page[], incoming: readonly Entry[]): { pages: Page[]; appended: boolean } {
  if (pages.length === 0 || incoming.length === 0) {
    return { pages: [...pages], appended: false };
  }
  const knownEntryIds = new Set<number>();
  for (const page of pages) {
    for (const entry of page.entries) {
      knownEntryIds.add(entry.entryId);
    }
  }
  const fresh = incoming.filter((entry) => {return !knownEntryIds.has(entry.entryId)});
  if (fresh.length === 0) {
    return { pages: [...pages], appended: false };
  }
  const nextPages = [...pages];
  const latestPage = nextPages[0];
  nextPages[0] = { ...latestPage, entries: [...latestPage.entries, ...fresh] };
  return { pages: nextPages, appended: true };
}
