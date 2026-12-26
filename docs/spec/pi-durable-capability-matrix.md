# Pi Durable / Chord capability matrix（#281 P0 gate）

Issue https://github.com/koh110/araya/issues/281 の実機検証の結果を集約した文書です。実測は 2026-12-24 に、独立 worktree・新規 SQLite のみで実施しました。既存稼働系は変更していません。実験スクリプトは scratch のみで、repo への成果物変更はこの文書が初めてです。

## 前提

- 実測版: `@earendil-works/pi-durable` / `@earendil-works/chord` **1.10.0**（2026-12-11 公開）。repo の lockfile はまだ 1.8.0 で、この文書は「1.10.0 で実測した能力」の記録であり、依存の更新ではありません。
- provider は **faux** のみ。実 provider（Strata / cloud）は API key 未設定のため未測定です。
- 最新 upstream **1.11.0**（2026-12-21T22:18Z 公開）は `.npmrc` の `min-release-age=7` により **2026-12-28T22:18Z まで採用不可**です。1.10.0 → 1.11.0 の dist diff では新規モジュール追加（`codemode/deadline`、`codemode/nested-status` 等）のみで既存公開 API の削除は見当たらず、実行互換性は未検証です。**1.10.0 の結果を 1.11.0 に外挿しません。**
- `supported` は下記の実行実測で確認済み、`unsupported` は実測で使えなかった（または明示的に区別が必要な）挙動、`unknown` は未実測です。

## Pi Durable（Harness）

| 能力                                                                                      | 状態      | 実測の要点                                                                                                                                          |
| ----------------------------------------------------------------------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Harness.open` / `root()` / `submit` / `Submission.wait` / `lookup` / `watch` / `entries` | supported | 12/12 PASS。transcript 取得と append の観測を確認。                                                                                                 |
| `requestId` の冪等性                                                                      | supported | 同一 `requestId` の再送・同時二重 submit は同一 submission id を返す。                                                                              |
| busy 中の `whenBusy`                                                                      | supported | `reject` → `ConversationBusy` throw、`followUp` / `steer` → done。                                                                                  |
| ownerless 独立 conversation                                                               | supported | `createConversation({ ownership: { kind: 'ownerless' } })` で Main 非依存の独立 conversation を作成できる。root が busy でも直接 submit・完了する。 |
| 並列 submit                                                                               | supported | 異なる対象 2 件の並列 submit が両方完了する。                                                                                                       |
| `entries()` の cursor ページ送り                                                          | supported | `next` cursor でページ送りできる。                                                                                                                  |
| close → 再 open の永続性                                                                  | supported | 同一 SQLite で再 open すると `root()` が同一 id を返し entries が復元される。実行中 run の中断 submission は `wait` が throw する。                 |
| hooks                                                                                     | supported | `hook(GenerationTask, { beforeRequest, afterResponse })` が発火する。                                                                               |
| task graph 観測                                                                           | supported | `observeTaskGraph`（`{ advance, end }` observer）が実行中 task を観測する。                                                                         |
| Code Mode                                                                                 | supported | `@earendil-works/pi-durable/codemode` + `CodemodeSandbox` でモデルが `codemode` tool を呼び `return 40 + 2` → transcript に 42（faux）。            |
| `Submission.abort()`（cancel）                                                            | supported | queued input を `unanswered` に取り下げる。                                                                                                         |
| `Conversation.abort()`                                                                    | supported | queued 取り下げに加えて実行中 run を停止する（`unanswered`）。`Submission.abort()` と区別できる。                                                   |
| 実 provider の usage / cache / latency / RAM / 費用 baseline                              | unknown   | API key 未設定のため faux のみ。                                                                                                                    |
| 1.11.0 での互換性                                                                         | unknown   | dist diff で既存公開 API 削除なし。実行未検証。2026-12-28 以降に固定版で再実測する。                                                                |

## Chord

| 能力                                                                       | 状態                  | 実測の要点                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Host / Facet / `local` contract / `method` / `release()` / `close()`       | supported             | 最小構成のみ（5/5 PASS）。同一プロセスで 2 host 併存する。                                                                                                                                                                                                                                                                                                                                                                                 |
| Job lifecycle                                                              | supported             | `defineJob` + `self.job` + `handle.start` / `Run.outcome` / `handle.abort` / `handle.outcome(id)`。run の `ctx` は `abortSignal`（`signal` ではない）。`handle.outcome(id)` は未完了 run 専用で、完了済みは `gone`。待機は `Run.outcome()` が堅牢。                                                                                                                                                                                        |
| Job の key dedupe                                                          | supported             | 未完了 run のみ dedupe する。完了後は新規 run になる。                                                                                                                                                                                                                                                                                                                                                                                     |
| `concurrency: 1` の超過                                                    | supported             | `unavailable`（"at its concurrency limit"）で reject する。                                                                                                                                                                                                                                                                                                                                                                                |
| Job の abort / 失敗                                                        | supported             | `handle.abort` は `"marked"` を返し、`abortSignal` を尊重する run は `failed`。run の throw も `failed`、不正 args は start で reject、未知 id の `handle.outcome` は `gone`。                                                                                                                                                                                                                                                             |
| persisted job（`persist: { resume: 'rerun' }`）+ state document + `finish` | supported             | SQLite file store で 2/2 PASS。run 中に host を close し同じ store で再 open すると run は再実行され完了する。state document は再起動後も保持され（count 3 → 再実行で 6）、rerun は state を初期化しないため **run の冪等性が前提**。                                                                                                                                                                                                      |
| persisted job（`resume: 'abandon'`）                                       | supported             | 2/2 PASS。再 open すると run は `failed` で終わり、`finish` は `failed` と保持された state（count: 3）を受け取る。                                                                                                                                                                                                                                                                                                                         |
| version 遷移（`accepts`）                                                  | supported（条件付き） | `load` は version が違う run をすべて `blocked` にし、`accepts` は `reload` 時（`retryBlocked`）にだけ適用される。cold 起動で v1 → v2 に上げる場合は `host.load` の後に**新しい facet 定義で** `host.reload` を 1 回呼ぶと、中断した v1 run が完走する（state 保持、args は `accepts` で変換）。同じ facet インスタンスでの reload では再開しない。同じ version の再 open は reload なしで完走する。現時点の Araya は `defineJob` 未使用。 |
| Document / Store / Transaction の深部                                      | unknown               | persisted state document は上記で確認済み。Transaction・Store の深部は実行未実測。                                                                                                                                                                                                                                                                                                                                                         |
| Worker / RPC / Plugin reload                                               | unknown               | 実行未実測。                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 原子 claim・認証・失効・周期 wake・worker 不在                             | unknown               | 実行未実測。                                                                                                                                                                                                                                                                                                                                                                                                                               |

## バックアップ / 復旧

| 能力                      | 状態                  | 実測の要点                                                                                                                                                                                                                                                                                                 |
| ------------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| cold backup の復元        | supported             | 全 DB を閉じた状態でバックアップし復元すると、同じ receipt のまま completed で、再 submit はしない。                                                                                                                                                                                                       |
| runtime DB だけの巻き戻し | supported（制限あり） | `unknown` のまま再 submit はしない。ただし巻き戻し後の submission ID 再利用で別実行を参照する不具合を再現して修正済み。backup / 復元は全 DB を停止して 1 組で行うこと。conversation ID の対応は index DB にあり、runtime DB だけを session 作成前に戻すと別 Mission に同じ ID が割り当たり得る（未対処）。 |
| 稼働中の hot backup       | unknown               | 未測定。                                                                                                                                                                                                                                                                                                   |
| upgrade / rollback        | unknown               | 未測定。                                                                                                                                                                                                                                                                                                   |

## 接続系

| 能力                                                  | 状態    | 実測の要点 |
| ----------------------------------------------------- | ------- | ---------- |
| Paseo / CLI の同一 owner・履歴 / stream / reconnect   | unknown | 未実施。   |
| relay と Cloudflare Tunnel / Access の WebSocket 接続 | unknown | 未実施。   |

## Go / No-go（2026-12-24 時点の判断材料）

- **Go（条件付き）**: Pi Durable-first の中核（Harness・hooks・task graph・Code Mode・独立 Session・冪等性・cancel/abort・cursor・reopen 復元）は 1.10.0 で実測済み。薄い Araya Host の実装はこの範囲に限定して開始できる。
- **No-go（未確認のため進めない）**: Chord の Transaction / Worker / RPC / Plugin reload への依存設計、Paseo/CLI 接続、実 provider の usage/cache 計測、hot backup・upgrade/rollback。未測定の能力は保証しない。

## 次の段階（証拠待ち）

1. 2026-12-28T22:18Z 以降に 1.11.0 固定版で起動 / 終了 / restart と fault injection（#83 初期分）を再実測し、この文書の 1.11.0 行を更新する。
2. 実 provider の key が揃ったら usage / cache / latency / RAM / 費用の baseline を測る。
3. Paseo/CLI 接続、hot backup、upgrade/rollback を実機で実測する。
