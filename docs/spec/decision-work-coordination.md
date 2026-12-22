# 作業対象ごとの確認調整

## 目的

同じPRを変更する一連の作業で、複数agentが独立した確認待ちを作り、それぞれの回答を別々に受け取って競合する作業を始めることを防ぐ。対象変更に人間の判断が必要な場合は、決定前の質問を一つの確認セットへ集約する。

複数の質問を一つの確認画面に出すだけでは不十分である。質問の収集、回答の確定、作業開始、同じ対象への並行作業防止までを、永続化された作業グループで調整する。

## 用語と識別

- **作業グループ (`workGroupId`)**: 一回の協調作業と、その作業を始めるために必要な質問・回答を束ねるID。信頼されたAraya orchestratorがagentやchild sessionを起動する前に発行する。モデルが作ったり、文章から推定したりしてはならない。
- **競合キー (`conflictKey`)**: 同時変更を防ぐremote target。canonical repository identityとbranch refから作る。PR URLは表示・snapshot用metadataであり単独のlock keyではない。
- **義務ID (`obligationId`)**: 複数sourceが同じ人間の判断を指す場合に共有するidentity。同じ義務IDのsourceは一つの質問・回答へ束ねる。
- **質問ID (`questionId`)**: 作業グループ内の一つの判断質問を特定するID。別の義務IDを持つ質問は、同じ作業グループでも別の質問として保つ。
- **source binding**: 既存sourceのrequest/recordを作業グループへ結び付ける配送先情報。回答義務や作業グループそのもののidentityではない。

`workGroupId`、`conflictKey`、`obligationId` は別の意味を持つ。異なる義務の質問が同じ作業グループに属することがあり、同じPRへの別作業グループも存在し得る。同じ義務IDの質問は一つへ束ねてsource bindingを複数保持する。同じPR URLや似た文章だけでは義務IDを推測しない。同じ `conflictKey` に対する作業グループは直列化し、独立した確認待ちを同時に表示しない。

同じPR URLがcontextに書かれているだけでは、作業グループへの所属を決めない。PRが実際の変更対象なら競合キーに使い、参考リンクにすぎない場合は競合対象にしない。

### Targetの解決

書き込みを伴うworkerのtargetはchild起動前にruntimeが解決する。PRをtargetとする場合、指定されたPR URLをsource adapterで正規化し、providerから取得したhead repository identityと`refs/heads/<head.ref>`を競合キーにする。`target.repository` は書き込み先のhead repositoryであり、PRのbase repositoryとは区別する。PRのhead repository identityとcheckout remote/branchの一致を検証し、一方でも一致しなければdispatchを拒否する。同じPRを別worktreeから開いても同じremote repository/branchなら同じ競合キーとなる。PRがないcheckout targetではconfigured `devRoot` のcurrent branchとそのbranchのconfigured upstreamを使う。upstreamがない・曖昧、detached HEAD、provider unavailable、PR head repository/ref/SHAが欠落または不正、PR headとcheckoutの不一致ではwrite-capable workerを起動せず、coordinatorへtarget clarificationを返す。PR URL・goal・message本文だけからruntimeがlock keyを推測しない。

GitHub PR解決には公式REST API `GET /repos/{owner}/{repo}/pulls/{pull_number}` を使い、responseの `head.repo.id`、`head.ref`、`head.sha` をsnapshotする（[GitHub REST API: Get a pull request](https://docs.github.com/en/rest/pulls/pulls?apiVersion=2026-03-10)）。private repositoryではPull requests readまたはContents read permissionが必要。既存コードにはbounded `gh api` 実行の型がある（`packages/araya/src/loop/reference-guard.ts:22-36`）ため、それを再利用し、credentialやresponse body全体をlogへ出さない。live GitHub requestはこの設計作業では行っていない。

queueからreservationを取得した後、worker dispatch前にtarget snapshotを再取得する。queue待機中にheadが変わっていれば新しいrevisionで質問候補を収集し直し、古いsnapshotを使わない。

## 責務

### Orchestrator

- structured targetを解決し、coordinator・参加workerを決め、child起動より先に作業グループを永続化し、競合reservationを取得する。reservation取得前はchildを起動しない。
- `workGroupId` と `conflictKey` のreservationを管理する。別グループが同じ競合キーを使用中なら、後続グループをqueueへ入れるか拒否する。別グループを暗黙に既存グループへ混ぜない。
- すべての参加workerが報告を返すまで確認セットを確定しない。
- ユーザーへ一つの確認セットを提示し、回答後はcoordinatorだけが作業を開始する。

### Coordinator / parent agent

- 参加workerの質問候補を集約し、作業を止める質問を一つの `request_work_decision` にまとめる。同じ `obligationId` の候補だけを一質問へ束ね、異なるIDやidentity不明の候補は文章・URLの類似だけで統合しない。
- 回答セットを受け取った後、最新の作業対象を再読し、回答を適用できるrevisionか確認する。
- childへ個別に異なる回答を配送して作業を並行開始させない。coordinatorが回答セット全体を一度解釈し、作業開始を統括する。
- coordinator自身も同じtargetを変更する場合はgroup bindingと唯一のexecution leaseが必要。main conversationをchildより強いbypassにしない。

### Child worker

- `authorized` より前は読み取り専用で調査し、変更対象へ書き込まない。coordinatorの明示的なdispatchとexecution leaseを受けた後だけ、回答の範囲内で割り当てられた変更を行える。
- `workGroupId` や `conflictKey` を自分で変更・推測しない。受け取ったenvelopeと異なる対象を見つけた場合は、作業を止めて親へ不一致を報告する。
- 判断が必要ならworker専用の `propose_work_questions` toolでproposalを登録する。scopeはruntimeがchild conversationから解決し、modelが別groupや別workerを指定できない。
- group-bound workerはgeneric `request_human_decision` を使わず、blocking questionはすべてproposal経路で親へ返す。既存toolの回答をtarget変更のauthorizationとして流用しない。

## Prompt handoff

### 現行実装との差分

`begin_work_group` などの coordinator 用 tool と、write tool の execution lease gate は、現行の host には入れていない（main / child は lease なしで書き込める）。

現行の `task` toolは `action`・`name`・自由文の `message` を受け取り、child conversation作成と完了報告を行う。`workGroupId` やtargetの構造化bindingは持たない（`packages/araya/src/agent/host.ts:494-498,526-545`）。main/childに現状、read/write/edit/bashを含むtool setが与えられる（同:1072-1076,529-535,1119-1120,1168-1169）。promptの指示だけでは書き込みを止められない。旧 `request_human_decision` のinputは質問項目だけで、group/conversation bindingを持たず、回答は呼出元のMCP tool callへ戻る仕様だった。これは旧Confirmation Centerの経路であり、現行の判断待ちUI/回答経路には使わない。

したがって、prompt本文へIDや「まとめること」を書くだけでは実現できない。task creation/send時のgroup binding、group状態に応じたchild tool allowlist、worker質問登録、group answer API、Inbox/Bridgeのschemaと永続状態を拡張する必要がある。childからの通常の自由文reportをLLMに読ませて質問を推定し、永続質問として扱うことも認めない。

### Runtime注入envelope

orchestratorはcoordinatorとすべてのchild promptへ、会話履歴の要約ではなく、LLMが設定・変更できないruntime-owned structured metadataとして次を渡す。

```json
{
  "version": 1,
  "workGroupId": "runtime-issued-id",
  "conflictKey": "github-repository-id:refs/heads/work-branch",
  "target": {
    "repository": "owner/repository",
    "pullRequestUrl": "https://github.com/owner/repository/pull/123",
    "branch": "refs/heads/work-branch",
    "headSha": "full-commit-sha"
  },
  "coordinatorId": "runtime-issued-agent-id",
  "role": "coordinator-or-worker"
}
```

実際のIDやtargetはruntimeが設定する。上の値は形式例であり、既定値やpromptへ書き込む値ではない。

`task spawn` は親conversationのruntime bindingからgroupを継承し、child recordにもgroup/worker bindingを保存する。write-capable spawnで親にbindingがない場合は、validated targetを持つgroupを先に作成する。`task send` は保存済みchild bindingと同じgroupの場合だけ許可し、別groupのenvelopeを既存childへ後付けしない。別groupに必要なworkerは新しいchildを作る。group情報がない親から、shared target変更を行うworkerをspawnできない。`authorized` 前のchildにはread-only toolsだけを渡す。回答後はcoordinatorが対象・revisionを再検証してから一つのexecution leaseを取得し、leaseを持つworkerにだけwrite toolsを渡す。leaseが離されるまでは他workerへ書き込みを許可しない。

prompt本文では次を明示する。

1. この作業グループ外の確認を作成せず、判断事項はcoordinatorへ返す。
2. 全workerのquestion proposalが揃い、現revisionの完全なanswer setが得られるまでは、target変更を始めない。
3. promptの説明とenvelopeが食い違う場合は、対象を勝手に選ばず停止してcoordinatorへ返す。
4. 回答は指定されたquestion IDの範囲でのみ解釈し、選択肢が許可した作業範囲を越えない。

prompt本文だけを安全境界にしない。tool/APIもgroup ID、worker identity、revision、target scopeを検証し、metadataの欠落・不一致を拒否する。

### `begin_work_group`

root/coordinator conversationは、code-writing toolsを使う前にhost-native `begin_work_group` toolを呼ぶ。入力は `{ "target": { "kind": "pull_request", "url": "https://github.com/owner/repository/pull/123" } }` または `{ "target": { "kind": "checkout" } }` のいずれか。PR targetはprovider情報とconfigured `devRoot` のcheckoutが一致することを検証し、checkout targetはrepository/refをruntimeが取得する。serverがgroup ID・conflict key・target snapshotを発行し、root conversationにimmutable bindingを保存する。modelはgroup IDやidempotency keyをtool inputに指定できない。responseは `{ workGroupId, state: "collecting" | "queued", revision, conflictKey, target }`。tool replayは `conversationId + ToolExecutionApi.callId` で同じgroupへ冪等に収束し、conversationにactive groupがある状態で別groupを始める要求は拒否する。reservationを取れず `queued` になった場合は、write toolsを有効化せず、新しいchildも起動しない。

作業用のroot conversationは初期状態ではread-only code toolsとこのtoolだけを持つ。`authorized` 後、coordinatorはcurrent revisionを再検証し、execution leaseを取得してから書き込みを開始する。`task spawn` は同じbindingを継承する。standaloneな読み取り・相談はこのgroupを必要としない。

### Workerからのquestion proposal

worker向けに `propose_work_questions` toolを追加する。tool入力にはproposal IDと質問だけを含め、`workGroupId` と `workerId` は現在のconversationにorchestratorが保存したbindingからruntimeが解決する。質問は以下の形をとる。

```json
{
  "questions": [
    {
      "localId": "worker-local-question-id",
      "question": "具体的な判断質問",
      "context": "判断に必要な状況と影響範囲",
      "blocksWork": true,
      "allowFreeText": false,
      "choices": [{ "id": "choice-id", "label": "表示文", "meaning": "この選択が許可する操作" }]
    }
  ]
}
```

質問がなければtoolを呼ばない。人間へ聞くのは回答がないと安全に作業を進められない質問だけとする。proposalでは `blocksWork` をtrueに固定し、提案・参考情報はreportへ含める。`propose_work_questions` はhost-native toolであり、`workGroupId`、`memberBindingId`、group revisionは現在のconversation/taskのruntime bindingから解決する。idempotency keyはruntimeの `ToolExecutionApi.callId` と各 `localId` から作り、同じkey・同じpayloadの再送は冪等、異なるpayloadの再送はconflictとする。serverが安定した `questionId` を発行する。modelから `obligationId` や `sourceBinding` を直接受け取らない。既存sourceを結ぶ場合はtrusted producerがdomain serviceへsource type/IDを渡し、serverが所有権・record・obligationIdを検証してからbindingを作る。同じobligationIdの質問内容・choices・対象範囲に意味差がある場合はconflictとして拒否し、同義務に黙って追加しない。既存bindingがない新しい質問は個別に残す。workerのbinding revisionがgroupの現revisionと異なるproposalは拒否し、coordinatorが最新revisionでworkerを再dispatchする。orchestratorがdispatch時に記録した参加worker全員がreportを完了するか明示的に取り消されるまで、coordinatorは質問セットをsealできない。workerの失敗・timeoutは空の質問一覧と同じに扱わない。

## 確認APIと一括回答

### `request_work_decision`

coordinatorが全participantの完了後に一回だけ呼ぶ。group ID・revision・target snapshotを検証し、server側で永続化された質問候補をsealして、一つのconfirmation cardとして提示し、回答を待つ。質問本文を再入力させて候補を落とせる形にはしない。入力は次の通り。

```json
{
  "expectedRevision": 1
}
```

`request_work_decision` はhost-native toolで、`workGroupId` はcoordinator conversationのruntime bindingから解決する（model inputは `expectedRevision` のみ）。APIは保存済みtarget・参加worker・revisionと照合する。質問セットは一つのconfirmation cardとして表示し、各質問の回答は別々に入力できるが、一回のsubmitでanswer set全体を確定する。永続質問が空ならconfirmationを作らず、`no_blocking_questions` の結果を返す。

質問がある場合は `awaiting_human` と、coordinator conversation・revision・runtime `callId` から導出する安定した `coordinatorResumeId` をdomain DBへ保存し、toolは短いpolling timeoutで回答を失効させず `awaiting_human` を返す。hostは同じIDを持つPi Durable background waiter taskを作る。waiterはdomain DB上の現revision answer setを待ち、保存後に同じcoordinator conversationへanswer-set IDを含むruntime eventを冪等にsubmitする。answer setはevent本文から再解釈せずdomain DBから取得する。queue中のgroupにも同じresume-intent/task patternを使い、reservation取得後にcoordinatorを再開してからworkerをdispatchする。task/DBどちらかのcommit後にcrashしても同じresume IDで照合・再開し、回答前・active化前・古いrevision・target mismatchではwrite toolsを有効にしない。group reservationはhuman wait中も維持する。domain DB unavailable時はwaiterをdurable retry状態にし、timeoutでterminal化・reservation解放しない。

### `answer_work_decision`

```json
{
  "workGroupId": "existing-work-group-id",
  "expectedRevision": 1,
  "answerRequestId": "stable-idempotency-key",
  "answers": [{ "questionId": "stable-question-id", "choiceId": "choice-id", "text": null }]
}
```

これはConfirmation Center/Bridgeから呼ぶdomain endpointであり、agent modelが直接呼ばない。このAPIに含まれる質問はすべて作業開始を止める質問である。各質問に `choiceId` または `text` のどちらか一方を指定する。choicesがある質問は `allowFreeText` がtrueの場合だけ自由記述を受け付ける。choicesがない質問は自由記述必須とする。未回答質問、許可されない自由記述、未知のchoiceIdがあるsubmitは拒否する。自由記述が曖昧で作業範囲を確定できない場合、coordinatorはそれを許可として推測せずrevisionを進めて追加質問を登録する。古いrevisionに対する回答、別group IDの回答、同じ `answerRequestId` に異なる内容を入れた再送は拒否する。同一内容の再送は元の結果を返す。

成功時は一つのimmutable answer-set envelopeを返す。envelopeには `workGroupId`、revision、answer ID、正確なtarget snapshot、すべてのquestion IDと回答の対応を含める。bound sourceへの配送が必要な場合も、このanswer setからsource adapterが冪等に展開する。childごとに別回答を作り直さない。

## Lifecycleと作業開始gate

状態は次の通りとする。

- `collecting`: coordinatorと参加workerが質問候補を集めている。
- `queued`: 同じ競合キーの先行作業があり、まだ確認を提示できない。
- `awaiting_human`: 質問セットをsealし、回答を待っている。
- `authorized`: 現revisionの質問すべてに回答済み。質問が一件もない場合は、全workerのreport完了後、既存taskの許可範囲で作業を続けられることをcoordinatorが記録した状態であり、人間の承認とは表示しない。
- `in_progress`: coordinatorがtarget snapshotを再検証し、作業を開始した。
- `completed`: 作業完了とsource adapterの必要な同期が確認済み。
- `cancelled`: 作業を明示的に取り消し、source bindingも取消または切り離し済み。
- `failed`: 作業または配送が失敗。side effectの有無が不明なら競合reservationを保持する。
- `stale`: target snapshot、回答revision、source state等が古く、回答をそのまま適用できない。

`conflictKey` のreservationはchild dispatch前に取得する。取得できない別グループは `queued` に置き、workerを起動せず、二つ目のユーザー確認も出さない。先行groupのreservationを安全に解放するtransactionで、FIFOの先頭queued groupへreservationを移し `collecting` にする。target snapshotを再確認してからそのcoordinatorを再開する。作業中のworkerは独立reservationを取らない。同一group内でもwrite-capable execution leaseは同時に一つだけとする。lease expiry/heartbeatはrecoveryの警告情報に留め、timeoutやprocess終了だけでreservation/leaseを解放してはならない。各write-capable tool callの直前にgroup state・lease owner・revisionを照合し、staleなら新しいside effectを拒否する。現在のtool callとそのdescendant processが停止したと確認できるまでleaseを移さない。`failed` / `stale` は、競合する作業が残っていないと確認して明示的な状態遷移を行うまでreservationを保持する。

queued groupは確認待ちcardとして重ねて表示せず、同じtargetのactive groupに付随する非回答可能なqueue statusとして表示する。queued group自身の質問収集はreservation取得後に始める。

全workerが完了し、作業開始を止める質問が一件もなければ、確認画面は出さない。coordinatorは `authorizationBasis: no_blocking_questions` を記録し、元のtask指示の許可範囲で作業を進められる。質問がある場合だけ `authorizationBasis: human_answer_set` とし、現revisionのanswer setを必須にする。

`request_work_decision` の提示前と `answer_work_decision` の保存前にrepository、PR、branch、head SHAを再取得し、保存snapshotと照合する。不一致なら回答を受け付けず `stale` へ移しrevisionを進め、更新されたtargetと質問を再確認する。回答後も `in_progress` へ移る直前に再取得・照合する。前revisionの回答で新revisionの作業を開始してはならない。

質問セット確定後に新しい作業停止質問が必要になった場合もrevisionを進める。旧answer setは監査用に保持するが、新revisionを許可しない。`in_progress` 後に発見した場合は、次のtarget変更前に作業をpauseして再確認する。既に完了したside effectを自動で巻き戻したことにはしない。worker未完了、partial delivery、agent終了、UI停止、期限切れは承認とみなさない。

## 永続化とsource adapter

group recordは最低限、次を保持する。

- group ID、revision、state、`decisionRequired`、`authorizationBasis`、conflict key、正確なtarget snapshot
- coordinatorと参加workerのIDおよびworker report完了状態
- 質問ID、optionalな義務ID、本文、context、順序付きchoicesと意味、作業開始を止めるかどうか、発生元
- source bindingsとbindingごとの検証済み宛先
- immutable answer-set履歴
- conflict reservation所有者と取得/解放時刻、execution lease所有者・対象revision・取得/解放時刻・last heartbeat
- 作成/更新時刻、target別配送状態・試行回数・最終error・成功時刻

work-group stateのownerはUIに依存しないdecision-inbox domain serviceとし、`ARAYA_DATA_DIR/decision-inbox/work-groups.sqlite` に保存する。root `package.json:81-83` はNode `>=26.8.0` を要求し、実行環境は26.15.1である。`node:sqlite` の `DatabaseSync` とin-memory read/writeを実測した。さらに2 processで同じunique conflict keyを同時claimするscratch probeを実行し、`BEGIN IMMEDIATE` + `busy_timeout` で片方が `reserved`、もう片方が `queued`、保存行数が1となった。Pi Durable 1.8.0の `TaskRecord.input`、`Tx.scanTasks()`、tool `callId` の再利用もinstalled source/typeで確認した（`node_modules/@earendil-works/pi-durable/dist/types.d.ts:690,955`、`dist/harness/types.d.ts:229`、`dist/harness/tool.js:464-468`）。LoopStateやagent decision sourceへauthorization状態の複製を持たせない。application crash境界を含む実装testは別途必要。

SQLite schemaはwork group、member/spawn intent、question、immutable answer set、source binding、delivery outbox、conflict reservation、execution leaseを持つ。DB owner APIは短いwrite transactionを `BEGIN IMMEDIATE` で直列化し、`conflict_reservations.conflict_key` のunique constraintで同一targetのactive groupを一件にする。`busy_timeout` を先に設定し、WALを有効化する。schema versionの作成/更新は `BEGIN IMMEDIATE` 内で `user_version` を確認する。group作成とreservation取得、回答set記録とdelivery outbox作成は同一transactionに含める。複数processのconcurrency・crash recoveryはimplementation acceptance testで実測する。認証情報、provider response body、raw exception、会話全文はDBやdiagnosticに保存しない。`lastError` は秘密を含まない分類コードと必要最小限の安全な要約だけを保持する。

Pi Durableのtask DBとは別transactionであるため、分散transactionがあると仮定しない。child dispatch前にdomain DBへ一意な `memberBindingId` を持つspawn intentを保存する。続くPi Durable commitでchild conversation、runtime binding、reporter taskとそのinput（`workGroupId`、`memberBindingId`、target revision）を一括保存し、成功後domain DBへPi task/conversation IDをbindする。group activation/answer resume taskも同様に `coordinatorResumeId` を含むintentを先に保存し、そのIDを持つPi Durable taskを作る。reporter/waiter taskは最初のphaseでdomain bindingとgroup stateを再検証し、一致するまでchildへmodel inputをsubmitしない、またはcoordinatorへruntime eventを送らない。これはchild起動直後の書き込みを防ぐgateでもある。

process crash時はdomain DBのpending intentをPi Durable `scanTasks()` で照合する。`memberBindingId` または `coordinatorResumeId` が一致するPi taskが一件ならbindを回復し、0件なら同じintentで作成を再試行する。複数件・不正binding・照合不能ではfail-closedとし、workerを起動しない。child recordのruntime bindingはrouting情報であってauthorizationのsource of truthではない。再起動・API unavailableだけでgroup reservationやexecution leaseを解放しない。

回答は一度だけ記録し、各sourceへの配送はtargetごとのidempotency keyでretryする。部分配送があっても回答を二重記録したり、別の宛先を推定して送ったりしない。回答正当性、work authorization、source recordのclosureは別々に記録する。

work groupにbindingされたsource requestはグループが所有する。Inboxはactiveなgroupを一枚のcardとして表示し、binding済みrequestを別々の回答可能cardとして重ねて表示しない。source adapterの一部失敗で個別依頼が再表示されることもない。adapterがresolution/cancellationを確認するまではgroup側に残してretryする。bindingされていない依頼は従来どおり表示する。

既存の `request_human_decision` はshared targetを変更しないstandalone判断用として残す。shared targetの変更を許可する質問はwork-group経路へ送る。group metadataがないときにstandaloneへ黙ってfallbackしてはならない。

work-group bindingのあるconversationへはgeneric `request_human_decision` をtool registryから提示しない。すべてのblocking questionはgroup proposalへ入れる。standalone answerを後からgroupのauthorizationとして流用しない。

`cancelled` へ移すには、coordinatorのcancel intentを保存し、waiterとすべてのwriter taskがside effectを止めたことを確かめてからreservationを解放する。shutdown、timeout、単なるtask faultだけでは確認待ちやreservationを自動解除しない。UIが閉じてもgroupはpendingのまま再表示する。

## 既存recordの扱い

移行で同じgroupへまとめるには、durableなparent task ID・worker assignment・明示target等が同一work scopeを証明することを要件とする。共通PR URL、共通goal ID、似た質問文だけを根拠にbindしない。根拠がないrecordは個別に保持し、未分類状態を明示する。移行・再試行は冪等とし、元source recordを先に削除しない。

## Acceptance criteria

1. orchestratorがparent/child全員へ同じimmutable work envelopeを注入し、workerがgroup ID・targetを変更できない。
2. PR targetからproviderが返すhead repository/refを解決し、checkout不一致・detached HEAD・曖昧remoteではwrite-capable workerを起動しない。同じremote branchの別worktreeは同じconflict keyになる。
3. 参加workerの全報告が揃う前に確認を出さず、worker failure/timeoutを空の質問一覧として扱わない。
4. 一つの協調PR作業に属する複数質問が一つのconfirmation cardになり、回答を一つのrevision-scoped answer setとして保存する。
5. 同じ競合キーの別groupはqueue/rejectされ、同時に別確認を出したり並行作業を開始したりしない。
6. 未回答、古いrevision、target SHA変更、timeout、partial source deliveryでは作業開始を許可しない。
7. 新しい必須質問が加わるとrevisionが進み、全質問への再回答まで旧回答で作業を開始できない。
8. 同一answer requestの再送・source配送retryは冪等で、宛先は保存済みbindingから検証される。
9. standalone判断は維持されるが、shared targetを変更する判断はgroup metadata欠落時にfail-closedとなる。
10. 同じURLやgoalだけで既存recordを自動bindしない。source failureで個別確認が二重表示されない。
11. 質問候補がないgroupはconfirmation cardを出さず、human approvalを捏造せずに元taskの許可範囲で進む。
12. Pi Durable commitとdomain DB更新の各crash境界で、childがunboundのままmodelを起動せず、回復時にmemberBindingIdで重複spawnしない。
13. queued groupは後続の独立cardなしでstatus表示され、先行group終了後に一件だけreservationを取得し、coordinator resume後に質問収集を始める。

## 保証範囲と前提

この設計が技術的に保証するのは、登録されたblocking questionの回答を一つのrevision-scoped answer setにまとめ、targetへのwriterを一つに制限すること。modelやworkerがsemanticな不確実性をquestion proposalへ登録しなかったことを、runtimeが自由文reportだけから完全に検出することはできない。全参加workerの完了確認・構造化proposal・write-tool gateで漏れを減らすが、質問の意味的な網羅性はproducerの責務として残る。すべてのPR変更に対して必ずhuman confirmationを要求する、という契約ではない。

## 実装範囲外

- 同じPRへの参考リンクだけで質問を意味的に統合すること。
- modelの類似度判断だけで既存質問を自動bindすること。
- 子agentごとの独立した書き込み・人間確認・作業開始。
- 元taskの依頼・許可範囲を越えるPR変更、ならびにmerge/deployを、この機構が暗黙に許可すること。
