# Compaction専用モデルの選択

## Overview

Araya の通常会話モデルを変えず、任意で会話履歴の要約（compaction）だけ別モデルへ振り分けられるようにする。設定が無い既存環境では現在の挙動を維持する。特定のモデルを自動選択したり、本番設定を変更・再起動したりはしない。

## Inputs & Outputs

`<dataDir>/config.json` に次の任意項目を追加する。

```json
{
  "agent": {
    "model": "strata/qwen3.8-flash-next-iq3_xxs",
    "compaction": {
      "model": "<provider>/<model id>",
      "thinkingLevel": "low"
    }
  }
}
```

- `agent.compaction.model` は既存の model reference 規則と同じ `<provider>/<model id>` 文字列。
- `agent.compaction.thinkingLevel` は `off`・`minimal`・`low`・`medium`・`high`・`xhigh`・`max` を受け付け、専用summary requestのreasoning levelだけを設定する。
- `agent.compaction.thinkingLevel` 未指定時は専用modelのPi per-model設定 → Pi default → `medium` に従う。`off` は既存resolverと同様に `minimal` として送る。
- 未指定時は、現在どおり `agent.model`（または Pi の default model）を compaction にも使う。
- 指定時は compaction の要約リクエストだけを選択モデルへ送り、通常会話と child agent は `agent.model` のまま。
- Pi の model registry に存在しない、または認証されていない指定は、`agent.model` と同様に session 開始時に fail closed とする。誤設定を黙って通常会話モデルへ切り替えない。

## Data & Provider Boundary

- `compaction.model` の明示設定が、会話履歴を指定 provider へ送る opt-in となる。provider 間のデータ移送を暗黙に行わない。
- 送信内容は compaction hook が受け取る要約対象の user / assistant / tool-result context。system message と thinking block は含めず、tool result は built-in compaction と同じく最大2,000文字に制限する。tool call は名前と引数を含める。
- 設定は bot 起動時に一度読み、hot reload はしない。既存の実行中 task は実行時点の model で完了させる。
- ログに prompt、summary、tool result を含めない。モデル識別子、処理結果、provider usageの数値のみを診断に使える。

## Technical Design

- `@earendil-works/pi-durable` 1.5.0 の公開 `CompactionTask` / `hook()` / `beforeCompact` API を使う。hook は `HookApi.models` から選択モデルを取得し `completeSimple` を呼び、成功した要約を返す。
- built-in compaction の structured summary contract（Goal / Constraints & Preferences / Progress / Key Decisions / Next Steps / Critical Context）を維持する。
- 応答が clean `stop` で、tool call を含まず、空でない text を返した場合だけ採用する。それ以外（provider error、length、空、tool call）では hook が未決定を返し、built-in compaction に主モデルでの要約を継続させる。
- abort signal と telemetry context を model request へ伝播する。出力 token ceiling は現行値を維持し、モデル切替・thinking level設定と budget 変更を混在させない。
- hook 経由の応答は pi-durable 内部の通常 `recordUsage` 経路を通らない。安全な usage 数値を既存 logger が受け取れるイベントとして記録する。prompt/summary等の本文は記録しない。
- hook 経由の応答の使用量は、built-in の要約と同じく会話の `pi.usage` に加える（`recordModelUsage`）。要約に採用しなかった応答の分も含める。pi-durable 1.11.0 以降は公開 API の `recordUsage` で置き換えられる。

## Error Handling

- 設定値の構文不正、model 不在、auth 不在: session を開始しない。設定元と理由を示し、secretは出さない。
- 実行中の専用モデル request が例外・非成功 stop reason・不正なsummaryを返す: safe failure eventを記録し、主モデルのbuilt-in summarizerへfallbackする。
- fallbackも失敗する場合は pi-durable の既存 compaction failure / queued-input policy に従う。taskを独自に abort/reset しない。
- cancellation: task context の abort signal を専用 request に渡し、cancel後のsummaryを保存しない。

## Non-functional Requirements

- 既定動作の互換性: `compaction.model` 未指定時に追加のmodel callを発生させない。
- 選択modelが利用可能なら、compactionのみそのmodelへroutingされることをテストで確認する。
- hook失敗時にbuilt-in fallbackが有効であり、会話履歴と待機中inputを失わないことを確認する。
- model call の本文・prompt・responseを追加ログへ出さない。

## Out of Scope

- 本番 `config.json` の変更、model選定、bot restart/deploy。
- compaction output token ceiling の引き下げ。直近の修正で低いbudgetによるsummary切断を避ける必要があるため、専用model routingと分けて測定する。
- streaming progress UI、hierarchical/chunked compaction、provider failover policy。
- pi-durableの durable usage ledger API変更。

## Acceptance Criteria

1. `agent.compaction.model` と `agent.compaction.thinkingLevel` をconfig parserが正しく扱い、既存configの結果・挙動を維持する。
2. 設定modelをmodel registryと認証から解決し、利用不能ならsession startupを拒否する。
3. 未指定時はbuilt-in compactionに追加hook/model callがなく、既存の65,536 output capを維持する。
4. 指定時は clean summary responseを専用modelと解決済みthinking levelから取得し、同じcompaction taskがsummaryを保存して待機中generationを続行する。
5. 専用modelの例外・error/length/空text/tool callでbuilt-in主モデルcompactionへfallbackする。
6. abort signalを伝播し、summary内容やtool結果をログに含めない。
7. unit/integration tests、typecheck、buildが通る。

## Assumptions

- 既存の `beforeCompact` hook は built-in compaction より先に呼ばれ、summaryを返すとbuilt-in taskがそのsummaryを保存する（installed pi-durable 1.5.0 の実装で検証済み）。
- compaction専用modelの具体的なprovider/idは利用者が明示設定する。別providerへ履歴を送ることを既定動作にしない。
- `completeSimple` は単一system/user requestでのsummary生成に使用でき、model runtimeの既存認証を使う。
