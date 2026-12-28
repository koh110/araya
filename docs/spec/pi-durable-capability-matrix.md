# Pi Durable / Chord capability matrix（#281 P0 gate）

Issue https://github.com/koh110/araya/issues/281 の実機検証の結果を集約した文書です。実測は 2026-12-24 に、独立 worktree・新規 SQLite のみで実施しました。既存稼働系は変更していません。実験スクリプトは scratch のみで、repo への成果物変更はこの文書が初めてです。

## 前提

- 実測版: `@earendil-works/pi-durable` / `@earendil-works/chord` **1.10.0**（2026-12-11 公開）。実測を始めた時点の lockfile は 1.8.0 で、2026-12-24 に 1.10.0 へ更新済みです。「tool の再実行・停止と副作用」は更新後の lockfile で実測しました。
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

## tool の再実行・停止と副作用（#83）

https://github.com/koh110/araya/issues/83 の実測結果です。faux provider を使い、強制終了は実際の process に SIGKILL を送って確かめました。結果は次の test で固定しており、依存を更新したときの確認にもそのまま使えます。

- `packages/araya/test/tool-replay.test.ts`
- `packages/araya/test/real-bash-replay.test.ts`
- `packages/araya/test/real-file-tools-replay.test.ts`
- `packages/araya/test/run-stop-boundary.test.ts`
- `packages/araya/test/nested-tool-replay.test.ts`
- `packages/araya/test/codemode-replay.test.ts`

| 状況                                                | 状態                  | 実測の要点                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 実行中に process が落ちた tool（既定の `unsafe`）   | supported             | 再実行しない。model には「途中まで実行した可能性がある」という error を返す。副作用は 0 回か 1 回で、error だけではどちらか分からない。                                                                                                                                                                                                            |
| 実行中に process が落ちた tool（`replay: 'safe'`）  | supported（制限あり） | 再実行する。副作用の後、結果を保存する前に落ちると、副作用は 2 回起きる。読み取りや冪等な操作にだけ指定する。                                                                                                                                                                                                                                      |
| 結果を保存した後に process が落ちた tool            | supported             | `safe` でも再実行しない。                                                                                                                                                                                                                                                                                                                          |
| 実際の `read` / `write` / `edit` / `bash`           | supported             | `replay` の指定がなく、すべて `unsafe` として扱われる。起きた副作用は落ちた時点のまま残る。                                                                                                                                                                                                                                                        |
| 落ちる前の途中出力                                  | supported（制限あり） | 保存済みの出力は error と一緒に model へ返る。保存は最大でおよそ 1 秒（既定）遅れるため、直前の出力は失われることがある。                                                                                                                                                                                                                          |
| 落ちた後に残った `bash` の command の後始末         | unsupported           | command は親と別の process group で動き、runtime は止めない。再開が終わった後に副作用を起こすことがある。常駐の unit では systemd（`KillMode=control-group`）が止める。`araya service run` と `araya paseo run` の foreground 起動では残る。                                                                                                       |
| 待機の中断（`Submission.wait()` の context を中断） | supported             | 待つ側だけがやめ、実行は続く。同じ submission をもう一度待てる。実行が始まった後の `Submission.abort()` も実行を止めない（`already_placed`）。                                                                                                                                                                                                     |
| 停止（`Conversation.abort()`）                      | supported             | 実行中の `bash` の command も止め、submission は `unanswered`（`aborted`）で終わる。起きた副作用は戻らない。終わった後に届いた停止は結果を変えない。                                                                                                                                                                                               |
| 停止の保存直後に process が落ちた場合               | supported             | 再開して同じ `requestId` で繋ぎ直しても、続きを実行しない。`safe` の tool も再実行しない。                                                                                                                                                                                                                                                         |
| 外部の副作用をちょうど 1 回にすること               | unsupported           | 上のとおり、0 回・1 回・2 回のどれも起こりうる。外部の冪等キーか、状態の照合が要る。                                                                                                                                                                                                                                                               |
| 入れ子の tool 呼び出し（`executeTool()`）の中断     | supported（制限あり） | 外側（outer）の `replay` が再実行の前提になる。outer が `unsafe` なら inner が `safe` でも再実行されず、model には outer の中断 error が返る。outer が `safe` でも inner が `unsafe` なら inner は再実行されず error のまま outer は終わる。両方 `safe` のときだけ inner が再実行され、記録前の副作用は 2 回起きる。Code Mode の script は次の行。 |
| Code Mode の script の中断                          | supported（制限あり） | Code Mode の tool 自体は `safe` で、再開すると script を最初から動かし直し、完了済みの呼び出しには保存済みの結果を返す。中断した呼び出しは、`safe` なら再実行し、記録前の副作用は 2 回起きる。`unsafe` なら再実行せず script へ error を返す。script が捕まえなければ全体が失敗し、捕まえれば続きを実行して新しい副作用を起こす。                  |
| 実 provider での中断と再開                          | unknown               | faux のみ。                                                                                                                                                                                                                                                                                                                                        |

`KillMode` の違いは、2026-12-27 に実 `bash` tool を `systemd-run --user` で起動し、親だけを SIGKILL して比べました。`control-group` では残った command の副作用が起きず、`process` では起きました。CI では、unit に `KillMode=control-group` を書くことだけを確かめています。

### 作業 session の回復に使える操作（#229）

https://github.com/koh110/araya/issues/229 の自動回復で使える操作と、使わない操作は次のとおりです。

| 操作                                  | 状態                | 扱い                                                                                                                                                                                                                                          |
| ------------------------------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 停止                                  | supported           | 停止を受け付けた作業は、再起動しても続きを実行しない。                                                                                                                                                                                        |
| 再起動後に同じ `requestId` で繋ぎ直す | supported           | 受付済みの作業を二重に始めない。                                                                                                                                                                                                              |
| 実行中の作業 session への追加の指示   | supported           | 停滞を検知したときの回復に使う。新しい作業 session は作らない。                                                                                                                                                                               |
| 中断した tool の自動再実行            | unsupported         | 副作用が起きたか分からないため行わない。                                                                                                                                                                                                      |
| 起きたか分からない副作用の自動照合    | unsupported         | 共通の照合手段はない。追加の指示で、作業 session に読み取りでの照合を求める。                                                                                                                                                                 |
| 停止した作業を続きから始める          | supported（未使用） | runtime は `type: 'continue'` の submission で、依頼文なしに続きから始められる。止めた tool は再実行せず、元の submission は `unanswered` のまま残る。Araya は使っておらず、同じ `requestId` を再送しても終わった結果が返るだけで再開しない。 |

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
| Plugin reload（`host.reload`）                                             | supported             | 1.10.0・同一プロセスで `local` contract のみを持つ plugin を実測（`packages/araya/test/chord-plugin-reload.test.ts`、3/3 PASS）。変更した facet では返り値が v1 → v2 に切り替わり、setup が throw する facet では古いコードが残り report に `failed` が出る。plugin を取り除くと object は `ended` になり、参照は `readyTimeout` 内に失敗する。                                                                                            |
| Worker / RPC                                                               | supported（条件付き） | link 越しの RPC は Chord 1.10.0 で実測済み（`packages/araya/test/chord-link-rpc.test.ts`、2/2 PASS）。2 host を `memoryLinkPair()` でつなぎ、`remote` contract の `method` を呼ぶと往復する。link の一方を閉じると、その後の呼び出しは `the link closed` で reject する。実 worker プロセス（`createWorkers`、plugin build 前提）は未実測。                                                                                                |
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
- **No-go（未確認のため進めない）**: Chord の Transaction / 実 worker プロセスへの依存設計、Paseo/CLI 接続、実 provider の usage/cache 計測、hot backup・upgrade/rollback。link 越しの RPC と Plugin reload は上記の範囲で実測済み。未測定の能力は保証しない。

## 次の段階（証拠待ち）

1. 2026-12-28T22:18Z 以降に 1.11.0 固定版で起動 / 終了 / restart と fault injection（「tool の再実行・停止と副作用」の test）を再実測し、この文書の 1.11.0 行を更新する。
2. 実 provider の key が揃ったら usage / cache / latency / RAM / 費用の baseline を測る。
3. Paseo/CLI 接続、hot backup、upgrade/rollback を実機で実測する。
4. 実 worker プロセス（`createWorkers`）の起動・RPC・停止を、plugin build を含めて実測する。link 越しの RPC（`memoryLinkPair()`）は実測済みだが、worker プロセス境界の挙動は未確認。
