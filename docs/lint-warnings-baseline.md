# lint warnings の baseline 実測（#211 段階 4・診断のみ）

- 実施日: 2026-12-28
- 対象: [#211](https://github.com/koh110/araya/issues/211)（lint / format / typecheck / CI 整備）
- 対象 revision: `32581e1`（`origin/main`、2026-12-28）
- 手順: 専用 worktree で `npm ci --ignore-scripts` のあと `npx vp lint --format json` を実行。
- 前提: 段階 3（https://github.com/koh110/araya/pull/393）は merge 済み。段階 4 は「warning の削減方針・残存コードの最終整備」の前段として、削減対象を実測で固定する診断だけを行う。コードの修正・lint 設定の変更はこの PR ではしない。

## 結果

- exit code: `0`（warning のみで失敗しない）
- 診断総数: **2,745 件**（warning 2,745 件、error 0 件）
- 対象ファイル: 271 件中 223 件に warning
- ルールは 4 種類のみ

| ルール                               |  件数 | 備考                                                       |
| ------------------------------------ | ----: | ---------------------------------------------------------- |
| `js-skill(no-single-use-variable)`   | 2,018 | 最大。関数内の一回きりの変数へのインライン化が対象         |
| `js-skill(no-explicit-return-type)`  |   657 | 返り値の型注釈の明示が対象                                 |
| `eslint(func-style)`                 |    69 | 関数宣言形式の統一が対象                                   |
| `js-skill(no-filter-type-predicate)` |     1 | `packages/araya/test/pack-contents.test.ts` の 23 行目のみ |

ファイル種別の内訳: test ファイル 1,590 件 / src 1,155 件。warning の上位ファイルは `packages/araya/src/loop/store.test.ts`（134 件）、`packages/araya/src/loop/tick.test.ts`（105 件）、`packages/araya/src/loop/tick.ts`（80 件）。

## 削減方針の判断材料（人間判断ゲート）

実測から、削減は 4 ルールに閉じているため、以下の選択肢で次段階を切り分けられる。

1. **自動化優先**: `vp lint --fix` で直る分（あれば）を 1 ルールずつ機械的に消し、残りを手作業で扱うか。まず `--fix` の影響範囲を probe してから決める。
2. **テストファイルの扱い**: test ファイル側は 1,590 件（全体の約 58%）。test に対しては厳格さを下げる（ルール個別の warning 維持・抑制）か、src と同じ基準で直すかを決める。
3. **着手順序**: 件数の多い `no-single-use-variable` からか、安全性が高い `no-explicit-return-type` からか。`no-filter-type-predicate` は 1 件のため単独の最小 PR にできる。
4. **完了条件**: warning を 0 件にするか、CI で warning の増加を検知する仕組み（baseline 比較）にするか。error 0 件・exit 0 は現状維持でよいか。

判断が決まれば、1 ルール（または 1 ファイル群）を 1 PR にする段階で実装する。判断が未決定の間は、この baseline を基準に増減だけを確認する。

## 次段階に必要な証拠

- 選択肢 1 を採る場合: `vp lint --fix` の dry-run 相当の差分実測（変更ファイル数・テストへの影響）
- 選択肢 2 を採る場合: test ファイルで warning を残す場合の CI での扱い（抑制の置き場所）の確認
- いずれの場合も: 変更後の `vp lint` 件数と `npm test` / typecheck の合格
