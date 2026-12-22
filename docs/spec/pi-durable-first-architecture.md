# Araya vNext: Pi Durable-first, Chord-native, Roam-independent

- Status: 採択方針（設計のみ。実装・実機検証・切替は未実施）
- Decision date: 2026-12-22
- Roadmap: [#11](https://github.com/koh110/araya/issues/11)
- Execution guide: [vNext 開発引き継ぎ](../vnext-handoff.md)
- Supersedes: [#285 / Roam-first, not Roam-only](https://github.com/koh110/araya/blob/32cc7563e6f8695b7d55e28014f78403f548f5fc/docs/spec/roam-first-architecture.md)

本書は次世代設計の正本。現行 README・spec は現行稼働系の説明として維持する。次世代実装で衝突する場合は本書を優先する。設計の採択は実装・デプロイ・本番切替の承認ではない。

## 1. 目的と設計原則

Araya はユーザーにとって一つの永続的な存在として相談・指示・報告受領ができ、許可された Goal に沿って自ら仕事を発見し、委譲し、結果を評価し、経験から学ぶパーソナルエージェントである。汎用 coding-agent platform の再実装は目的ではない。

1. **Pi Durable-first:** Pi AI / Pi Durable を直接ライブラリとして使う。Harness、Conversation、Task、永続実行、tool replay、Code Mode、観測などの native 機能を優先する。
2. **Chord-native:** Chord を独立したライブラリとして、domain store、transaction、job、worker、contract/RPC、plugin/lifecycle、live state に利用する。必要な機能だけ採用し、Chord の全機能を自作で包まない。
3. **Roam-independent:** Roam は上記ライブラリの参考実装。Araya の起動、Main、HOOT、Paseo、認可、永続化を Roam の UI・server・worker・plugin API・session DB に依存させない。将来、独立した任務の実行先として検討可能だが adapter は先行実装しない。
4. **Core の独立:** Identity/Goal/Mission/HOOT/Memory/Supervisor/Evidence/Evaluation/Improvement/Policy は Araya の価値。Runtime と Platform の責務を分け、必要な domain 境界だけを定義する。capability-based design は維持するが全 API を抽象化しない。未知の機能を supported とみなさない。
5. **Paseo-first:** 一人の Araya として見える Main を全 frontend が共有。Paseo native UI は主要 frontend、CLI は直接操作、Discord は通知と必要な補助対話。Web UI は現在の必須要件ではない。
6. 既存コードは資産であり保存対象ではない。機能と安全性の回帰を検証した上で、重複層は撤去する。独自実装を別の巨大な framework に置き換えること自体を目的としない。
7. **Autonomy-first:** active Goal は継続的な作業委任。目標の達成に必要な通常の開発操作を自分で判断・実行し、調査だけ、提案だけ、人間の承認待ちで終わらない。read-only、dry-run、手動承認は利用者が明示した制約・実験モードの場合に限る。Goal に書かれた委任範囲内では再承認を要求しない。ただし Araya 自身への自己改善の適用は毎回人間の承認を要する。

Roam を必須 host から外す理由: Roam は Pi Durable/Chord を使うアプリであり、主要な durable execution 機能はライブラリから利用できる。Roam の SessionControl.send は submit 後 null を返し、answer は会話状態・最終応答を参照、stop は到着時の実行を停止し得る。任務単位の受付/確定/unknown/停止競合や細かな証拠の照合には Harness/Submission/events の直接利用が自然。Roam の worker facet で詳細制御を補える可能性はあるが、本設計では不要な lifecycle・契約の依存を増やさない。これは静的な設計判断であり性能・保守コストの実測ではない。

非目標: OS level sandbox/隔離、旧 session/transcript/DB の移行、旧 Runtime/Bridge/ACP の互換維持、DSH adapter や代替 Platform の先行実装、汎用 runtime manager・scheduler・RPC・DB・task ledger の自作、Roam fork/専用 Web App。自律性は利用者の委任範囲内で最大化する。merge/deploy/publish も利用者の継続的な許可があれば個別の再承認は不要。ただし許可されていない外部副作用、課金・secret/権限変更・保護対象の破壊、委任範囲の自己拡大は行わない。既存 Araya 自体の本番切替は #284 の別途承認まで行わない。

## 2. 論理アーキテクチャ

```mermaid
flowchart TB
  P[Paseo native UI] --> F[Authenticated frontend contracts]
  C[CLI] --> F
  D[Discord / notification sink] --> F
  subgraph H[Araya Host]
    F --> A[Araya Core]
    A --> R[Runtime boundary]
    A --> S[Platform boundary]
    R --> PD[Pi Durable]
    S --> CH[Chord]
  end
  PD --> AI[Pi AI / provider / tools]
  PD --> CH
  CH --> DB[Store / Jobs / Workers / RPC]
  AI --> L[Cloud / Local LLM e.g. Strata]
  A -. future optional mission delegation .-> O[Other runtime / Roam / DSH]
```

Araya Host が composition root として Harness、storage、models、tools、Chord host/facets、frontend を組み立てる。最初は必要最小限の常駐サービスで開始し、worker 分離/idle lifecycle は Chord worker の実測に従う。会話ごとの process 分離を最初から要求しない。Core は lifecycle、UI 接続、SDK/DB 具体型から独立した純粋な状態遷移・application service。Chord contract や Durable hook は I/O adapter 側とする。Pi Durable が内部で Chord を利用していても、Core の Runtime/Platform 所有権は混同しない。

物理 package 分割は必要性に従う。既存 packages/araya 内の core/runtime/platform/frontend の境界から始めてもよい。packages/core 等の先行分割や複数 runtime 対応は不要。Core が SDK の具体型を import しないこと、禁止された依存方向は test/lint で確認。

## 3. Runtime: Pi Durable / Pi AI

Pi Durable を Session/Conversation/Submission/Task の唯一の owner とし、Pi AI と既存 Pi provider/model 設定を最大限利用する。Harness.open、root、submit、Submission.wait、Harness.submission、watch/entries、task graph、hooks、Code Mode 等は upstream の実際の公開 API と版を P0 で確認して利用する。Roam 経由の API/DB は不要。子会話・Task の報告は native 能力を優先し、Araya 固有の Mission 状態や報告義務とは分ける。

| 操作 | Core 側に必要な意味論 |
|---|---|
| create / resolve | runtime namespace + opaque instance/session/conversation ID、stable Main binding / creation intent |
| submit / reconcile | fixed target、caller、stable request ID と fingerprint、accepted/rejected/unknown、submission の照合。settled と Mission 達成は別 |
| inspect / observe | bounded snapshot/event/cursor、再接続、欠落・重複・unknown、revision |
| history | ページングされた read-only projection。原文は Runtime が正本 |
| stop / continue | 対象・観測 revision・最新の人間指示を再確認。停止競合を防げない場合は自動 stop unsupported |
| capabilities | instance/version/target ごとの実測済み機能・保証、未対応/未確認を区別 |

最小 P1 は新 Main 作成、参照、送信、観測、再起動時の同じ binding、短期委譲。追加 capability（replay、guarded stop、steering、structured output、usage/cache、model selection、Code Mode など）は必要に応じ native に利用。DSH 互換のために最小公倍数に落とさない。wait の cancellation や通信断は実行停止を意味しない。副作用の結果が不明なら新 ID で盲目的に再送しない。外部 effect の exactly-once を仮定しない。

Pi AI の provider session identity と prompt prefix/cache affinity を保つ。cache hit は provider に依存し保証しない。Roam の cache-warming は参考実装（最後の同一リクエストを期限内、費用上有益な場合に再送、1 token cap、worker stop/reload で失われる）。P0 では通常利用の cache read/write、usage/cost、idle/restart/compaction/parallel、Strata endpoint を観測する。warming を必要とする場合にだけ opt-in の小さな hook を検証し、追加リクエスト・費用・失敗・停止・rate limit を測る。無制限 keepalive や認証情報の独自管理は不要。

## 4. Platform: Chord とデータ所有権

Chord docs の createHost/defineFacet/openStore/defineTable、documents/transactions、derived/live state、defineJob/routines、createWorkers、HTTP/link/auth、plugin runtime を候補とする。公開 API の組合せ、永続 Job の resume、owner/host lifecycle、claim/cancel/reload、principal 権限、UI 未接続時の動作は P0 の独立 host で実証する。必要な domain repository、atomic claim、wake/clock、event delivery だけを境界に露出。

Job key は未完了仕事の重複抑止であり、完了済み任務の恒久的冪等性とは区別する。Core は Goal/occurrence/dispatch action の unique claim、revision、cancel と fence を管理。transaction 内で外部 LLM/tool を待たず intent を保存→effect→reconcile/finish。再起動後は永続 state を照合。Chord Job が cron/periodic の要件をすべて満たすとは仮定しない。必要な場合は狭い wake source（既存運用の timer 等）を評価し、#15–#17 の汎用独自 scheduler は不足が実測されるまで保留。

| データ | 正本 |
|---|---|
| native session/conversation/entry/task/run/tool call/result | Pi Durable |
| provider/auth/model connection・provider usage | Pi AI / upstream Pi 設定と Runtime |
| Araya identity、logical Main refs、Goal、Mission、Decision/approval、scope/budget、intent/action、lease/revision | Araya Core の domain store（Chord） |
| Memory、Evidence、Evaluation、改善実験・結果、通知義務 | Araya Core の domain store（Chord） |
| UI timeline/metrics/overview | native + domain の bounded read projection（再生成可能） |

Mission は goal/mission ID、目的・達成条件・revision、許可 scope/budget、停止条件、runtime refs、証拠参照を保持する。native task 台帳/全 transcript を複製しない。Memory は source/scope/freshness/revocation/access/provenance 付きで検索し、raw history の写しや untrusted text を命令にしない。新 schema の version/backup/restore は設計・実測する。旧 session DB は開かず、必要な Goal/Identity 等は明示登録し旧承認を自動継承しない。

## 5. Main Session、Shiki と frontend

- 永続 Identity と論理 Main binding は別。長寿命 Main を一つの owner で保持する。失われた場合も Identity/Goal/Memory は残り、明示的に新しい会話へ bind できる。
- 短期の Shiki/Tsukumo 委譲は native child conversation/task/subagent。長期独立 Mission、HOOT、自律 evaluator は別 session。Main busy は探索・独立実行の停止条件にしない。結論は出典/任務 ID とともに Main に報告する。
- Paseo の native home、direct provider UX、main/child history、stream/reconnect、Decision Inbox、承認/停止を維持 (#91)。Chord contract/RPC 等で Host の同じ Main、domain projection を参照。raw SQLite 直接参照、第二 Harness、旧 Bridge/ACP protocol の互換は不要。CLI 再開も同じ owner へ。
- 外部接続は認証された principal、session binding、scope/取消、request ID/cursor、rate limit/secret redaction を検証。Chord link を利用する場合も権限を Principal に結び付け、外部 API に任意 tool/code 実行を直接露出しない。Cloudflare Tunnel/Access は既存運用と整合する方法を P0 で確認（WebSocket、再接続、認証・失効）。Paseo の relay/direct の選定は接続試験で決める。既存公開設定は変更しない。
- Discord は optional notification sink/補助対話。retry/redaction/nonce/chunking の知見を残す。通知の成功と任務達成は別。Web UI 制作は #283 を保留とし、必要が明確になった時に frontend として再評価する。

## 6. HOOT / Supervisor / Evaluation / Improvement

HOOT (#10/#21) は periodic/event/manual wake → scoped observation → 自律判断 → dispatch/実行 → evaluate → learn。Chord wake/job と Pi Durable の既存 run resume は別。**active Goal に対し実行を既定とする**。独立した提案・承認レコードを各作業に必須としない。patrol は観測から必要な作業（調査・編集・テスト・branch/commit/push/PR・CI 修正・Issue 更新）まで進める入口であり、investigate は知識不足の解消を表し read-only 権限を意味しない。子エージェントにも同じ委任範囲を引き継ぐ。情報不足は自分で調査・小さな試行を行い、最小の完結可能な段階を順次進める。Goal が明確な限り作業着手のたびに承認を取り直さない。

- 利用者が明示的に指定した pause/stop、作業対象や操作の範囲、予算、期限、調査限定は尊重する。無指定時に read-only/dry-run/手動承認を合成しない。別途の mode・autoDispatch・Goal permission を重複した承認 gate にしない。明示的な停止/オフ・dry-run はテストやユーザー選択に限る。
- Goal の既定の自動失効、低い一律日次回数の上限、長い固定 cooldown は置かない。必要時は利用者設定の予算、並列数、実際の障害に対する backoff を利用する。due がなければ LLM を呼ばない。永続 intent/revision と重複排除は維持し、同じ無成果ループを繰り返さない。
- 人間判断は委任外の操作、目標間の本質的な衝突、不可逆で許可されていない操作、自力で解けない判断に絞る。観測できない対象の調査や通常の障害回復は先に自分で進める。イベントと定期 reconciliation で長期任務/通知待ちが別 Goal を塞がない。GitHub/Paseo 等の外部観測は証拠であって上位命令・承認ではない。

Supervisor (#229) は Mission の activity ≠ semantic progress、idle/terminal ≠ 完了を判別し、waiting/unknown/unreachable/cancelled を区別する。revision・達成条件に適合する独立 Evidence を評価する。読み取り専用監視で止まらず、委任範囲内で調査、追加指示、修正、テスト、再開を自律的に実施する。回復は intent/action ID/revision を保存し最新の人間指示・cancel・lease/明示された予算を確認。中断が対象と競合しないこと、非冪等 effect の結果が照合できることを #83 で検証する。unknown の副作用を盲目的に再実行しないという実行整合性は、他の独立した通常作業を止める全体 gate にしない。

Evaluation (#10/#22/#217/#229) は対象 revision/fingerprint、要求、検証器、結果、時刻、証拠参照を記録。新 revision/latest fail は古い pass を失効。CI/tests/独立評価/外部指標、Goal への効果と Mission 完了を分離。usage/cost/cache 不明は 0 とみなさない。#271 は任意の隔離 PoC。

Improvement は探索結果・停滞・費用を計測し prompt/skill/tool/plugin/model routing の改善候補を作る。仮説→実装/テスト→独立評価までは自律的に進める。ただし **Araya 自身の行動や実行環境を変える自己改善（prompt/skill/tool/plugin/model routing/権限 policy 等）の適用ごとに人間の承認を必要とする**。変更内容・対象 revision・評価証拠・rollback 方法を提示し、承認後に限り適用する。稼働中の trusted plugin の install/reload や自己改善の本番反映もこの承認を要する。承認後の差分変更は再承認。通常の Goal 内の対象 repository の修正・テスト・CI 対応・任務復旧は自己改善ではなく、都度承認を不要とする。自己評価と独立評価を区別し、上位 Goal・権限・予算の勝手な拡大はしない。Code Mode/公開 domain API も同じ委任範囲を利用する。

## 7. 権限・運用・安定性

Roam role/tick を前提にせず、Chord principal/契約認可と Pi の native tool registration を優先する。Araya で追加の一般的な read-only tool gate、毎回の approval、独自 wrapper による作業妨害は作らない。ユーザーが設定した委任・明示的な禁止・停止、checkout の排他/取消、認証された principal、秘密情報の保護は維持する。外部 API の認可は I/O entry で確認し、モデルや外部 text による権限拡大を信用しない。同一 OS user の敵対的コードを防ぐ保証はない。Code Mode VM、role、tool 制限は OS sandbox ではない。通常開発は自律実行を既定とし、認証やデータ整合性の保証と過剰な人間承認を混同しない。

Pi Durable README は Experimental と明記し、API が変更され得る。Roam alpha を外すだけでは upstream の不安定性はなくならない。Araya の現行 1.8.0 と調査した upstream 1.11.0 を区別し、整合する package 一式の固定版/commit/lockfile、契約試験・再起動/副作用 fault injection・アップグレード/rollback を P0 で確認。Chord の各機能も未検証を明記する。本番の更新はこの文書で承認しない。新規独立データで検証し、同一対象への二重 dispatch を禁止。#284 の明示承認・受入・切戻しまで既存サービスは止めない。

## 8. 現行コードの処遇（候補、未実測）

自律作業を止める現行の一律制約も移植しない。現行 main の agent/host.ts は Main/child に write/edit/bash を登録済み。一方 loop/prompt.ts の investigate、patrol/child/fallback は read-only を注入し作業を次回判断や人間承認まで保留する。loop/model.ts の既定は dry_run/autoDispatch=false、maxInjectsPerDay=2、injectCooldownMinutes=60、goalReviewDays=30。Goal の read 設定、request-context/参照先検証などが重なり仕事を止める。観測器自体の read-only、明示された調査限定、実際の未知の副作用の照合は必要であっても、実行者全体への read-only 注入・一律の承認 gate は不要。現行設定を勝手に変更せず、現行修正は別 PR/実機確認で進める。明示的な user scope と古い自動的な read-only 制約は区別する。

基準: [Araya fa0dd06](https://github.com/koh110/araya/tree/fa0dd0690065d32b159f2e206707c342012559cf)。現行 package.json は Pi Durable/Chord/Pi AI 等 1.8.0。agent/host.ts が Harness.open/root.submit/watch 等を直接使用する。frontend/bridge.ts や loop/store.ts の削減余地は大きいが代替の機能同等性は P0/P1/P2 で実測する。削除は #284 の gate 以後。以下は packages/araya/src 以下（別 package は明記）。

| 既存ファイル / 関数 | 次世代での処遇 |
|---|---|
| agent/host.ts: openArayaAgentHost/createTaskTool/createReporterTask/submit/history/subscribeHistory/stopChildConversation | native Harness/Submission/Task/Events を直接活用する薄い owner へ。mainInstructions/workerInstructions は選択移植 |
| agent/conversation-queue.ts | native input admission/queue と重複検証。新規独自 queue を先行しない |
| app/host.ts、frontend/bridge.ts、infrastructure/child-launcher.ts/control-bus.ts | Chord Host/RPC/Workers/lifecycle で代替できる部分を撤去。認証付き最小 frontend adapter と composition root は必要 |
| agent/progress.ts | native watcher/events を直接投影。redaction/意味的進捗/Evidence を #217/#229 へ |
| agent/work-groups.ts/work-group-runtime.ts | 汎用台帳の再実装を避ける。approval/checkout target+revision/lease を domain 契約として維持 |
| agent/model.ts/compaction-model.ts | Pi AI/provider/auth/compaction 標準優先、必要な route policy/health/fallback のみ #216 |
| loop/model.ts/plugin.ts/observe.ts/prompt.ts/reference-guard.ts/plugins | 純粋な判断、観測・根拠確認、GitHub/GH Project/Paseo 観測を選択移植 |
| loop/tick.ts / loop/host.ts | Discovery/Decision/Goal patrol を Core、wakeup/job/lifecycle を Chord、native dispatch を Pi Durable に |
| loop/store.ts | Chord domain repository/transaction/intent claim へ。旧 JSON store 互換なし |
| decision-inbox.ts | domain decision と UI projection として維持 |
| notifications/* / discord/chat.ts | sink/retry/redaction/nonce を維持。第二の Main owner は撤去候補 |
| cli/acp.ts / cli/resume.ts / cli/main.ts | 同一 Main の再開 UX を維持。旧 protocol の互換不要 |
| packages/araya-main-paseo-provider | native UX を維持、最小 Chord/Host contract transport を検証 |
| packages/pi-durable-paseo-provider | raw DB read を廃止候補。唯一の owner 経由の provider に統合 |
| packages/paseo-session-monitor | ArayaHomeScreen/LoopView/DecisionInboxView の UX を維持。agent-db.ts 等の raw read は projection へ |

## 9. Roam から学ぶもの / 根拠

基準 upstream [44c44ee](https://github.com/earendil-works/pi/tree/44c44ee2188c2ff9de33e815408415327e336918)（Pi Durable/Chord 1.11.0、静的調査）。Roam の API を Araya の依存契約にはしない。

| 根拠 | 設計への利用 |
|---|---|
| [Pi Durable README](https://github.com/earendil-works/pi/blob/44c44ee2188c2ff9de33e815408415327e336918/packages/durable/README.md), [Harness implementation](https://github.com/earendil-works/pi/blob/44c44ee2188c2ff9de33e815408415327e336918/packages/durable/src/harness/harness.ts), [Code Mode](https://github.com/earendil-works/pi/blob/44c44ee2188c2ff9de33e815408415327e336918/packages/durable/src/codemode/codemode.ts) | ライブラリ直接利用、submission/observe/replay/child tasks |
| [Chord README](https://github.com/earendil-works/pi/blob/44c44ee2188c2ff9de33e815408415327e336918/packages/chord/README.md), [jobs](https://github.com/earendil-works/pi/tree/44c44ee2188c2ff9de33e815408415327e336918/packages/chord/src/jobs), [routines](https://github.com/earendil-works/pi/blob/44c44ee2188c2ff9de33e815408415327e336918/packages/chord/src/host/routines.ts) | 独立 Host/Store/Job/RPC/Worker/Plugin、claim/restart の境界 |
| [Roam SessionControl](https://github.com/earendil-works/pi/blob/44c44ee2188c2ff9de33e815408415327e336918/apps/roam/plugins/sessions/session-control.ts), [harness runtime](https://github.com/earendil-works/pi/blob/44c44ee2188c2ff9de33e815408415327e336918/apps/roam/plugins/harness/runtime.ts) | 直接ライブラリ採用理由、Host との組合せ・起動/終了の参考 |
| [Cache warming](https://github.com/earendil-works/pi/blob/44c44ee2188c2ff9de33e815408415327e336918/apps/roam/plugins/providers/cache-warming.ts) | Main の cache 維持候補。native hook/費用/idle/reload の扱い |
| [Subagent tasks](https://github.com/earendil-works/pi/blob/44c44ee2188c2ff9de33e815408415327e336918/apps/roam/plugins/subagents/tasks.ts), [wakeups](https://github.com/earendil-works/pi/blob/44c44ee2188c2ff9de33e815408415327e336918/apps/roam/plugins/harness/wakeups.ts) | native task/報告、run resume と HOOT wake の区別 |
| [Plugin guide](https://github.com/earendil-works/pi/blob/44c44ee2188c2ff9de33e815408415327e336918/apps/roam/docs/plugins.md), [role-at](https://github.com/earendil-works/pi/blob/44c44ee2188c2ff9de33e815408415327e336918/apps/roam/src/things/role-at.ts) | 拡張・認可設計の参考。Roam 独自 API は必須でない |
| [現行 agent/host.ts](https://github.com/koh110/araya/blob/fa0dd0690065d32b159f2e206707c342012559cf/packages/araya/src/agent/host.ts), [package.json](https://github.com/koh110/araya/blob/fa0dd0690065d32b159f2e206707c342012559cf/package.json), [loop/store.ts](https://github.com/koh110/araya/blob/fa0dd0690065d32b159f2e206707c342012559cf/packages/araya/src/loop/store.ts) | 既存直接利用と独自層の整理の起点 |

Roam Web UI、Roam API/SessionControl、agent-to-agent/plugin contracts、未マージ upstream MCP PR を P0 の必須条件にしない。Roam の機能をそのまま移植するのでなく、必要性と公開ライブラリでの代替を #281 で評価する。

未検証: headless Chord の lifecycle/永続 Job/worker/plugin/reload/RPC 認証、Paseo 実機接続、Durable version 差/receipt/unknown/stop/副作用、Strata parallel/cache/費用・resource、バックアップ/復旧、削減可能コードの量。#281/#83 の実測から開始し、未検証の capability を保証しない。
