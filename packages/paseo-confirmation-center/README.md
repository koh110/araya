# Paseo 確認センター

Paseo サイドバーにpermissionと人間の判断依頼を集めるローカルプラグインです。スケジュール出力に依存せず、Hermes agentは `request_human_decision` MCP toolを呼び出して判断を直接登録できます。回答が届くまでtool callは待機し、回答後にagentへ返します。

## 判断依頼tool

Paseo pluginをインストールした後、Hermes AgentからMCP serverを登録します。

```sh
plugin_dir="/path/to/araya/packages/paseo-confirmation-center"
npm ci --prefix "$plugin_dir"
hermes mcp add paseo-confirmation-center --command node --args "$plugin_dir/server/decision-mcp.ts"
```

toolを複数時間待機可能にするため、Hermesの利用profileにある `mcp_servers.paseo-confirmation-center.timeout` を `21600` 秒に設定してください。`hermes mcp add` の対話では `request_human_decision` を有効にします。MCP serverの作業directoryは、Hermesがsessionに設定したworkspace directoryを使います。

agentは `request_human_decision` にタイトル、質問、背景、任意の選択肢を渡します。Paseo agent記録から呼び出し元を一意に特定できる場合は表示名に利用し、複数または記録なしの場合は「Hermes agent」と表示します。依頼は `PASEO_HOME/plugin-data/confirmation-center/agent-decisions/` に0600のファイルとして保存され、確認センターに表示されます。人間が回答するまでtool callは最大6時間待機し、回答は依頼した同じMCP tool callへ返ります。待機が中断・timeoutした場合も、回答を得るまで判断対象の操作を進めてはいけません。

## その他の確認待ち

- Paseo permission requestは許可・拒否でき、対応可能な `question` 形式は選択肢/自由入力を `updatedInput.answers` として返します。未知形式の質問は操作しません。
- `PASEO_HOME/schedules/*.json` を読み、既存agentを対象とするschedule runを表示します。`paseo-decision-inbox-v1` ブロックがあるrunは検証後に判断カードとして表示します。ブロックのない報告は構造化判断項目のない通常報告として本文と自由入力を表示します。ブロックの不在だけでは判断依頼toolの呼び出し有無を判定せず、本文から判断を推測しません。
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
