import { assertTruthy } from './assert-truthy.ts'
import { readFileSync } from 'node:fs'
import { expect, test } from 'vite-plus/test'

const source = readFileSync(new URL('../client/araya-home.tsx', import.meta.url), 'utf8')

// 判断待ちの自由記述は一覧の ScrollView 内に置くとキーボードに覆われるため、
// モーダル（コンパクト時はシート）で編集する。source testは表示配線の確認に限り、
// 実hostでのキーボード表示検証とは別。
test('判断待ちの自由記述はモーダル編集シートを使う', () => {
  assertTruthy(source.includes('function FreeTextEditorSheet'))
  const decisions = source.slice(source.indexOf('function WorkGroupDecisionCard'))
  expect(decisions.match(/<FreeTextEditorSheet/g)?.length).toBe(2)
  assertTruthy(source.includes('accessibilityLabel={`${question.question} の自由記述`}'))
  assertTruthy(source.includes('accessibilityLabel={`${question.ask} の自由記述`}'))
})

test('自由記述編集シートは非スクロールで入力欄をシート高さに追従させる', () => {
  const start = source.indexOf('function FreeTextEditorSheet')
  const end = source.indexOf('function WorkGroupDecisionCard', start)
  expect(start).not.toBe(-1)
  expect(end).not.toBe(-1)
  const sheet = source.slice(start, end)
  assertTruthy(sheet.includes('<Modal.Content scrollable={false}>'))
  assertTruthy(sheet.includes('flex: 1,\n                  minHeight: 96,'))
  // 確定ボタンは入力欄の直下に置き、スクロールで入力欄から離れないようにする
  const inputIndex = sheet.indexOf('<PaseoTextInput')
  assertTruthy(inputIndex >= 0 && sheet.indexOf('入力を反映', inputIndex) > inputIndex)
})

test('自由記述編集シートはIME変換を途中確定させないuncontrolled入力を使う', () => {
  const start = source.indexOf('function FreeTextEditorSheet')
  const sheet = source.slice(start, source.indexOf('function WorkGroupDecisionCard', start))
  assertTruthy(sheet.includes('defaultValue={value}'))
  assertTruthy(sheet.includes('onChangeText={onChange}'))
  assertTruthy(!sheet.includes('value={value}'))
})
