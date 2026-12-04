# 確認センター

Paseo のサイドバーに承認とユーザー判断を集めます。Paseo の保留中 permission を一覧表示し、tool 等の許可・拒否および対応可能な `question` 形式への回答を行い、巡回スケジュールの実行結果に明示された判断項目へ回答できます。未知形式の質問は誤応答防止のため操作を出しません。回答は完了済み run を再開するのではなく、記録された同じ agent へ新しいメッセージとして送ります。

プラグインは `PASEO_HOME/schedules/*.json` のうち既存 agent を対象とするスケジュール記録を読み取ります。新しい判断項目は、実行結果の `paseo-decision-inbox-v1` fenced block から検証して表示します。通常の報告文から判断を推測しません。未変換の旧形式レポートは本文と自由入力だけを表示します。

回答済みの判断IDと一覧から削除した項目のIDは `PASEO_HOME/plugin-data/confirmation-center/handled.json` に保存します。「一覧から削除」は確認センターで非表示にするだけで、scheduleや過去の実行記録は変更しません。Paseo標準のpending permissionは隠さず、許可・拒否で応答します。

Paseo permission の許可・拒否は Paseo SDK の permission response API に直接渡します。ユーザー判断の回答は同じ agent への follow-up です。これ自体を merge、deploy、削除等の承認とは扱いません。そうした操作は agent 側の既存承認ゲートに従います。
