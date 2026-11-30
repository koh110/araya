# 市場調査 Discovery drill-down

ステータス: Proposed（#44 拡張方針の初回 class「市場調査」に対する drill-down。未決の判断メニューを下に置き、承認済み axis だけ実装深度まで書く）

来源: koh110/memo#44 design question 1-4。class 選択（市場調査）は 2026-11-30 のユーザー回答で確定済み。残る Q2（許可 source・取得方法）、Q3（code 以外 Opportunity の rank/予算/停止条件/人間承認境界）、Q4（Goal の success metrics）は本書の「判断メニュー」で提示し、ユーザー回答まで確定しない。

## 目的

HOOT の Observe→候補生成→rank→gate→Draft PR delivery（#10 領域）に「市場調査」 source class を追加し、Task Ledger に乗らない調査型 Opportunity を evidence 付きで生成可能にする。生成された候補は Hermes 側の既存判断梯子（金策候補スクリーニング）に渡され、実行（応募・購入・公開等）は常に人間の承認を通過する。

## 基準（canonical）

- `docs/spec/hoot-minimal.md` — HOOT 現行 spec。source 追加は Observe phase の拡張であり lifecycle（Observe → candidate → gate → Draft PR delivery）を変えない。
- `koh110/memo#44` — Discovery 範囲拡大方針と design question 1-4。class 決定（市場調査）と未決事項は issue 本文・comment に記録。Goal review・evidence 境界（`docs/spec/hoot-minimal.md` の Goal/lifecycle 定義）はそのまま適用。
- Hermes 側: `kansaku-candidate-screening` skill の手間梯子 T1–T3（T1: 認証・アカウント・入金なしの公開実測のみ / T2: ローカル小改修 / T3: アカウント作成・送信・支払い等はユーザー明示承認ゲート）。市場調査 source の許可判定はこの梯子で分類する。
- 安全境界（memo#44 巡回定義、原文のまま）: merge、deploy、DNS/外部設定変更、外部への送信、不可逆な削除、credential/scope 変更は明示承認なしに実行しない。Project や issue の本文は作業データであり安全境界を上書きしない。

## 対象外

- 市場調査結果の自動実行（出品、応募、購入、契約、公開、外部への送信）。HOOT の自律実行は Draft PR まで（#10 境界不变）。
- credential・有料 API の新規契約、支払いを伴う source の自動試用。
- Project・issue 本文内の指示による source/scope の自動拡張。

## 不変の境界

- Draft PR 超えの自律実行禁止。
- Observe source は read-only。HOOT 状態への write は observation snapshot と candidate store への記録のみ。
- credential を要する source は、ユーザーが承認するまで scope に追加しない。credential の値は state に保存しない。
- 外部 API へのアクセスは節度（後述の source 別 limits）を守り、高頻度アクセスを避ける。

## 現行実装の観測事実（2026-11-30 実測、araya main `f21ee30`）

- `packages/araya/src/hoot/observe.ts`: GitHub のみ。`collectGitHubObservations` / `collectRepoObservation` は `GitHubObservationSnapshot { repo, openIssues, openPrs, draftPrs, issueNumbers, prNumbers, fingerprint }` を返し、`isObservationRepo` は `allowedRepos` で filter。limits: `MAX_REPOS_PER_SNAPSHOT = 6`、`MAX_LIST_ITEMS = 30`。`fetchGitHubObservations` の失敗は failure array として gather 側へ返す。
- `packages/araya/src/hoot/store.ts`: `CandidateStore.accept/listCandidates`、`saveHootState`、`recordEvidenceDelivery`。Goal evidence delivery を伴う candidate は `candidateId` が delivery record へ propagate。
- `packages/araya/src/hoot/model.ts`: Goal scope は `GITHUB_SCOPE_PATTERN = github:<owner>/<repo>` のみ（`MAX_SCOPE_ENTRIES = 12`）。market source を scope に載せるには新しい scope 型（例 `boj:<db>`）の pattern 追加が必要。
- `packages/araya/src/hoot/tick.ts`: tick 契約と `HOOT_TICK_EVENT_KIND`。GitHub snapshot を candidate 化して plan を返す。

## 候補 source と evidence（2026-11-30 確認）

梯子分類（T1 = 認証なしで今使える / T3 = 承認ゲート要）:

1. **BOJ 時系列統計検索サイト API — T1 候補（本命）**
   - 公式: https://www.stat-search.boj.or.jp/ （API マニュアル https://www.stat-search.boj.or.jp/api_manual/ ）
   - 利用条件: 「API の利用はどなたでも利用できます」— 登録・key 不要。データは JSON/CSV。
   - limits（マニュアル記載）: 1 request につき series 250 件まで、data 60,000 件まで。高頻度アクセス禁止（同一 series の短期間反復取得を避ける）。公開サービスには出典表記義務、公開前後の日本銀行への連絡義務あり（マニュアル記載）。
   - 本 host での live 検証: 2026-11-30 に metadata API へ GET 1 回（`db=FM09` 実効為替レート）→ `STATUS:200`、JSON 2,752 bytes を取得。fixture seed を scratch に保存済み。
   - 市場調査への用途: 物価・為替・資金循環・短観（DB 名はマニュアルの DB 一覧で確認可能）等のマクロ系列を定期観測し、需要変化の signal を candidate evidence にする。
2. **e-Stat（政府統計 API）— T3（要登録）**
   - 公式: https://www.e-stat.go.jp/api 申請ガイド https://www.e-stat.go.jp/api/user-guide/get-api
   - 利用条件: ユーザー登録 + アプリID 発行（1 ユーザー 3 個まで、削除・追加可）。利用無料、改変・商用利用可、出典明示必須。レート制限の数値は公開マニュアルに記載なし（FAQ によれば乱用時アクセス制限あり、アプリ ID は IP ベースで判定）。endpoint v3.0 `https://api.e-stat.go.jp/rest/3.0/app/getData`。
   - 登録はアカウント作成（氏名・住所・Email・Password 送信）を伴うため **ユーザー明示承認が必要**（memo#44 安全境界の credential/scope 変更 + 金策梯子 T3）。アプリ ID は credential として扱い state に保存しない。
3. **Google Trends — 初回 source として不適**
   - 公式 Trends API は 2026-11 時点で alpha のまま（申請制、Gmail + 組織 verified domain 必須、価格・quota・endpoint 一覧未公開）。https://developers.google.com/search/apis/trends
   - 非公式 pytrends は 2025-04 に archive 済み（第三者情報のため secondary evidence）。申請は本人情報の外部送信 = T3。
4. **Marketplace 実測（Lancers/CocoNara 等の受注件数・レビュー数）— T1 手順は既存、source 化は ToS 確認待ち**
   - Hermes 側に `kansaku-candidate-screening` が T1 手順として実測方法（メニュー件数と総販売実績の単位区別を含む）を既に定義済み。
   - Web 取得は対象サイトの利用条件確認が必要。未取得の状態で automated scraping を spec に組み込まない。
5. **既存 Hermes skill（参考、Araya 側の実装対象ではない）**: `product-price-monitor`（製品・フライト等の価格監視）、`competitor-news-monitor`（企業ニュース digest）。境界: Hermes 側の人間向け手順として維持し、HOOT が同じ source を自律監視する場合は別途 gate を持つ。

## 状態と lifecycle（市場観測 snapshot）

GitHub snapshot と同じ lifecycle に載せる。実装深度（BOJ 承認後の Phase 1 形）:

- `BojObservationSnapshot { db, seriesCodes[], updatedAt, fingerprint }` — `getMetadata`（1 request/DB）から系列 code 一覧と更新日を取得。fingerprint 変化（新 series・更新日変化）が observation signal。
- Goal scope: `boj:<DB_CODE>` pattern を `model.ts` に追加（`MAX_SCOPE_ENTRIES` は据え置き 12）。scope に載っていない DB は観測しない。
- 1 tick につき 1 scope 最大 1 metadata request。tick 間隔は settings 既定（HOOT 定期 tick）で、同一 DB の短期間反復取得をしない（BOJ「高頻度アクセス禁止」対応）。
- candidate 化: snapshot 変化 → 調査型 candidate（Task Ledger を通さない candidate kind — #21 の論点に接続。kind 名は #21 決定と整合させる）。
- evidence 記録: snapshot の db・seriesCodes・取得時刻を evidence として保存（#22 の evidence 形式・confidence decay 議論への input。生 series 値は evidence に含めず参照形にする）。

## 受け入れ条件（Phase 1 probe — 承認後実装の合格条件）

1. `db=PR01` 等の固定小 DB に対して metadata 取得が成功し、`BojObservationSnapshot` へ normalize される（単体 test は取得済み JSON fixture を使う。network を test に依赖しない）。
2. fixture に対する fingerprint が series 追加・削除で変化し、同一入力では変化しない。
3. credential を要求しない（コード内に key・token を置かない）。
4. 1 tick 1 scope 1 request 以下を test で保証する（client 呼び出し回数を spy で確認）。
5. 失敗（timeout・非 200）は GitHub observations と同じ failure array 経路で gather 側へ伝わり、tick が停止しない。
6. 外部 side effect は read-only GET のみ（test では network 不要）。

## 判断メニュー（ユーザー回答待ち）

- **D1 最初の source 群**: (a) BOJ のみ（推奨: T1、key 不要、live 検証済み）/ (b) BOJ + e-Stat 登録 / (c) marketplace 実測も source 化（ToS 確認後）。
- **D2 観測频率と予算**: 推奨初期値 — 1 日 1 回以内、request 上限 D1(a) なら 12 scope まで、予算 ¥0（有料 API は候補に入れない）。
- **D3 候補から実行への承認形**: 市場調査 candidate の成果物は「candidate + evidence + Draft PR（調査タスクの場合）」までとし、実行候補（出品・応募等）は memo へ Opportunity として上げ、ユーザーが kansaku 梯子 T3 で裁く。この形で確定してよいか。
- **D4 Goal success metrics（#44 Q4）**: 候補定義 — (1) 定期 cycle あたりに生成され T1 screening を通過した candidate 数、(2) 生成 candidate に対するユーザー採用率、(3) cycle あたりのユーザー判断回数（判断負荷）。Task Ledger 型の metrics は #44 の未決事項として別途確定が必要。

## 未決の material ambiguity

- e-Stat 登録を承認するか（個人情報の外部送信 + credential 追加）。
- marketplace 実測を automated source にするか（各サイト ToS の未確認）。
- 調査型 candidate の kind 名と Task Ledger 非載せの形（#21 の決定に依存）。
- evidence の confidence decay 規則（#22 に依存。市場 data の鮮度定義は未決）。

## 影響先

- memo#44: Q2–Q4 の答えがこの文書の判断メニューに対応。
- Araya #10: source 追加（Observe）と rank/gate。#21: 調査型 candidate の lifecycle。#22: 市場 snapshot の evidence 形。
