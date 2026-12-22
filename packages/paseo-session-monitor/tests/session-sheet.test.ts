import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "vite-plus/test";
import {
  SESSION_SHEET_PEEK_HEIGHT,
  clampSessionSheetHeight,
  nearestSessionSheetSnap,
  nextSessionSheetSnap,
  sessionSheetHeight,
} from "../client/session-sheet.ts";

const source = readFileSync(new URL("../client/araya-home.tsx", import.meta.url), "utf8");
const sessionsViewStart = source.indexOf("function SessionsView({");
const homeScreenStart = source.indexOf("export function ArayaHomeScreen(", sessionsViewStart);
const sessionsView = source.slice(sessionsViewStart, homeScreenStart);

describe("セッション詳細シートのスナップ位置", () => {
  it("peek はヘッダー高さ、half は半分、full はコンテナ全体になる", () => {
    assert.equal(sessionSheetHeight("peek", 800), SESSION_SHEET_PEEK_HEIGHT);
    assert.equal(sessionSheetHeight("half", 800), 400);
    assert.equal(sessionSheetHeight("full", 800), 800);
    assert.equal(sessionSheetHeight("peek", 40), 40);
    assert.equal(sessionSheetHeight("full", 0), 0);
    assert.equal(sessionSheetHeight("half", Number.NaN), 0);
  });

  it("ドラッグ終了の高さから最も近いスナップを選ぶ", () => {
    assert.equal(nearestSessionSheetSnap(10, 800), "peek");
    assert.equal(nearestSessionSheetSnap(300, 800), "half");
    assert.equal(nearestSessionSheetSnap(700, 800), "full");
  });

  it("ドラッグ中の高さは 0〜コンテナ全体に収める", () => {
    assert.equal(clampSessionSheetHeight(400, 800), 400);
    assert.equal(clampSessionSheetHeight(-10, 800), 0);
    assert.equal(clampSessionSheetHeight(900, 800), 800);
    assert.equal(clampSessionSheetHeight(400, 0), 0);
    assert.equal(clampSessionSheetHeight(400, Number.NaN), 0);
  });

  it("ハンドルタップは peek → half → full → half と遷移する", () => {
    assert.equal(nextSessionSheetSnap("peek"), "half");
    assert.equal(nextSessionSheetSnap("half"), "full");
    assert.equal(nextSessionSheetSnap("full"), "half");
  });
});

describe("セッション詳細シートの配線", () => {
  it("画面下から引き上げるシートとして描画する", () => {
    assert.ok(sessionsView.includes("<Animated.View"));
    assert.ok(sessionsView.includes('position: "absolute"'));
    assert.ok(sessionsView.includes("bottom: 0"));
    assert.ok(sessionsView.includes("height: sheetHeight"));
    assert.ok(sessionsView.includes("Animated.timing(sheetHeight"));
    assert.ok(sessionsView.includes("PanResponder.create"));
    assert.ok(sessionsView.includes("onPanResponderRelease"));
    assert.ok(sessionsView.includes("nearestSessionSheetSnap"));
    assert.ok(sessionsView.includes("nextSessionSheetSnap"));
    assert.ok(sessionsView.includes("sessionSheetHeight"));
    assert.ok(sessionsView.includes("clampSessionSheetHeight"));
  });

  it("ドラッグはヘッダー全体で受け、計測値は ref で追跡する", () => {
    assert.ok(sessionsView.includes("containerHeightRef"));
    assert.ok(!sessionsView.includes("setContainerHeight"));
    assert.ok(sessionsView.includes("onStartShouldSetPanResponder: () => {"));
    assert.ok(sessionsView.includes("return false;"));
    assert.ok(sessionsView.includes("Math.abs(gestureState.dy) > 8"));
    assert.ok(sessionsView.includes("{...panResponder.panHandlers}"));
    assert.ok(sessionsView.includes("height: 64, paddingTop: 4"));
  });

  it("一覧をシートで潰さず、背景タップで peek に戻す", () => {
    assert.ok(!sessionsView.includes('<View style={{ flex: 1, gap: 8 }}>\n          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>\n            <Text style={{ color: theme.colors.foreground, fontWeight: "700", flex: 1 }}>\n              直近アクション'));
    assert.ok(sessionsView.includes('snap !== "peek"'));
    assert.ok(sessionsView.includes('animateToSnap("peek")'));
    assert.ok(sessionsView.includes("セッション詳細を全画面に広げる"));
    assert.ok(sessionsView.includes("セッション詳細を半分に縮める"));
  });
});
