# Loop提案の参照先確認と回答期限

## 概要

Loop提案の回答期限、判断質問の有効性、参照先の確認状況を独立して扱う。

`expiresAt` は提案作成時に定めた回答期限であり、参照先の読み取り失敗とは別の状態である。GitHub等の参照先を一時的に読めないことだけを理由に質問を `stale` にしたり、期限超過と表示したりしない。一方、質問の判断根拠が変わったと確認できた場合は、期限前でもその質問を無効にできる。

## 入出力とruntime境界

- 入力: 永続proposal、質問ごとの参照URLと最後に確認できた状態、proposal期限、明示的な人間の回答。
- 出力: 参照先ごとの確認結果と理由コード、質問の有効性、期限から導出したinbox表示、必要に応じて人間承認を記録したinject request。
- `decision.inbox` read modelは `verificationStatus`、`lastAttemptAt`、`lastVerifiedAt`、安全な `failureCode` と、回答後の `executionStatus` を返す。UIはこれらを描画するだけで、参照確認や状態遷移を行わない。
- `--ack-unverified` は人間が参照先未確認を承知でdispatchする操作に限る。legacy staleを回答可能に戻す操作は `araya loop proposal review --key <key> --continue-unverified` と対応するDiscord操作とし、回答・inject作成とは分ける。
- 参照確認は既存Loop tick内のbounded処理と、dispatch実行境界の1回の再確認で行う。新しい常駐worker、外部queue、依存packageを追加しない。proposal単位の既存排他・重複排除を維持する。
- 最初の実装対象は既存 `proposal-context` が対応している参照種別に限る。新しいproviderや公開Workerのwrite API追加はこの設計の範囲外。

## 技術上の確認

- 現行の参照取得、状態比較、質問status更新は `packages/araya/src/loop/proposal-context.ts` にあり、失敗結果を単一の `null` に畳み込む。状態型は `packages/araya/src/loop/model.ts`、tick側の更新は `packages/araya/src/loop/tick.ts`、inboxへの投影は `packages/araya/src/decision-inbox.ts` と `packages/paseo-session-monitor/shared/monitor.ts`、表示は `packages/paseo-session-monitor/client/decision-inbox-status.ts` が境界になる。
- 現行Loop stateはversion 12で、version 9/10/11からのdeploy migrationが `scripts/migrate-loop-state-v12.mjs` にある。通常read中にschemaを更新しない。
- 外部service/API/新runtimeは追加しない。GitHub readは既存のread-only adapterを再利用する。参照先の確認結果・CLI / Discord経路は既存のUIラベル修正とは別の実装変更であり、この文書だけでは実行動作が変わらない。

## 前提と判断境界

- `unavailable` は「現時点で確認できない」を表し、状態が変わっていないという主張ではない。
- `review_required` は旧記録の曖昧さを利用者へ戻す状態であり、自動回復・自動dispatchは禁止する。期限内に人間が実際の判断文脈を確認した場合だけ、明示的なreview操作で質問を再有効化できる。
- 明示的な人間の `--ack-unverified` は未確認情報に基づいて進むリスクを人が引き受ける操作である。確定した参照先変更はこのackで上書きできない。
- AI判断runや `autoDispatch` にこの人間の判断権限を推定させない。

## 用語と状態の境界

### 回答期限

- `expiresAt` は `createdAt + proposalTtlHours` で決め、proposalの再確認・再通知・参照先確認の再試行で延長しない。
- 期限超過は `expiresAt <= now` から導出する。永続proposal statusに `expired` を追加しない。
- 期限前に `stale` になった質問は期限切れではない。期限と質問の有効性を別々に表示する。

### 質問の有効性

- `active`: 参照先の判断根拠が有効である。実際に回答を受け付けられるかは、別途 `expiresAt > now` も満たす必要がある。
- `stale`: 参照先の判断に関係する変更が確認され、元の質問に回答を適用できない。
- `resolved`: 参照先が解決済みで、質問への回答が不要になった。

単なる読み取り失敗・timeout・不正応答は、参照先が変わった証拠ではないため `stale` の理由にしない。

### 参照先の確認状況

参照先ごとに、質問の有効性とは別の確認状態を保持する。

- `verified`: 現在状態を読み取り、基準値と照合できた。
- `unavailable`: timeout、コマンド失敗、認証・権限不足、応答不正等により、現在状態を確認できなかった。
- `unsupported`: URL形式または参照先種別が未対応で、確認処理を開始できない。
- `review_required`: 古い記録に比較可能な基準値がなく、自動では現在状態との同一性を確かめられない。

確認失敗は構造化した理由コードで記録する。raw stderr、認証情報、秘密値、参照先の全文URLは診断ログへ複製しない。

## データモデル

Loop stateのproposal/referenceへ確認状況を追加する。永続statusは、確認状況や期限を代用しない。

```text
reference:
  status: active | stale | resolved
  baselineKey: string | null
  verification:
    status: verified | unavailable | unsupported | review_required
    lastAttemptAt: ISO timestamp | null
    lastVerifiedAt: ISO timestamp | null
    failureCode: timeout | transport_error | authentication_or_permission | target_missing_or_inaccessible | command_failed | invalid_response | unsupported_reference | null

question:
  status: active | stale | resolved
  statusReasonCode: decision-relevant-change | reference-resolved | manual-review | null
  manuallyReviewedAt: ISO timestamp | null

injectRequest:
  status: pending | awaiting_verification | blocked | injected | failed
  verificationAcknowledgedAt: ISO timestamp | null
```

`failureCode` は参照adapterが安全に判別できる分類だけを保存し、判別できない非0終了は `command_failed` とする。raw stderrの文字列解析・保存で詳細を推測しない。

`baselineKey` は最後に正常取得できた、判断に関係する状態の指紋である。取得失敗時は消去・上書きしない。`lastAttemptAt` と `lastVerifiedAt` を別に持ち、試行時刻を確認成功時刻と誤認させない。

指紋は質問の判断に関係する構造化状態から作る。たとえばPRなら open/closed、merged、draft、必要なmerge状態などを候補にし、単なるコメント追加等の `updatedAt` 変化だけを無条件に質問無効化の根拠にしない。どの値を指紋に含めるかは参照種別ごとに明示し、raw title/bodyは保存・比較・ログに使わない。

Decision inboxの `status` は引き続き `pending | stale` とし、期限超過は `dueAt` と同じ注入clockから導出する。参照確認状況は別フィールドとしてBridge/APIで返し、Paseoは確認失敗を期限超過や確定的な変更へ読み替えない。

## 状態遷移

### 新しい提案

1. 参照先の初回確認に成功した場合、`baselineKey` と `lastVerifiedAt` を保存し、質問を `active` / `verified` にする。
2. 初回確認が失敗した場合、質問を期限前の未解決・回答待ちとして保持し、参照先を `unavailable` または `unsupported` として表示する。利用者には未確認の注意を明示し、未確認状態での回答には明示的な確認を求める。
3. 初回確認に失敗したまま回答が承認された場合も、人の回答を失わない。人間のdispatchは回答を耐久保存したrequestとして記録し、参照確認に失敗していれば `awaiting_verification` にする。`autoDispatch` は未確認状態ではrequestを作らない。

### 既存提案の再確認

- 読み取り失敗時は質問の有効性、`baselineKey`、`expiresAt` を変えず、確認状況と試行時刻だけを更新する。
- 既存のactive questionを再確認し、判断に関係する状態が基準値と同じなら `active` / `verified` のままにする。確定済み `stale` は同じ値を再取得しても自動復活させず、`review_required` も明示的な人間reviewを保つ。実行可能な保留requestだけを `pending` に戻し、既存のidempotency keyで一度だけ実行する。
- baselineがない場合、正常な現在状態を読めても過去状態との同一性は証明できない。人間の `--ack-unverified` が記録されたrequestに限り、この成功した現在状態を新baselineとして保存して続行できる。acknowledgementが無ければ `awaiting_verification` を保ち、reviewを求める。
- 再確認に成功し、判断に関係する状態の変化または解決を確認した場合だけ `stale` / `resolved` に遷移する。画面とCLIには確定できた理由を示す。
- 一度 `stale` と確定した質問を、後の取得成功だけで自動的に `active` へ戻さない。再提案または利用者の明示的な再確認を使う。
- 参照先が複数ある質問では、成功した参照の確定的な変更は保持し、別参照の取得失敗は別々に表示する。一部取得失敗を「変更なし」とみなさない。

再試行は既存のLoop schedule上で bounded backoff を用いて行い、新しい常駐workerや無制限の待機処理を導入しない。再試行はproposalの回答期限・提醒回数をリセットしない。

## 回答と実行の境界

- `pending` は実行可能request、`awaiting_verification` は人の回答を保持したまま外部確認を待つrequest、`blocked` は判断根拠の変更が確認され実行できないrequestを表す。`pending` と `awaiting_verification` は未完了requestとして重複dispatch・提醒抑制に数える。`awaiting_verification` はdispatch attemptを消費しない。
- 参照先の確認が不十分なときも、人間の回答はrequestに耐久保存する。`araya loop dispatch --key <key> --ack-unverified` または対応するDiscord `/loop dispatch` の明示optionは、比較baselineが無い不確実性を人が引き受ける記録であり、読取失敗を無視する権限ではない。acknowledgementを後から追加する場合は同じproposalの `awaiting_verification` requestを更新し、request IDを変えたり重複作成したりしない。もう一度承認したときは `verificationAcknowledgedAt` を新しい時刻に更新し、その時点のproposalを実行対象にする。`autoDispatch` は人の確認を代替しない。
- 実行直前には必ず参照先を再確認する。正常取得できれば既存baselineと照合し、判断に関係する変更が確認された場合はacknowledgementの有無にかかわらずrequestを `blocked` にし、新しい判断を求める。取得に失敗または未対応の場合はacknowledgementの有無にかかわらずrequestを `awaiting_verification` に保ち、確認成功まで実行しない。
- baselineがない場合、または `review_required` の場合は、確認成功だけでは実行しない。人間の `--ack-unverified` が記録済みなら、今回取得できた状態を新baselineとして保存した後に実行可能とする。acknowledgementが無ければ `awaiting_verification` のまま明示的な人間確認を求める。読取成功後に `pending` へ進める処理と実行は、request IDによる重複排除の下で一度だけ行う。
- 実行保留は回答を削除・取り消し・再質問することを意味しない。確認済み変更により `blocked` となったrequestも監査用に保持し、自動再開しない。
- `awaiting_verification` または `blocked` にしたrequestからは、取り出し時に記録した `startedAt` を消す。`startedAt` は実行中の作業sessionがあることを表し、残すと `araya loop status` とPaseoの概況が実行中と数える。以前の版が `startedAt` を残した記録も、この2つの状態なら実行中と数えない。
- archiveは確認失敗だけを理由に許可しない。期限超過または確定的に `stale` となった項目について、既存の明示的なarchive操作を使う。

## UIとCLIの表示

- 期限内・確認済み: `判断待ち`
- 期限内・参照先未確認: `判断待ち・参照先未確認`。未確認理由と最終確認時刻を表示する。CLI/Discordの手動回答はrequestとして保持するが、未確認理由を解消するまでは実行せず、自動dispatchも進めない。
- 回答記録済み・実行保留: `回答記録済み・参照先確認待ち`。同じ問いへの再回答を促さず、確認失敗の理由と次の再確認状態を示す。
- legacyの理由不明なstale: `期限内・要確認` として表示し、期限前に限る明示的な人間レビューを可能にする。単なるread成功やmigrationで自動復活させない。
- 期限内・参照先の変更を確認済み: `回答できない・未解決`。確認できた変更理由を付記する。
- 回答期限超過: `期限超過・未解決`。期限超過は期限値からのみ判定する。

アーカイブの確認文、アクセシブル名、成功・拒否メッセージも上記の状態と一致させる。読取失敗を「期限超過」と書かない。

## 保存状態の移行

新しい検証状態を永続化する場合はLoop state schema versionを上げ、現在versionから次versionへの停止中・単発migrationを用意する。通常read時に旧形式を黙って書き換えない。

- 旧statusが `stale` で、比較用 `baselineKey` がある場合も、過去の理由が確定的変更か読取失敗か判別できない記録は自動復活させない。新状態では `review_required` として扱う。
- `baselineKey` がない旧 `stale` 記録は、旧判断と現在状態の同一性を証明できない。現在状態を新しい基準として自動設定して `active` に戻さず、利用者が参照先を確認してから再有効化する。
- legacy `stale` のうち理由または比較baselineが曖昧なものだけを `review_required` とする。期限内に限り `araya loop proposal review --key <key> --continue-unverified` と対応するDiscord操作を提供する。proposal keyで指定したproposal内の全 `review_required` question/referenceを対象にし、内容を確認した人間の操作を各questionへ記録する。該当question/referenceを `active` に戻すが、`verification=review_required` と未知のbaselineを保持し、`expiresAt` を延長しない。確認済み変更 (`decision-relevant-change`) または解決済み (`reference-resolved`) の質問はこの操作で再有効化しない。以降のdispatchには別途 `--ack-unverified` が必要で、review操作だけで副作用を実行しない。
- migrationはproposal、回答期限、既存の回答・実行記録を削除・再作成しない。失敗時は元stateを保持し、部分migrationを成功扱いにしない。
- migration時点ですでにある `pending` inject requestは `requestId`、回答内容、認可者、作成時刻、attemptsを保持する。機械的に確認できる確定変更・解決に結び付くrequestは `blocked` にし、それ以外で参照baselineが無い、質問が理由不明の `stale`、または確認理由が不明なrequestは `awaiting_verification` に移し、`verificationAcknowledgedAt=null` として自動実行しない。自由文の旧 `statusReason` だけで確定理由を推測しない。baselineがあるrequestも実行境界で再確認する。`mode_active` の既存requestも例外にしない。

## ログと障害情報

参照確認処理は `success` / `unavailable` / `unsupported` を判別できる戻り値にし、全てのエラーを単なる `null` へ畳み込まない。ログにはboundedな理由コード、試行時刻、参照種別だけを残す。raw stderrやprivateな参照URLは残さない。診断情報が不足して回答義務を無効化する状態を再発させない。

## 受け入れ条件

1. `expiresAt` が未来の提案は、参照読取に失敗しても期限超過とは表示せず、期限内の未解決判断として残る。
2. 初回取得失敗、既存baseline後の一時失敗、未対応URLを別々にテストし、いずれも確定的な状態変更と混同しない。
3. 読取失敗時、前回の `baselineKey` と `lastVerifiedAt` を保持し、回答期限・提醒回数を変えない。
4. 後の正常取得で基準値一致なら回答待ちを維持し、判断に関係する値の差または解決確認なら `stale` / `resolved` にする。
5. 参照先未確認はUI、CLI、Discordの回答経路で明示し、人の明示承認なしに `autoDispatch` が進まない。
6. 回答後、参照再確認に失敗したrequestはacknowledgementの有無にかかわらず `awaiting_verification` に保留し、人の回答を保持する。acknowledgementは読取失敗を迂回しない。確認済み変更は `blocked` にし、回復後も同じrequestを二重実行しない。
7. `expiresAt <= now` の境界でのみ期限超過を導出し、statusと期限が矛盾するlegacy fixtureでも同じclockに基づく表示・回答可否になる。
8. legacy `stale` recordは、理由とbaselineの有無に応じて保守的に移行し、読取成功だけで自動復活させない。
9. ログにtoken、raw stderr、private URL、質問本文を出さない。
10. Araya state/CLI/Discord/BridgeとPaseo表示、archive、reminder、action実行の各経路が同じ状態契約を使う。
11. Loop state migration、全workspace typecheck/test/build、および対象UIのformat/lintが成功する。
12. legacy `review_required` の期限内人間reviewでのみ質問を再有効化し、confirmed change・resolved・期限超過はreview操作で再有効化できない。
13. 未確認の人間回答は `awaiting_verification` として耐久保存し、重複dispatch・提醒を抑制する。後からackを追加しても同じrequest IDを維持する。
14. 実行境界で読取失敗・未対応なら、acknowledgementがあっても副作用を実行しない。known baseline一致、またはbaselineなしで人のackがある正常取得後だけ実行可能になり、確定的変更は `blocked` のまま新しい判断を求める。
15. version 10からのmigrationで保留中inject requestの回答・ID・認可情報・attemptsを保持し、未知のbaseline/理由を `awaiting_verification`、確定変更を `blocked` に分け、初回tickで誤実行しない。

## 対象外

- proposalの回答期限を再確認ごとに延長すること。
- 期限超過または確認失敗だけで自動archive・削除すること。
- 読取失敗を根拠に「参照先に変化がない」と断定すること。
- 未確認のまま自動実行を許可すること。
- 移行不能な旧recordを内容を失って自動的に復元・再作成すること。
