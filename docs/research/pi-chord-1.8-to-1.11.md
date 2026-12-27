# Pi / Chord 1.8.0 → 1.11.0 公開 API 表面の静的比較（#281 第1段階・診断のみ）

- 実施日: 2026-12-27
- 対象: Araya の固定版 `1.8.0`（`package.json`・各 `packages/*/package.json`）と、調査時点の候補 `1.11.0`（`@earendil-works/pi-durable` / `@earendil-works/chord`）
- 変更範囲: 診断ドキュメントのみ。依存バージョン・lock・実行コードは変更しない。runtime への導入・実機検証は第2段階以降。
- 備考: 実施時点の npm registry には既に `1.12.0` が存在した。#281 本文の候補（調査時 `1.11.0`）に合わせ `1.11.0` を比較対象とした。`1.12.0` への追従は次の段階で要否を判断する。

## 方法

1. `npm pack` で `pi-durable` と `chord` の `1.8.0` / `1.11.0` の tarball を取得し、隔離ディレクトリ `/tmp` に展開した（Araya の checkout には取り込んでいない）。
2. 各バージョンのパッケージ内の全 `*.d.ts` から、トップレベルの `export`（class / interface / type / const / function / enum / namespace / `export { ... }`）を正規表現で抽出し、集合の差分（追加・削除）を計算した。`export *` や re-export の解決までは行わない近似であり、破壊性の最終判定ではない。
3. 削除候補の名前について、Araya の `packages/`・`plugins/`・`scripts/`（`node_modules/` 除く）で単語検索し、実コードの利用有無を確認した。

## 実測結果

### pi-durable

| 項目           | 1.8.0 | 1.11.0 |
| -------------- | ----- | ------ |
| 抽出 export 数 | 754   | 786    |
| 追加           | —     | 37     |
| 削除           | —     | 5      |

削除候補: `SearchDocument`, `planSystemEntries`, `rankDocuments`, `resolveToolPath`, `tokenize`

追加例: `Answered`, `CodemodeDeadlineTask`, `ConversationAbortResult`, `FileSearch`, `NestedCallOptions`, `QueuedInput`, `RunSettlement`, `ToolOutcome`, `WithdrawnInput`, `answerOf`

### chord

| 項目           | 1.8.0 | 1.11.0 |
| -------------- | ----- | ------ |
| 抽出 export 数 | 2218  | 2341   |
| 追加           | —     | 142    |
| 削除           | —     | 19     |

削除候補: `DirectoryChange`, `DirectoryState`, `FileLook`, `Fingerprints`, `Listed`, `LockAddress`, `Look`, `MISSING`, `MarkSnapshot`, `Omitted`, `ReloadFate`, `UNLISTED`, `buildWorkerBase`, `clearStaleLock`, `clearStaleLockAt`, `discoverPackage`, `entriesNow`, `listedWithout`, `lockAt`

追加例: `AcceptOptions`, `ApiFiles`, `BuildMemo`, `CodeCache`, `Commit`, `Entry`, `FacetCache`, `FetchOptions`, `FetchRefused`

### Araya 実コードへの影響（静的）

- 上記の削除候補 24 件について、実コード（`node_modules/` 除外）での利用は **0 件**。ヒットはすべて依存パッケージ内の `node_modules/` に限られた。
- Araya の `@earendil-works/*` import は `pi-ai` / `pi-coding-agent` / `pi-durable`（`storage/sqlite`・`env/node`・`tools` のサブパス含む）/ `chord/context` に限られ、本比較で削除が確認された名前は含まれなかった。
- したがって、**公開 API 表面の差分だけでは、1.8.0 → 1.11.0 への更新に実コードの書き換えは必須とは見えない**。ただしこれは静的近似であり、サブパスの export 構造・実行時挙動・lock の整合性は未検証である。

## 段階計画（#281）

1. **本 PR（第1段階・診断のみ）**: 本ドキュメント。1.8.0 → 1.11.0 の公開 API 表面差分と、削除候補の Araya 実コード利用有無。
2. 第2段階（診断）: 隔離 checkout で `1.11.0` にピン留めして typecheck / test を実行し、サブパス import・実行時挙動の差分を実測する。lock 更新を含むため、作業 branch 内でのみ行い、稼働環境には触れない。
3. 第3段階（判断ゲート）: 第2段階の結果と #83 の fault injection 実測を踏まえ、採用（更新）/ 据え置き / 1.12.0 への追従を人間が判断する。本 PR では判断しない。
4. 第4段階: 採用が決まった場合のみ、バージョン更新と必要なコード適応を 1 PR の最小段階として実施する。

## 次の段階に必要な証拠

- 第2段階: 隔離 checkout での `npm ci` / typecheck / test の実測結果（成功・失敗の内訳）、失敗時の差分箇所。
- 第3段階: #83 の初期 fault injection の結果と、Experimental リスク・起動/終了/restart の実測（#281 の採用 gate）。
