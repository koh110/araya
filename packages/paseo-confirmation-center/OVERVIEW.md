# 確認センター

Paseo のサイドバーに承認とユーザー判断を集めます。Paseo の保留中 permission を一覧表示し、tool 等の許可・拒否および対応可能な `question` 形式への回答を行います。巡回scheduleの実行結果に明示された判断項目と、Hermes agentがMCP toolで直接登録した判断項目にも回答できます。未知形式の質問は操作を出しません。tool経由の回答は待機中のtool callへ返り、schedule報告への回答は完了済みrunを再開せず同じagentへ新しいメッセージとして送ります。

Hermes agentは `request_human_decision` MCP toolで判断を直接登録し、ユーザー回答が届くまでtool call内で待機できます。回答は同じtool callへ返ります。Paseoの実行中agentを一意に特定できない場合も依頼を受け付け、カードでは一般的なagent名を表示します。スケジュールrunについては `PASEO_HOME/schedules/*.json` のうち既存agentを対象とする記録を読み、`paseo-decision-inbox-v1` fenced blockから判断項目を検証します。blockのない報告は構造化判断項目のない通常報告として本文と自由入力を表示します。blockの不在だけでは判断依頼toolの呼び出し有無を判定せず、本文から判断を推測しません。toolの接続と設定はREADMEを参照してください。

回答済みの判断IDと一覧から削除した項目のIDは `PASEO_HOME/plugin-data/confirmation-center/handled.json` に保存します。「一覧から削除」は確認センターで非表示にするだけで、scheduleや過去の実行記録は変更しません。Paseo標準のpending permissionは隠さず、許可・拒否で応答します。

Paseo permission の許可・拒否は Paseo SDK の permission response API に直接渡します。ユーザー判断の回答は同じ agent への follow-up です。これ自体を merge、deploy、削除等の承認とは扱いません。そうした操作は agent 側の既存承認ゲートに従います。
