# Paseo 確認センター

Paseo サイドバーにpermissionと人間の判断依頼を集めるローカルプラグインです。スケジュール出力に依存せず、Hermes agentは `request_human_decision` MCP toolを呼び出して判断を直接登録できます。回答が届くまでtool callは待機し、回答後にagentへ返します。

## 判断依頼tool

Paseo pluginをインストールした後、Hermes AgentからMCP serverを登録します。

```sh
plugin_dir="/path/to/araya/packages/paseo-confirmation-center"
npm ci --prefix "$plugin_dir"
hermes mcp add paseo-confirmation-center --command node --args "$plugin_dir/server/decision-mcp.ts"
```

判断依頼を複数時間待機可能にするため、Hermesの利用profileにある `mcp_servers.paseo-confirmation-center.timeout` を `21600` 秒に設定してください。`hermes mcp add` の対話では利用するtool（`request_human_decision`、`upsert_inbox_result`）を有効にします。MCP serverの作業directoryは、Hermesがsessionに設定したworkspace directoryを使います。

agentは `request_human_decision` にタイトル、質問、背景、任意の選択肢を渡します。Paseo agent記録から呼び出し元を一意に特定できる場合は表示名に利用し、複数または記録なしの場合は「Hermes agent」と表示します。依頼は `PASEO_HOME/plugin-data/confirmation-center/agent-decisions/` に0600のファイルとして保存され、確認センターに表示されます。人間が回答するまでtool callは最大6時間待機し、回答は依頼した同じMCP tool callへ返ります。待機が中断・timeoutした場合も、回答を得るまで判断対象の操作を進めてはいけません。

## 実行結果登録tool

同じMCP serverは `upsert_inbox_result` toolも提供します。人間の回答を待つ判断依頼とは別に、HermesやArayaなどの実行結果を確認センターに表示する用途です。tool callは結果を保存してすぐ返り、カードから元のagentへ回答を送る操作はありません。

```json
{
  "source": { "system": "hermes", "type": "cron", "id": "weekly-audit" },
  "execution": { "id": "cron-session-2026-12-05", "startedAt": "2026-12-05T01:00:00.000Z" },
  "result": { "status": "completed", "title": "週次監査", "body": "確認した内容と結果を記載" }
}
```

`source`がupsert対象の安定した識別子です。同じcronは毎回同じ`system`/`type`/`id`（例: `hermes`/`cron`/ジョブID）を使い、`execution.id`と`startedAt`は実行ごとに更新します。session単位の結果なら`type`を`session`、`source.id`をそのsession IDにします（例: `araya`/`session`/`araya:idxxt`）。同じsourceには最新の1件だけを保持し、同一実行の同じ内容は再登録しても重複しません。古い`startedAt`の結果や、現在の実行と開始時刻が同じ別execution IDは上書きされません。異なる`system`は別sourceとして扱います。

結果は`PASEO_HOME/plugin-data/confirmation-center/results/results.json`にローカル保存し、同時に複数のMCP serverから更新しても書き込みが失われないようロックして置換します。カードを一覧から削除すると現在のrevisionだけを非表示にし、同じsourceに新しい結果が登録されると再表示します。結果本文は最大60,000文字、時刻はISO 8601形式で指定してください。

## その他の確認待ち

- Paseo permission requestは許可・拒否でき、対応可能な `question` 形式は選択肢/自由入力を `updatedInput.answers` として返します。未知形式の質問は操作しません。
- `PASEO_HOME/schedules/*.json` を読み、既存agentを対象とするschedule runを表示します。`paseo-decision-inbox-v1` ブロックがあるrunは検証後に判断カードとして表示します。ブロックのない報告は構造化判断項目のない通常報告として本文と自由入力を表示します。ブロックの不在だけでは判断依頼toolの呼び出し有無を判定せず、本文から判断を推測しません。
- `target.type: "new-agent"` のscheduleも、成功runの出力または失敗情報を自動で報告カードに表示します。promptへの `upsert_inbox_result` 指定は不要です。各scheduleの最新の表示対象runを1件だけ表示し、実行中は新しいカードを作らず、画面を開いている間は1分ごとに更新します。報告カードから指示を送ると、scheduleのprovider/cwdでフォローアップエージェントが1件だけ作成され、報告本文と指示が渡ります（runの再開やスケジュール自体の再実行はしません）。カードを非表示にしても次のrunは表示されます。
- 失敗runもエラー状態として表示します。保存された出力がない場合は、agentの直近timelineに同じschedule IDとrun ID（先頭8文字はschedule内で一意な場合のみ）を明記したassistant報告があるときだけ本文を復元表示します。復元表示してもrunを成功扱いにせず、失敗runへの回答送信も行いません。
- 判断toolへの回答は待機中のtool callへ返されます。スケジュール報告への回答は、完了済みrunを再開せず同じagentへの新しいfollow-upとして送信します。いずれもmerge/deploy/削除等の独立した許可にはなりません。
- 「一覧から削除」は既存の判断項目・報告を確認センターから非表示にするだけで、元の記録は削除しません。Paseo標準のpermission requestは削除できません。

## 判断依頼toolの制約

このプラグインとMCP serverはPaseo/Hermesのローカル環境で動きます。表示用のagent記録は `PASEO_HOME/agents/` 直下およびworkspace別directory内から探し、実行中agentの `cwd` とMCP serverの作業directoryが一意に一致したときだけ紐づけます。複数候補でも依頼登録は拒否せず、回答は元のtool callへ返します。回答依頼の保存先は `PASEO_HOME/plugin-data/confirmation-center/agent-decisions/` です。

スケジュール専用の構造化判断manifestを利用する場合は、[REPORT-PROTOCOL.md](./REPORT-PROTOCOL.md) を参照してください。これは本文から判断を推測する代替ではなく、toolを利用できないスケジュール向けの出力契約です。

## インストール

```sh
plugin_dir="/path/to/araya/packages/paseo-confirmation-center"
npm ci --prefix "$plugin_dir"
paseo plugin install "$plugin_dir"
```

インストールはpluginを信頼し、daemon OS user権限で動作させます。
