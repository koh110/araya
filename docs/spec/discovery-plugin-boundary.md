# Discovery plugin boundary drill-down

ステータス: Accepted（2026-12-01 に repo owner が実装前提として確定）。前提となった設計判断（2026-11-30）: 「Discovery は概念で、機会 class は plugin として実装する。金策等の領域名詞がプラットフォーム core に漏れるのは望ましくない」

背景: Discovery の観測対象を GitHub 観測から拡張する方針の drill-down。lifecycle の参照先（本リポジトリ）: #10（Goal-driven Autonomous Discovery / Evaluation Loop）、#21（Wakeup と Task 完了イベント駆動の Decision Loop）、#22（共有 State・Memory・Evidence）。

## 目的

Discovery の概念（lifecycle・gate・state）と機会 class の実装（source・評価語彙）を分離し、Araya core を class 依存の領域名詞（市場、金策等）が現れない形にする。class 追加が core 編集を必要としない形を基準にする。

## 実測事実（araya main `f21ee30` で測定）

注記: 本 PR の初回 commit `134d7da` は旧 main `b4d4b33` 時点の計測で、`GitHubObservationSnapshot`・`CandidateStore`・`MAX_REPOS_PER_SNAPSHOT` を挙げていた。これらは `f21ee30` では存在せず、本節が置き換える。

- `packages/araya/src/loop/observe.ts`: `LoopRepoObservation`（`fingerprint: string | null`）、`LoopObservation`、`isObservationRepo`、`collectGitHubObservations`、`observationSnapshotOf`。観測は runCommand 経由の `gh` CLI（`gh pr list`・listJson）で、専用 REST client はない。fingerprint は「open 件数・item number 集合・最新 updatedAt・draft 数」のみ（title を含まない — observe.ts 内コメント）。`observationSnapshotOf` は open 件数・number list・fingerprint・観測時刻へ reduce する。
- `packages/araya/src/loop/tick.ts`: `LOOP_TICK_POLL_MS = 60_000`。`safeObserve` が `githubReposOf(goals)` → `collectGitHubObservations` を直接呼び、失敗時は `{ collectedAt, repos: [] }`。fingerprint は precheck（#21「変化がなければ LLM を呼ばない」）の根拠。loop は `createLoop(deps)` の deps 注入形。
- `packages/araya/src/loop/model.ts`: Goal scope は `GITHUB_SCOPE_PATTERN = github:<owner>/<repo>` のみ。`LoopProposal`・`proposals`、inject key `loop-inject:<proposalKey>:<n>`、`proposalTtlHours`、`MAX_GOAL_EVIDENCE_DELIVERIES = 3`。
  - 拡張（wildcard）: class 中立の target grammar（`DISCOVERY_SCOPE_TARGET_PATTERN`）は `<pluginId>:<target>` で `*` を受理する。GitHub plugin は `owner/*` wildcard を受理し、`gh repo list <owner>`（`--limit` は `OBSERVATION_REPOS_MAX` と同数、`--json name,isPrivate,archivedAt`）で展開する。archived を除き repo 名昇順・決定的。明示指定 repo を優先し、dedupe した残り枠（`OBSERVATION_REPOS_MAX = 6`）まで採用する。展開失敗・truncation は既存 gap 形式（`expansion failed:` / `expansion truncated:`）で記録し、観測全体は失敗させない。snapshot に載るのは展開後の実 repo（`owner/repo`）であり、wildcard target 自身は載らない。
- `packages/araya/src/loop/store.ts`: lifecycle 実関数 — `updateLoopState`、`setGoal`/`setGoalStatus`/`purgeGoal`、`recordLoopRun`、`upsertProposal`/`takeProposalReminder`/`resolveProposal`、`enqueueLoopInject`/`takePendingInject`/`finishLoopInject`（skip 理由: `cooldown | daily_limit | auto_dispatch_off | already_pending`）、`goalEvidenceOf`、`recordLoopDigest`。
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

- `LoopObservationSource { scopePrefix; observe(scope, deps): Promise<SourceSnapshot>; }` — core は snapshot を opaque な観測記録として扱い、lifecycle には fingerprint と観測時刻だけを要求する。
- core は class 固有 client を import しない。source 登録は `createLoop(deps)` の deps 注入 pattern で assembly 時に行う。
- `DiscoveryPlugin` の target 検証は plugin が行い、core は受理された target にだけ `maxTargets` を適用する。受理済みでも上限外で今回未観測の target は、観測失敗の `null` と区別した安定 `unknown` として fingerprint に残し、既存 GitHub hash の対象列を維持する。未登録・拒否された scope は fingerprint に含めない。
- plugin secret 配列は host が index ごとに読み、初回取得・collect 後・assemble 後のいずれも、途中の要素読み取りが失敗しても既に読み取った値を failure path と occurrence-wide redaction に保持する。core は collect の成功・失敗直後に秘密値を再取得し、以前に取得した値を後の再取得で失わない。`assemble` の直前にも秘密値を再取得し、core は occurrence 内の全 plugin が collect 段階で申告した秘密値を集約してから観測値を伏せ字化し、plugin に assemble 入力として渡す。元の文字列を伏せ字化前に変更・正規化・切り詰めない。Collect failure fallback target/gap は元の文字列で保持し、target と gap を最終的に連結した後で occurrence-wide redaction を行う。fingerprint と内部照合 target は表示 redaction 前の host-owned 値を使う。gap・observation・snapshot の文字列値は prompt/state の前に redaction し、prompt 全体と occurrence の全観測結果にも、その occurrence で対象 scope を持つ全 plugin が申告した秘密値の集合を適用する。target を全件拒否した plugin の秘密値も保持し、別 plugin の gap・observation・failure log からの漏えいも防ぐ。値の切り詰めより先に秘密値を redaction する。これにより collect 後に初めて申告された値が goal の scope・objective・constraints 等に含まれる場合も漏らさない。redaction 後の snapshot が schema を満たさない場合は保存しない。`assemble` 前に集積した秘密値は、`assemble` が失敗した場合も保持して gap・state・log の redaction に使う。例外文は未申告 secret を含み得るため転記せず、失敗 phase の一般メッセージだけを記録する。core は observation の公開フィールドをコピーして immutable にし、そのコピーを `assemble` へ渡す。
- assemble の前に対象 scope を持つ全 plugin の secret を再取得する。`skipAssembly`（対象全件拒否）も除外しない。最初の assemble は同一の事前 secret 集合で伏字化した immutable copy を全 plugin に渡す。assemble 後に集合が増えた場合は、host-owned raw observations から view-producing plugin を最大3 pass 再 assemble し、増分が止まった pass の view だけを採用する。収束しない場合は view を破棄し generic failure に倒す。retry assemble が throw した plugin は即座に generic failure とし、再取得できた secret を保持する。failure gap は plugin ごとの gap に埋め込まず、occurrence 全体で collect gap より先に保存する。対象名の prefix を付けずに固定文言を記録し、gap 件数・文字数の上限でも failure reason が失われないようにする。`null` view は正常結果であり、raw fingerprint を失敗扱いにしない。したがって assemble は副作用なしの決定的変換でなければならない。返却 view は最終集合で redaction し、空白正規化後にも再照合する。host-owned raw observation は状態比較と最終 gap 生成用に保持する。
- `LoopRun.observedRepos` は件数を `MAX_SCOPE_ENTRIES` 以下にするだけでなく、各要素も空白のみでなく `MAX_SCOPE_CHARS` 以下であることを確認してから記録する。
- core は plugin に渡す `PluginContext` を immutable にし、plugin の処理が host の時刻・環境・command dependency を差し替えられないようにする。plugin 由来配列は host-owned copy にしてから、後続処理で参照する。
- 組み込み GitHub adapter の 16 桁 lowercase hex と未観測/失敗 sentinel は旧 hash byte 列を維持する。それ以外は tuple JSON で表し、`null` と literal `unknown` を区別する。tuple には観測状態も含め、観測失敗と上限外の未観測を区別する。`PluginObservation.observedAt` は collect 時刻を保持し、assemble 時刻に置き換えない。
- GitHub class は最初の plugin として同 contract へ retrofit する（挙動変更なし）。

## 不変の境界

- plugin のデフォルト外部 side effect は read-only。write・credential 使用・アカウント作成は plugin の既定スコープ外で、ユーザー明示承認による opt-in のみ。credential の値は loop state に保存しない。
- gate は全 class に等しく有効: proposal の人間 resolve、inject gate。自律実行の上限は agent instruction 側 policy（Draft PR）として不変。
- Project・issue 本文は privilege ではない。本文の内容によって実行権限や承認状態が上がらない。
- consumer 側の判断手順（候補を消費する agent が自有する審査手順等）は core の政策にしない。core は class 中立の gate だけを持つ。

## 移行と削除

1. GitHub retrofit: contract への適合のみ。fingerprint 出力・snapshot reduce の挙動は変更しない。既存 test がそのまま通ることが合格条件。（実装: PR #98。scope 解析 `parseDiscoveryScope`・`pluginTargetsOf`、contract `DiscoveryPlugin`（`plugin.ts`）、GitHub adapter（`github-plugin.ts`）、`createLoop` deps 注入。evidence snapshot と prompt の observation 描画は第 2 class の snapshot 設計確定まで GitHub 形のままで残す — 受け入れ条件 1「同一 fingerprint 出力で既存 test が通る」を優先するため）
2. 第 2 の class（市場調査 plugin 案）は `docs/spec/market-research-plugin.md`。source 群の確定前に core へ実装しない。
3. 第 2 の class 確定前に新しい抽象機構を作らない（deps 注入で registration が可能な現状 shape を優先。最小対応）。

## 受け入れ条件（class 中立）

1. GitHub retrofit 後、既存 observe / tick の test が同一 fingerprint 出力で通る。
2. fixture のみの dummy source が core 編集なしで observe → precheck → proposal 経路を通る（test で示す）。
3. plugin 失敗は `safeObserve` と同型の failure path にとどまり、tick が停止しない。
4. core（`src/loop/` の lifecycle 部分）が class 固有 client を import しない構造を code review で確認できる。

## 未決

- contract の確定名: `DiscoveryPlugin`（`plugin.ts`）として実装済み。snapshot の opaque 性（class 固有 payload を state へ opaque に保持する形）は第 2 class の snapshot 迁移で決める。現状の state 検証は GitHub 形の strict validation で、opaque 化は検証の厳密さを緩める方向になるため、retrofit PR では行わない。
- GitHub retrofit の実施順: source 群の確定を待たない独立 chore として実施（PR #98）。
- class 語彙の grep 強制を test にするか否か（現状は review 基準）。
