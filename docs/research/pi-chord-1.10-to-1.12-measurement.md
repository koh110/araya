# Pi / Chord 1.10.0 → 1.12.0 隔離実測（#281 段階 2・追加測定）

- 測定日: 2026-12-28（UTC）
- 対象 revision: `origin/main` の `e8da9ff`
- 測定方法: 専用 worktree で `@earendil-works/*`（chord / pi-ai / pi-coding-agent / pi-durable / pi-schema / pi-tui）をすべて `1.10.0` → `1.12.0` にピン留めし、`npm run typecheck`・`npm run lint`・`npm test` を実行。測定用 worktree のみで実施し、本 PR にはバージョン・lock の変更を含めない。1.11.0 中間の実測は [pi-chord-1.10-to-1.11-measurement.md](pi-chord-1.10-to-1.11-measurement.md) を参照。
- `pi-coding-agent@1.12.0` の公開日時（registry 実測）は `2026-12-25T18:49:48.034Z` のため、既定の `min-release-age=7`（`.npmrc`）では通常の install では `2027-01-01T18:49:48Z` まで弾かれる。測定のみ `--min-release-age=0` でインストールした。採用（バージョン更新）時の通常の install にはこの override を使わない。

## 実測結果

- typecheck: exit 0
- lint: 2736 warnings / 0 errors、exit 0
- test: 138 files / 1286 tests passed、exit 0（`npm test` には build と paseo-session-monitor の typecheck を含む）

## 判断ゲート

段階 3 は人間判断: 1.11.0 を採用するか据え置くか、1.12.0 へ追従するか。1.12.0 は `min-release-age=7` を満たす `2027-01-01T18:49:48Z` 以降の install でなければ採用できない。採用が決まった場合のみ、通常の install 手順でバージョン更新する段階 4 へ進む。`#83` の fault injection の実測結果も判断材料とする。
