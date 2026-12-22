# Araya vNext: Roam-first, not Roam-only

- Status: 採択方針（設計のみ。実装・実機確認・切替は未実施）
- Decision date: 2026-12-22
- Roadmap: [#11](https://github.com/koh110/araya/issues/11)
- Execution guide: [vNext 開発引き継ぎ](../vnext-handoff.md)

この文書は次世代構成の設計上の正本。既存の README・spec は現行稼働系の説明として残す。次世代実装について衝突する場合は本書を優先する。現行系の動作をこの ADR の採択だけで変更しない。

## 1. 目的と非目標

Araya はユーザーが常に一つの存在として相談・指示・報告受領でき、許可済み Goal に沿って自ら仕事を発見・選択・委譲・検証・学習する永続的パーソナルエージェントである。Dot / Muse 的な Main Session の体験と Paseo の native UI は製品価値として維持する。仕事の実行とエージェントプラットフォームそのものを独自実装することは目的ではない。

採択する原則:
1. **Roam-first, not Roam-only**: Pi Roam / Pi Durable を標準 Agent Runtime、Chord を標準 Platform として最大限利用する。Core はどちらの具体的実装にも依存しない。
2. Runtime / Platform を別の port とする。将来的に別 Runtime（DSH 等）の任務実行を同じ Araya から選択できる設計とする。すべての機能を共通の最小公倍数に落とさず、実際に提供される capability を利用する。
3. Identity / Goal / Mission / HOOT / Memory / Supervisor / Evidence / Evaluation / Improvement・自律ポリシーに開発を集中。Session・履歴・tool replay・provider 基盤・RPC・Job・永続化は既存基盤に委譲する。
4. Main Session は長寿命かつ統合窓口。ユーザーに見える Identity と runtime 固有の session/conversation ID を分ける。特定の Session が失われても Identity と Goal は残る。
5. Paseo を維持し、Roam Web UI は拡張・改築可能な別の frontend とする。Discord は任意の通知・補助対話。現行 CLI の Main 再開体験も必要性を評価して維持する。どの frontend も別の会話の正本を作らない。
6. 既存コードは資産・参考として選択的に移植する。旧設計との互換のために新設計を歪めない。

今回の非目標:
- OS レベルの sandbox/隔離（専用 VM/container/user 等）導入。Roam の実行 OS user の権限が利用されることを明示する。Roam の role/tick や Code Mode VM を OS sandbox と誤認しない。
- 既存 Session、transcript、Pi Durable DB の移行（旧 1.8 → 新版の DB 変換・読み替えも不要）。新 Main を作る。旧 runtime 互換 layer、履歴の双方向同期は作らない。
- DSH adapter / 別 Platform の先行実装、汎用 runtime manager、独自 Harness・Task Ledger・汎用 RPC/DB/runner の再実装。交換可能な境界だけ設計する。
- 自動 merge/deploy/publish/課金/secret 変更/権限拡大/自己承認。今回の設計PRでアプリケーション実装・deploy・設定は変更しない。

## 2. 論理アーキテクチャ

```mermaid
flowchart TB
  P[Paseo native UI] --> F[Frontend adapters / Main binding]
  W[Roam Web App] --> F
  D[Discord / optional CLI] --> F
  F --> C[Araya Core: Identity / Main / HOOT / Goals / Missions / Memory / Supervisor / Evaluation / Improvement]
  C --> R[Runtime port]
  C --> S[Platform port]
  R --> RR[Roam adapter / Pi Durable]
  S --> CC[Chord adapter]
  R -. future .-> DS[DSH or another runtime]
  S -. future .-> SP[Another platform]
  RR --> M[Provider / tools / native subagents]
  CC --> J[Store / transaction / routine / job]
```

Roam Plugin は標準 composition root（server / worker / web facet）であり、Core を host する。Core は UI / frontend connection / upstream SDK / 特定 DB / process の寿命から独立。Domain ロジックを server facet で直接書かず Core に置く。Platform adapter は Core の必要な repository/wake/job を実装する。runtime adapter は Roam Session/Conversation の唯一の owner に接続する。将来、Roam をホストとして保ちながら、一部の Mission の実行だけ別 Runtime へ委譲できる。

物理 package 数は必要性が決まってから増やす。候補は packages/core, contracts, runtime-roam, platform-chord, paseo-provider と plugins/araya-roam。依存方向を守れるなら同じ package 内から始めてもよい。Core が Roam/Chord の具体型を import しないことをテスト・lint 等で検証する。

## 3. Runtime port と Capability

以下は契約の意味論であり、未検証の upstream API や固定 TypeScript signature ではない。[#281](https://github.com/koh110/araya/issues/281) の実測後 [#282](https://github.com/koh110/araya/issues/282) で最小 API を確定する。

| 操作 | 意味論 |
|---|---|
| create / resolve | runtime namespace + opaque instance/session/conversation ID。再取得可能な logical binding と作成 intent。ID が同じでも別 runtime/instance と混同しない |
| submit / reconcile | fixed target、caller/author、stable request ID・payload fingerprint。accepted / rejected / unknown を区別し、settled と任務達成は別。unknown を新 ID で盲目的に再送しない |
| inspect / observe | bounded な snapshot/event/cursor。cursor は opaque。抜け・再接続・重複・観測不能に対応し snapshot から再同期。実行 state/revision が得られない場合は unknown |
| history | ページングされた read-only projection。原文は runtime が正本 |
| stop / continue | 対象と観測 revision を検証。実行中の人間の新規指示に対する停止競合を防げない場合、自動 stop は unsupported。停止と新規 submit は別操作 |
| capabilities | runtime/instance/version/target ごとに提供可能な機能および保証の強さ。不明を true としない |

必須なのは P1 の縦切り（新 Main を作って参照、送信、観測できること）。optional: durableExecution、persistentSession、receipt/reconcile、replayableEvents、guardedStop、steering、nativeSubagents、crossSessionMessaging、structuredOutput、usageMetrics/cache、modelSelection、codeMode。Capability は型だけでなく契約試験で保証を確認する。UI extension は Runtime 必須 capability ではなく frontend/platform 固有機能。対応しない機能は unsupported または unknown として UI/HOOT/Supervisor に伝える。安全性の不足を透過的に模倣しない（自動介入停止・人間判断など）。高機能 runtime を DSH 互換のために制限しない。ランタイム選択は将来 policy が許可済み候補から Mission ごとに行う。既存 native session を他 runtime の同じ ID として復元する対象外。

## 4. Platform port とデータの正本

Platform は domain repository、原子性・revision/CAS、occurrence/intent claim、wake/clock、backoff/cancel、job/lifecycle、必要な event delivery を担う。汎用 SQL/RPC や Chord 全 API を抽象化しない。Core は純粋な状態遷移と application service を保持し、外部 I/O を transaction 内に行わない。Intent（transaction）→ effect（外部）→ reconcile/finish（transaction）の境界を明確にする。

標準 Chord adapter は local store + self.table/self.tx/named queries、server facet の self.onLive / self.on、必要なら self.job（local object 内）と persisted job を活用する。start の key は未完了 job の重複分のみ、完了後の恒久的な冪等性ではない。Goal/occurrence/dispatch action の一意な claim と状態 revision は Core 側の意味論とする。reload/stop 時は cancellation、以前の owner の処理を fence し、新 owner は persisted state から照合する。Roam の Durable wakeups は既存実行の再開であって HOOT の新しい判断機会とは異なる。汎用 cron は #15 で必要性確認まで追加しない。

| 正本 | 所有者 |
|---|---|
| transcript、tool call/result、native session / task / execution state、provider 認証 | Runtime（Roam/Pi Durable） |
| user/party、role/tick、Roam UI state、Roam 固有設定 | Roam |
| Araya ID、logical Main binding、Goal、Mission contract、許可済み scope/budget/decision、wake admission、semantic progress、dispatch/recovery intent | Araya Core の domain store（Chord adapter） |
| Memory、Evidence、Evaluation、改善実験・結果、通知義務 | Araya Core の domain store（Chord adapter） |
| 表示用 timeline、state、usage projection | Runtime/Domain の参照による bounded read model（再生成可能） |

Mission は目的、達成条件、goal/mission ID、revision、scope/budget、停止条件、runtime/session refs、証拠参照のみを保持。既存 Task Ledger の複製ではない。Runtime transcript と tool state を複製して第二の実行正本を作らない。Memory は provenance/scope/freshness/撤回/アクセス制御付きで query し、untrusted text は命令ではない。既存 Goal/Decision 等は必要なものを明示的に再登録する方式を初期案とする（Session 外の自動移行は必須としない。旧承認の自動継承は不可）。新しい永続 schema の version/migration/backup/restore は必要だが旧 Session の migration とは別。

## 5. Main Session、Shiki と UI

Araya Identity は永続。logical Main は runtime 固有 ref に bind し、必要なら明示操作で新しい会話へ切り替え、以前の ref を退役させる。すべての UI は一つの Main binding を利用する。長寿命 Session と cache affinity を活用するが、Identity/Goal/記憶の唯一の正本にはしない。Main に人間の会話・依頼・判断・成果報告を集約する。

- 短期委譲: Roam の native subagents、標準の非同期 report を優先利用。長期・独立任務、HOOT の自律実行、独立 evaluator: 個別 session。同一 Mission に複数 refs を持てる。Main の応答終了を HOOT の前提にしない。
- Roam Adapter: AgentConversation.view/entries/submit/withdraw/abort 等、SessionControl.send/answer/stop、native subagents と agent-to-agent を使う。SessionControl は server-only で、send は null を返し submission ID を外部に返さない。author+requestId+同じ conversation の重複防止と、受付直後切断時の照合・拒否・unknown の扱いは P0 で検証。stop は到着時点の実行を停止し得るので、Supervisor の安全な自動停止を保証する API とみなさない。
- Paseo: 現行 native home / direct provider の UX、history/stream/reconnect/read receipts/decision UI を #91 で維持し、薄い Roam provider に変更。現在の raw SQLite read や第二 Harness を移植しない。必要に応じて Roam 側の狭い endpoint/contract を提供し、authenticated principal、権限再評価、revocation、session binding、requestId/cursor を検証。server-only API を外部へそのまま公開しない。既存 ACP の必要性は実機で確認する。
- Roam Web: 標準 Coding App と共存する appView、SessionComposer/Transcript、component token / registry の拡張で Araya 専用 App を構築する。UI 改築は Runtime 採用の前提ではない。Paseo と同一 Goal/Decision/Mission projection を利用する。
- Discord: 通知 sink・必要な補助対話のみ。通知再送/secret redaction/nonce/chunking の知見を維持。通知配信と任務達成は異なる。CLI も同一 Main へ接続し、独立 Pi host を起動しない。

## 6. HOOT / Supervisor / Evaluation / Improvement

HOOT (#10/#21) は periodic/event/manual wake → admission → scoped observation → proposal → decision → dispatch → evaluate → learn。dry-run が既定。外部情報は証拠、上位命令ではない。Goal 不明・観測不能・期限切れ・不許可・予算外・重複・失敗反復なら noop/停止/人間判断。判断は tool 限定の独立 Session を利用できる。due がなければ LLM を呼ばない。event と定期 reconciliation を組み合わせ、長い任務や通知待ちで別 Goal を塞がない。

Supervisor (#229) は opt-in Mission の read-only 観測から開始。activity ≠ semantic progress、idle/terminal ≠ 完了、waiting/unknown/unreachable/cancelled を区別。完了には対象 revision・達成条件に一致する独立 Evidence が必要。回復は intent + action ID + revision を保存し、現在 state・human instruction・権限・budget・cancel を再確認。既存 idle session への追加指示から始め、risk/unknown の場合は人間判断。副作用・強制停止の fault injection (#83) が済むまでは強制再実行を許可しない。別 Runtime への切替は新しい session として明示の handoff を行う（ただし今回実装しない）。

Evaluation (#10/#22/#217/#229) は対象 revision/fingerprint、要求、検証器、結果、時刻、証拠参照を保存し、新 revision や最新 fail は古い pass を失効させる。CI/tests、外部指標、独立評価を活用。Goal への効果と Mission の完了は分ける。usage/cache/cost 不明は 0 としない。#271 は隔離された形式検証 PoC であり採用の blocker ではない。

Improvement は探索の空振り/成果/費用/停滞を比較し、prompt/skill/plugin/tool/model routing/UI の改善候補を作る。提案→許可済み test→独立評価→承認→反映または rollback。自己承認禁止、上位 Goal/予算/権限の勝手な変更禁止。Plugin server facet は trusted code であるため自動 install/apply は既定で許可しない。Roam の Code Mode / thingTools / thingHarness を使って domain API を公開するが、Core の権限検証を迂回させない。

## 7. 権限・運用

Roam native role/tick・workspace/tool allowlist・人間と agent の admission を最大限利用。Core は Goal/Mission scope、budget、approval、checkout lease、同一 revision の排他・取消を担い、共有 checkout の同時 write を防ぐ。OS user 権限にアクセスできる tool が存在し、同一 OS user の敵対的コードを止める保証はない。指示・role/tick・Code Mode VM は OS sandbox ではない。本段階では信頼された利用者/agent・許可済み低リスク対象とし、secret/log redaction、ネットワーク認証、設定変更の明示承認を維持する。

Roam alpha は固定 commit/version、contract tests と再起動/reload テストで更新。新規環境/データディレクトリで既存稼働系とは作業を分ける（OS sandbox の導入ではない）。Cloudflare Tunnel/Access は WebSocket/auth も確認。旧 session DB は開かない。既存運用停止/new active は明示承認された cutover (#284) まで行わず、同一対象への二重自律 dispatch を禁止。バックアップ機構は upstream の実際の有効化可否を確認し、新構成の復旧手順を検証する。

## 8. 現行コードの処遇（調査時点の候補）

基準: [Araya 99b25e4](https://github.com/koh110/araya/tree/99b25e49474e9958b88a485f0355422ea9488c54)。前回調査 d583ff2 から CLI resume 等が追加された。削除は #284 まで行わない。ファイルは packages/araya/src/ 以下（別 package は明記）。

| 既存ファイル / 関数 | 次世代での処遇 |
|---|---|
| agent/host.ts: openArayaAgentHost, createTaskTool, createReporterTask, submit/history/subscribeHistory/stopChildConversation | native Roam runtime / subagents / SessionControl / AgentConversation。submissionStatus 相当の不足は adapter の照合契約で扱う |
| agent/host.ts: mainInstructions / workerInstructions | Identity と Shiki の指示を選択移植 |
| agent/conversation-queue.ts、app/host.ts、frontend/bridge.ts、infrastructure/child-launcher.ts / control-bus.ts | Runtime/Platform に委譲。薄い認証付き frontend adapter 以外は撤去候補 |
| agent/progress.ts: createArayaProgressMonitor | 低レベル watcher を Roam に置換。redaction、意味的進捗/証拠の要件は #217/#229 |
| agent/work-groups.ts / work-group-runtime.ts: gateWriterTools | 旧 coordination 台帳の全移植は不要。approval/checkout target+revision/lease の安全な domain 契約は維持 |
| agent/model.ts、compaction-model.ts | provider/auth/compaction の標準機能を優先。route policy・health/fallback/評価は #216（実測した差分のみ） |
| loop/model.ts、loop/plugin.ts、loop/observe.ts、loop/prompt.ts、loop/reference-guard.ts、loop/plugins/github.ts / ghproject.ts | 型・純粋ロジック・観測・根拠確認を選択移植。Paseo discovery は Roam 観測と重複確認 |
| loop/tick.ts: observeAll/tickOnce/patrolOnce/injectOnce/run、loop/host.ts: createLoopHost | Discovery/Decision/Goal patrol を Core に、native session dispatch に変更。run/watcher は Chord lifecycle に |
| loop/store.ts: setGoal/updateGoal/upsertProposal/enqueueLoopInject/takePendingInject/finishLoopInject | domain の Goal/proposal/admission/intent に再設計。旧 JSON storage 互換なし |
| decision-inbox.ts | domain decision と UI projection として維持。runtime 人間承認と自律意思決定を区別 |
| notifications/delivery.ts / store.ts、discord/chat.ts | sink 契約・retry/redaction/nonce を維持し、独自会話 owner を撤去候補 |
| cli/acp.ts / cli/resume.ts / cli/main.ts | Main 再開 UX を維持、接続実装は再評価。旧 ACP compatibility は要件でない |
| packages/araya-main-paseo-provider | native 体験を維持し transport を置換 |
| packages/pi-durable-paseo-provider | raw DB read を廃止候補。Roam provider に統合 |
| packages/paseo-session-monitor | ArayaHomeScreen/LoopView/DecisionInboxView などの UX を維持。server/core/agent-db.ts 等の raw DB read は contract 投影へ |

## 9. Upstream 根拠と未検証事項

静的調査（2026-12-22）: [earendil-works/pi 44c44ee](https://github.com/earendil-works/pi/tree/44c44ee2188c2ff9de33e815408415327e336918/apps/roam)、[package.json](https://github.com/earendil-works/pi/blob/44c44ee2188c2ff9de33e815408415327e336918/apps/roam/package.json)（Roam/Pi Durable/Chord 1.11.0）。仕様の記載だけで実機保証とみなさない。

| 根拠 | 役割・限界 |
|---|---|
| [Session contracts](https://github.com/earendil-works/pi/blob/44c44ee2188c2ff9de33e815408415327e336918/apps/roam/plugins/sessions/contract.ts#L669-L757), [control](https://github.com/earendil-works/pi/blob/44c44ee2188c2ff9de33e815408415327e336918/apps/roam/plugins/sessions/session-control.ts#L39-L109) | person/scope と server-only の違い、固定 ID/receipt/stop の検証 |
| [runtime.ts](https://github.com/earendil-works/pi/blob/44c44ee2188c2ff9de33e815408415327e336918/apps/roam/plugins/harness/runtime.ts#L343-L365), [reporter.ts](https://github.com/earendil-works/pi/blob/44c44ee2188c2ff9de33e815408415327e336918/apps/roam/plugins/sessions/reporter.ts) | native submit、run state、観測 |
| [Subagent tasks](https://github.com/earendil-works/pi/blob/44c44ee2188c2ff9de33e815408415327e336918/apps/roam/plugins/subagents/tasks.ts), [Agent-to-agent](https://github.com/earendil-works/pi/tree/44c44ee2188c2ff9de33e815408415327e336918/apps/roam/plugins/agent-to-agent) | native report、session 間通信・network/inbox 制約 |
| [Plugin guide](https://github.com/earendil-works/pi/blob/44c44ee2188c2ff9de33e815408415327e336918/apps/roam/docs/plugins.md), [Chord jobs](https://github.com/earendil-works/pi/tree/44c44ee2188c2ff9de33e815408415327e336918/packages/chord/src/jobs), [routines](https://github.com/earendil-works/pi/blob/44c44ee2188c2ff9de33e815408415327e336918/packages/chord/src/host/routines.ts) | facets/store/jobs/lifecycle、replay と claim を区別 |
| [wakeups](https://github.com/earendil-works/pi/blob/44c44ee2188c2ff9de33e815408415327e336918/apps/roam/plugins/harness/wakeups.ts), [start-pass](https://github.com/earendil-works/pi/blob/44c44ee2188c2ff9de33e815408415327e336918/apps/roam/plugins/sessions/start-pass.ts) | 実行 resume。HOOT scheduler ではない |
| [Code Mode](https://github.com/earendil-works/pi/blob/44c44ee2188c2ff9de33e815408415327e336918/apps/roam/plugins/harness/codemode.ts), [harness docs](https://github.com/earendil-works/pi/blob/44c44ee2188c2ff9de33e815408415327e336918/apps/roam/docs/harness.md), [role-at](https://github.com/earendil-works/pi/blob/44c44ee2188c2ff9de33e815408415327e336918/apps/roam/src/things/role-at.ts) | QuickJS worker + tool exposure、role/tick、OS sandbox ではない |
| [UI extensions](https://github.com/earendil-works/pi/blob/44c44ee2188c2ff9de33e815408415327e336918/apps/roam/docs/ui-extension-points.md), [apps](https://github.com/earendil-works/pi/blob/44c44ee2188c2ff9de33e815408415327e336918/apps/roam/docs/apps.md) | 改築可能な Web UI |
| [Provider docs](https://github.com/earendil-works/pi/blob/44c44ee2188c2ff9de33e815408415327e336918/apps/roam/plugins/providers/README.md), [backup](https://github.com/earendil-works/pi/blob/44c44ee2188c2ff9de33e815408415327e336918/apps/roam/plugins/backup/README.md) | 互換 endpoint / cache, backup 実装はあるが新規有効化制限 |
| [upstream MCP PR #13444](https://github.com/earendil-works/pi/pull/13444) | この調査時は未マージ。初期対象は document/canvas/widget。Paseo Session API とみなさない |

未検証: 実機の安定性、Paseo 連携・外部 auth、Chord routine/job の再起動/Hot reload、receipt/unknown/stop の競合、tool replay / 副作用、Strata の性能/parallel/cache、UI の実際の使い勝手。DSH の契約適合性は実装時の別調査。現時点は静的根拠のみ。
