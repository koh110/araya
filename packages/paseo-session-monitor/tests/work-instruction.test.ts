import { assertTruthy } from './assert-truthy.ts'
import { readFileSync } from 'node:fs'
import { expect, test } from 'vite-plus/test'
import { acceptsWorkInstruction, workInstructionMessage } from '../client/work-instruction.ts'

// React Native renderer は未導入のため、表示と送信の配線を source で確認する。
const source = readFileSync(new URL('../client/araya-home.tsx', import.meta.url), 'utf8')

// 改行位置の違いを無視して比べる。endMarker を省くと末尾まで
function sliceOf(startMarker: string, endMarker?: string) {
  const start = source.indexOf(startMarker)
  const end = endMarker === undefined ? source.length : source.indexOf(endMarker, start)
  expect(start).not.toBe(-1)
  expect(end).not.toBe(-1)
  return source.slice(start, end).replace(/\s+/g, ' ')
}

test('追加の指示は、作業が動いている間だけ送れる', () => {
  expect(
    (['running', 'waiting', 'idle', 'finished'] as const).filter((state) => {
      return acceptsWorkInstruction(state)
    }),
  ).toEqual(['running', 'waiting'])
})

test('追加の指示を受け付けなかったときは、理由を示す', () => {
  expect(workInstructionMessage('accepted')).toMatch(/受け付けました/u)
  expect(workInstructionMessage('duplicate')).toMatch(/同じ内容の指示は受付済み/u)
  expect(workInstructionMessage('finished')).toMatch(/動いていないため/u)
  expect(workInstructionMessage('stopping')).toMatch(/停止を要求済みのため/u)
  expect(workInstructionMessage('not_found')).toMatch(/確認できないため/u)
})

test('入力欄は、依頼 ID のある作業 session の詳細にだけ出す', () => {
  const view = sliceOf('function SessionsView({', 'function DecisionInboxItemDetails({')
  assertTruthy(
    view.includes(
      '{selectedSession === undefined || selectedSession.loopWork === null ? null : ( <WorkInstructionForm',
    ),
  )
  // 別の作業を開いたときに、書きかけの指示を持ち越さない
  assertTruthy(view.includes('key={selectedSession.conversationId}'))
  assertTruthy(view.includes('return onSendInstruction(selectedSession, content);'))
})

test('終わった作業には送れず、理由と書きかけの指示を残す', () => {
  const form = sliceOf('function WorkInstructionForm({', 'function SessionsView({')
  assertTruthy(form.includes('const accepting = acceptsWorkInstruction(session.state);'))
  assertTruthy(form.includes('{accepting ? null : ('))
  assertTruthy(form.includes('{workInstructionMessage("finished")}'))
  assertTruthy(
    form.includes('<Activity mode={accepting || field.value !== "" ? "visible" : "hidden"}>'),
  )
  assertTruthy(
    form.includes('const disabled = !accepting || isSubmitting || field.value.trim() === "";'),
  )
})

test('受け付けられたときだけ入力を消し、送れなかったときは同じ内容で送り直せる', () => {
  const form = sliceOf('function WorkInstructionForm({', 'function SessionsView({')
  const accepted = form.indexOf('if (status === "accepted") { reset({ content: "" }); }')
  assertTruthy(accepted > form.indexOf('const status = await onSend(content);'))
  assertTruthy(form.includes('もう一度送っても、同じ指示は重複しません。'))
})

test('追加の指示は、開いている作業 session を指定して送る', () => {
  const screen = sliceOf('export function ArayaHomeScreen(')
  assertTruthy(screen.includes('const steerSession = useRpc(sessionSteerRpc);'))
  assertTruthy(
    screen.includes(
      'conversationId: session.conversationId, parentConversationId: session.parentConversationId, content,',
    ),
  )
})
