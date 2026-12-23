import { assertTruthy } from './assert-truthy.ts'
import { readFileSync } from 'node:fs'
import { expect, test } from 'vite-plus/test'

const source = readFileSync(new URL('../client/araya-home.tsx', import.meta.url), 'utf8')
const viewStart = source.indexOf('function MainConversationView({')
const viewEnd = source.indexOf('export function ArayaHomeScreen', viewStart)
const view = source.slice(viewStart, viewEnd)
const normalized = view.replace(/\s+/g, ' ')

// React Native renderer は未導入のため、キーボード追従の配線を source で確認する。
test('iOS のキーボード高力で入力欄を画面下端に持ち上げる', () => {
  expect(viewStart).not.toBe(-1)
  assertTruthy(viewEnd > viewStart)
  // iOS ではキーボードがウィンドウをリサイズしないため、高さイベントで持ち上げる。
  assertTruthy(normalized.includes('Platform.OS !== "ios"'))
  assertTruthy(normalized.includes('Keyboard.addListener("keyboardWillShow"'))
  assertTruthy(normalized.includes('Keyboard.addListener("keyboardWillHide"'))
  assertTruthy(normalized.includes('setKeyboardInset(event.endCoordinates.height)'))
  assertTruthy(normalized.includes('setKeyboardInset(0)'))
})

test('会話コンテナへキーボード高さの padding を当て、履歴は縮む', () => {
  // 入力欄を載せるコンテナへ keyboardInset を下 padding として適用する。
  assertTruthy(normalized.includes('flex: 1, minHeight: 0, gap: 10, paddingBottom: keyboardInset'))
  // 履歴 ScrollView は固定 minHeight を持たせず、キーボード出現時に縮んで入力欄を隠さない。
  assertTruthy(normalized.includes('<ScrollView ref={scrollViewRef} style={{ flex: 1 }}'))
  assertTruthy(!normalized.includes('minHeight: 120'))
})

test('キーボードアニメーションに同期させて滑らかに追従する', () => {
  assertTruthy(normalized.includes('LayoutAnimation.configureNext'))
  assertTruthy(normalized.includes('LayoutAnimation.Types[event.easing]'))
})
