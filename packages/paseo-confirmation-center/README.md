# Paseo 確認センター

Paseo サイドバーに承認待ちとユーザー判断を集約するローカルプラグインです。Paseo 標準の permission request を許可・拒否できるほか、既存 agent 向けスケジュールの実行結果に含まれる構造化判断項目へ回答できます。

## 動作

- `PASEO_HOME/schedules/*.json` を読み、既存 agent を対象とする schedule と run 出力を表示します。新規 agent schedule は対象外です。
- `paseo-decision-inbox-v1` ブロックがある run は schema validation 後に選択肢として表示します。ブロックがない旧形式は過去の報告として表示し、自由入力を同じ agent へ送るだけです。本文から承認や質問を推測しません。
- 回答は、元runを再開せず、記録された同じ agent へ follow-up message として送信します。回答後の作業は agent に委ねます。回答送信は merge/deploy/削除等の独立した許可を与えません。
- Paseo permission はPaseo SDKの `respondToPermission` で応答します。tool 等の許可・拒否に加え、対応可能な `question` 形式は選択肢/自由入力を表示し、回答内容を `updatedInput.answers` として返します。未知形式の質問は誤応答防止のため操作を出しません。
- 「一覧から削除」は判断項目・過去報告を確認センターから非表示にするだけで、scheduleやrunの記録は削除しません。回答済み・非表示のIDは `PASEO_HOME/plugin-data/confirmation-center/handled.json` に `0600` のファイルで記録します。Paseo標準の承認待ちは隠さず、許可・拒否で応答してください。

## 判断データの出力形式

スケジュールの prompt に、[REPORT-PROTOCOL.md](./REPORT-PROTOCOL.md) の出力規則を追加してください。出力例:

```paseo-decision-inbox-v1
{"version":1,"decisions":[{"id":"task-order","title":"タスクの着手順","question":"どちらから始めますか？","context":"候補1は既存状態の調査、候補2は依存更新です。","choices":[{"id":"candidate-1","label":"候補1から","reply":"候補1から着手してください。現在状態を確認してから開始してください。"},{"id":"candidate-2","label":"候補2から","reply":"候補2から着手してください。現在状態を確認してから開始してください。"}],"allowFreeform":true}]}
```

## セキュリティと制限

このプラグインはPaseoの信頼済み・非sandbox pluginとしてdaemon OS user権限で動きます。schedule JSONは読み取り専用です。回答済み記録だけをplugin専用ディレクトリへ書き込みます。対象agentが一覧に存在しない場合、回答送信は拒否します。

Paseo SDK 0.18.2にはschedule list APIがないため、このプラグインはローカルの schedule JSON ファイルを読み取り専用で参照します。Paseo CLIの管理APIで見えないscheduleが存在するため、定義の更新は行いません。scheduleの実行結果にdecision manifestがない場合は旧形式として扱います。

## インストール

```sh
plugin_dir="$(npm root -g)/araya/packages/paseo-confirmation-center"
npm ci --prefix "$plugin_dir"
paseo plugin install "$plugin_dir"
```

インストールは plugin を信頼し、daemon OS user 権限で動作させます。
