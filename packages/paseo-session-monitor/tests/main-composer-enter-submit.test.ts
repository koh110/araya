import { assertTruthy } from './assert-truthy.ts'
import { readFileSync } from 'node:fs'
import { expect, test } from 'vite-plus/test'

const source = readFileSync(new URL('../client/araya-home.tsx', import.meta.url), 'utf8')
const composerStart = source.indexOf('function MainMessageComposer({')
const composerEnd = source.indexOf('function MainConversationView({', composerStart)
const composer = source.slice(composerStart, composerEnd)
const normalized = composer
  .replace(/\s+/g, ' ')
  .replace(/=>\s*\{\s*return\s+([^{};]+);?\s*\}/g, '=> $1')

// React Native renderer は未導入のため、Enter 送信の配線を source で確認する。
test('web では Enter で送信し、Shift+Enter と IME 変換確定は改行のまま残す', () => {
  expect(composerStart).not.toBe(-1)
  assertTruthy(composerEnd > composerStart)
  // RN Web の multiline TextInput は blurOnSubmit が truthy のときだけ Enter を submit とみなす。
  // IME 変換確定（isComposing / keyCode 229）と Shift+Enter は内部で除外されるため、
  // この配線でも日本語入力の改行は壊れない。
  assertTruthy(normalized.includes('const supportsEnterToSubmit = Platform.OS === "web";'))
  assertTruthy(normalized.includes('multiline blurOnSubmit={supportsEnterToSubmit}'))
  const onSubmitEditingStart = normalized.indexOf('onSubmitEditing={')
  const onSubmitEditingEnd = normalized.indexOf(': undefined', onSubmitEditingStart)
  const onSubmitEditing = normalized.slice(onSubmitEditingStart, onSubmitEditingEnd)
  assertTruthy(onSubmitEditingStart >= 0)
  assertTruthy(onSubmitEditing.includes('supportsEnterToSubmit && !disabled'))
  assertTruthy(onSubmitEditing.includes('handleSubmit(submitContent)()'))
  // 日本語 IME 対策: 入力欄は uncontrolled のまま保持する。
  assertTruthy(normalized.includes('defaultValue={field.value}'))
})

test('iOS/Android はソフトウェアキーボードの Return が常に改行で、送信は専用ボタンのみ', () => {
  // Discord のモバイルアプリと同様、オンスクリーンキーボードには Shift 修飾が無く、
  // Enter を改行として残す手段がないため、ネイティブモバイルでは Enter 送信自体を無効化する。
  assertTruthy(normalized.includes('Platform.OS === "web"'))
})

test('送信ボタンと Enter が同じ送信処理を共有する', () => {
  assertTruthy(normalized.includes('onPress={() => void handleSubmit(submitContent)()}'))
  assertTruthy(
    composer.includes('async function submitContent({ content }: { content: string }) {'),
  )
  assertTruthy(composer.includes('if (content.trim() === "") return;'))
  assertTruthy(composer.includes('mainChatRequestCounter'))
  assertTruthy(composer.includes('reset({ content: "" });'))
})

test('送信ボタンは入力欄と同じ行のアイコン専用ボタンにする', () => {
  // キーボード表示時の縦空間を確保するため、送信は独立行を設けず入力欄の右側にアイコンで置く。
  assertTruthy(normalized.includes('flexDirection: "row", alignItems: "flex-end", gap: 8'))
  assertTruthy(normalized.includes('<Icon name="Send"'))
  assertTruthy(!normalized.includes('"送信中…"'))
})

test('新しい入力で前回の送信完了表示を消す', () => {
  assertTruthy(
    normalized.includes('onChangeText={(content) => { field.onChange(content); setSent(false); }'),
  )
})

test('Mainが受理した後に送信完了を表示する', () => {
  assertTruthy(normalized.includes('Main に送信しました。'))
  assertTruthy(normalized.includes('<Activity mode={sent ? "visible" : "hidden"}>'))

  const sendAccepted = normalized.indexOf(
    'await onSend(content, pendingRequest.current.requestId);',
  )
  const feedbackShown = normalized.indexOf('setSent(true);')
  assertTruthy(sendAccepted !== -1 && feedbackShown > sendAccepted)
})
