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
  // RN 0.89 で blurOnSubmit が削除されたため、onKeyPress で Enter を横取りする。
  // RN Web は onKeyPress を blurOnSubmit チェック前に呼ぶので、preventDefault で
  // 改行も onSubmitEditing も止まる。Shift+Enter と IME 変換の確定
  // （isComposing / keyCode 229）は除外し、改行のまま残す。
  assertTruthy(normalized.includes('const supportsEnterToSubmit = Platform.OS === "web";'))
  assertTruthy(!composer.includes('blurOnSubmit'))
  assertTruthy(!composer.includes('onSubmitEditing'))
  const onKeyPressStart = normalized.indexOf('onKeyPress={')
  const onKeyPressEnd = normalized.indexOf(': undefined', onKeyPressStart)
  const onKeyPress = normalized.slice(onKeyPressStart, onKeyPressEnd)
  assertTruthy(onKeyPressStart >= 0)
  assertTruthy(onKeyPress.includes('supportsEnterToSubmit && !disabled'))
  assertTruthy(onKeyPress.includes('nativeEvent.key !== "Enter"'))
  assertTruthy(onKeyPress.includes('nativeEvent.shiftKey'))
  assertTruthy(onKeyPress.includes('nativeEvent.isComposing'))
  assertTruthy(onKeyPress.includes('nativeEvent.keyCode === 229'))
  assertTruthy(onKeyPress.includes('"preventDefault" in event'))
  assertTruthy(onKeyPress.includes('event.preventDefault();'))
  assertTruthy(onKeyPress.includes('handleSubmit(submitContent)()'))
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
