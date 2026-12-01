# Discovery plugin boundary drill-down

ステータス: Accepted（2026-12-01 に repo owner が実装前提として確定）。前提となった設計判断（2026-11-30）: 「Discovery は概念で、機会 class は plugin として実装する。金策等の領域名詞がプラットフォーム core に漏れるのは望ましくない」

背景: Discovery の観測対象を GitHub 観測から拡張する方針の drill-down。lifecycle の参照先（本リポジトリ）: #10（Goal-driven Autonomous Discovery / Evaluation Loop）、#21（Wakeup と Task 完了イベント駆動の Decision Loop）、#22（共有 State・Memory・Evidence）。

## 目的

Discovery の概念（lifecycle・gate・state）と機会 class の実装（source・評価語彙）を分離し、Araya core を class 依存の領域名詞（市場、金策等）が現れない形にする。class 追加が core 編集を必要としない形を基準にする。

## 実測事実（araya main `f21ee30` で測定）

注記: 本 PR の初回 commit `134d7da` は旧 main `b4d4b33` 時点の計測で、`GitHubObservationSnapshot`・`CandidateStore`・`MAX_REPOS_PER_SNAPSHOT` を挙げていた。これらは `f21ee30` では存在せず、本節が置き換える。

- `packages/araya/src/hoot/observe.ts`: `HootRepoObservation`（`fingerprint: string | null`）、`HootObservation`、`isObservationRepo`、`collectGitHubObservations`、`observationSnapshotOf`。観測は runCommand 経由の `gh` CLI（`gh pr list`・listJson）で、専用 REST client はない。fingerprint は「open 件数・item number 集合・最新 updatedAt・draft 数」のみ（title を含まない — observe.ts 内コメント）。`observationSnapshotOf` は open 件数・number list・fingerprint・観測時刻へ reduce する。
- `packages/araya/src/hoot/tick.ts`: `HOOT_TICK_POLL_MS = 60_000`。`safeObserve` が `githubReposOf(goals)` → `collectGitHubObservations` を直接呼び、失敗時は `{ collectedAt, repos: [] }`。fingerprint は precheck（#21「変化がなければ LLM を呼ばない」）の根拠。loop は `createHootLoop(deps)` の deps 注入形。
- `packages/araya/src/hoot/model.ts`: Goal scope は `GITHUB_SCOPE_PATTERN = github:<owner>/<repo>` のみ。`HootProposal`・`proposals`、inject key `hoot-inject:<proposalKey>:<n>`、`proposalTtlHours`、`MAX_GOAL_EVIDENCE_DELIVERIES = 3`。
- `packages/araya/src/hoot/store.ts`: lifecycle 実関数 — `updateHootState`、`setGoal`/`setGoalStatus`/`purgeGoal`、`recordHootRun`、`upsertProposal`/`takeProposalReminder`/`resolveProposal`、`enqueueHootInject`/`takePendingInject`/`finishHootInject`（skip 理由: `cooldown | daily_limit | auto_dispatch_off | already_pending`）、`goalEvidenceOf`、`recordHootDigest`。
- `packages/araya/src/agent/host.ts`: `ARAYA_AGENT_EXTENSION_NAME = 'araya-agent'`、`ARAYA_TASK_TOOL_NAME = 'task'`、`mainInstructions`/`workerInstructions`。「Draft PR 超えの自律実行禁止」は instruction 側の policy であり、code 側の自動 PR 作成は存在しない（src 内 grep は observe 側の `gh pr list` のみ）。

## core / plugin の責務境界

core（Discovery 概念。class 非依存）:

- lifecycle: observe → fingerprint 差分（precheck）→ judgment run → proposal（人間 resolve）→ inject（cooldown / daily limit / auto_dispatch gate）→ digest・evidence。#10・#21・#22 の定義する境界そのまま。
- state schema・versioning・lock・failure path。
- Goal scope grammar: `<prefix>:<key>` の shape と entries 上限の検証。承認済み prefix の集合は registry（下記 contract）から得る。

plugin（機会 class ごと）:

- source client（取得と認証の形）。
- snapshot への normalize と fingerprint 規則（precheck 成立のため「変化検出可能」が必須要件）。
- scope prefix の宣言（例 `github:`、`boj:`）。
- class 固有の語彙・evidence 提示形。領域名詞（市場・金策等）の唯一の住処。

contract（提案。名は仮）:

- `HootObservationSource { scopePrefix; observe(scope, deps): Promise<SourceSnapshot>; }` — core は snapshot を opaque な観測記録として扱い、lifecycle には fingerprint と観測時刻だけを要求する。
- core は class 固有 client を import しない。source 登録は `createHootLoop(deps)` の deps 注入 pattern で assembly 時に行う。
- `DiscoveryPlugin` の target 検証は plugin が行い、core は受理された target にだけ `maxTargets` を適用する。plugin は redaction 用の秘密値を提供するが、core はその値をログ・state に保存しない。`PluginObservation.observedAt` は collect 時刻を保持し、assemble 時刻に置き換えない。
- GitHub class は最初の plugin として同 contract へ retrofit する（挙動変更なし）。

## 不変の境界

- plugin のデフォルト外部 side effect は read-only。write・credential 使用・アカウント作成は plugin の既定スコープ外で、ユーザー明示承認による opt-in のみ。credential の値は HOOT state に保存しない。
- gate は全 class に等しく有効: proposal の人間 resolve、inject gate。自律実行の上限は agent instruction 側 policy（Draft PR）として不変。
- Project・issue 本文は privilege ではない。本文の内容によって実行権限や承認状態が上がらない。
- consumer 側の判断手順（候補を消費する agent が自有する審査手順等）は core の政策にしない。core は class 中立の gate だけを持つ。

## 移行と削除

1. GitHub retrofit: contract への適合のみ。fingerprint 出力・snapshot reduce の挙動は変更しない。既存 test がそのまま通ることが合格条件。（実装: PR #98。scope 解析 `parseDiscoveryScope`・`pluginTargetsOf`、contract `DiscoveryPlugin`（`plugin.ts`）、GitHub adapter（`github-plugin.ts`）、`createHootLoop` deps 注入。evidence snapshot と prompt の observation 描画は第 2 class の snapshot 設計確定まで GitHub 形のままで残す — 受け入れ条件 1「同一 fingerprint 出力で既存 test が通る」を優先するため）
2. 第 2 の class（市場調査 plugin 案）は `docs/spec/market-research-plugin.md`。source 群の確定前に core へ実装しない。
3. 第 2 の class 確定前に新しい抽象機構を作らない（deps 注入で registration が可能な現状 shape を優先。最小対応）。

## 受け入れ条件（class 中立）

1. GitHub retrofit 後、既存 observe / tick の test が同一 fingerprint 出力で通る。
2. fixture のみの dummy source が core 編集なしで observe → precheck → proposal 経路を通る（test で示す）。
3. plugin 失敗は `safeObserve` と同型の failure path にとどまり、tick が停止しない。
4. core（`src/hoot/` の lifecycle 部分）が class 固有 client を import しない構造を code review で確認できる。

## 未決

- contract の確定名: `DiscoveryPlugin`（`plugin.ts`）として実装済み。snapshot の opaque 性（class 固有 payload を state へ opaque に保持する形）は第 2 class の snapshot 迁移で決める。現状の state 検証は GitHub 形の strict validation で、opaque 化は検証の厳密さを緩める方向になるため、retrofit PR では行わない。
- GitHub retrofit の実施順: source 群の確定を待たない独立 chore として実施（PR #98）。
- class 語彙の grep 強制を test にするか否か（現状は review 基準）。
