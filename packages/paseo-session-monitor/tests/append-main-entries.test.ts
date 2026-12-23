import { expect, test } from 'vite-plus/test'
import { appendMainConversationEntries } from '../shared/core/append-main-entries.ts'

type Entry = {
  readonly entryId: number
}

type Page = {
  readonly entries: ReadonlyArray<Entry>
  readonly hasMore?: boolean
}

test('新着 entry を最新ページ末尾に追加し、他フィールドを維持する', () => {
  const pages: Page[] = [
    { entries: [{ entryId: 3 }, { entryId: 4 }], hasMore: true },
    { entries: [{ entryId: 1 }, { entryId: 2 }], hasMore: false },
  ]
  const { pages: next, appended } = appendMainConversationEntries(pages, [
    { entryId: 5 },
    { entryId: 6 },
  ])
  expect(appended).toBe(true)
  expect(
    next[0].entries.map((entry) => {
      return entry.entryId
    }),
  ).toEqual([3, 4, 5, 6])
  expect(next[0].hasMore).toBe(true)
  expect(
    next[1].entries.map((entry) => {
      return entry.entryId
    }),
  ).toEqual([1, 2])
  // 入力の pages は変更しない
  expect(
    pages[0].entries.map((entry) => {
      return entry.entryId
    }),
  ).toEqual([3, 4])
})

test('既知の entryId は重複として除外する', () => {
  const pages: Page[] = [{ entries: [{ entryId: 2 }, { entryId: 4 }] }]
  const { pages: next, appended } = appendMainConversationEntries(pages, [
    { entryId: 4 },
    { entryId: 5 },
  ])
  expect(appended).toBe(true)
  expect(
    next[0].entries.map((entry) => {
      return entry.entryId
    }),
  ).toEqual([2, 4, 5])
})

test('すべて重複・incoming 空・pages 空では appended=false で同内容の配列を返す', () => {
  const pages: Page[] = [{ entries: [{ entryId: 1 }] }]
  const allDuplicate = appendMainConversationEntries(pages, [{ entryId: 1 }])
  expect(allDuplicate.appended).toBe(false)
  expect(allDuplicate.pages).toEqual(pages)

  const emptyIncoming = appendMainConversationEntries<Entry, Page>(pages, [])
  expect(emptyIncoming.appended).toBe(false)
  expect(emptyIncoming.pages).toEqual(pages)

  const emptyPages = appendMainConversationEntries<Entry, Page>([], [{ entryId: 1 }])
  expect(emptyPages.appended).toBe(false)
  expect(emptyPages.pages).toEqual([])
})
