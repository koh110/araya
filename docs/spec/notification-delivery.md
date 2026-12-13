# 通知のfan-out設計

Issue: https://github.com/koh110/araya/issues/185

## 契約

Arayaは通知を一度だけ `NotificationEvent` として生成し、共通dispatcherへ渡す。eventは安定ID、種別、生成時刻、optional title、redaction済みbodyで構成する。現在の種別はtask report、task abort、progress、loop notice。transport固有のnonce、分割、UI schemaはevent契約へ含めない。

dispatcherは登録済みadapterすべてへ並行配送し、結果をsinkごとに扱う。一方の失敗で他sinkの配送を取り消さない。ログに本文・例外本文を記録せず、通知ID・種別・sink・成功/失敗だけを記録する。

## Adapter

- **Discord**: 既存Gatewayへ送信する即時adapter。Discord nonce上限・chunkingはadapter内でevent IDから決定する。
- **Paseo**: Araya main Bridgeが管理する永続notification historyへenqueueするadapter。Paseo Providerが既存Unix socketからcursor付きでpullし、`araya-main` plugin timeline itemとして投影する。新しいconversation、Harness、schedulerは作らない。
- 新しい宛先は `NotificationSink` を追加してdispatcherへ登録する。発生元は宛先名やDiscord APIを知らない。

## 再送・重複抑止

通知historyは`<dataDir>/notifications/history.json`へatomic replaceで保存する。directoryは0700、fileは0600。event IDの再登録はpayloadが一致する場合のみ冪等とし、内容が異なる場合はconflictとして拒否する。

Discordはeventごとの`discordDelivered`、試行回数、次回retry時刻を保存する。task reportのdurable retryに加えてprocess内のoutbox workerが未配送eventを再送するため、task abortやprogress monitorの一時失敗でもDiscord再送が残る。Discord delivery failureはPaseoへのenqueueを取り消さない。再試行は15秒から始まる指数backoffで最大1時間。

Paseo Providerはnotification cursorをsession persistence version 3へ保存し、v2 persistenceはcursor 0として復元する。Paseo再接続後は保存cursorから再生し、timeline item IDはevent IDから固定する。同じevent IDへの再送・再pollは同じtimeline IDを使う。

## 保持・取りこぼし

task report、task abort、loop通知はhistoryに保持する。Discord未配送のprogressはDiscord再送のため保持する。Discord配信済みprogressは24時間または最新500件までhistoryに保持し、超過分は削除して`droppedThrough`を進める。Paseo cursorが削除済み範囲に遅れた場合、Providerはnotification-gap timeline itemを出してprogressの省略を明示し、残るeventを再生する。したがって古いprogressは無期限保存しない一方、task/loop通知は再接続後もhistoryから取得できる。

## 安全性

通知本文はfan-out前に共通redactorを通し、Discord sinkでも送信直前に再redactする。Paseo Bridgeはowner-restricted local Unix socketの範囲に留め、通知本文をログへ書かない。Paseoのtimeline表示はselectableなテキストとして描画し、本文をコマンド・入力として実行しない。
