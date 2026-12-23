import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'vite-plus/test'

const source = readFileSync(new URL('../client/araya-home.tsx', import.meta.url), 'utf8')
const composerStart = source.indexOf('function MainMessageComposer({')
const composerEnd = source.indexOf('function MainConversationView({', composerStart)
const composer = source.slice(composerStart, composerEnd)
const normalized = composer
  .replace(/\s+/g, ' ')
  .replace(/=>\s*\{\s*return\s+([^{};]+);?\s*\}/g, '=> $1')

// React Native renderer は未導入のため、Enter 送信の配線を source で確認する。
describe('Araya Main へのメッセージ送信', () => {
  it('web では Enter で送信し、Shift+Enter と IME 変換確定は改行のまま残す', () => {
    assert.notEqual(composerStart, -1, 'MainMessageComposer exists')
    assert.ok(composerEnd > composerStart, 'MainConversationView follows MainMessageComposer')
    // RN Web の multiline TextInput は submitBehavior で Enter の submit/newline を切り替える。
    // IME 変換確定（isComposing / keyCode 229）と Shift+Enter は内部で除外されるため、
    // この配線でも日本語入力の改行は壊れない。
    assert.ok(
      normalized.includes('const supportsEnterToSubmit = Platform.OS === "web";'),
      "Enter-to-submit is gated to web, where a physical keyboard's Shift modifier is available",
    )
    assert.ok(
      normalized.includes(
        'multiline submitBehavior={supportsEnterToSubmit ? "blurAndSubmit" : "newline"}',
      ),
      'submitBehavior only enables Enter-as-submit when supportsEnterToSubmit is true',
    )
    const onSubmitEditingStart = normalized.indexOf('onSubmitEditing={')
    const onSubmitEditingEnd = normalized.indexOf(': undefined', onSubmitEditingStart)
    const onSubmitEditing = normalized.slice(onSubmitEditingStart, onSubmitEditingEnd)
    assert.ok(onSubmitEditingStart >= 0, 'TextInput has an onSubmitEditing handler')
    assert.ok(onSubmitEditing.includes('supportsEnterToSubmit && !disabled'))
    assert.ok(onSubmitEditing.includes('handleSubmit(submitContent)()'))
    // 日本語 IME 対策: 入力欄は uncontrolled のまま保持する。
    assert.ok(
      normalized.includes('defaultValue={field.value}'),
      'input stays uncontrolled for IME safety',
    )
  })

  it('iOS/Android はソフトウェアキーボードの Return が常に改行で、送信は専用ボタンのみ', () => {
    // Discord のモバイルアプリと同様、オンスクリーンキーボードには Shift 修飾が無く、
    // Enter を改行として残す手段がないため、ネイティブモバイルでは Enter 送信自体を無効化する。
    assert.ok(
      normalized.includes('Platform.OS === "web"'),
      'enter-to-submit excludes native iOS/Android where on-screen keyboards have no Shift modifier',
    )
  })

  it('送信ボタンと Enter が同じ送信処理を共有する', () => {
    assert.ok(
      normalized.includes('onPress={() => void handleSubmit(submitContent)()}'),
      'send button submits through submitContent',
    )
    assert.ok(
      composer.includes('const submitContent = async ({ content }: { content: string }) => {'),
      'submitContent is a single shared flow',
    )
    assert.ok(
      composer.includes('if (content.trim() === "") return;'),
      'blank messages are not sent from either path',
    )
    assert.ok(composer.includes('mainChatRequestCounter'), 'pending request identity is preserved')
    assert.ok(composer.includes('reset({ content: "" });'), 'successful submit clears the form')
  })

  it('送信ボタンは入力欄と同じ行のアイコン専用ボタンにする', () => {
    // キーボード表示時の縦空間を確保するため、送信は独立行を設けず入力欄の右側にアイコンで置く。
    assert.ok(
      normalized.includes('flexDirection: "row", alignItems: "flex-end", gap: 8'),
      'input and send button share one row',
    )
    assert.ok(normalized.includes('<Icon name="Send"'), 'send control is a Lucide Send icon button')
    assert.ok(!normalized.includes('"送信中…"'), 'the text send button is gone')
  })

  it('新しい入力で前回の送信完了表示を消す', () => {
    assert.ok(
      normalized.includes(
        'onChangeText={(content) => { field.onChange(content); setSent(false); }',
      ),
      'editing the input clears the previous success feedback',
    )
  })

  it('Mainが受理した後に送信完了を表示する', () => {
    assert.ok(normalized.includes('Main に送信しました。'))
    assert.ok(normalized.includes('<Activity mode={sent ? "visible" : "hidden"}>'))

    const sendAccepted = normalized.indexOf(
      'await onSend(content, pendingRequest.current.requestId);',
    )
    const feedbackShown = normalized.indexOf('setSent(true);')
    assert.ok(
      sendAccepted !== -1 && feedbackShown > sendAccepted,
      'success follows Main accepting the send',
    )
  })
})
