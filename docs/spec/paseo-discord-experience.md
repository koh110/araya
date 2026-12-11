# Paseo で Araya の Discord 会話体験を使う

## 概要

Paseo を Araya の主たる会話・操作 UI とし、Discord は移行期間中の副次的な入口として維持する。Araya の main conversation、loop scheduler/state、control kernel は引き続き共有するが、新しい人間向け機能は Paseo を先に実装・提供し、Discord parity を必須条件にしない。Paseo 専用 conversation・loop scheduler・task 台帳は作らない。

Paseo の標準 agent chat を会話面として使う。Provider の structured command `/araya`・`/loop` から既存 control kernel を直接呼び、control command は model prompt や model tool に変換しない。loop の実行履歴は Paseo timeline の plugin card として表示する。

## 入出力

### 会話

- Paseo の `araya-main` Provider から送信した通常メッセージは既存 Bridge の `conversation.submit` を通り、Discord と同じ Araya main conversation queue へ入る。
- Araya main conversation の tool・session・履歴は共有する。Paseo 専用 session は作らない。
- session open 時の既存 transcript replay は現行契約どおり最大 3 件。現在の Provider は、他の入口から追加された会話 item を継続同期しない。

### loop

- Paseo Provider は Bridge の read-only `loop.history` を使い、Araya が永続化した最近の loop run を timeline card として表示する。表示内容は `occurrenceKey`、時刻、source、decision、reason、summary、goal key、missed occurrence 数、dispatched 状態に限定し、goal の objective/constraints、観測本文、credential は返さない。
- `reason` と `summary` は state に保存済みの redaction 済み値を使い、返却前にも UTF-8 byte 上限で切り詰める。
- loop notice card は Araya の main transcript へ追加せず、Paseo の表示専用 timeline item とする。Paseo から loop 判断や inject を自動実行しない。
- `/loop status` などの明示 control は別途 slash command から実行する。

### Control command

Paseo Provider は `prompt.command` capability に structured command `/araya` と `/loop` を公開する。通常メッセージは常に main conversation に送信し、認識された command のみ直接処理する。

- `/araya status|stop|reset|help` は Bridge `control.execute` から既存 `chatHandler.runControl` を呼ぶ。
- `/loop <arguments>` は CLI と同じサブコマンド・option 形式を受け付け、Bridge callback から既存 `runLoopCommand` を呼ぶ。例: `status`、`dispatch --key <proposal-key>`、`goal list`、`settings show`。
- `/loop` の引数は shell を実行せず、引用符・escape を扱う tokenizer で argv へ変換する。不正な quote/control character は拒否する。`--data-dir` と `--data-dir=...` は拒否し、bot の dataDir のみを対象にする。
- `dispatch` はユーザーが command を明示したときだけ実行し、既存の `authorizedBy: 'human'`・mode・injectable・daily limit・cooldown・dedupe gate は変更しない。Paseo から `autoDispatch` を有効化しない。
- command output は Araya の既存 redactor を通して Bridge から返し、Paseo timeline に表示する。model へは送信しない。新規 command route は本文・option 値を log に書かない。

## Interface / Data Flow

1. Paseo の標準 agent composer は、入力を `session.prompt` として `araya-main` Provider へ送る。
2. Provider は通常文を `conversation.submit` へ通す。structured command `/araya`・`/loop` は Provider 内で解析し、Araya の model turn を作らず Bridge `control.execute` へ渡す。
3. Araya Bridge は注入された control callback を呼び、既存 `chatHandler.runControl` / `runLoopCommand` を再利用する。返す結果は redaction 済みで、control 本文を会話 queue へ流さない。
4. `loop.history` は bounded で redaction 済みの最近の run だけを読む。Provider は session が開いている間 poll し、新しい run を `loop-run` kind の `timeline.item` として送る。loop tick や dispatch は開始しない。
5. Paseo client は versioned `loop-run` renderer を登録し、run を timeline card として描画する。stable occurrence key で poll 結果の重複を避ける。

### Paseo 0.18.1 capability

実装前調査で確認済みの contract:

- `paseo plugin init` が生成した 0.18.1 scaffold は `index.client.tsx`、`client/`、`shared/`、`index.server.ts` を使い、manifest requirement は `>=0.18.1`。
- `@getpaseo/plugin@0.18.1` の type definitions は Provider の `prompt.command` / `session.commands` と client の `addTimelineRenderer` を提供する。`ProviderTimelineItem` は `type: 'plugin'`、`pluginId`、`kind`、`version`、JSON `data` をサポートする。
- この実装は slash-command client API や `defineRpc` を使わず、Paseo Provider と既存 Araya Bridge の間で request/response を行う。

調査根拠: `paseo plugin init ... --id araya-ui-scaffold --json` と生成された 0.18.1 scaffold、インストール済み `@getpaseo/plugin` / `@getpaseo/client` の type definitions、公式 https://paseo.sh/docs/plugins/reference 。

## Data Model

新しい永続 store は作らない。

- loop run は既存 `LoopState.runs` から取得する。Provider poll は最新 5 件を読む。Bridge のページング request は最大 5 件で、cursor reset は最新 page を返す。
- 新しい永続 store や Provider persistence version は追加しない。loop run の stable `occurrenceKey` を timeline item ID とし、各 live session では最近 128 件の key を保持して poll duplicate を除く。
- 各 run の goal key 数・文字数と reason/summary byte 数を上限内に制限する。未知/余分な state field は返却しない。

## Error Handling / Lifecycle

- Bridge の新規 request は既存 protocol version、frame size、request ID、socket permission 検証を通す。unknown field、過大 payload、invalid command、`--data-dir` は fail-closed で拒否する。
- loop state の read failure は空の成功応答へ変換せず `loop_history_unavailable` を返す。
- Provider は session ごとに loop history poll loop を 1 本だけ起動する。成功時は 5 秒間隔、連続失敗時は指数 backoff（最大 30 秒）を使う。失敗時の空応答や loop 再実行は行わない。
- `session.close` と Provider connection close は loop の `AbortSignal` を abort し、timer/socket を解放する。Paseo 側から通常の agent interrupt は引き続き拒否し、共有 Araya session を止める操作は `/araya stop` のみとする。
- command 実行は会話 queue の外で行い、既存の stop/reset/dispatch semantics を維持する。
- Unix socket の既存 mode `0600` / directory `0700` を維持する。TCP listener、Cloudflare Access 設定変更、外部公開は追加しない。既存の信頼境界は dataDir/socket を操作できる同一 OS user である。

## Non-functional Requirements

- Araya の loop scheduler は Araya bot 内の既存 1 本だけ。Paseo は read-only poller/client であり、tick・model run・inject を開始しない。
- Discord の会話・slash command・通知動作を変更しない。
- Paseo UI は現在の OS user が扱えるローカル UI として運用し、v1 では Discord allowlist の移植や Paseo actor 認可を実装しない。Unix socket の filesystem boundary（socket `0600` / directory `0700`）は維持する。将来 multi-user/remote control を提供する前に、Paseo actor identity と権限設計を別途確定する。
- Discord は移行期間の副次 UI であり、Paseo の機能追加を Discord schema / interaction parity に従属させない。既存 Discord 経路はこの変更で壊さず、新機能の Discord 側対応は別途必要時に検討する。
- response size と retained cursor は bounded。失敗時に transcript または loop state を削除・上書きしない。
- live の loop settings、goal、mode、autoDispatch は変更しない。active goal が無ければ run/notice が無い状態をそのまま表示する。

## Out of Scope

- loop scheduler の Paseo 側複製、loop 設定・goal の自動有効化、`autoDispatch` の変更。
- main transcript 全件の検索/ページング、Paseo 専用 conversation、独自 task 管理 UI。
- Pased daemon 全体の restart、Cloudflare Access の変更、remote client 接続保証。
- Araya コードの live deploy/production config 更新。実装・自動テストの後、live activation は別の明示依頼があるまで行わない。
- Discord の slash command schema や delivery 先の変更。

## Acceptance Criteria

1. 新 Bridge operation は schema/version/size/cursor を検証し、loop state と control handler を既存 Araya process からのみ呼ぶ。
2. Paseo Provider の通常 message は既存 main conversation queue に入り、session open 時の transcript replay は既存上限どおり最大 3 件とする。外部入口からの transcript は継続同期しない。
3. loop run は表示専用 plugin timeline card として表示され、Paseo poller は loop model run・inject を起こさない。
4. `/araya status|stop|reset|help` と `/loop <CLI arguments>` は Paseo UI から直接処理され、agent prompt に流れない。`--data-dir` は既存 control handler により拒否される。
5. `/araya stop/reset` と `/loop dispatch` は既存 kernel を通り、それぞれの既存安全 gate・redaction・dedupe を維持する。
6. close/abort で background poll timer/socket が解放され、Bridge/loop read failure では状態を成功扱いしない。
7. tests で pagination/cursor reset、UTF-8 bounds、projection、control dispatch、invalid command rejection、loop polling dedupe を検証する。root `npm test`、`npm run typecheck`、`npm run build` と plugin `npm run typecheck` が通る。
8. live loop run や remote Paseo 接続は、実際の activation 後に別 gate として検証し、fixture と混同しない。

## Assumptions

- Paseo 0.18.1 の plugin UI と Provider API は同一の local Paseo daemon が管理する。
- `/araya`・`/loop` は Paseo Provider が公開する structured command として提供する。通常の自然文は main conversation に送る。
- Provider は明示設定された `socketPath` を使い、未設定時に home/dataDir から推測しない。
- Paseo plugin の timeline item は main Araya transcript とは別の表示データである。

## 現行実装の観測根拠

- `docs/spec/discord-persistent-chat.md`: control command は slash command に限定し、text message は予約語として扱わない。`runControl` は model を通さず queue 外で処理する。local control の境界は filesystem owner。
- `docs/spec/loop-minimal.md`: loop run の永続記録、CLI/Discord で共通の `runLoopCommand`、dispatch approval・autoDispatch・mode・cooldown・dedupe gate。
- `packages/araya/src/frontend/bridge.ts`: 現行 protocol は Unix socket 上の bounded request/response、transcript history、shared conversation submit。
- `packages/araya-main-paseo-provider/server/provider.ts`: Paseo Provider session lifecycle、transcript replay、durable turn status tracking と loop history polling。Provider interrupt は shared Araya session を止めない。
- Paseo 0.18.1 SDK type definitions: Provider `prompt.command` / `session.commands`、client timeline renderer、Provider plugin timeline item。
