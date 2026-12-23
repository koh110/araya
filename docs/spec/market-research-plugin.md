# 市場調査 plugin drill-down（第 1 候補 class）

ステータス: Proposed。前提は `docs/spec/discovery-plugin-boundary.md`（Discovery は概念、class は plugin）。この文書は plugin 实例の候補であり、core 仕様ではない。

背景: Discovery の観測対象拡張に関する design question（class 選択・source 群・観測頻度と予算・候補から実行への承認形・success metrics）の drill-down。class 選択（市場調査）は 2026-11-30 に repo owner が確定済み。

## 配置の原則

- source 取得・snapshot・fingerprint・class 語彙（市場・商材・需要等）は plugin 側にのみ置く。core は `discovery-plugin-boundary.md` の contract と gate だけを使う。
- 機会候補の採否判断（候補を消費する側の agent が自有する審査手順）は **consumer 側の手順** であり、Araya core の政策にしない。plugin の evidence 提示形が consumer 側手順と衔接すればよい。
- plugin の既定スコープは read-only 取得のみ。アカウント作成・credential・支払いは既定外で、ユーザー明示承認による opt-in のみ。

## source 候補と evidence（2026-11-30 確認）

| source                                  | 取得条件                                                                                                 | 分類                         | 根拠                                                                                                                                                                                                                                                     |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| BOJ 時系列統計検索サイト API            | 登録・key 不要、JSON/CSV                                                                                 | 初期 plugin 候補             | 公式「どなたでも利用可」。1 request 250 系列・60,000 件上限、高頻度アクセス禁止、公開サービスには出典表記と BOJ 連絡（マニュアル記載）。本 host で 2026-11-30 metadata API GET 1 回 `STATUS:200`・JSON 2,752 bytes を live 検証済み（fixture seed 確保） |
| e-Stat（政府統計 API）                  | ユーザー登録 + アプリID 発行                                                                             | 承認待ち（opt-in）           | 登録に本人情報送信。アプリID は credential として state 外管理。利用無料・商用可・出典明示必須。rate limit の数値は公開記載なし                                                                                                                          |
| Google Trends                           | 公式 API は alpha 申請制（Gmail + verified domain、価格/quota 未公開）。pytrends は 2025-04 archive 済み | 不適                         | 外部申請・本人情報送信を伴い、条件が確定していない                                                                                                                                                                                                       |
| Marketplace 実測（Lancers/CocoNara 等） | Web 取得                                                                                                 | ToS 確認まで source 化しない | 実測手順は候補を消費する側が自有する。automated 化は対象サイトの利用条件確認が先                                                                                                                                                                         |

## plugin 形（BOJ・Phase 1。承認後の実装深度）

- `BojObservationSource`（仮名）が boundary 文書の contract を実装。scope prefix `boj:<DB_CODE>`。
- snapshot: `{ db, seriesCodes[], updatedAt, fingerprint }`。`getMetadata` 1 request/DB から生成。series 追加・削除・updatedAt 変化が fingerprint 差分 → precheck（#21）を通過したときだけ judgment run へ。
- 1 tick 1 scope 最大 1 request。settings 既定 poll（`LOOP_TICK_POLL_MS = 60_000`）のままなら 1 DB あたり 1 日 1 回以下の観測になるよう tick 内間隔制御を追加（BOJ「高頻度アクセス禁止」対応）。
- 失敗は safeObserve 同型の failure path。credential 不使用。

## 受け入れ条件（plugin 固有）

1. 取得済み JSON fixture に対する normalize・fingerprint test（network 不要）。fingerprint は series 追加・削除で変化し、同一入力では不変。
2. request 回数上限を test で保証（client 呼び出し回数 spy）。
3. core 側は無変更で contract 登録のみで動作する（boundary 文書の受け入れ条件 2 と一体）。
4. plugin 側のファイルにのみ市場語彙が現れる（review 基準）。

## Open questions（repo owner の判断待ち）

- **source 群**: (a) BOJ のみ【推奨】/ (b) BOJ + e-Stat（登録承認が必要）/ (c) marketplace 実測も（ToS 確認後）。
- **観測頻度・予算**: 推奨 — 1 DB 1 日 1 回以内、予算 ¥0。
- **候補から実行への承認形**: plugin の成果物は proposal（人間 resolve）+ digest evidence まで。実行候補（出品・応募等）は consumer 側の承認 flow に渡し、最終判断はユーザーが保持する。この形を推奨。
- **Goal success metrics**: 候補 — plugin あたりの precheck 通過 candidate 数 / 人間 resolve 採用率 / cycle あたり判断回数。loop 全体の task ledger 型 metrics は別途確定。

boundary の前提（概念/plugin 分離）は `docs/spec/discovery-plugin-boundary.md` の Accepted として確定済み。

## 未決の material ambiguity

- e-Stat 登録の承認（本人情報送信 + credential 追加）。
- marketplace 実測の automated source 化（各サイト ToS 未確認）。
- 市場 snapshot の evidence 鮮度・confidence decay（#22 の shared evidence 定義に依存）。
- plugin の実装位置（同一 package 内 sources ディレクトリか `packages/araya-<class>` か。retrofit 実装 PR で提示）。
