# lint warnings の `--fix` probe（#211 段階 5・診断のみ）

- 実施日: 2026-12-29
- 対象: [#211](https://github.com/koh110/araya/issues/211)（lint / format / typecheck / CI 整備）
- 対象 revision: `199bef1`（`origin/main`、2026-12-29）
- 手順: 専用 worktree で `npm ci --ignore-scripts --no-audit --no-fund` のあと、`npx vp lint --format json`（before）→ `npx vp lint --fix` → `git status --short` / `git diff --stat` で変更を確認 → `npx vp lint --format json`（after）。この PR は診断ドキュメントのみで、コード・lint 設定の変更はしない。

## 結果

- before / after ともに exit code `0`、warning **2,750 件**、error 0 件。`--fix` の前後で件数が一切変わっていない。
- `vp lint --fix` の変更ファイル数: **0 件**（`git status --short` は空、`git diff --stat` は空）。
- ルール別内訳（before = after）:

| ルール                               |  件数 |
| ------------------------------------ | ----: |
| `js-skill(no-single-use-variable)`   | 2,020 |
| `js-skill(no-explicit-return-type)`  |   659 |
| `eslint(func-style)`                 |    70 |
| `js-skill(no-filter-type-predicate)` |     1 |

- ファイル種別: test ファイル 1,562 件 / src 等 1,188 件。

なお、段階 4 の baseline（`docs/lint-warnings-baseline.md`、対象 `32581e1`）の 2,745 件から +5 件。`199bef1` の時点でマージされた計測テスト等の追加が主な増分とみられる。

## 結論

**4 ルールいずれも `vp lint --fix` では自動修正されない。** 段階 4 で挙げた選択肢 1「`--fix` で直る分から機械的に消す」は、この実測では使えない。次段階は、ルール単位の手作業修正（1 ルール／1 ファイル群を 1 PR）か、ルールの扱い自体の設定変更（warning 維持・抑制など）の判断が必要になる。

## 次段階に必要な判断

1. ルール単位の手作業修正を進めるか、対象ルールを lint 設定で warning のまま維持／抑制するか。
2. test ファイル（約 57%）は src と同じ基準で直すか、維持・抑制でよいか。
3. 着手順序: 件数順（`no-single-use-variable`）か、安全性順（`no-explicit-return-type`）か。`no-filter-type-predicate` は 1 件のため単独の最小 PR にできる。
4. 完了条件: warning 0 件にするか、baseline 比較で増加を検知する仕組みにするか。

判断が決まれば、1 ルール（または 1 ファイル群）を 1 PR にして実装する。判断前はこの probe 結果を基準に増減だけを確認する。
