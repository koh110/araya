# Araya Main Paseo Provider

Paseo のチャットUIを、別Harnessを起動せず Araya の既存 `araya:main` conversation に接続する Provider plugin です。

## 動作条件

- Paseo CLI/daemon 0.18.1 以上
- Araya bot と Paseo daemon が同じホストで動作し、Paseo 側のOSユーザーが Araya の Unix socket を読み書きできること
- Araya bot の起動環境で `ARAYA_FRONTEND_BRIDGE_ENABLED=1` を設定すること（既定は無効）
- Paseo provider option `socketPath`、daemon 環境変数 `ARAYA_FRONTEND_BRIDGE_SOCKET` / `ARAYA_DATA_DIR`、または既定パス `$HOME/.araya/frontend/bridge.sock` のいずれかで Bridge socket を解決できること

`socketPath` は `<Araya dataDir>/frontend/bridge.sock` です。Paseo daemon 設定の `agents.providers.araya-main.options.socketPath` に設定すると、新規 session に引き継がれます。例:

```json
{
  "agents": {
    "providers": {
      "araya-main": {
        "options": {
          "socketPath": "/absolute/path/to/araya-data/frontend/bridge.sock"
        }
      }
    }
  }
}
```

Provider は設定済みの場合だけ有効化されます (`requiresConfiguration: true`)。設定変更は `paseo reload` で反映してください。

## ACP 接続（標準providerを使う場合）

Araya は `araya acp` で ACP v1 の stdio agent として起動できます。Paseo の ACP provider はこの command を起動し、Araya は Bridge 経由で稼働中の `araya:main` に attach します。ACP の `session/new` で別の Pi conversation は作りません。

```json
{
  "agents": {
    "providers": {
      "araya-main-acp": {
        "extends": "acp",
        "label": "Araya main (ACP)",
        "command": ["araya", "acp"]
      }
    }
  }
}
```

Paseo daemon の `PATH` から `araya` が解決できること、Araya bot が `ARAYA_FRONTEND_BRIDGE_ENABLED=1` で稼働していることが必要です。ACP provider の session update buffering を使うため、Paseo 0.18.2 以降を使用してください。`paseo reload` 後、新しいagentを `Araya main (ACP)` providerで作成してください。ACP agent は履歴を10 itemずつページングして再生し、Pi の tool call/result を標準 `session/update` tool event として表示します。session 作成後は idle 中も10秒間隔でBridge履歴の新規item・実行中tool callを再確認します。ACP prompt は `resource_link` のテキスト展開後で最大6 KiBです。tool input はredaction後に最大2,000文字、tool output は最大4,000文字へ切り詰め、tool result はテキスト部分のみ表示します。

Bridge応答上限を超える大きな履歴本文は、最大512 KiBの断片に分けて同じ ACP message として順に再生します。`session/load` は進行中のidle同期を中断してから全履歴を直列に再生します。submit と wait は attach 時に確認した conversation ID に固定され、会話が切り替わった場合は別会話へ送信・通知せず失敗します。

Araya が既定以外の data directory を使う場合、Paseo daemon とそこから起動する `araya acp` process に、Araya bot と同じ `ARAYA_DATA_DIR` を継承させてください。環境変数が一致しないと `araya acp` が別の Bridge socket を探し、既存 main session に接続できません。ACP agent は `resource_link` を名前・URI・説明等のテキスト情報として会話へ渡しますが、リンク先の取得は行いません。image と embedded resource には対応しません。

ACP の `session/cancel` は Paseo 側の待機を中断しますが、共有中の Araya main turn は停止しません。共有conversation全体を止める場合は、影響を確認したうえで `/araya stop` を明示的に実行してください。

ACP provider は標準 text prompt と `/araya`・`/hoot` control command を扱います。既存のProvider pluginが持つ HOOT 専用timeline cardなどProvider固有UIが必要な場合は **Araya Main** providerを引き続き使ってください。両方とも同じmain conversationに接続し、新しいAraya sessionは作りません。

## インストール

```sh
paseo plugin install "$(npm root -g)/araya/packages/araya-main-paseo-provider"
paseo reload
```

開発checkoutから試す場合は `paseo plugin install ./packages/araya-main-paseo-provider` を使います。インストール後、Paseo agent の provider として **Araya Main** を選びます。Bridge が未起動、未設定、または無効の場合は session open を拒否し、Araya 側に別sessionを作りません。

## コマンドとHOOT履歴

- `/araya status`・`/araya stop`・`/araya reset`・`/araya model`（引数なしなら選択できる model の一覧）・`/araya model <provider>/<model-id> [--thinking <level>]`（positional 引数で切り替え。`--model <provider>/<model-id>` option 形も可）・`/araya help`
- `/hoot status`・`runs`・`dispatch`・`goal`・`settings`・`proposal`・`inject` の各operation
- command は `control.execute` Bridge operation から既存のAraya control handlerへ直接渡し、model turnには送信しません。
- Providerは既存のHOOT run stateをread-onlyでpollし、timelineへHOOT run cardを表示します。Paseo専用のconversationやschedulerは作成しません。

## 既存 main conversation の import

Provider は `session.list` を広告します。Paseo の session import 一覧には、稼働中の Araya bot が保つ `araya:main` conversation が 1 件だけ出ます（provider `Araya Main` / title `Araya main conversation`）。一覧には session identity（conversation ID と起動 instance の SHA-256 ID）だけを含め、transcript 本文・Bridge socket path・新しい submit は含めません。Bridge が解決できない場合は一覧を空で出さず、`araya_bridge_unavailable` を返します。

import した session は同じ conversation（同じ Pi Durable conversation ID と instance ID）に接続します。新しい Harness、新しい Pi conversation、Discord とは別の main session は作られません。list 済み persistence を使った `session.open` が identity 不一致で失敗した場合は、その session を開かず `session_persistence_mismatch` を返します。

## 境界

- `session.close`、Provider disconnect、Paseo daemon 終了は Paseo 側の購読だけを閉じます。Araya turn を中断・停止しません。
- Araya が durable acceptance を返した turn は Provider persistence に Bridge request ID と turn ID を保存し、session 再接続時は同じ request ID の status を照会します。Bridge 再起動後は Pi Durable の request ID 索引から status と redacted transcript projection を復元し、再送submitで新しい Araya 入力を作りません。
- 通常の会話入力は plain-text `auto` message のみを受け付けます。image/attachment、steer、structured output、Paseo 側の設定変更、interrupt はサポートしません。上記のstructured commandは通常のmodel messageとは別経路です。
- Araya のモデル、system prompt、tool policy は Araya 設定が引き続き管理します。Paseo の設定を既存 conversation に注入しません。
- Session persistence は Araya data directory の SHA-256 identity、conversation ID、未完了 turn、直近 user item と `clientMessageId` の対応を保持します。保存済みidentityが現在のBridgeと一致しない場合、history replayやsubmit前にsession openを拒否します。directory path自体はProviderへ送信しません。
- Session open 時は既存 transcript の末尾を最大 10 item まで再生します（Bridge の `conversation.history` window は 10 件まで、既定 3 件）。live/replayed item は同じ Araya transcript ID と redacted text を使い、再生時も保存済みの user `clientMessageId` を保持します。transcript と assistant result は Bridge のサイズ上限および Araya redaction の対象です。response frame に収まらない場合は新しい item を優先して返し、省略した古い item は `hasMore: true` で示します。

Provider API は Paseo の公式資料に従っています: https://paseo.sh/docs/plugins/providers
