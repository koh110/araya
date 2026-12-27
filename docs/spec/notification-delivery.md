# 通知のfan-out設計

Issue: https://github.com/koh110/araya/issues/185

## 契約

Arayaは通知を一度だけ `NotificationEvent` として生成し、共通dispatcherへ渡す。eventは安定ID、種別、生成時刻、optional title、redaction済みbodyで構成する。現在の種別はtask report、task abort、progress、loop notice。transport固有のnonce、分割、UI schemaはevent契約へ含めない。eventは任意で`sourceItemIds`（main conversationのtranscript item ID、1〜8件・重複なし）を持てる。通知本文がそのtranscript itemと同じ内容の場合（agentの回答など）だけ付け、Paseoで同じ内容をtranscriptとnotification cardに二重表示しない単一表示の関連付けとして使う。dispatch・patrolの受付案内のように、transcript itemと内容が異なる通知には付けない。

dispatcherは登録済みadapterすべてへ並行配送し、結果をsinkごとに扱う。一方の失敗で他sinkの配送を取り消さない。ログに本文・例外本文を記録せず、通知ID・種別・sink・成功/失敗と、失敗の分類`reason`（`timeout`: 送信の期限切れ、`tracker_timeout`: 配送状態の読み書きの期限切れ、`error`: それ以外）だけを記録する。`timeout`は未達を意味せず、処理が後から成功すれば配送済みになる。

loop通知（reminder・digest・run結果など）では、main conversationへの注入（`inject` port。requestIdは通知event IDと同じ）とviewer向けの通知event発行（`publishNotice` port）を別portとして扱う。loopの`deliver`はまずmain会話のFIFOへ注入し、注入の完了または失敗の後に、通知を`publishNotice`で一度だけ発行する。注入が成功した場合は、そのturnの入力（user）transcript item IDを`sourceItemIds`として通知eventへ付け、Paseoが同じ内容をtranscriptと通知cardに二重表示しないようにする。item IDはturnの完了後にしか確定しないため、発行はturnの完了後になる（Issue #185の未決事項「`loop notice`の既存main conversation injectionとfan-out eventの境界、および単一表示にするdedupe規則」に対する決定）。注入が失敗した場合も通知は関連付けなしで発行し、`deliver`は注入のエラーをloopへ返して再試行させる。通知を永続受付できなかった場合（`publishNotice`の失敗）も`deliver`はエラーを返し、回答のbroadcastは行わない。同じrequestIdの再試行は記録済みの回答を返すだけで新しいturnを始めず、通知はevent IDで冪等に受け付けられる（再試行で`sourceItemIds`が後から付く場合も同じeventとして扱う）。回答は通知の後に別のevent ID（`<requestId>:answer`）で配送する。dispatch・patrolの受付案内は入力promptと内容が異なるため`sourceItemIds`を付けない。

## Adapter

- **Discord**: 既存Gatewayへ送信する即時adapter。Discord nonce上限・chunkingはadapter内でevent IDから決定する。durable task report・task abortのevent IDは`sha256(taskId:kind)`の16進32桁（`araya-report-<32桁>`）で、taskIdはchannel/userのstable IDだけで作る（表示名・会話IDを混ぜない）。Discord nonceは、更新をまたいで同じ報告が再送されても重複抑止が効くよう、durable reportについては旧版と同じ`araya-report-<digest先頭8桁>`（chunk suffix付き）を使う。
- **Paseo**: Araya main Bridgeが管理する永続notification historyへenqueueするadapter。Paseo Providerが既存Unix socketからcursor付きでpullし、`araya-main` plugin timeline itemとして投影する。新しいconversation、Harness、schedulerは作らない。通知が`sourceItemIds`を持つ場合、Providerはtranscript itemとnotification cardの二重表示を避けるため、次の規則で投影する。(1) 参照先IDが`history=replay`で流した全transcript item、またはsession中に流した直近256件のいずれかにあれば、既存timelineに出ているものとしてcardを抑止し、通知を表示済みにする。(2) IDがまだ無い場合は、Bridgeから最新10件まで補助取得し、参照IDに一致するuser/assistant itemだけを収集する。`sourceItemIds`が1件で一致itemが見つかった場合に限り、そのitemを通知cardと同じsequence位置へtranscript itemとして投影し、本文にはtranscript取得時の本文ではなく、全transport共通のredaction済み通知bodyを使う。(3) 参照IDが複数、一致itemが見つからない、または補助取得に失敗した場合はtranscriptを補わず通知cardを出す。補助取得失敗は通知history replayを止めず、sequence順の走査も続ける。
- 新しい宛先は `NotificationSink` を追加してdispatcherへ登録する。発生元は宛先名やDiscord APIを知らない。

## 再送・重複抑止

通知historyは`<dataDir>/notifications/history.json`へatomic replaceで保存する。directoryは0700、fileは0600。event IDの再登録はkind・title・bodyが一致する場合のみ冪等とし、最初に保存したevent（`createdAtMs`を含む）を再利用する。内容が異なる場合はconflictとして拒否する。fallback journalからの復旧も最初のevent時刻を維持する。fan-out時にredactionした本文が64 KiB UTF-8 byteを超える場合は、文字境界を保って上限内へ明示marker付きで切り詰めてから保存・配送する。

historyへのappendが**決定論的に失敗**したeventは、redaction済み本文・必要sink・sinkごとの完了状態・Discord chunk進捗を`<dataDir>/notifications/fallback.json`へatomic replaceで即時退避する。append **timeout**はappend実行の取消しを意味せず成否が曖昧なため、即時退避・即時配送はどちらも開始しない；recoveryがappendのsettleを待ち、失敗なら同じjournalへ退避、成功ならtracked配送へ進んで曖昧状態での二重配信を防ぐ。fallback journalはhistoryとは独立して読戻し、process再起動後もhistory復旧後に不足sinkだけを再送する。directory/file permissionは0700/0600。退避eventの本文・ID・title合計は8 MiB、件数は10,000件までに制限する。journal書込みに失敗するか上限超過した場合は、固定codeだけを記録してretryableな永続化エラーを返し、sink配送を開始しない。durable fallbackを用意できないまま一部sinkへだけ配送して再起動後に残りが失われる事態を避ける。journalに退避したeventの配送義務（必要sink）は受付時点で固定し、起動時のsink構成の違いで追加も削除もしない。登録されていないsink（Paseo-only起動時のDiscordなど）の義務は受付時の記録のまま保持し、そのsinkが登録された時点で再開する。登録されていないsinkの義務は、eventの生成から7日を過ぎたものだけ回収する（登録されない期間は数えない）。journalからの再送にも15秒から始まるbackoffを適用する。

task reportのdurable retryに加えてprocess内のoutbox workerが未配送eventを再送するため、task abortやprogress monitorの一時失敗でも再送が残る。Discord delivery failureはPaseoへのenqueueを取り消さず、その逆も同様。再試行は15秒から始まる指数backoffで最大1時間。task abortの通知を履歴へ受け付けられない（永続化が拒否された）場合は、pi-durableがabort handlerのsleepを許さないため、handlerの中で同じevent IDを再試行間隔（既定15秒）で最大8回まで再送する。受け付けられないまま上限に達したらabort自体を終えるためterminal化し、本文を含まない`task_abort_notice_dropped`をlogへ残す。待機中にHarnessがcloseされた場合はterminal化せず、再起動後にabort handlerが再実行されて同じevent IDで再送する。abort要求（`/araya stop`）はhandlerが終わるまで待つので、永続化が回復しない状態でも待機は約105秒に収まる。作業sessionはこの通知を待たずに止め始め、止まり終わるまでabortを完了にしない。

history v2では`deliveries`にsink IDごとの状態（`pending` / `delivered` / `queued`）、試行回数、次回retry時刻を保存する。v1のDiscord配送状態を保持したまま読み替え、既存Paseo historyはqueue済みとして移行する。retry workerはpendingかつ期限到来したsinkだけを再実行し、既に成功・queue済みのsinkへ再送しない。各sinkの失敗は独立して記録し、backoffは15秒から始まり最大1時間。task report/abortはdurable taskがterminalになるまでevent IDとsink状態をreplay historyとは別に保持し、terminal commit後に保持を解除する。

task report・task abortのdurable retryは未redactionの本文をcheckpointに持ち、再試行のたびに現在の秘密設定で伏せ直す。秘密設定が削除・ローテーションされた後の再試行が、一度伏せた値を平文で公開しないよう、配送前に公開するredactionの下限（floor）を`<dataDir>/notifications/report-floors.json`（directory 0700・file 0600）へ保存し、再試行ではredaction markerの多い側を採用する。比較はtitle・bodyのfieldごとで、下限にも現在の秘密設定を適用してから比べ、markerの数が同じなら下限を採用する。このため、再試行の間に秘密設定の追加と削除が同時に起きてmarkerの数が揃っても、下限がすでに伏せた範囲と現在の秘密設定の範囲の両方が伏せられる。floorはhistoryとは独立した小さなfileで、historyの読込障害やtimeoutの間も確認できる。floorを書けない・読めない場合は配送せず、retryableな永続化エラーとして再試行に回す。floorの件数は2,000件までで、上限に達している間は新しいevent IDのfloorを記録できず、そのeventは配送せず再試行に回す（既存のfloorの確認・更新は続けられる）。floorはterminal commit後の保持解除で削除し、保持解除に失敗しても最後の更新から180日で回収する。historyのpin（terminalまでの保持）も同じ180日を上限とし、保持解除が失敗しても無期限には残らない。

sinkへの1回の配送の期限は15秒、local fileの読み書きの期限は5秒とする。名前解決のpacketが失われるとresolverは5秒後に再試行するため、送信の期限を5秒にすると、直後に届く送信を失敗と判定してしまう。

同じevent ID・sink IDのattemptがtimeoutしても、timeoutは実処理の取消しを意味しない。元のsink処理とtracker I/Oがsettleするまで同じ組合せの次attemptを開始せず、late completionがchunk進捗や配送状態へ反映される順序を保つ。処理がsettleしない間はそのevent/sinkのretryも止まる。他sinkのattemptは独立して進むが、別eventのattemptも共有tracker/storageの障害の影響を受ける。shutdown signal後のretry workerは、進行中I/Oの完了後に新しい配送attemptを開始しない。既に開始したI/Oはtimeout後も完了する場合がある。

Paseo Providerはnotification cursorをsession persistence version 3へ保存し、v2 persistenceはcursor 0として復元する。Paseo再接続後は保存cursorから再生し、timeline item IDはevent IDから固定する。同じevent IDへの再送・再pollは同じtimeline IDを使う。

## 保持・取りこぼし

progressの可視historyは24時間または最新500件まで保持する。pending sink delivery stateは可視history retentionと独立してretry完了まで保持する。task report、task abort、loop通知を含む可視historyはさらに90日または最新1,000件まで保持する。可視historyの保持期間は、historyへ受け付けた時刻から数える。fallback journalに退避していたeventは、historyへ復旧した時刻から数え、生成時刻からは数えない。durable taskがterminalになるまでのtask report/abort IDはこの可視history上限から独立して保持する。Paseo cursorが削除済み範囲に遅れた場合、Providerはnotification-gap timeline itemを出して省略範囲を明示し、残るeventをsequence順に再生する。初期cursor・再接続cursorのどちらでもこの契約は同じ。

Bridgeのhistory要求は`{version:1,id,op:"notifications.history",cursor:number|null,limit:number}`。`cursor`は排他的なsequence cursor（返却対象は`sequence > cursor`）、`null`は0として扱い、`limit`は1〜100。成功resultは`events,nextCursor,oldestCursor,droppedThrough,reset`と、接続先を識別する`conversationId`・`instanceId`を含み、各eventは`id,kind,createdAtMs,title,body,sequence`と任意の`sourceItemIds`を含む。eventはsequence昇順で返す。満杯ページでは`nextCursor`を最後に返したsequenceにし、短いページや空ページでは`max(最後に返したsequenceまたは入力cursor, 割当済みsequence末尾)`とする。`cursor < droppedThrough`なら`reset=true`とし、保持範囲の先頭から再生する。titleはnullまたはUTF-8 1,024 byte以内、bodyはUTF-8 64 KiB以内でなければならない。eventの不正なID・種別・時刻・title・bodyは`notification_invalid`で拒否する。失敗時は通常のBridge error envelopeと安定した`code`を返し、本文・例外内容は返さない。Bridgeは公開時にtitle・bodyを再redactionし、上限を超える場合は切り詰めてから返す。Paseo Providerは`conversationId`・`instanceId`が接続中のsessionと一致しない応答を`notification_history_identity_mismatch`として拒否し、自動再接続で別のAraya mainへ繋がっても、その通知を旧sessionへ取り込まない。

Discordを設定しない環境では`araya paseo run`で同じAraya main conversationとlocal Bridgeをforeground起動できる。Paseo-only modeはDiscord Gateway・Discord message admissionを生成せず、Paseo Providerが既存main sessionへ接続する。新しいconversationやschedulerは作らない。

## 停止

shutdown signalを受けたら、Bridgeの新規request受付をすぐ止め、retry workerのsettleやloop停止を待つ間に外部から新しい操作が入らないようにする。既にBridgeが受け付けた操作はこの拒否で取り消さない。loopからmain conversationへの内部injectはloop停止までは通し、既存のshutdown順を保つ。Discord Gatewayは停止開始後の新しいmessageで会話turnを開始せず、そのmessage IDをunfinishedとして保存して次回起動時のbackfill対象に残す。slash commandも実行せず、利用不可として応答する。

## 安全性

通知本文はfan-out前に共通redactorを通し、Discord sinkでも送信直前に再redactする。Paseo Bridgeはowner-restricted local Unix socketの範囲に留め、通知本文をログへ書かない。Paseoのtimeline表示はselectableなテキストとして描画し、本文をコマンド・入力として実行しない。
