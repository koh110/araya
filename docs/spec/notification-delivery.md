# 通知のfan-out設計

Issue: https://github.com/koh110/araya/issues/185

## 契約

Arayaは通知を一度だけ `NotificationEvent` として生成し、共通dispatcherへ渡す。eventは安定ID、種別、生成時刻、optional title、redaction済みbodyで構成する。現在の種別はtask report、task abort、progress、loop notice。transport固有のnonce、分割、UI schemaはevent契約へ含めない。

dispatcherは登録済みadapterすべてへ並行配送し、結果をsinkごとに扱う。一方の失敗で他sinkの配送を取り消さない。ログに本文・例外本文を記録せず、通知ID・種別・sink・成功/失敗だけを記録する。

## Adapter

- **Discord**: 既存Gatewayへ送信する即時adapter。Discord nonce上限・chunkingはadapter内でevent IDから決定する。durable task report・task abortのevent IDは`sha256(taskId:kind)`の16進32桁（`araya-report-<32桁>`）で、taskIdはchannel/userのstable IDだけで作る（表示名・会話IDを混ぜない）。Discord nonceは、更新をまたいで同じ報告が再送されても重複抑止が効くよう、durable reportについては旧版と同じ`araya-report-<digest先頭8桁>`（chunk suffix付き）を使う。
- **Paseo**: Araya main Bridgeが管理する永続notification historyへenqueueするadapter。Paseo Providerが既存Unix socketからcursor付きでpullし、`araya-main` plugin timeline itemとして投影する。新しいconversation、Harness、schedulerは作らない。
- 新しい宛先は `NotificationSink` を追加してdispatcherへ登録する。発生元は宛先名やDiscord APIを知らない。

## 再送・重複抑止

通知historyは`<dataDir>/notifications/history.json`へatomic replaceで保存する。directoryは0700、fileは0600。event IDの再登録はkind・title・bodyが一致する場合のみ冪等とし、最初に保存したevent（`createdAtMs`を含む）を再利用する。内容が異なる場合はconflictとして拒否する。fallback journalからの復旧も最初のevent時刻を維持する。fan-out時にredactionした本文が64 KiB UTF-8 byteを超える場合は、文字境界を保って上限内へ明示marker付きで切り詰めてから保存・配送する。

historyへのappendが**決定論的に失敗**したeventは、redaction済み本文・必要sink・sinkごとの完了状態・Discord chunk進捗を`<dataDir>/notifications/fallback.json`へatomic replaceで即時退避する。append **timeout**はappend実行の取消しを意味せず成否が曖昧なため、即時退避・即時配送はどちらも開始しない；recoveryがappendのsettleを待ち、失敗なら同じjournalへ退避、成功ならtracked配送へ進んで曖昧状態での二重配信を防ぐ。fallback journalはhistoryとは独立して読戻し、process再起動後もhistory復旧後に不足sinkだけを再送する。directory/file permissionは0700/0600。退避eventの本文・ID・title合計は8 MiB、件数は10,000件までに制限する。journal書込みに失敗するか上限超過した場合は、固定codeだけを記録してretryableな永続化エラーを返し、sink配送を開始しない。durable fallbackを用意できないまま一部sinkへだけ配送して再起動後に残りが失われる事態を避ける。

task reportのdurable retryに加えてprocess内のoutbox workerが未配送eventを再送するため、task abortやprogress monitorの一時失敗でも再送が残る。Discord delivery failureはPaseoへのenqueueを取り消さず、その逆も同様。再試行は15秒から始まる指数backoffで最大1時間。

history v2では`deliveries`にsink IDごとの状態（`pending` / `delivered` / `queued`）、試行回数、次回retry時刻を保存する。v1のDiscord配送状態を保持したまま読み替え、既存Paseo historyはqueue済みとして移行する。retry workerはpendingかつ期限到来したsinkだけを再実行し、既に成功・queue済みのsinkへ再送しない。各sinkの失敗は独立して記録し、backoffは15秒から始まり最大1時間。task report/abortはdurable taskがterminalになるまでevent IDとsink状態をreplay historyとは別に保持し、terminal commit後に保持を解除する。

同じevent ID・sink IDのattemptがtimeoutしても、timeoutは実処理の取消しを意味しない。元のsink処理とtracker I/Oがsettleするまで同じ組合せの次attemptを開始せず、late completionがchunk進捗や配送状態へ反映される順序を保つ。処理がsettleしない間はそのevent/sinkのretryも止まる。他sinkのattemptは独立して進むが、別eventのattemptも共有tracker/storageの障害の影響を受ける。shutdown signal後のretry workerは、進行中I/Oの完了後に新しい配送attemptを開始しない。既に開始したI/Oはtimeout後も完了する場合がある。

Paseo Providerはnotification cursorをsession persistence version 3へ保存し、v2 persistenceはcursor 0として復元する。Paseo再接続後は保存cursorから再生し、timeline item IDはevent IDから固定する。同じevent IDへの再送・再pollは同じtimeline IDを使う。

## 保持・取りこぼし

progressの可視historyは24時間または最新500件まで保持する。pending sink delivery stateは可視history retentionと独立してretry完了まで保持する。task report、task abort、loop通知を含む可視historyはさらに90日または最新1,000件まで保持する。durable taskがterminalになるまでのtask report/abort IDはこの可視history上限から独立して保持する。Paseo cursorが削除済み範囲に遅れた場合、Providerはnotification-gap timeline itemを出して省略範囲を明示し、残るeventをsequence順に再生する。初期cursor・再接続cursorのどちらでもこの契約は同じ。

Bridgeのhistory要求は`{version:1,id,op:"notifications.history",cursor:number|null,limit:number}`。`cursor`は排他的なsequence cursor（返却対象は`sequence > cursor`）、`null`は0として扱い、`limit`は1〜100。成功resultは`events,nextCursor,oldestCursor,droppedThrough,reset`を含み、各eventは`id,kind,createdAtMs,title,body,sequence`を含む。eventはsequence昇順で返す。満杯ページでは`nextCursor`を最後に返したsequenceにし、短いページや空ページでは`max(最後に返したsequenceまたは入力cursor, 割当済みsequence末尾)`とする。`cursor < droppedThrough`なら`reset=true`とし、保持範囲の先頭から再生する。titleはnullまたはUTF-8 1,024 byte以内、bodyはUTF-8 64 KiB以内でなければならない。eventの不正なID・種別・時刻・title・bodyは`notification_invalid`で拒否する。失敗時は通常のBridge error envelopeと安定した`code`を返し、本文・例外内容は返さない。

Discordを設定しない環境では`araya paseo run`で同じAraya main conversationとlocal Bridgeをforeground起動できる。Paseo-only modeはDiscord Gateway・Discord message admissionを生成せず、Paseo Providerが既存main sessionへ接続する。新しいconversationやschedulerは作らない。

## 安全性

通知本文はfan-out前に共通redactorを通し、Discord sinkでも送信直前に再redactする。Paseo Bridgeはowner-restricted local Unix socketの範囲に留め、通知本文をログへ書かない。Paseoのtimeline表示はselectableなテキストとして描画し、本文をコマンド・入力として実行しない。
