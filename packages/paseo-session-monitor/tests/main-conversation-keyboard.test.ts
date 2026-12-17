import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "vite-plus/test";

const source = readFileSync(new URL("../client/araya-home.tsx", import.meta.url), "utf8");
const viewStart = source.indexOf("function MainConversationView({");
const viewEnd = source.indexOf("export function ArayaHomeScreen", viewStart);
const view = source.slice(viewStart, viewEnd);
const normalized = view.replace(/\s+/g, " ");

// React Native renderer は未導入のため、キーボード追従の配線を source で確認する。
describe("Araya Main の入力欄をキーボード追従させる", () => {
  it("iOS のキーボード高力で入力欄を画面下端に持ち上げる", () => {
    assert.notEqual(viewStart, -1, "MainConversationView exists");
    assert.ok(viewEnd > viewStart, "ArayaHomeScreen follows MainConversationView");
    // iOS ではキーボードがウィンドウをリサイズしないため、高さイベントで持ち上げる。
    assert.ok(normalized.includes('Platform.OS !== "ios"'), "keyboard handling is gated to iOS");
    assert.ok(
      normalized.includes('Keyboard.addListener("keyboardWillShow"'),
      "keyboard show is observed",
    );
    assert.ok(
      normalized.includes('Keyboard.addListener("keyboardWillHide"'),
      "keyboard hide is observed",
    );
    assert.ok(
      normalized.includes("setKeyboardInset(event.endCoordinates.height)"),
      "composer lifts by the keyboard height",
    );
    assert.ok(normalized.includes("setKeyboardInset(0)"), "composer returns to rest when hidden");
  });

  it("会話コンテナへキーボード高さの padding を当て、履歴は縮む", () => {
    // 入力欄を載せるコンテナへ keyboardInset を下 padding として適用する。
    assert.ok(
      normalized.includes("flex: 1, minHeight: 0, gap: 10, paddingBottom: keyboardInset"),
      "conversation container pads by the keyboard inset",
    );
    // 履歴 ScrollView は固定 minHeight を持たせず、キーボード出現時に縮んで入力欄を隠さない。
    assert.ok(
      normalized.includes("<ScrollView ref={scrollViewRef} style={{ flex: 1 }}"),
      "message list shrinks instead of forcing a minimum height",
    );
    assert.ok(!normalized.includes("minHeight: 120"), "no fixed message-list minimum height remains");
  });

  it("キーボードアニメーションに同期させて滑らかに追従する", () => {
    assert.ok(
      normalized.includes("LayoutAnimation.configureNext"),
      "layout animates in step with the keyboard",
    );
    assert.ok(
      normalized.includes("LayoutAnimation.Types[event.easing]"),
      "keyboard easing drives the layout animation",
    );
  });
});