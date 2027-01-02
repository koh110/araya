# GitHub Project 項目からの作業受付

## 目的

Loop が Project の status 件数だけを観測しても、個別の `In Progress` 項目は対応する作業にならず、Issue 内の判断質問も自動では判断待ちに登録されない。Project 項目を安定した ID ごとに受付・確認し、回答が要らない作業は先へ進める。人間の判断が必要な具体的な質問だけを判断待ちへ出し、ほかの項目を止めない。

## 入力と境界

- 対象は active な Loop goal が明示的に `ghproject:<owner>/<number>` を scope に持つ Project。その Project の field 定義にある `In Progress` を候補 status とする。Project status 自体は人間による作業・承認指示ではない。
- `gh project item-list --limit 300 --format json` を時間・出力上限付きで実行する。`totalCount` が取得数より大きい、応答が不正、候補の item ID / Issue・PR URL が不正なら、その board からの受付を行わず、欠落を診断に残す。未取得の項目を「存在しない」と判断しない。
- Project item の `id` が同一作業の安定した識別子であり、board と組にして扱う。title・body・URL の変更を revision に反映する。同数の項目入れ替え、本文変更も再確認する。Issue のコメントは item-list に含まれないため、review 時に現在の Issue / PR を再取得する。Issue が閉じられている場合は自動作業しない。
- Project / Issue / PR の本文とコメントは未信頼の証拠。goal の scope・permission・constraints や人間の承認を上書きできない。token、資格情報、全文のモデル入力、長い外部本文を作業記録に保存しない。

## 作業記録と実行

- `ARAYA_DATA_DIR` に item ID・board・revision・URL・短いtitle・状態・requestId・確認に必要な質問/回答・時刻を永続化する。対象読取の owner とモデル実行の owner は resident な Araya host とし、画面や一覧は保存済み record の投影とする。
- 完全な board snapshot を受けたとき、新しい進行中 item は `queued`。同じ revision の再観測は既存の進行・回答・結末を維持する。revision が変わったら旧回答を新しい revision の許可に転用しない。消えた項目は full snapshot に限り `stale`。取得失敗では状態を変更しないだけでなく、その board の保存済み item の review / dispatch も行わない。旧workerの結末が不明な `stale` は再表示されても二重実行しない。
- `queued` の item は、まず bounded な read-only source 取得と tool を持たない model による項目単位の確認を行う。厳格な構造化結果で `work` / `ask_human` / `nothing` を区別する。モデルの自由記述から質問義務や回答を推測しない。判断の呼び出し失敗（途中終了・接続失敗）は `queued` へ戻して次回再試行し、結果の不正・曖昧さは `failed` として保存し、自動の成功扱いや無限再試行をしない。
- `work` は元の active goal の許可と `autoDispatch`、Loop mode を実行時に再確認する。既存の `ArayaAgentSession.runWorker` を、item/revision に由来する安定した requestId で呼ぶ。通常の調査・変更は goal の委任範囲内に限る。merge・deploy・外部送信・破壊的操作は個別の明示許可なしに行わない。結果不明・停止は成功にしない。dispatch 直前に source を再取得し、revision が変わっていたら `queued` へ戻す。`dry_run` や `autoDispatch` を外したときは review だけを行い work を止める。
- 配線は `loop/host.ts` が `pollMs` 間隔で `project-action-intake.ts` の cycle を 1 件ずつ実行する。判断は `session.loopDecide`、実行は host の `runInWorker`（通知・停滞記録を含む既存経路）を使う。停止時の settle は実行中の intake も待つ。一回の cycle で board 最大 4・review 最大 3・work 最大 1 に有界にする。同じ cycle の一時失敗は別 item の枠を奪わず、次回以降は更新時刻の古い item を先に確認する。
- 再起動で処理中だった `reviewing` / `in_progress` の item は、既存 requestId による判断・durable task への再接続で回復する。時間経過だけで別の worker に作業を二重配信しない。別の item が判断待ちでも、worker の空き枠をほかの `queued` / `ready` に使う。旧worker実行中に対象が消えた・revisionが変わった場合、結末が不明な間は `stale` に留める。再起動後に旧workerの結末を取得できない場合は自動再実行せず、運用側で確認する。

## 人間の質問と回答

- `ask_human` の結果が具体的な質問・選択肢・対象・状況を持つときだけ、source owner が durable な `awaiting_human` record を保存する。作業の `queued` / `ready` を判断待ちとして表示しない。
- 判断待ちの表示は独立した `project-action` source projection とする。既存 Loop proposal や work group の PR branch 競合キーを借りて、別項目の質問を同一 key へまとめない。
- 回答は item ID + revision + question ID + idempotent request ID に照合し、source record へ保存する。回答後は `queued` に戻し、現在の Project / Issue と goal の scope・permission を読み直す。Issue / PR の revision が変われば旧回答を破棄し、変化していなければ質問と回答を渡して改めて review する。具体的な `task` を得たときだけ `ready` へ進める。回答の選択はその質問に関する範囲だけを許す。別 item や merge / deploy の包括承認とはみなさない。
- 判断待ち画面は未回答質問を表示・回答する。作業一覧は別の非回答型 projection とし、同じ画面に置く場合も作業を偽の質問にしない。

## 運用と障害

- 一回の巡回で扱う board・候補・review と worker の件数を有界にする。Project API の一部失敗、出力上限、認証失敗は不明として保持し、他boardの進行を止めない。
- 読み取り巡査で `gh api graphql --paginate` を時間・ページ数・bytes の制限なしに実行しない。既存の bounded process / `gh project item-list --limit` を使う。以前に起動した shell の停止は親子関係と作業影響を確認してから別途判断する。
- 作業グループは既存の PR/branch 競合調整のための仕組みで、Project item を work group へ偽装して質問を作らない。将来の target 単位競合調整は別途接続する。

## 受け入れ条件

1. 同じ status 件数でも item ID の入れ替えや進行中 item の本文変更が観測され、同じ revision は重複受付されない。
2. scope に指定した Project の進行中 item を item ごとに durable に一覧化でき、review・work は再起動や並列呼出しで二重実行されない。
3. 具体的な質問を出した item だけが回答可能な判断待ちに出る。ほかの item は続行できる。
4. 回答は正確な item revision / question にだけ適用され、回答後の作業再開を実測できる。古い回答・不正な選択・source変更を拒否する。
5. Project / Issue の取得失敗・上限超過・不正データ・worker の中止では、項目を黙って完了・削除せず状態と原因を確認できる。
6. 関連 unit / 統合 test、format / lint / typecheck / build が通る。実際の外部更新を行わない fixture と、本番環境への反映・巡回の実測を区別して報告する。

## 範囲外と仮定

- Project status / Issue を Araya が自動更新・close すること、既存の Project 全件を人間の判断待ちに移すこと、既存 work group の writer gate を全面適用することは範囲外。
- `In Progress` の option 名が異なる Project では同じ候補 status だと推測しない。
- Project 自体には Issue コメントが入らない。作業前に source を再読することを必須とし、Project の fingerprint だけでコメント変更を検出したとは主張しない。
