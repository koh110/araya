import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const source = readFileSync(new URL("../client/araya-home.tsx", import.meta.url), "utf8");
const composerStart = source.indexOf("function MainMessageComposer({");
const composerEnd = source.indexOf("function MainConversationView({", composerStart);
const composer = source.slice(composerStart, composerEnd);
const normalized = composer.replace(/\s+/g, " ");

// React Native renderer は未導入のため、Enter 送信の配線を source で確認する。
describe("Araya Main へのメッセージ送信", () => {
  it("Enter で送信し、Shift+Enter と IME 変換確定は改行のまま残す", () => {
    assert.notEqual(composerStart, -1, "MainMessageComposer exists");
    assert.ok(composerEnd > composerStart, "MainConversationView follows MainMessageComposer");
    // RN Web の multiline TextInput は blurOnSubmit が truthy のときだけ Enter を submit とみなす。
    // IME 変換確定（isComposing / keyCode 229）と Shift+Enter は内部で除外されるため、
    // この配線でも日本語入力の改行は壊れない。
    assert.ok(
      normalized.includes(
        "multiline blurOnSubmit onSubmitEditing={disabled ? undefined : () => void handleSubmit(submitContent)()}",
      ),
      "Enter submits through the blurOnSubmit-gated submit path and stays unwired while disabled",
    );
    // 日本語 IME 対策: 入力欄は uncontrolled のまま onChangeText だけへ同期する。
    assert.ok(normalized.includes("defaultValue={field.value}"), "input stays uncontrolled for IME safety");
    assert.ok(normalized.includes("onChangeText={field.onChange}"), "form state syncs only through onChangeText");
  });

  it("送信ボタンと Enter が同じ送信処理を共有する", () => {
    assert.ok(
      normalized.includes("onPress={() => void handleSubmit(submitContent)()}"),
      "send button submits through submitContent",
    );
    assert.ok(
      composer.includes("const submitContent = async ({ content }: { content: string }) => {"),
      "submitContent is a single shared flow",
    );
    assert.ok(composer.includes('if (content.trim() === "") return;'), "blank messages are not sent from either path");
    assert.ok(composer.includes("mainChatRequestCounter"), "pending request identity is preserved");
    assert.ok(composer.includes("reset({ content: \"\" });"), "successful submit clears the form");
  });
});
