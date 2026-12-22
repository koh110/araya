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
| P0 現物検証 | [#281](https://github.com/koh110/araya/issues/281), [#83](https://github.com/koh110/araya/issues/83) の初期検証、[#91](https://github.com/koh110/araya/issues/91) の接続調査、[#22](https://github.com/koh110/araya/issues/22) の domain schema 設計 | 固定 version の Pi Durable/Chord を Roam なしで起動。Harness/Submission/Task/Code Mode、Chord store/job/worker/RPC/reload、Paseo 接続、Strata/provider usage/cache/parallel の再現ログ・capability matrix、現行との差分・削減見込み。受付/未知/取消/副作用と scheduler の限界を明文化 |
| P1 基盤 | [#282](https://github.com/koh110/araya/issues/282), #22 | Core/Runtime/Platform の境界、provider 非依存 ID と型、Pi Durable Runtime / Chord Platform の実装、固定 Main Identity、Mission schema、native session と domain state の所有権。一つの Main で再接続、runtime contract/fake、principal/approval/lease 検証 |
| P2 接点 | #91, [#109](https://github.com/koh110/araya/issues/109) | Paseo native と CLI が同じ Main/Decision/Mission を参照。通知 sink、認証・reconnect・replay・approval の受入。thin Chord/Host contract を使い、raw DB/第二 Harness なし。#283 は保留、Web UI は blocker でない |
| P3 HOOT / Memory | [#10](https://github.com/koh110/araya/issues/10), [#21](https://github.com/koh110/araya/issues/21), #22 | Chord job/event → observation → proposal → approval → Mission → independent evaluation。dry-run、冪等、budget、no-op、再起動、複数 Goal の分離、記憶の更新/検索/失効を確認 |
| P4 Supervisor / Evidence | [#217](https://github.com/koh110/araya/issues/217) → [#229](https://github.com/koh110/araya/issues/229)、#83 | redacted trajectory と evidence、read-only 監視から段階的に recover。意味的進捗と terminal を分離。fault injection、取消・人間判断・revision を確認済みの場合のみ副作用ある recovery を許可 |
| P5 Evaluation / Improvement | #10, #22, #217, #229。任意 [#216](https://github.com/koh110/araya/issues/216), [#271](https://github.com/koh110/araya/issues/271) | 独立評価と差分比較、propose/test/approval/rollback のループ。無許可自己承認・Goal/権限変更なし。モデル routing/形式検証は実測の差分に限定 |
| P6 切替 / 旧系整理 | [#284](https://github.com/koh110/araya/issues/284), #109 | 事前合意の受入シナリオ、dry-run/新規環境、明示承認、二重実行禁止、切戻し手順。不要ファイル/テストの削除はこの gate 以後。Pi Durable 自体を廃止するのではなく重複したホスト/bridge/queue/store を検証済みの範囲で撤去 |

P0 のテスト環境以外で既存系を停止・更新・デプロイしない。旧データは移行せず、新規環境から開始。新 Core から旧 Runtime を呼ばない。旧環境は cutover の rollback 用に独立して退避できるが、互換レイヤーは作らない。

## 実装時に守る境界

- Core は Pi/Chord/Paseo の実装 import に依存しない。Runtime は session と agent execution、Platform は storage/jobs/lifecycle、frontend は認証された projection/control。双方の capability を明示し、未対応操作は unsupported / unknown として扱う。fake は contract test 用だけ。
- Araya domain の Goal/Mission/Identity/Decision/Memory/Evidence を Pi の履歴と同一視しない。native session の full history、tool replay、provider/auth、RPC/Jobs を複製しない。Araya は意味的な判断・証拠・安全な admission を所有する。
- Main は全 frontend の統合窓口。Shiki/Tsukumo は任務用 session であり Main の context を汚さない。複数 frontend を別 agent host にしない。
- Chord に永続 job を委譲するが、外部 effect と transaction の exactly-once は仮定しない。intent/action ID、revision、再照合、unknown と retry の区別を検証する。
- Pi Durable の公開 Harness/Submission/Task/Code Mode と Chord の標準 Contract/Principal/Job/Worker/Plugin 機能を必要な範囲で直接利用する。外部 API は認証・revocation・scope を検証し Core policy を迂回させない。Roam の role/tick や Plugin API を依存契約にしない。OS 隔離は今回なし（tool/VM は OS sandbox ではない）。
- Roam/DSH adapter、代替 Platform、旧 runtime compatibility、旧 session data migration、OS 隔離は先回りして実装しない。交換可能性は必要最小限の port/capability/contract test で担保する。Pi Durable は Experimental。package 一式の固定版、互換性・rollback・failure test を記録し、ライブラリ不足を隠さない。Roam source は参考に限る。
- #15–#17 の汎用 scheduler は Chord の不足が実測された場合だけ再検討。#25 は補助通知/relay。#19 の設定形式変更は不要。#211/#225/#237/#257 は残るコードに対して適用し、既存 PR は別途判断。

## 検証/報告テンプレート

- Issue / phase / base SHA / upstream version:
- 検証した capability（supported / unsupported / unknown、role、実験条件）:
- 変更した境界と所有権（Core / Runtime / Platform / frontend）:
- 試験結果（normal / restart / duplicate / disconnect / revoke / cancel / unknown / side effect、対象に応じ選択）:
- 証拠（test、ログの redacted 抜粋、再現手順、PR）:
- 残る blocker / 次段階 gate / rollback:

設計と実装の判断が異なる場合は先に ADR と #11 の変更案をレビューに出す。許可なく本番設定や利用中の Session に触れない。
