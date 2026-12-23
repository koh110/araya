import { assertTruthy } from './assert-truthy.ts'
import { readFileSync } from 'node:fs'
import { expect, test } from 'vite-plus/test'
import {
  SESSION_SHEET_PEEK_HEIGHT,
  clampSessionSheetHeight,
  nearestSessionSheetSnap,
  nextSessionSheetSnap,
  sessionSheetHeight,
} from '../client/session-sheet.ts'

const source = readFileSync(new URL('../client/araya-home.tsx', import.meta.url), 'utf8')
const sessionsViewStart = source.indexOf('function SessionsView({')
const homeScreenStart = source.indexOf('export function ArayaHomeScreen(', sessionsViewStart)
const sessionsView = source.slice(sessionsViewStart, homeScreenStart)

test('peek はヘッダー高さ、half は半分、full はコンテナ全体になる', () => {
  expect(sessionSheetHeight('peek', 800)).toBe(SESSION_SHEET_PEEK_HEIGHT)
  expect(sessionSheetHeight('half', 800)).toBe(400)
  expect(sessionSheetHeight('full', 800)).toBe(800)
  expect(sessionSheetHeight('peek', 40)).toBe(40)
  expect(sessionSheetHeight('full', 0)).toBe(0)
  expect(sessionSheetHeight('half', Number.NaN)).toBe(0)
})

test('ドラッグ終了の高さから最も近いスナップを選ぶ', () => {
  expect(nearestSessionSheetSnap(10, 800)).toBe('peek')
  expect(nearestSessionSheetSnap(300, 800)).toBe('half')
  expect(nearestSessionSheetSnap(700, 800)).toBe('full')
})

test('ドラッグ中の高さは 0〜コンテナ全体に収める', () => {
  expect(clampSessionSheetHeight(400, 800)).toBe(400)
  expect(clampSessionSheetHeight(-10, 800)).toBe(0)
  expect(clampSessionSheetHeight(900, 800)).toBe(800)
  expect(clampSessionSheetHeight(400, 0)).toBe(0)
  expect(clampSessionSheetHeight(400, Number.NaN)).toBe(0)
})

test('ハンドルタップは peek → half → full → half と遷移する', () => {
  expect(nextSessionSheetSnap('peek')).toBe('half')
  expect(nextSessionSheetSnap('half')).toBe('full')
  expect(nextSessionSheetSnap('full')).toBe('half')
})

test('画面下から引き上げるシートとして描画する', () => {
  assertTruthy(sessionsView.includes('<Animated.View'))
  assertTruthy(sessionsView.includes('position: "absolute"'))
  assertTruthy(sessionsView.includes('bottom: 0'))
  assertTruthy(sessionsView.includes('height: sheetHeight'))
  assertTruthy(sessionsView.includes('Animated.timing(sheetHeight'))
  assertTruthy(sessionsView.includes('PanResponder.create'))
  assertTruthy(sessionsView.includes('onPanResponderRelease'))
  assertTruthy(sessionsView.includes('nearestSessionSheetSnap'))
  assertTruthy(sessionsView.includes('nextSessionSheetSnap'))
  assertTruthy(sessionsView.includes('sessionSheetHeight'))
  assertTruthy(sessionsView.includes('clampSessionSheetHeight'))
})

test('ドラッグはヘッダー全体で受け、計測値は ref で追跡する', () => {
  assertTruthy(sessionsView.includes('containerHeightRef'))
  assertTruthy(!sessionsView.includes('setContainerHeight'))
  assertTruthy(sessionsView.includes('onStartShouldSetPanResponder: () => {'))
  assertTruthy(sessionsView.includes('return false;'))
  assertTruthy(sessionsView.includes('Math.abs(gestureState.dy) > 8'))
  assertTruthy(sessionsView.includes('{...panResponder.panHandlers}'))
  assertTruthy(sessionsView.includes('height: 64, paddingTop: 4'))
})

test('一覧をシートで潰さず、背景タップで peek に戻す', () => {
  assertTruthy(
    !sessionsView.includes(
      '<View style={{ flex: 1, gap: 8 }}>\n          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>\n            <Text style={{ color: theme.colors.foreground, fontWeight: "700", flex: 1 }}>\n              直近アクション',
    ),
  )
  assertTruthy(sessionsView.includes('snap !== "peek"'))
  assertTruthy(sessionsView.includes('animateToSnap("peek")'))
  assertTruthy(sessionsView.includes('セッション詳細を全画面に広げる'))
  assertTruthy(sessionsView.includes('セッション詳細を半分に縮める'))
})
