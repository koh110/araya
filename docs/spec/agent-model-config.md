# 設定ファイルによる agent session の model 指定

内蔵 Pi の設定・認証・session は `<dataDir>/pi`（既定 `~/.araya/pi`）に置きます。`settings.json`・`auth.json`・`models.json`・`models-store.json`・`sessions/`・Pi SDK が管理する `bin/` はここに置きます。Araya 側の TUI（`araya pi`）で `/login` と `/model` を設定します。

## 概要

Araya の agent session（main と child）が使う model と thinking level を、Araya の設定ファイルで指定します。main session は Discord と Paseo frontend の両方から参照・操作されますが、入口ごとに別の session や model を作るのではなく、同じ agent host の main session を使います。設定は入口に依存せず agent host 作成時に適用されます。任意で compaction 専用 model と fallback model の順序を指定できます。

## 設定ファイル

- 場所は `<dataDir>/config.json`（既定 `~/.araya/config.json`）。`dataDir` は `ARAYA_DATA_DIR` で変わります。
- 形式は UTF-8 の JSON object で、64 KiB までです。top-level key は `agent` だけです。`agent` 自体は省略できますが、指定する場合は object でなければなりません。`agent.model` を省略できるのは `fallbackModels` を指定するときだけで、その場合は Pi の default model を primary として使います。`thinkingLevel` は `agent.model` を指定した場合だけ使えます。したがって `{}` は設定なしとして有効ですが、`{"agent":{}}` と `{"agent":{"thinkingLevel":"high"}}` は不正で、`{"agent":{"fallbackModels":["local/qwen3"]}}` は有効です。
- `agent.model` は `<provider>/<model id>` 形式です。最初の `/` で分けるため、model id に `/` を含められます（例: `openrouter/moonshotai/kimi-k2.6`）。provider と model id は空にできず、空白・制御文字を含めず、合計200文字までです。
- `agent.thinkingLevel` は省略可能で、`off`・`minimal`・`low`・`medium`・`high`・`xhigh`・`max` のいずれかです。
- `agent.fallbackModels` は省略可能なモデル参照の配列です。指定順で最大8件まで設定でき、同じ fallback の重複はできません。明示した `agent.model` と fallback の重複は許容し、primary（`agent.model` または Pi default model）と同じ fallback は実行時に除外します。Piのmodel一覧に無いmodelは飛ばし、primary model や認証が使えない場合は起動時に次候補を解決します。request開始後は、取得できたHTTP status・構造化error code・通信例外のcodeに基づき、応答内容をまだ出力していない場合に次候補を順に試します。エラーメッセージの文言からは判定せず、構造化情報が得られなければ切り替えません。キャンセル後、応答内容の出力後、または同じ user turn 内でtoolの実行結果がある場合もfallbackしません。候補を使い切った後は通常の失敗になります。
- request時の判定はHTTP 401・403・408・425・429・500・502・503・504、HTTP 404と `model_not_found` 等の構造化code、および接続拒否等の構造化network codeを対象にします。PiがHTTP応答を取得可能なAPIではfetchを観測します。fallback候補があるCodex requestでは、transport未指定時はHTTP statusを取得できるSSEを使います（明示したtransportは変更しません）。Google系APIや明示的なCodex WebSocket等では失敗の構造化情報を取得できない場合があり、その場合は文字列を推測せずエラーを返します。
- `agent.compaction` は省略可能な object です。`agent.compaction.model` は `<provider>/<model id>`、`agent.compaction.thinkingLevel` は省略可能な reasoning level です。指定すると compaction の要約だけがこのmodelとlevelを使い、通常会話・child agent は通常会話の primary model（`agent.model` または Pi default）を使います。model は Pi の model registry に存在し、認証済みでなければなりません。別 provider を指定すると要約対象の会話 context がその provider へ送られるため、明示設定を opt-in とします。
- `agent.compaction.thinkingLevel` は `off`・`minimal`・`low`・`medium`・`high`・`xhigh`・`max` を指定できます。未指定なら専用modelのPi per-model設定 → Pi default → `medium` の順で決めます。`off` は `minimal` として送ります。`compaction` に `thinkingLevel` だけを指定してmodelを省略することはできません。
- 知らない key、型の違う値、`null` は拒否します。ファイルが存在するのに読めない、壊れた symlink、通常 file でない、64 KiB 超、UTF-8/JSON/schema が不正な場合、`invalid Araya config file <path>: <理由>` で失敗します。
- `araya`（引数なし）、`araya pi`、`araya --help` はこの設定を読みません。Discord bot は agent host を開くとき（起動時）に 1 回読みます。設定を変えたら bot を再起動するまで反映されません。

例:

```json
{
  "agent": {
    "model": "openai/gpt-5.5",
    "fallbackModels": ["strata/qwen3.8-flash-next-iq3_xxs"],
    "compaction": {
      "model": "strata/qwen3.8-flash-next-iq3_xxs",
      "thinkingLevel": "low"
    },
    "thinkingLevel": "high"
  }
}
```

## Pi settings からの初期設定はしない

TUI の `/model` が Pi の `<dataDir>/pi/settings.json` に保存した default provider/model を、araya が `config.json` へ自動で写すことはありません。`config.json` が無いときは、実行時に Pi の default provider/model を使います（下の「model の選び方」）。araya 用の設定を明示したいときは利用者が `config.json` を書きます。

## model の選び方

- `agent.model` があれば、その provider と model id を Pi の model runtime から検索します。無ければ Pi の default model を primary にします。`fallbackModels` が1件以上あるときは、agent host が model request stream の応答開始前の失敗を検出し、同じ user turn 内でtool実行結果がない場合に限り候補を順番に試します。解決した model は agent host の main / child session に適用され、Discord と Paseo frontend で異なる設定にはなりません。
- `agent.compaction.model` があれば、同じ model runtime と認証から compaction model を解決します。解決に失敗した場合は session を開始しません。
- `agent.compaction` が無ければ、通常会話 model を compaction にも使います。
- `agent.model` が無い（config 無し・`agent` 省略・`fallbackModels` のみ指定）場合は、Pi の `SettingsManager` が持つ default provider/model を primary として使います。
- primary model が Pi の一覧に無い、または認証が無い場合は fallbackModels の次候補を起動時に解決します。Pi の default model 自体が未設定でも `fallbackModels` があれば最初の候補を使います。利用できる候補が無い場合は agent session を開始せず、利用可能な入口に理由を伝えます（例: `model が設定されていません。araya pi で /login と /model を実行してください`）。
- thinking level は、設定ファイルの値 → Pi の model ごとの設定 → Pi の default → `medium` の順で決め、選ばれた model の対応範囲に丸めます。設定が `off` のときは Pi 側の最小の thinking に写像します。
- 設定ファイルの model 指定が無いことを `null` として扱い、source は `araya-config`・`pi-settings` のいずれかとして保持します。

## 実行中の切り替え

main conversation の model は、bot を再起動せずに切り替えられます。

- Discord では `/araya model` の option `model` と `thinking`、Paseo の chat と端末の `araya` では `/araya model <provider>/<model id> [--thinking <level>]`（`--model <provider>/<model id>` の形も可）で切り替えます。ACP provider（`araya acp`）で開いた Paseo の chat では、model の選択欄からも切り替えられます。
- どの入口も同じ処理を通ります。実行中の turn は前の model のままで、次の依頼から新しい model を使い、`config.json` へ書き戻します。thinking level を指定しなければ `config.json` の値を保ちます。
- model は共有している会話に 1 つです。どこで切り替えても、動作中のすべての ACP chat の選択欄に反映します。Paseo が止めた chat の表示は、次に使ったときに今の model へ揃います。
- 選択欄で切り替えたときも、`/araya model` と同じ結果の文を chat に出します。切り替えられなければ、理由を添えたエラーを返します。
- chat を開く操作では、共有している会話の model を変えません。Paseo の作成画面で選んだ model は適用しないので、開いた後に選択欄で選びます。
- 使う model は会話が保存します。`config.json` の `agent.model` を手で書き換えて bot を再起動しても、既存の main conversation の model は変わりません。

### ACP client への伝え方

`araya acp` は、使用中の model と選べる model の全件を、ACP の config option（id・category とも `model`）で伝えます。Paseo は、chat を作成・再開した応答に model の選択肢があると、自分が覚えている model を適用し直します。chat を開いただけで共有している会話の model が変わらないよう、伝える時機を分けます。

- 作成（`session/new`）: Paseo の chat として起動されたとき（環境変数 `PASEO_AGENT_ID` がある）は応答に載せず、履歴の再生が終わってから `config_option_update` で伝えます。Paseo が model 一覧を取るための起動と、ほかの ACP client には応答で返します。
- 再開（`session/load`）: どの client でも応答に載せず、直後の `config_option_update` で伝えます。
- 稼働中の bot が model の取得（Bridge の `conversation.model`）に対応していなければ、選択欄を出さず、会話と `/araya model` はそのまま使えます。

## 責務の分担

- `loadConfig(env)` は環境変数と data directory を解決します。`loadConfigFile(configPath)` は設定ファイルを読み、model の値を検証します。
- `resolveAgentModel(models, configured, piSettings)`（`src/agent/model.ts`）が config の model 指定と Pi の既定から model を決め、使えないときは `{ ok: false, message }` を返します。host は設定された候補を順に解決し、全候補が使えない場合は失敗を `araya_agent_model_unavailable` に変えます。
- `createDefaultArayaAgentSession()`（`src/agent/host.ts`）が Discord bot process の agent host 作成時に main / child session 共通の通常会話 model と fallback chain を解決します。Paseo frontend bridge はこの main session を参照し、独自の model 解決はしません。専用 compaction model があれば同じ host 作成時に解決されます。compaction model はfallback chainに含めません。
- `agentModel` は `{ provider, id, thinkingLevel } | null`、`fallbackModels` は省略可能な参照配列、`compaction` は `{ model: { provider, id, thinkingLevel } } | null` です。`null` の `agentModel` は設定ファイルに通常会話 model 指定が無いことを表し、`null` の `compaction` は専用 model が未指定であることを表します。

## 今回の対象外

- fallbackModels 未設定時の利用上限 fallback
- 会話ごとの model 指定
- 設定ファイルの hot reload
- model 利用可否を事前表示する独立 command
- YAML・TOML・コメント付き JSON

## Assumptions

- JSON を使い、Node.js 標準機能で読みます。依存を増やさず、Pi の settings と同じ形式で扱うためです。
- Araya config は data directory に置き、Pi の状態と同様に `ARAYA_DATA_DIR` で切り替えます。
- 不正な設定のまま会話を開始しません。bot は起動を続け、会話 session を開かないことで会話機能を利用不可にします（channel への応答と `discord_chat_unavailable` log）。
- thinking level を省略した場合は Pi の設定に従います。
