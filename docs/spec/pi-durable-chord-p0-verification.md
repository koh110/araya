# P0 実機検証: Pi Durable / Chord 直接利用（Roam 不使用）

- 実施日: 2026-12-22
- 対象: [#281](https://github.com/koh110/araya/issues/281)（Pi Durable-first / Chord-native / Roam-independent）
- 基準: `main` `2681867`、設計 `docs/spec/pi-durable-first-architecture.md`
- 環境: ローカル専用 scratch（`$TMPDIR/p0-probe*`）、新規データディレクトリのみ。現行サービス・既存データは変更・停止なし。
- Provider: muse（OpenAI-compatible `http://127.0.0.1:18080/v1`、model `glimmer_1_5`）。資格情報は使用せず keyless 扱い。

## 結果サマリ

| 検証                                                            | 1.8.0（現行）          | 1.11.0（upstream 固定版相当） |
| --------------------------------------------------------------- | ---------------------- | ----------------------------- |
| Chord `createHost` / `defineFacet` / `local` contract の greet  | PASS                   | PASS                          |
| Chord `openStore`（SQLite backend）open / close / 再 open       | PASS（`lastSeq` 保持） | PASS                          |
| Pi Durable `Harness.open` / `root` / `submit` / `wait` → `done` | PASS                   | PASS                          |
| `root.commit` で AssistantEntry を記録                          | PASS                   | PASS                          |
| `root.entries`（ページング）で履歴取得                          | PASS（2 件）           | PASS                          |
| `wait` の cancel が実行を止めない（再 `wait` で `done`）        | PASS                   | PASS                          |
| muse 実 provider 経由の submit → 回答・usage 取得               | PASS（下記）           | 未実施（1.8.0 のみ）          |

## muse 実測（1.8.0）

- `createProvider`（`openai-completions`）+ `Harness.open` + `root.submit` → `status: done`、所要 563–579 ms。
- 回答: `P0-MUSE-OK`（指示どおりの文字列）。
- usage: `input: 162, output: 49, cacheRead: 0, cacheWrite: 0, reasoning: 34, totalTokens: 211`、entry の `durationMs: 468`。
- 初回試行は auth 解決の戻り値形状（`{ auth: { apiKey } }` が必要）で `model_error` になった。修正後に成功。`wait` の `unanswered` は実行失敗であり、受付成功と区別できる。

## Capability matrix（実測範囲のみ）

| capability                                                      | 状態                        | 根拠                                                                                |
| --------------------------------------------------------------- | --------------------------- | ----------------------------------------------------------------------------------- |
| Pi Durable: root/submit/wait/commit/entries                     | supported（1.8.0 / 1.11.0） | probe 8/8                                                                           |
| Pi Durable: wait cancel ≠ run cancel                            | supported                   | probe                                                                               |
| Chord: facet/contract、SQLite store の再 open                   | supported                   | probe                                                                               |
| Chord: Job / Worker / RPC / Plugin / reload                     | unknown                     | 未実施                                                                              |
| Chord: Job の restart resume / claim / cancel                   | unknown                     | 未実施                                                                              |
| Pi Durable: child conversation / task graph / Code Mode / hooks | unknown                     | 未実施                                                                              |
| Pi Durable: SQLite storage での restart 復旧                    | unknown                     | MemoryStorage のみ                                                                  |
| Provider cache read/write、compaction、parallel                 | unknown                     | muse は cacheRead 0 のみ観測                                                        |
| Paseo 接続（認証付き contract）                                 | unknown                     | 未実施                                                                              |
| 1.11.0 への依存 lock 更新                                       | 未実施                      | `min-release-age=2` で 1.11.0 はブロック。scratch のみ `--min-release-age=0` で取得 |

## 未検証・注意

- Pi Durable は Experimental。1.8.0 → 1.11.0 の probe は通過したが、API 全面の互換保証ではない。
- Chord の Job/Worker/RPC/Plugin は本 probe では未検証。#282 の基盤実装 gate では独立 Host で別途実証する。
- muse の cache は今回 `cacheRead: 0`。cache warming の必要性・費用は未検証。
- 本検証は設計 gate の一部であり、#282 の実装承認・本番切替の承認ではない。

## 再現

scratch の `probe.mjs`（Chord + Pi Durable、faux provider）と `muse.mjs`（muse 実 provider）を、対応するバージョンの `@earendil-works/{pi-durable,pi-ai,chord}` をインストールしたディレクトリで `node` 実行する。probe は 8 件の PASS/FAIL を出力し、全 PASS で exit 0。
