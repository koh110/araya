# Paseo Pi Durable Provider

## Overview

Paseo の custom Provider として、既存の Pi Durable SQLite にある conversation を importable session として列挙し、同じ conversation を application-level read-only で表示する。JSONL transcript へのコピーや新しい conversation の作成はしない。

## Technical facts

- Paseo provider protocol v1 (`@getpaseo/plugin` 0.18.1) は `session.list` capability、`sessions` input、`session.persistence` を提供する。
- Pi Durable 1.5.0 は `HarnessOptions.readOnly` を提供し、read-only Harness では `resume()` と全 write/scheduling 操作が `ReadOnlySession` で拒否される。ただし、別 SQLite connection の commit を `observeConversation()` が受信しないことを synthetic DB で確認した。generic viewer の live update は `Storage.scanEntries()` の polling で行う。
- `openNodeSqliteStorage()` は storage open 時に schema 初期化を行い、readonly `DatabaseSync` を渡すと初期化の write statement が失敗することを synthetic DB で確認した。open 前に readonly SQLite connection で `durable_schema.version` を検査し、Pi Durable 1.5.0 の現在 schema と一致しない DB は adapter open 前に拒否する。OS-level readonly file permission はサポートしない。schema が一致した DB では標準 adapter の read methods のみを使い、plugin は commit/mint API を呼ばない。実データ・schema を変更しないことは synthetic DB の snapshot で検証する。
- Araya の既存 conversation を継続する経路は Araya Bridge の Provider とする。Pi Durable read-only viewer から message を submit しない。

## Inputs and outputs

- Provider connection 起動時に `PI_DURABLE_DATABASE_PATH` を環境から読む。絶対 path で、既存の通常ファイルでなければ利用不可。path は persistence data や log に含めない。
- `sessions` は `scanConversations({ order: 'descending' })` で既存レコードだけを列挙し、Paseo `ProviderSessionSummary.persistence` に conversation ID と DB identity hash を保存する。title/description に transcript 内容を含めない。
- `session.open` は persistence の ID と DB identity を検証し、既存 conversation を読み取り専用で開く。新しい conversation は作成しない。
- `history: 'replay'` では fork-aware history をページングして再生する。`history: 'skip'` では保存済みの最後の entry 以降を同期する。`Storage.scanEntries()` を polling して後続 entry を反映する。
- Provider persistence は `{ version: 1, data: { databaseIdentity, conversationId, lastEntryId? } }` とし、絶対 path や transcript 本文を含めない。

## Read-only and lifecycle boundary

- Provider は `session.list` と `session.persistence` のみ advertise し、prompt / interrupt / archive / configure 等の書き込み・制御 capability は advertise しない。予期せず prompt が届いた場合は失敗応答し、処理しない。
- Harness、scheduler、task runner は起動しない。Provider connection ごとに Storage を一度だけ開き、read methods のみを内部 adapter として公開する。conversation close で poll loop を停止し、Provider close で Storage を閉じる。
- DB schema version が不一致の場合は full Storage adapter を開かず、migration を適用しない。DB が見つからない、conversation ID が存在しない、persistence の identity が現在の DB と異なる場合も fail-closed。通常の一覧要求では adapter を開く前に schema version を検査する。
- Paseo plugin は sandbox ではなく daemon の OS user 権限で動く。表示する transcript は元 DB の内容であり、credential 等を含み得る。README に local access 前提と注意を記載する。

## Out of scope

- Pi Durable conversation への新規 message submit / generation / task scheduler の起動。
- DB schema の migration、conversation の fork/copy/export。
- Araya Bridge の変更、Paseo daemon への install/enable、production runtime の変更。
- Pi Durable 独自 extension/tool/model registry の復元。Viewer は stored model messages の表示のみを行う。

## Acceptance criteria

- [ ] `sessions` に既存 conversation が stable ID 付きで返り、DB のない環境では file を作らず失敗する。
- [ ] `session.open` は同じ conversation ID を使い、過去 entry をページングし、安定した timeline item ID で表示する。
- [ ] open 後の writer commit を `Storage.scanEntries()` polling で受信する。
- [ ] Viewer から write/resume/interrupt を行わず、Paseo prompt が届いた場合も fail-closed。
- [ ] schema version 不一致を full Storage adapter open 前に拒否し、persistence identity 不一致では conversation read/attach を拒否する。
- [ ] synthetic SQLite fixture で history、live update、close/detach、非 mutation を test する。
- [x] root の `npm pack` artifact に Provider の runtime files と事前 bundle (`server/dist/index.server.js` / `.d.ts`) を含め、plugin 配下の `node_modules` は含めない。

Paseo server entrypoint は事前 bundle を再 export する。Araya の postbuild は Pi Durable runtime dependencies を esbuild で事前 bundle し、Node builtin 以外の external import が残らないことを確認する。これにより Paseo の plugin import scanner が upstream dependency の型宣言 fallback imports を解決しようとして起動を拒否する問題を回避する。

- [x] plugin typecheck/test と `git diff --check` が pass する。

## Assumptions

- v1 は一つの Paseo Provider connection につき一つの SQLite file を対象にする。設定は Paseo daemon environment の `PI_DURABLE_DATABASE_PATH`。
- SQLite file は Pi Durable 1.5.0 の標準（prefix なし）schema とする。未知の schema は自動 upgrade せず拒否する。
- `sessions` protocol に cursor がないため、要求 limit の範囲で新しい conversation を返す（最大 500 件）。query は ID/親/owner と session title/description に照合し、query 指定時の全件探索は最大 20,000 records に bounded とする。
