# Araya

Paseo のサイドバーに **Araya** として表示されるプラグイン。Main conversation、セッション、loop、判断待ちの Araya 固有ビューをひとつの画面にまとめる。

- **表示内容**
  - Main: 既存 Araya main conversation の履歴を過去へページングして表示し、同じ会話へメッセージを送信できる。停止ボタンから確認後に実行中の処理と実行待ちの依頼を停止できる（Discord と共有）。新しいPaseo agentや別conversationは作らず、Bridge identityが切り替わった場合は送信・停止を拒否。system・圧縮・リセットの entry と assistant 内の tool-call、tool-result entry は常に読む必要がないため、既定では見出しと時刻だけの1行に畳み、タップで開く（tool-call は引数全文、tool-result は結果全文を展開時に取得。user と通常の assistant は従来どおり全文を表示）
  - セッション: main / child session ごとの状態 (実行中 / 待ち / 待機 / 終了)、最終活動からの経過時間、task 数。Loop の作業 session は、依頼の種類（goal 巡査 / 回答を受けた作業 / 提案の作業）と対象の goal で示す。実行中・待ちの行には個別停止ボタンを表示し、確認後に Main または対象 child だけを停止する。child は現在の Main が所有していることを Bridge と durable session の両方で照合し、古い一覧・別conversationへの停止を拒否
  - セッション詳細: 選択した session の直近 entry (user / 通常の assistant) は短い redaction 済み preview で一覧表示し、展開時に対象 entry の全文を取得して表示 (thinking block は除外)。system・圧縮・リセットに加え、assistant 内の tool-call と tool-result は Main と同じく既定で1行に畳み、タップで開く（tool-call は引数全文、tool-result は結果全文を展開時に取得）
  - 作業 session への追加の指示: 依頼 ID を記録している Loop の作業 session では、実行中・待ちの間、詳細から追加の指示を送れる。指示は作業の区切りで読み込まれ、新しい session は作らない。同じ内容の指示は、Araya を再起動しても 1 回だけ届く。作業が動いていない、または停止を要求済みなら送らず、理由を表示する。送信は Bridge 経由で、現在の Main の作業でなければ拒否する
  - loop: 稼働状態、goal、承認待ち proposal、未解決 Inject 要求、作業 session の状態（実行中 / 終了 / 記録なし。開始時刻は日本時間）、終了した作業 session の根拠（直近 10 件。結果・検証・対象の種類・所要時間・終了時刻）、run 回数と最終 run、連続失敗回数。Inject 要求と終了した作業の行から、対応する作業 session の詳細を開ける
  - 判断待ち: Loop proposal・期限到来 goal review・agent decision・作業グループの確認待ちを source ごとの状態付きで表示。取得できない source がある場合は件数を「以上」と表示して、0件とは扱わない
- **loop 詳細・編集・削除**
  - Goal、proposal、inject request の各行からダイアログを開き、全文と利用可能なメタデータを確認できる
  - Goals 欄の JSON 編集ボタンから Loop state 全体を編集可能。JSON と Loop state schema を検証し、古い表示からの上書きは拒否する
  - JSON の読書きは Araya owner Bridge 経由。Paseo plugin は state file を直接書かず、Araya 側の lock・atomic write を使う
  - Goals 欄の各Goal行から個別の編集ダイアログを直接開ける。Goal 専用編集は objective / scope / constraints / reviewAt が対象。status・作成日時・最終巡査日時などは表示のみ
  - 各Goal行から、active の Goal は一時停止、paused の Goal は再開できる。CLI の `araya loop goal pause` / `araya loop goal resume` と同じ処理を使う。一時停止した Goal は新しい巡査と提案の対象から外れる。受付済みの依頼と実行中の作業は取り消さない。再開では、過ぎたレビュー期限を延長する
  - 一時停止・再開の操作は、画面の表示が古く、Goal の今の status と合わない場合は何も変えず、理由を表示して読み直す。retired の Goal には操作を出さない
  - 各Goal行から status に応じて退役または削除を開始できる。active / paused は先に退役し、retired のGoalだけを別途確認して完全削除する
  - 削除確認は永続identityとGoal revisionをowner storeのlock内で照合する。確認後にGoalが変わった場合は拒否し、詳細を再読込する
  - 完全削除後も過去のruns / proposals / inject requestsのgoalKeysと観測履歴は残る。Goal本体とGoal単位のfingerprintは削除される
  - Goalの編集・一時停止・再開・退役・削除はAraya owner Bridge経由。Paseo pluginからLoop stateを直接書き換えない
- **判断待ちの一覧**
  - 一覧・アーカイブ取得、回答、アーカイブ操作は Araya owner Bridge 経由。作業グループの一覧・回答も同じ「判断待ち」画面からBridge経由で行い、Paseo側に判断状態や別Inboxを作らない
  - bridge.sock が未起動・切断・source 不完全の場合は状態を明示し、キャッシュや空配列を「判断なし」とは表示しない
  - 同じ Loop proposal key（同じ decision・同じ goal 集合）の確認は 1 件にまとめて表示する。応答できる提案があればそれを残し、無ければ最新の期限切れを代表にして、集約した過去の提案の件数と最も古い提案の時刻を本文に記す。agent decision は文面が同じでも依頼ごとに表示する。元の source record は変更しない
  - 期限切れ・未解決の Loop proposal と agent decision は、確認後に通常の判断待ち一覧からアーカイブへ移動できる。Loop proposal は owner state で `archived` にし、再提案で更新・再利用しない。判断記録自体は削除せず、移動時点のsnapshotと日時を `$ARAYA_DATA_DIR/plugin-data/session-monitor/decision-inbox-archive/` に保存する
  - アーカイブは専用一覧から後で確認できる。操作時に owner Bridge が判断元の最新状態を読み直し、source を確認できない場合や期限切れでない項目は拒否する。期限到来の Goal review と通常の判断待ちは対象にしない
- **データアクセス**
  - agent DB (`~/.araya/agent/agent.sqlite`) は `node:sqlite` を `readOnly: true` で開く。journal 変更・書き込みなし
  - loop 概要は `~/.araya/loop/state.json` を読み取り (この checkout の loop は sqlite を使わない設定)
  - JSON 編集は Bridge owner が管理する Loop state path に対して行う。画面が読む path と Bridge の path が一致しない場合は編集を拒否する
  - JSON 編集で Loop proposal の全質問を `stale` にすると、保存時に親 proposal も `archived` にする。通常の読み込みでは親 status を再導出せず、明示的な再提案を妨げない
  - JSON 編集では Goal の削除・identity 変更はできない。Goal のライフサイクル操作は専用の退役・削除確認を使う
  - 判断待ちと Loop state JSON の読書きは Araya Bridge 経由
  - セッション履歴と Main conversation の表示前に API key / token / password / URL userinfo らしき値を `[REDACTED]` に置換。thinking block は表示しない

Goal の編集・一時停止・再開・退役・削除は `ARAYA_DATA_DIR`（既定 `~/.araya`）配下の `loop/state.json` と
`frontend/bridge.sock` の既定構成でのみ有効。`ARAYA_LOOP_STATE` または
`ARAYA_FRONTEND_BRIDGE_SOCKET` を明示指定すると、安全のためこれらの操作は無効になる。
JSON 編集は設定済み Bridge を使い、要求した state path が Bridge owner の path と一致する場合だけ保存する。
相対パスの `ARAYA_DATA_DIR` はプロセスの作業ディレクトリ基準で絶対パスに解決する。

## 状態判定ルール

| 状態     | 条件                                                                                                        |
| -------- | ----------------------------------------------------------------------------------------------------------- |
| running  | 未 terminal の task (pending / running / completing) がある。task が無くても直近 2 分の活動があれば running |
| waiting  | 未 terminal task が waiting / sleeping のみ                                                                 |
| idle     | 全 task terminal かつ直近 2 分以内に活動 (ちょうど終わった)、または task 無しで 2〜10 分に活動              |
| finished | 全 task terminal で最終活動が 10 分以上経過 (または不明)                                                    |

閾値は `shared/core/classify.ts` の `DEFAULT_THRESHOLDS` (activeWindowMs=120s, idleWindowMs=600s)。
agent DB の task status は Araya schema (`pending/running/waiting/sleeping/completing/terminal`) と一致。
session の「最終活動」は `entries.record` 内の `$.model[0].timestamp` (table column ではなく JSON 内) を使う。

## インストール (実行しないこと — 手順のみ)

このプラグインは git worktree 内の package として開発されている。Paseo daemon の plugin は
`~/.paseo/plugins/<id>/` に copy されて動くため、有効化には以下の手順が必要
(**Paseo の再起動を伴うため、実施前に確認を取ること**)。

```bash
# 1. build (依存解決 + 実行チェック)
# lockfile は repo root の package-lock.json 1 本だけ。packages/* で npm install しない。
ARAYA_ROOT="$(git rev-parse --show-toplevel)"
PLUGIN_DIR="$ARAYA_ROOT/packages/paseo-session-monitor"
cd "$ARAYA_ROOT"
npm ci
npm test --workspace=paseo-session-monitor
npm run typecheck --workspace=paseo-session-monitor

# 2. plugin 本体を install 先へ copy
mkdir -p ~/.paseo/plugins/session-monitor
cp -r "$PLUGIN_DIR"/{paseo-plugin.json,package.json,index.client.tsx,index.server.ts,client,server,shared} ~/.paseo/plugins/session-monitor/
cd ~/.paseo/plugins/session-monitor && npm install --omit=dev

# 3. Paseo daemon を再起動 (手動で。この worktree の作業では実行しない)
#    例: pkill -f paseo && paseo start   (利用中の Paseo の起動方法に合わせること)

# 4. Paseo UI の sidebar から Araya を開き、Main / セッション / loop / 判断待ちを切り替える。
#    Goals 欄の「JSONを編集」から Loop state 全体を編集・保存できる
```

- 表示名: `Araya`。plugin id は既存設定との互換性のため `session-monitor` のまま (Paseo `>=0.18.2`)
- 有効/無効は Paseo の plugin 設定で切り替え。無効時は RPC も UI も登録されない
- 無効化・削除:

```bash
paseo plugin disable session-monitor   # 無効化
paseo plugin remove session-monitor    # 削除
```

## 開発

- 実行 checks: `npm test` (Vitest 経由の `vp test`、fixture SQLite を使う) / `npm run typecheck`
- UI 部分は Paseo 本体に依存するため、単体では runtime 表示確認できない。Paseo への copy 後に再起動で反映
- data layer (`server/core/`・`shared/core/`) は UI・transport から独立。fixture DB でテストしており、
  Araya の dashboard view から再利用できる

## 既知の制約

- loop の goal / proposal 履歴は `state.json` 直読み。schema 変更時は `core/loop-overview.ts` のテストを直すこと
- 依頼 ID を記録していない古い Loop の作業 session は、依頼の種類と goal が分からないため、名前（`loop-` で始まる ID）のまま表示する
- assistant の thinking block は表示しない (長さ・秘密露出の抑止)
- セッション履歴の redaction は pattern-based。Araya 本体の環境変数 secret redactor は
  plugin 単体では使えないため (環境変数 secret と process 環境の結合)、別層の防御として扱う
