import { assertTruthy } from './assert-truthy.ts'
import { readFileSync } from 'node:fs'
import { expect, test } from 'vite-plus/test'

const source = readFileSync(new URL('../client/araya-home.tsx', import.meta.url), 'utf8')

function sliceBetween(startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker)
  expect(start).not.toBe(-1)
  const end = source.indexOf(endMarker, start)
  expect(end).not.toBe(-1)
  return source.slice(start, end)
}

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').replace(/=>\s*\{\s*return\s+([^{};]+);?\s*\}/g, '=> $1')
}

// React Native renderer は未導入のため、既存 UI への配線を source で確認する。
// 実 host 上の表示・タップ操作はこの test の対象外。
function quietRowSource(): string {
  return normalize(sliceBetween('function QuietEntryRow(', 'function ExpandableText('))
}

test('既定では閉じ、タップで開閉できる', () => {
  const row = quietRowSource()
  assertTruthy(row.includes('const [expanded, setExpanded] = useState(false);'))
  assertTruthy(row.includes('onPress={() => void toggleExpanded()}'))
  assertTruthy(row.includes('accessibilityRole="button"'))
  assertTruthy(row.includes('accessibilityState={{ expanded }}'))
  assertTruthy(row.includes('accessibilityHint={expanded ? "内容を閉じる" : "内容を開く"}'))
})

test('閉じている間は見出し・時刻・開く案内だけを出し、開いたときだけ全文または要約を出す', () => {
  const row = quietRowSource()
  assertTruthy(row.includes('const heading = `${label} · ${formatClock(entry.timestamp)}`;'))
  assertTruthy(
    row.includes(
      '{heading} · {expanded ? "内容を表示中 · タップして折り畳む" : "タップして内容を表示"}',
    ),
  )
  assertTruthy(row.includes('loadFullText?: () => Promise<string | null>;'))

  const bodyStart = row.indexOf('{expanded ? (')
  expect(bodyStart).not.toBe(-1)
  const body = row.slice(bodyStart)
  assertTruthy(body.includes('全文を読み込み中…'))
  assertTruthy(body.includes('{fullText}'))
  assertTruthy(body.includes('全文を取得できませんでした。要約を表示します。'))
  assertTruthy(body.includes('{entry.summary}'))
  assertTruthy(!row.slice(0, bodyStart).includes('{entry.summary}'))
})

test('Main 会話は system・compaction・reset・tool-call・tool-result を畳んだ行にし、他は従来の本文カードで出す', () => {
  const mainView = normalize(
    sliceBetween('function MainConversationView(', 'export function ArayaHomeScreen('),
  )
  const quietBranch = mainView.indexOf('quietEntryLabel(entry)')
  const card = mainView.indexOf('<Markdown>{entry.fullText}</Markdown>')

  expect(quietBranch).not.toBe(-1)
  expect(card).not.toBe(-1)
  assertTruthy(quietBranch < card)
  assertTruthy(mainView.includes('<QuietEntryRow'))
  assertTruthy(
    mainView.includes(
      'const loadFullText = isToolExecutionEntry(entry) ? () => loadEntryText(entry) : undefined;',
    ),
  )
  assertTruthy(!mainView.includes('<ExpandableText'))
})

test('セッション詳細も system・compaction・reset・tool-call・tool-result を畳んだ行にする', () => {
  const sessionsView = normalize(
    sliceBetween('function SessionsView({', 'export function ArayaHomeScreen('),
  )
  const quietBranch = sessionsView.indexOf('quietEntryLabel(entry)')
  const expandable = sessionsView.indexOf('<ExpandableText')

  expect(quietBranch).not.toBe(-1)
  assertTruthy(sessionsView.includes('<QuietEntryRow'))
  assertTruthy(
    sessionsView.includes(
      'const loadFullText = isToolExecutionEntry(entry) ? () => loadEntryText(entry) : undefined;',
    ),
  )
  assertTruthy(quietBranch < expandable)
})

test('畳む対象の全文取得 RPC は Main 会話の読み込み時に発行しない', () => {
  const queries = normalize(
    sliceBetween(
      'const mainConversationTextQueries = useQueries({',
      'const mainConversationEntriesWithText',
    ),
  )
  assertTruthy(
    queries.includes(
      'enabled: activeView === "main" && mainConversationIdentity !== null && !isQuietEntry(entry),',
    ),
  )
})
