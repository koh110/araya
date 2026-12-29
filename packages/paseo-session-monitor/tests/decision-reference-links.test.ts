import { assertTruthy } from './assert-truthy.ts'
import { readFileSync } from 'node:fs'
import { expect, test } from 'vite-plus/test'

const source = readFileSync(new URL('../client/araya-home.tsx', import.meta.url), 'utf8')

// 判断待ちカードのquestion・contextはhostのMarkdown rendererで描画し、
// GitHub参照などのURLをリンクとして開けるようにする。source testは表示配線の確認に限り、実hostでのリンク押下検証とは別。
test('判断待ち一覧のquestionとcontextをMarkdownで描画する', () => {
  const cardsStart = source.indexOf('items.map((item) =>')
  const cardsEnd = source.indexOf('{hasNextPage ? (', cardsStart)
  expect(cardsStart).not.toBe(-1)
  expect(cardsEnd).not.toBe(-1)
  const cards = source.slice(cardsStart, cardsEnd)
  assertTruthy(cards.includes('<Markdown>{item.question}</Markdown>'))
  assertTruthy(cards.includes('<Markdown>{item.context}</Markdown>'))
  assertTruthy(!cards.includes('text={item.context}'))
})

test('アーカイブ一覧のquestionとcontextをMarkdownで描画する', () => {
  const archiveStart = source.indexOf('key={`${entry.archivedAt}-${entry.item.id}`}')
  const archiveEnd = source.indexOf('{archiveQuery.hasNextPage ? (', archiveStart)
  expect(archiveStart).not.toBe(-1)
  expect(archiveEnd).not.toBe(-1)
  const archive = source.slice(archiveStart, archiveEnd)
  assertTruthy(archive.includes('<Markdown>{entry.item.question}</Markdown>'))
  assertTruthy(archive.includes('<Markdown>{entry.item.context}</Markdown>'))
  assertTruthy(!archive.includes('text={entry.item.context}'))
})

test('判断本文のMarkdown描画がhost SDKのMarkdown componentを使う', () => {
  assertTruthy(
    source.includes(
      'import { Icon, Markdown, Modal, TextInput as PaseoTextInput, useToast } from "@getpaseo/plugin/client/ui"',
    ),
  )
})
