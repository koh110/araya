# Pi / Chord 1.10.0 → 1.12.0 隔離実測（#281 段階 2・追加測定）

- 測定日: 2026-12-28（UTC）
- 対象 revision: `origin/main` の `e8da9ff`
- 測定方法: 専用 worktree で `@earendil-works/*`（chord / pi-ai / pi-coding-agent / pi-durable / pi-schema / pi-tui）をすべて `1.10.0` → `1.12.0` にピン留めし、`npm run typecheck`・`npm run lint`・`npm test` を実行。測定用 worktree のみで実施し、本 PR にはバージョン・lock の変更を含めない。1.11.0 中間の実測は [pi-chord-1.10-to-1.11-measurement.md](pi-chord-1.10-to-1.11-measurement.md) を参照。
- `pi-coding-agent@1.12.0` の公開日時（registry 実測）は `2026-12-25T18:49:48.034Z` のため、既定の `min-release-age=7`（`.npmrc`）では通常の install では `2027-01-01T18:49:48Z` まで弾かれる。測定のみ `--min-release-age=0` でインストールした。採用（バージョン更新）時の通常の install にはこの override を使わない。

## 実測結果

- typecheck: exit 0
- lint: 2736 warnings / 0 errors、exit 0
- test: 138 files / 1286 tests passed、exit 0（`npm test` には build と paseo-session-monitor の typecheck を含む）

## 版の差分で確認したこと

公開 tag の source を比べ、保存処理については配布物（1.10.0）の import もたどった。1.10.0 で作った DB を 1.12.0 で実際に開く試験はしていない。

- **DB の形式は同じ**: pi-durable の保存処理（`packages/durable/src/storage/`）は 1.10.0 と 1.12.0 で同一で、DB の版は自前の `durable_schema` で管理している。Chord の store は 1.11.0 で schema version 4 に上がったが、pi-durable はこの版管理を使わない。保存処理から到達する Chord の変更は、schema を確認する時期、error の作り方、使っていない機能の追加で、保存する内容は変えない。
- **会話要約の出力上限がなくなる**: 1.10.0 と 1.11.0 は、要約の出力を `0.8 × reserveTokens` で打ち切る。上限に達すると要約が失敗し、その会話では以後の発言も失敗し続ける（[earendil-works/pi#13546](https://github.com/earendil-works/pi/issues/13546)）。1.12.0 はこの上限をなくし、`reserveTokens` は要約を始める時期だけを決める。
- **pi-durable 1.11.0 の破壊的変更は影響しない**: `abort()` が、取り下げた入力を返すようになった。Araya はどの呼び出しでも戻り値を使っていない。

## 判断（2026-12-28）

1.11.0 は採用せず、1.10.0 から 1.12.0 へ直接更新する。

- 会話要約の不具合の修正は 1.12.0 にしかない。
- DB の形式が同じなので、1.11.0 を経由する必要がない。
- [#83](https://github.com/koh110/araya/issues/83) の fault injection の test は上の実測に含まれ、1.12.0 でも成功している。

## 段階 4（更新）で行うこと

1. `2027-01-01T18:49:48Z`（日本時間 2027-01-02 03:49:48）より後に、通常の install 手順で更新する。この時刻を過ぎれば、必要な `@earendil-works/*` がすべて `min-release-age=7` を満たす。`--min-release-age=0` は使わない。
2. 1.10.0 で作った DB の複製を 1.12.0 で開き、既存の会話を続けられることを確かめる。
3. 要約の予約枠を見直す。`packages/araya/src/agent/host.ts` の `ARAYA_COMPACTION_RESERVE_TOKENS`（81,920）は、1.10.0 の上限の式で 65,536 token の出力を確保するための値で、1.12.0 ではこの理由がなくなる。Araya の要約 hook も同じ式で `maxTokens` を決めているため、予約枠と出力上限を分け、`docs/spec/compaction-policy-tuning.md` も直す。
