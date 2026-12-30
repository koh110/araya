import { assertTruthy } from './assert-truthy.ts'
import { readFileSync } from 'node:fs'
import { expect, test } from 'vite-plus/test'

// React Native renderer は未導入のため、表示と画面の切替への配線を source で確認する。
const source = readFileSync(new URL('../client/araya-home.tsx', import.meta.url), 'utf8')

// 改行位置と、整形で入る {" "} の違いを無視して比べる。endMarker を省くと末尾まで
function sliceOf(startMarker: string, endMarker?: string) {
  const start = source.indexOf(startMarker)
  const end = endMarker === undefined ? source.length : source.indexOf(endMarker, start)
  expect(start).not.toBe(-1)
  expect(end).not.toBe(-1)
  return source.slice(start, end).replaceAll('{" "}', ' ').replace(/\s+/g, ' ')
}

test('セッションの行は、見出し・番号・読み上げで何の作業かを示す', () => {
  const row = sliceOf('function SessionRow({', 'function ViewTabs({')
  assertTruthy(row.includes('const sessionLabel = sessionTitle(session);'))
  assertTruthy(
    row.includes(
      'accessibilityLabel={`セッション ${session.conversationId} ${sessionLabel} ${STATE_LABEL[session.state]}`}',
    ),
  )
  // 同じ goal の巡査は見出しが同じになるので、番号で見分けられるようにする
  assertTruthy(row.includes('#{session.conversationId} · 最終活動'))
})

test('セッション詳細の見出しは、開いた作業を番号と名前で示す', () => {
  const view = sliceOf('function SessionsView({', 'function DecisionInboxItemDetails({')
  assertTruthy(view.includes('const selectedSession = sessions.find((session) => {'))
  assertTruthy(
    view.includes(
      '#{selectedConversationId} {selectedSession === undefined ? "直近アクション" : sessionTitle(selectedSession)}',
    ),
  )
})

test('停止の完了通知も、一覧と同じ名前で示す', () => {
  assertTruthy(
    sliceOf('export function ArayaHomeScreen(').includes(
      '`${session.role === "main" ? "Araya Main" : sessionTitle(session)} の停止を要求しました。`',
    ),
  )
})

test('Loop の依頼と終了した作業から、対応する作業 session だけを開ける', () => {
  const view = sliceOf('function LoopView({', 'function SessionsView({')
  assertTruthy(view.includes('conversationId={workConversations.get(request.requestId ?? "")}'))
  assertTruthy(view.includes('conversationId={workConversations.get(session.requestId ?? "")}'))
  expect(view.split('<OpenWorkSessionButton').length - 1).toBe(2)

  // 対応する作業 session が見つからない依頼には、開く操作を出さない
  const button = sliceOf('function OpenWorkSessionButton({', 'function LoopView({')
  assertTruthy(button.includes('if (conversationId === undefined) { return null; }'))
  assertTruthy(button.includes('accessibilityLabel={`${title} の作業 session を開く`}'))
  assertTruthy(button.includes('onOpen(conversationId)'))
})

test('Loop から開くと、その作業 session を選んでセッション画面へ移る', () => {
  const screen = sliceOf('export function ArayaHomeScreen(')
  assertTruthy(
    screen.includes('workConversations={workConversationsByRequest(sessionsQuery.data?.sessions'),
  )
  assertTruthy(
    screen.includes(
      'onOpenSession={(conversationId) => { setSelectedConversationId(conversationId); setActiveView("sessions"); }}',
    ),
  )
})
