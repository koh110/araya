# 巡回レポート decision contract

この文面を、判断を伴う Paseo schedule の prompt に加える。既存の安全境界・報告要件は削除しない。

## 出力規則

各 run の最終報告に、末尾で `paseo-decision-inbox-v1` の fenced code block をちょうど1つ出力する。block の中はJSONのみ。判断待ちがなければ `{"version":1,"decisions":[]}` を出力する。通常の本文からプラグインは判断待ちを推測しない。

```paseo-decision-inbox-v1
{"version":1,"decisions":[]}
```

`decisions` の各要素:

- `id`: 同じ未解決の判断ではrunをまたいでも同じ安定IDを使う。別の判断・対象・選択肢セットへ変化したら新しいIDにする。
- `title`: 一覧で読める短い判断名。
- `question`: ユーザーが決めることを一問で表す。
- `context`: 事実、候補の違い、影響、リスク。URL・Issue/PR・runなどの対象を含める。GitHub参照（Issue・PR・run・commit・fileなど）は、読者がそのまま開けるフルURL（例: https://github.com/<owner>/<repo>/pull/<n> 、…/actions/runs/<id> 、…/commit/<sha> ）で必ず書く。番号やkeyだけにはしない。
- `choices`: 任意。各choiceは `id`, `label`, `reply` を持つ。labelはUIのボタン、replyは選択時に同じagentへ送る明示的な指示文。
- `allowFreeform`: 自由入力を許すか。通常は `true`。

例:

```paseo-decision-inbox-v1
{"version":1,"decisions":[{"id":"task-order","title":"タスクの着手順","question":"候補1と候補2のどちらを先に進めますか？","context":"候補1=既存状態の調査。候補2=依存更新。どちらも対象の現状と既存作業を確認してから着手します。","choices":[{"id":"candidate-1","label":"候補1から","reply":"候補1を先に進めてください。着手前に対象の現状と既存作業を確認し、実行・検証してください。"},{"id":"candidate-2","label":"候補2から","reply":"候補2を先に進めてください。着手前に依存状態と既存作業を確認し、実行・検証してください。"}],"allowFreeform":true}]}
```

## 運用境界

- 回答を受け取った後のrunでは、そのdecision IDを未解決として再掲しない。必要なら実行結果・検証結果を報告する。回答がない間は同じIDを維持し、選択肢を勝手に実行しない。
- decision blockは通常の報告本文の代替ではなく、構造化された補助情報である。JSON不正時はプラグインがfail-closedでカードを作らない。
- decisionのGitHub参照がフルURLでない場合、プラグインはカード作成をブロックしない。確認センターに参照先を特定できない旨の警告を表示し、回答を受け取った際にagentへフルURLへの修正を促す注記を送る。
- 選択肢のreplyは、ユーザーが選択した後にagentへ渡す指示である。`approve` だけの曖昧な文言にせず、対象・操作・範囲を明示する。merge、deploy、外部送信、不可逆操作の既存承認ゲートを上書きしない。
- runの記録だけからagentの実行状態を推測しない。reportへの回答は同じagentへの新しいfollow-upであり、完了済みrunの再開ではない。
