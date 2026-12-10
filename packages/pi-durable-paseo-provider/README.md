# Paseo Pi Durable Provider

既存の Pi Durable SQLite に保存された conversation を、Paseo の session 一覧から読み取り専用で開く Provider plugin です。会話を JSONL にコピーせず、Pi Durable が採番した既存 conversation ID を参照します。

## 動作条件

- Paseo CLI/daemon 0.18.1 以上
- Node.js 26.8 以上（Araya と同じ Node runtime）
- Paseo daemon の環境変数 `PI_DURABLE_DATABASE_PATH` に、既存の `agent.sqlite` への絶対 path を設定すること
- SQLite の Pi Durable schema は、この plugin が依存する `@earendil-works/pi-durable` 1.5.0 と同じ version であること

この plugin は daemon の OS user 権限で動き、sandbox ではありません。DB path は user が明示的に設定します。Plugin は `durable_schema` version を SQLite readonly connection で先に確認し、未知の schema は storage open 前に拒否します。Pi Durable の公開 Node SQLite storage adapter は open 時に schema 初期化を行うため、schema が一致した場合に限り標準 adapter を開きます。Plugin のアプリケーション経路は `Storage` read methods のみを使用し、commit/mint API、Harness、scheduler、task runner は呼びません。OS-level readonly file permission での open はサポートしません。

Transcript は元 DB の内容をそのまま表示するため、credential 等が保存されていれば表示され得ます。利用者が管理するローカル DB にのみ接続してください。

## Install

```sh
ARAYA_INSTALL_PREFIX="${ARAYA_INSTALL_PREFIX:-$HOME/.local}"
PI_DURABLE_PROVIDER_PATH="$(npm root --global --prefix "$ARAYA_INSTALL_PREFIX")/araya/packages/pi-durable-paseo-provider"
paseo plugin install "$PI_DURABLE_PROVIDER_PATH"
```

Araya を `npm run deploy` で更新すると、Provider plugin も同じ package 内に配置されます。`ARAYA_INSTALL_PREFIX` は deploy 時に指定した prefix と合わせてください（既定は `$HOME/.local`）。Paseo daemon の起動環境に `PI_DURABLE_DATABASE_PATH=/absolute/path/to/agent.sqlite` を設定し、daemon を再起動してから **Pi Durable** provider を選びます。この plugin は起動環境から値を読みますが、path は Paseo session persistence に保存しません。

Server entrypoint は Araya の build 時に生成する `server/dist/index.server.js` を読み込みます。Pi Durable runtime dependency はこの bundle に含まれ、Paseo の plugin import scanner に package の型宣言を再帰走査させません。source checkout から直接 install する場合は、Araya repository root で先に `npm run build` を実行してください。通常の `npm run deploy` と npm package 作成では build が自動実行されます。

## 操作

- `sessions` は既存 conversation を ID 順に列挙し、fork/owned conversation も含めます。
- session open は同じ conversation の fork-aware history を読み、`Storage.scanEntries()` polling で後続 entry を反映します。
- provider は `session.list` と `session.persistence` のみを advertise します。新規 conversation の作成、prompt 送信、interrupt、archive、設定変更には対応せず、prompt は `read_only_session` で拒否します。
- Pi Durable の標準 Pi JSONL import、Araya Main Provider、Araya Bridge 経由の会話継続とは別の経路です。既存会話の継続・書き込みには session owner の Provider/Bridge を使ってください。

## Development

Araya repository root で先に bundle を生成し、その後 plugin の依存関係と型を確認します。

```sh
cd /path/to/araya
npm run build
cd packages/pi-durable-paseo-provider
npm install --ignore-scripts --no-audit --no-fund --package-lock=false
npm run typecheck
```
