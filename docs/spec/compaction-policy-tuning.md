# Compaction policy の公開設定

## Overview

araya は main model の compaction threshold である `reserveTokens` を 81,920 としてハードコードしている（`agent/host.ts` の `ARAYA_COMPACTION_RESERVE_TOKENS`、modelOverrides 経由）。context window が 128k〜131k の model では blocking threshold が約 46k まで下がり、pi-durable 既定の `backgroundTokens`（32,768）により background threshold が約 13k になる。これは `keepRecentTokens` 既定（20,000）より小さく、圧縮後のベースライン（summary + 直近 20k verbatim ≈ 22k）が既に background threshold を超えるため、マイクロ圧縮が反復発火する（実測: 最大 286 回/日、要約リクエストの input は約 3.8k tokens）。

本 spec は `reserveTokens` / `keepRecentTokens` / `backgroundTokens` を `<dataDir>/config.json` の公開設定にする。推奨値として `backgroundTokens: 0`（blocking 圧縮のみ）と window に見合った `reserveTokens`（例: 16,384）を扱う。summary 出力 cap は `floor(0.8 × reserveTokens)` なので、実測 summary 出力（最大 2.4k tokens）に対して cap 13,107 で約 5.4 倍の余裕がある。設定の無い既存環境では現在の挙動を維持する。

## Inputs & Outputs

`<dataDir>/config.json` の `agent.compaction` に次の任意項目を追加する。

```json
{
  "agent": {
    "compaction": {
      "model": "openai/gpt-6-luna",
      "thinkingLevel": "low",
      "reserveTokens": 16384,
      "keepRecentTokens": 20000,
      "backgroundTokens": 0
    }
  }
}
```

- 3 フィールドとも任意の整数 0 以上。`backgroundTokens: 0` は background 圧縮の無効化（pi-durable の `CompactionPolicy.backgroundTokens` の既定挙動）。
- **1 フィールドでも指定した場合、harness 全体（全 conversation・全 model）の policy として適用する**。pi-durable の解決順（conversation の modelOverrides → harness の modelOverrides → conversation 自身 → harness 全体）に従い、harness 全体層として入る。
- **3 フィールドとも未指定時は現状維持**: main model への modelOverrides `reserveTokens: 81,920` と pi-durable 既定（`keepRecentTokens` 20,000 / `backgroundTokens` 32,768）。部分的指定時は未指定フィールドが pi-durable 既定にフォールバックする。
- `agent.compaction.model` / `thinkingLevel` の既存の解釈・解決規則は変えない。
- 設定は bot 起動時に一度読み、hot reload はしない（`compaction.model` と同じ方針）。

## Data & Provider Boundary

- 追加する外部送信は無い。policy は threshold と summary 出力 cap の計算にのみ使われ、会話本文の移送範囲を変えない。
- 診断イベント（policy 値、validation 結果、contextWindow の解決値）のみを logger に書ける。prompt・summary・tool result の本文は従来どおり記録しない。

## Technical Design

- `config/file.ts`: `agent.compaction` の許可キーに `reserveTokens` / `keepRecentTokens` / `backgroundTokens` を追加する。整数 0 以上を検証し、不正は既存の `invalidConfig` 経路で拒否する。未知キー拒否は既存 mechanism を使う。
- `agent/host.ts`:
  - policy 指定時: `HarnessOptions.settings.compaction` に harness 全体フィールドとして反映する。既存の main model 向け modelOverrides `reserveTokens` は、policy 指定時に二重適用しないよう置き換える。
  - policy 未指定時: 既存の modelOverrides 配線をそのまま維持する。
  - compaction model hook の `maxTokens`（現行 `Math.floor(0.8 * ARAYA_COMPACTION_RESERVE_TOKENS)`）は、実効 `reserveTokens` から同じ式で計算する。実効値は policy 未指定時 81,920（既存配線）、policy 指定時は設定された `reserveTokens`、`reserveTokens` 欠落時 pi-durable 既定 16,384（`effectiveCompactionReserveTokens`）。built-in 側の cap は pi-durable が `min(floor(0.8 × reserveTokens), model.maxTokens)` で自動追従する。
- session 起動時の validation（model 解決の後、既存の fail-closed と同じタイミング）。compaction は session に必須の不変条件のため、**policy の指定有無に関わらず無条件に実行する**。使う `reserveTokens` は実効値（policy 指定時は設定値、未指定時は既存配線の 81,920）:
  - Pi の model registry から解決した main model の `contextWindow` を読む。
  - `contextWindow <= 0`（解決不能）なら session を開始しない。pi-durable は `contextWindow <= 0` で threshold 圧縮を一切発火させない（`harness/generation.js` の `thresholdCompaction`）ため、続行すると compaction されずに context が無制限に増え、provider overflow で壊れる。「圧縮はしなければならない」ため、圧縮保証のない状態では起動しない。
  - `reserveTokens >= contextWindow` なら session を開始しない（blocking threshold が 0 以下になり、全 generation で blocking 圧縮が試行される状態を防ぐ）。
  - 実効 `keepRecentTokens >= contextWindow` なら session を開始しない。compaction は直近 `keepRecentTokens` 分を verbatim で残すため、この値が window 以上だと圧縮後 context が常に window 以上になり、每次 model call が provider overflow する。かつ `selectCut` は `keepRecentTokens` 分しか削れないため再圧縮しても進歩せず、毎 generation 再要約を繰り返す（`effectiveCompactionKeepRecentTokens`: policy 未指定・欠落時 pi-durable 既定 20,000）。
  - validation に使う `contextWindow` は Pi が解決する値（threshold 計算と同じ源）を使う。
  - 拒否時は `araya_compaction_policy_invalid: <model と理由>` を投げ、既存の model 解決失敗（`araya_agent_model_unavailable`）と同じ経路で起動を失敗させる（`compactionPolicyFailure`）。

## Error Handling

- 設定値の構文不正（非整数・負値・未知キー）: config 読込時点で拒否し、設定元と理由を示す。secret は出さない。
- `contextWindow <= 0`（解決不能）: session を開始しない。圧縮保証のない状態を起動しないため。`araya_compaction_policy_invalid` の message に解決元（model 名）と解決値を含め、既存の起動失敗経路で報告する。
- `reserveTokens >= contextWindow`: session を開始しない。`araya_compaction_policy_invalid` の message に解決済み `contextWindow` と実効 `reserveTokens` を含める。
- 実効 `keepRecentTokens >= contextWindow`: session を開始しない。`araya_compaction_policy_invalid` の message に解決済み `contextWindow` と実効 `keepRecentTokens` を含める。
- cap 縮小後の summary 切断: 既存の compaction 診断イベント（`araya_compaction_model_result` の usage・outcome）で monitor し、切断が観測されたら code ではなく config の `reserveTokens` を引き上げて対応する。

## Non-functional Requirements

- policy 未指定時に追加の model call・挙動変化を起こさない（既存の 65,536 output cap・modelOverrides 配線を維持）。
- `backgroundTokens: 0` 指定時に background 圧縮の model call が発生しないことをテストで確認する。
- summary 出力 cap が有効な `reserveTokens` から計算されることを hook・built-in 両方のテストで確認する。
- model 本文・prompt・response を追加ログへ出さない。

## Out of Scope

- 本番 `<dataDir>/config.json` の変更・bot restart/deploy（別途の明示承認で実施。推奨値は `reserveTokens: 16384` / `keepRecentTokens: 20000` / `backgroundTokens: 0`）。
- `enabled` フィールドと conversation 単位の compaction override の公開。
- contextWindow の server からの自動検出・models.json への書き込み（Pi の解決値を使う）。
- compaction 要約への memory distill（別機能として別途評価）。

## Acceptance Criteria

1. config parser が 3 フィールドを任意・整数 0 以上として扱い、不正値・未知キーを拒否し、未指定時の結果・挙動を維持する。
2. policy 指定時に harness 全体の compaction policy として反映され、未指定時に既存の modelOverrides 配線がそのまま有効である。
3. `contextWindow <= 0`（解決不能）、実効 `reserveTokens >= contextWindow`、実効 `keepRecentTokens >= contextWindow` のいずれも session 起動が拒否され（policy の指定有無によらず）、拒否 message に model・該当する解決値・policy 値が含まれる。
4. `backgroundTokens: 0` で background 圧縮の model call が発生せず、blocking 圧縮は従来どおり threshold で発火する。
5. hook の summary 出力 cap が実効 `reserveTokens` の `floor(0.8 × reserveTokens)` になる（built-in 側は pi-durable の自動追従）。
6. unit/integration tests、typecheck、build が通る。

## Assumptions

- pi-durable の既定 policy は `reserveTokens` 16,384 / `keepRecentTokens` 20,000 / `backgroundTokens` 32,768（`harness/agent.js`）。araya の modelOverrides は `reserveTokens` だけの上書き。
- pi-coding-agent の provider-composer は provider 定義に `contextWindow` が無い model へ 128,000 を既定する。Strata server は `context_length: 131,072` を返すが、**Pi が strata model として解決する実効 contextWindow は実装時に probe で検証する**（validation と threshold 計算は Pi の解決値従属）。
- background 圧縮実行中に blocking threshold を超える新 generation が来ると、blocking 分岐が `LiveDoc.compactions` を確認せず 2本目の compaction を作成しうる（`harness/generation.js`）。推奨設定（`backgroundTokens: 0`）ではこの並走が生じない。
- 実測 summary 使用量（input 約 3.8〜4.6k / output 1.4〜2.4k tokens、`araya_compaction_model_result` ログ）を根拠に、cap 13,107 では切断リスクは低いと判断する。断裂が観測された場合の対応は Error Handling どおり config 調整とする。
