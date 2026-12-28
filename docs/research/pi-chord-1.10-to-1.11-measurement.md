# Pi / Chord 1.10.0 → 1.11.0 隔離実測（#281 段階 2）

- 測定日: 2026-12-27（UTC）
- 対象 revision: `origin/main` の `ab7cd3e`
- 測定方法: 専用 worktree で `@earendil-works/*`（chord / pi-ai / pi-coding-agent / pi-durable / pi-schema / pi-tui）をすべて `1.10.0` → `1.11.0` にピン留めし、`npm run typecheck` と `npm test` を実行。測定用 worktree のみで実施し、本 PR にはバージョン・lock の変更を含めない。
- 既定の `min-release-age=7`（`.npmrc`）では `pi-coding-agent@1.11.0` が「12/20/2026 20:07:10 より前の日付のものがない」と弾かれたため、測定のみ `--min-release-age=0` でインストールした。採用（バージョン更新）時の通常の install にはこの override を使わない。

## 実測結果

- typecheck: exit 0
- test: 134 files / 1241 tests passed、exit 0

## 判断ゲート

段階 3 は人間判断: 1.11.0 を採用するか据え置くか、1.12.0 へ追従するか。採用が決まった場合のみ、通常の install 手順（`min-release-age` を満たすこと）でバージョン更新する段階 4 へ進む。`#83` の fault injection の実測結果も判断材料とする。

2026-12-28 に、1.11.0 は採用せず 1.12.0 へ更新すると判断した。理由は [1.12.0 の記録](pi-chord-1.10-to-1.12-measurement.md) を参照。
