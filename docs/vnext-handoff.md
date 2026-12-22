# Araya vNext 開発エージェント向け引き継ぎ

正本: [Pi Durable-first, Chord-native, Roam-independent](spec/pi-durable-first-architecture.md) / [Roadmap #11](https://github.com/koh110/araya/issues/11)。

## 最初に読む・確認する

1. 正本全体と #11、担当 Issue、関連 Issue/PR を最新 main で読む。main の既存実装、既存テスト、upstream の固定 commit と実際のバージョンを確認する。設計調査の baseline は fa0dd06。
2. 一つの Issue / 段階に絞り、依存 gate が成立していない場合は次へ進まない。旧実装の方法が正本と衝突する場合は正本を優先する。既存 Issue の過去の実装案は参考資料である。
3. 外部依存の挙動は source + 実機テストで証拠を残す。未検証は未検証と明記し、仮定を production の保証としない。upstream 不足は狭い adapter/拡張、または upstream 提案として切り出し、第二 Runtime を作らない。
4. 実装は別 PR。最小の差分、契約・失敗テスト、変更前後の観測、残課題、rollback を PR に書く。段階終了時に担当 Issue と #11 に証拠リンクを記録する。設計レビューの PR では実装しない。

## 実行順と gate

| 段階 | Issue | 完了条件 / 進行条件 |
|---|---|---|
| P0 現物検証 | [#281](https://github.com/koh110/araya/issues/281), [#83](https://github.com/koh110/araya/issues/83) の初期検証、[#91](https://github.com/koh110/araya/issues/91) の接続調査、[#22](https://github.com/koh110/araya/issues/22) の domain schema 設計 | 固定 version の Pi Durable/Chord を Roam なしで起動。Harness/Submission/Task/Code Mode、Chord store/job/worker/RPC/reload、Paseo 接続、Strata/provider usage/cache/parallel の再現ログ・capability matrix、現行との差分・削減見込み。受付/未知/取消/副作用と scheduler の限界を明文化。Main 未作成/未接続でも独立 Mission 作成/submit/observe/reconcile が可能か実測 |
| P1 基盤 | [#282](https://github.com/koh110/araya/issues/282), #22 | Core/Runtime/Platform の境界、provider 非依存 ID と型、Pi Durable Runtime / Chord Platform の実装、固定 Main Identity、Mission schema、native session と domain state の所有権。一つの Main で再接続、別 Mission への直接 submit、共有状態と対象 claim、runtime contract/fake、principal/approval/lease 検証 |
| P2 接点 | #91, [#109](https://github.com/koh110/araya/issues/109) | Paseo native と CLI が同じ Main/Decision/Mission を参照。通知 sink、認証・reconnect・replay・approval の受入。通知/回答は Main へ inject せず直接 domain 更新/対象 wake。thin Chord/Host contract を使い、raw DB/第二 Harness なし。#283 は保留、Web UI は blocker でない |
| P3 HOOT / Memory | [#10](https://github.com/koh110/araya/issues/10), [#21](https://github.com/koh110/araya/issues/21), #22 | Chord job/event → 共有 Mission 状態/native observation → 自律判断/対象 claim → 独立 Mission Session へ直接 dispatch → independent evaluation。Main/通知/人間回答の自動 inject は移植しない。active Goal だけで調査・修正・テスト・branch/commit/push/PR・CI対応を自律実行。patrol/investigate の一律 read-only・毎回の approval なし。明示的な stop/scope/budget、重複排除、再起動、複数 Goal、記憶の更新/検索/失効。Main が未作成/busy・UI 未接続でも任務完走、同一対象は二重実行せず、異なる Mission は並列 |
| P4 Supervisor / Evidence | [#217](https://github.com/koh110/araya/issues/217) → [#229](https://github.com/koh110/araya/issues/229)、#83 | redacted trajectory と evidence、委任済み範囲の自律的な修正・再開・復旧。意味的進捗と terminal を分離。取消・revision・unknown effect の照合と fault injection。未確定副作用の盲目的再実行は避けるが、独立した通常作業を止めない |
| P5 Evaluation / Improvement | #10, #22, #217, #229。任意 [#216](https://github.com/koh110/araya/issues/216), [#271](https://github.com/koh110/araya/issues/271) | 独立評価と差分比較、propose/implement/test/evaluate は自律実行、Araya 自身への自己改善 apply は毎回人間承認（評価証拠・承認対象 revision・rollback）。永続 Decision の回答で対象 apply のみ進み、Main turn を作らず他 Mission は継続。通常の Goal 作業・復旧は都度承認不要。委任外操作・Goal/権限の自己拡大なし。モデル routing/形式検証は実測の差分に限定 |
| P6 切替 / 旧系整理 | [#284](https://github.com/koh110/araya/issues/284), #109 | 事前合意の受入シナリオ、新規環境で実際の通常開発作業を完走、既存 Araya の切替は明示承認、二重実行禁止、切戻し手順。HOOT 専用の Main inject/notice/answer queue、Main への自動 report の撤去を確認。不要ファイル/テストの削除はこの gate 以後。Pi Durable 自体を廃止するのではなく重複したホスト/bridge/queue/store を検証済みの範囲で撤去 |

P0 のテスト環境以外で既存系を停止・更新・デプロイしない。旧データは移行せず、新規環境から開始。新 Core から旧 Runtime を呼ばない。旧環境は cutover の rollback 用に独立して退避できるが、互換レイヤーは作らない。

## 実装時に守る境界

- **Autonomy-first:** active Goal は作業委任。調査だけ、提案のみ、毎回の人間承認、巡査 child の read-only を既定にしない。通常開発は完了まで自律実行。明示的な pause/stop/調査限定・委任外操作・対象範囲/予算/認証/秘密保護・重複防止は維持する。Araya 自身の自己改善の適用のみ毎回人間承認を必要とする（準備・テスト・独立評価は自律）。旧 dry_run/autoDispatch/permission の多重 gate、Goal の既定失効、低い一律日次上限・長い固定 cooldown は移植しない。ユーザーが選んだ設定は勝手に書き換えない。

- Core は Pi/Chord/Paseo の実装 import に依存しない。Runtime は session と agent execution、Platform は storage/jobs/lifecycle、frontend は認証された projection/control。双方の capability を明示し、未対応操作は unsupported / unknown として扱う。fake は contract test 用だけ。
- Araya domain の Goal/Mission/Identity/Decision/Memory/Evidence を Pi の履歴と同一視しない。native session の full history、tool replay、provider/auth、RPC/Jobs を複製しない。Araya は意味的な判断・証拠・安全な admission を所有する。
- **Main-independent HOOT:** Main は全 frontend の対話窓口。HOOT は共有 Mission 状態（対象/担当/進捗/native refs/証拠/decision）を参照し独立 Session を直接作成/再開する。Main への自動作業依頼・成果報告・通知・人間回答の inject は廃止対象。明示的に Main から依頼した短期 native child の応答は依頼元へ返せる。Paseo/CLI の Mission view/Decision Inbox、通知 sink と Main からの任意照会で一つの Identity を維持する。Main busy/unavailable を HOOT の停止条件にしない。管理外 Session は観測証拠に限り制御権を仮定しない。複数 frontend を別 agent host にしない。
- Chord に永続 job を委譲するが、外部 effect と transaction の exactly-once は仮定しない。intent/action ID、revision、再照合、unknown と retry の区別を検証する。
- Pi Durable の公開 Harness/Submission/Task/Code Mode と Chord の標準 Contract/Principal/Job/Worker/Plugin 機能を必要な範囲で直接利用する。外部 API は認証・revocation・scope を検証し Core policy を迂回させない。Roam の role/tick や Plugin API を依存契約にしない。OS 隔離は今回なし（tool/VM は OS sandbox ではない）。
- Roam/DSH adapter、代替 Platform、旧 runtime compatibility、旧 session data migration、OS 隔離は先回りして実装しない。交換可能性は必要最小限の port/capability/contract test で担保する。Pi Durable は Experimental。package 一式の固定版、互換性・rollback・failure test を記録し、ライブラリ不足を隠さない。Roam source は参考に限る。
- #15–#17 の汎用 scheduler は Chord の不足が実測された場合だけ再検討。#25 は補助通知/relay。#19 の設定形式変更は不要。#211/#225/#237/#257 は残るコードに対して適用し、既存 PR は別途判断。

## 検証/報告テンプレート

- Issue / phase / base SHA / upstream version:
- 検証した capability（supported / unsupported / unknown、role、実験条件）:
- 変更した境界と所有権（Core / Runtime / Platform / frontend）:
- 試験結果（normal / restart / duplicate / disconnect / revoke / cancel / unknown / side effect、対象に応じ選択。HOOT は Main 未作成/busy/切断、別 Mission 並列、同一対象重複防止、通知・回答で Main turn が増えないこと、対象限定の自己改善 approval を含む）:
- 証拠（test、ログの redacted 抜粋、再現手順、PR）:
- 残る blocker / 次段階 gate / rollback:

設計と実装の判断が異なる場合は先に ADR と #11 の変更案をレビューに出す。許可なく本番設定や利用中の Session に触れない。
