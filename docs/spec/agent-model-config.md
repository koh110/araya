# 設定ファイルによる agent session の model 指定

内蔵 Pi の設定・認証・session は `<dataDir>/pi`（既定 `~/.araya/pi`）に置きます。`settings.json`・`auth.json`・`models.json`・`models-store.json`・`sessions/`・Pi SDK が管理する `bin/` はここに置きます。Araya 側の TUI（`araya` または `araya pi`）で `/login` と `/model` を設定します。

## 概要

Discord 会話の agent session（main も child も）が使う model と thinking level を、Araya の設定ファイルで指定します。任意で compaction 専用 model も指定できます。指定した model が使えないときは別の model に切り替えず、会話 session を開始しません。

## 設定ファイル

- 場所は `<dataDir>/config.json`（既定 `~/.araya/config.json`）。`dataDir` は `ARAYA_DATA_DIR` で変わります。
- 形式は UTF-8 の JSON object で、64 KiB までです。top-level key は `agent` だけです。`agent` 自体は省略できますが、指定する場合は object でなければならず、`model` は必須、`thinkingLevel` と `compactionModel` は省略可能です。`compactionThinkingLevel` は `compactionModel` と併用する場合に省略可能です。したがって `{}` は設定なしとして有効ですが、`{"agent":{}}` と `{"agent":{"thinkingLevel":"high"}}` は不正です。
- `agent.model` は `<provider>/<model id>` 形式です。最初の `/` で分けるため、model id に `/` を含められます（例: `openrouter/moonshotai/kimi-k2.6`）。provider と model id は空にできず、空白・制御文字を含めず、合計200文字までです。
- `agent.thinkingLevel` は省略可能で、`off`・`minimal`・`low`・`medium`・`high`・`xhigh`・`max` のいずれかです。
- `agent.compactionModel` は省略可能な `<provider>/<model id>` です。指定すると compaction の要約だけがその model を使い、通常会話・child agent は `agent.model` を使います。未指定なら既存どおり通常会話 model を使います。model は Pi の model registry に存在し、認証済みでなければなりません。別 provider を指定すると要約対象の会話 context がその provider へ送られるため、明示設定を opt-in とします。
- `agent.compactionThinkingLevel` は compaction 専用 model の reasoning level です。`off`・`minimal`・`low`・`medium`・`high`・`xhigh`・`max` を指定でき、`compactionModel` が無い場合は設定エラーです。未指定なら専用modelのPi per-model設定 → Pi default → `medium` の順で決めます。`off` は `minimal` として送ります。
- 知らない key、型の違う値、`null` は拒否します（例: `unknown key(s) in agent: fallbackModels`）。ファイルが存在するのに読めない、壊れた symlink、通常 file でない、64 KiB 超、UTF-8/JSON/schema が不正な場合、`invalid Araya config file <path>: <理由>` で失敗します。
- `araya`（引数なし）、`araya pi`、`araya --help` はこの設定を読みません。Discord bot は agent host を開くとき（起動時）に 1 回読みます。設定を変えたら bot を再起動するまで反映されません。

例:

```json
{
  "agent": {
    "model": "openai/gpt-5.5",
    "compactionModel": "strata/qwen3.8-flash-next-iq3_xxs",
    "compactionThinkingLevel": "low",
    "thinkingLevel": "high"
  }
}
```

## Pi settings からの初期設定はしない

TUI の `/model` が Pi の `<dataDir>/pi/settings.json` に保存した default provider/model を、araya が `config.json` へ自動で写すことはありません。`config.json` が無いときは、実行時に Pi の default provider/model を使います（下の「model の選び方」）。araya 用の設定を明示したいときは利用者が `config.json` を書きます。

## model の選び方

- `agent.model` があれば、その provider と model id を Pi の model runtime から検索します。
- `agent.compactionModel` があれば、同じ model runtime と認証から compaction model を解決します。解決に失敗した場合は session を開始しません。
- `agent.compactionModel` が無ければ、通常会話 model を compaction にも使います。
- `agent.model` が無い（config 無い・`agent` 省略）なら、Pi の `SettingsManager` が持つ default provider/model を使います。
- provider・model id が決まらない、model が Pi の一覧に無い、認証が設定されていない場合は、会話 session を開始せず、理由を channel に伝えます（例: `model が設定されていません。araya pi で /login と /model を実行してください`）。別 model への fallback はしません。
- thinking level は、設定ファイルの値 → Pi の model ごとの設定 → Pi の default → `medium` の順で決め、選ばれた model の対応範囲に丸めます。設定が `off` のときは Pi 側の最小の thinking に写像します。
- 設定ファイルの model 指定が無いことを `null` として扱い、source は `araya-config`・`pi-settings` のいずれかとして保持します。

## 責務の分担

- `loadConfig(env)` は環境変数と data directory を解決します。`loadConfigFile(configPath)` は設定ファイルを読み、model の値を検証します。
- `resolveAgentModel(models, configured, piSettings)`（`src/agent/model.ts`）が config の model 指定と Pi の既定から model を決め、使えないときは `{ ok: false, message }` を返します。host は失敗を `araya_agent_model_unavailable` に変えて会話 session を開きません。
- `agentModel` は `{ provider, id, thinkingLevel } | null`、`compactionModel` は `{ provider, id, thinkingLevel } | null` です。`null` の `agentModel` は設定ファイルに通常会話 model 指定が無いことを表し、`null` の `compactionModel` は専用 model が未指定であることを表します。専用 model の `thinkingLevel` は `compactionThinkingLevel` を反映します。

## 今回の対象外

- 利用上限に達したときの fallback model と自動 retry
- 会話ごとの model 指定
- 設定ファイルの hot reload
- model 利用可否を事前表示する独立 command
- YAML・TOML・コメント付き JSON

## Assumptions

- JSON を使い、Node.js 標準機能で読みます。依存を増やさず、Pi の settings と同じ形式で扱うためです。
- Araya config は data directory に置き、Pi の状態と同様に `ARAYA_DATA_DIR` で切り替えます。
- 不正な設定のまま会話を開始しません。bot は起動を続け、会話 session を開かないことで会話機能を利用不可にします（channel への応答と `discord_chat_unavailable` log）。
- thinking level を省略した場合は Pi の設定に従います。
