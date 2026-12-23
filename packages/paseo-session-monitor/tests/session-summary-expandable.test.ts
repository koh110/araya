import { assertTruthy } from './assert-truthy.ts'
import { readFileSync } from 'node:fs'
import { expect, test } from 'vite-plus/test'

const source = readFileSync(new URL('../client/araya-home.tsx', import.meta.url), 'utf8')
const sessionsViewStart = source.indexOf('function SessionsView({')
const homeScreenStart = source.indexOf('export function ArayaHomeScreen(', sessionsViewStart)
const sessionsView = source.slice(sessionsViewStart, homeScreenStart)
const expandableTextStart = source.indexOf('function ExpandableText(')
const metadataRowStart = source.indexOf('function MetadataRow(', expandableTextStart)
const expandableText = source.slice(expandableTextStart, metadataRowStart)
function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').replace(/=>\s*\{\s*return\s+([^{};]+);?\s*\}/g, '=> $1')
}

const normalizedExpandableText = normalize(expandableText)
const summaryElementStart = sessionsView.indexOf('<ExpandableText')
const summaryElementEnd = sessionsView.indexOf('/>', summaryElementStart)
const summaryElement = sessionsView.slice(summaryElementStart, summaryElementEnd + 2)
const normalizedSummaryElement = normalize(summaryElement)

// React Native renderer は未導入のため、既存の展開UIへの接続をsourceで確認する。
test('要約を展開可能なテキストとして表示する', () => {
  expect(sessionsViewStart).not.toBe(-1)
  expect(homeScreenStart).not.toBe(-1)
  expect(expandableTextStart).not.toBe(-1)
  expect(metadataRowStart).not.toBe(-1)
  assertTruthy(normalizedSummaryElement.startsWith('<ExpandableText '))
  assertTruthy(normalizedSummaryElement.includes('text={entry.summary}'))
  assertTruthy(normalizedSummaryElement.includes('lines={3}'))
  expect(normalizedSummaryElement).toMatch(
    /color=\{\s*entry\.isError === true \? theme\.colors\.statusDanger : theme\.colors\.foreground\s*\}/u,
  )
  assertTruthy(expandableText.includes('accessibilityLabel={fullText ?? text}'))
  assertTruthy(
    normalizedExpandableText.includes(
      'accessibilityHint={loadFailed ? "全文の取得を再試行する" : expanded ? "全文を閉じる" : "全文を開く"}',
    ),
  )
})

test('省略表示から開いたとき、全文 RPC の結果を表示する', () => {
  const homeScreen = source.slice(homeScreenStart)
  assertTruthy(normalizedSummaryElement.includes('loadFullText={() => loadEntryText(entry)}'))
  assertTruthy(expandableText.includes('loadFullText'))
  assertTruthy(expandableText.includes('await loadFullText()'))
  assertTruthy(expandableText.includes('全文を読み込み中'))
  assertTruthy(expandableText.includes('全文を表示'))
  assertTruthy(homeScreen.includes('tailEntryTextRpc'))
  assertTruthy(homeScreen.includes('conversationId: entry.conversationId'))
  assertTruthy(homeScreen.includes('entryId: entry.entryId'))
})

test('カード全体がタップ可能で、停止ボタンは内側の Pressable として残る', () => {
  const rowStart = source.indexOf('function SessionRow({')
  const rowEnd = source.indexOf('function ViewTabs({', rowStart)
  const row = source.slice(rowStart, rowEnd)
  assertTruthy(row.includes('style={({ pressed }) => {'))
  assertTruthy(row.includes('return {'))
  assertTruthy(row.includes('opacity: pressed ? 0.85 : 1'))
  assertTruthy(row.includes('if (!confirmingStop)'))
  assertTruthy(row.includes('accessibilityLabel={`セッション ${session.conversationId} を停止`}'))
})

test('各行に状態に応じた停止ボタンと対象を明示した確認を表示する', () => {
  assertTruthy(
    source.includes('accessibilityLabel={`セッション ${session.conversationId} を停止`}'),
  )
  assertTruthy(source.includes('session.state === "running" || session.state === "waiting"'))
  assertTruthy(source.includes('session.parentConversationId === mainConversationId'))
  assertTruthy(
    source.includes('accessibilityLabel={`セッション ${session.conversationId} の停止を確認`}'),
  )
  assertTruthy(
    source.includes('Discordと共有中のAraya Mainで、実行中の処理と実行待ちの依頼を停止します。'),
  )
  assertTruthy(
    source.includes('`${sessionLabel} (#${session.conversationId}) の実行中の処理を停止します。`'),
  )
})

test('Mainはidentityを照合し、childはsession-stop RPCへconversation identityを渡す', () => {
  const screen = source.slice(homeScreenStart)
  assertTruthy(screen.includes('useRpc(sessionStopRpc)'))
  assertTruthy(
    screen.includes('mainConversationIdentity.conversationId !== session.conversationId'),
  )
  assertTruthy(screen.includes('parentConversationId: session.parentConversationId'))
  assertTruthy(screen.includes('listedSessionStopMutation.mutateAsync(session)'))
})

test('会話本文を全文取得してPaseoのMarkdown rendererで表示する', () => {
  const mainViewStart = source.indexOf('function MainConversationView(')
  const mainViewEnd = source.indexOf('export function ArayaHomeScreen(', mainViewStart)
  const mainView = source.slice(mainViewStart, mainViewEnd)
  const screen = source.slice(homeScreenStart)

  assertTruthy(mainView.includes('<Markdown>{entry.fullText}</Markdown>'))
  assertTruthy(mainView.includes('<Markdown>{entry.summary}</Markdown>'))
  assertTruthy(!mainView.includes('<ExpandableText'))
  assertTruthy(mainView.includes('全文を読み込み中…'))
  assertTruthy(screen.includes('useQueries({'))
  assertTruthy(screen.includes('"main-conversation-entry-text"'))
  assertTruthy(screen.includes('staleTime: Infinity'))
})

test('初回表示で履歴を読み終えたら最新発言までスクロールする', () => {
  const mainViewStart = source.indexOf('function MainConversationView(')
  const mainViewEnd = source.indexOf('export function ArayaHomeScreen(', mainViewStart)
  const mainView = source.slice(mainViewStart, mainViewEnd)

  assertTruthy(mainView.includes('onContentSizeChange={scrollToLatest}'))
  assertTruthy(mainView.includes('entries.length === 0 || isFetchingOlder'))
  assertTruthy(mainView.includes('didScrollToLatest.current && !isAtLatest.current'))
  assertTruthy(mainView.includes('scrollView.scrollToEnd({ animated: false })'))
})

test('Araya Main の履歴と送信RPCを plugin page 内から使う', () => {
  const mainViewStart = source.indexOf('function MainConversationView(')
  const screen = source.slice(homeScreenStart)
  expect(mainViewStart).not.toBe(-1)
  assertTruthy(source.includes('id: "main", label: "Main"'))
  assertTruthy(screen.includes('useRpc(mainConversationHistoryRpc)'))
  assertTruthy(screen.includes('useRpc(mainConversationSubmitRpc)'))
  assertTruthy(screen.includes('useRpc(mainConversationStopRpc)'))
  assertTruthy(screen.includes('onSend={sendMainMessage}'))
  assertTruthy(source.includes('accessibilityLabel="進行中のAraya Mainを停止"'))
  assertTruthy(source.includes('実行中の処理と実行待ちの依頼を停止します。'))
  assertTruthy(screen.includes('activeView === "main"'))
  assertTruthy(!screen.includes('navigation?.openAgent'))
  assertTruthy(source.includes('defaultValue={field.value}'))
  assertTruthy(source.includes('pendingRequest.current.requestId'))
})
