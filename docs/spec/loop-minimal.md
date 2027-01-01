# loop 最小形（wakeup と dispatch の inject）

## 概要

loop は「Araya が人間の依頼を待っている時間」に、設定した目的（goal）について **観測し、次の一手を判断し、記録する** loop。判断 result は state に残り、必要なら Discord へ 1 件通知する。**loop の判断 run 自身には tool が無い**（model に tool を渡さず、file を書き換えず、process を起動しない）。判断 run が `dispatch` を出しても、ここで作業は始まらない。

`dispatch` / `investigate` proposal を作業 session へ inject し、調査から必要な修正・検証まで agent が実行する（`runWorker` が無い session では main 会話への inject に fallback する）。新規設定の既定は `mode=active` / `autoDispatch=true`（ただし `enabled=false`）。`autoDispatch=false` の明示設定時のみ人間の dispatch が必要。定期巡査も自律作業の入口。Araya 自身への自己改善は候補・評価まで自律、適用ごとに人間承認。

Araya の常駐 process（起動順は `src/app/host.ts`。今の transport は Discord だけ）の中に loop として常駐し、`<dataDir>/loop/state.json` を single source of truth にする。CLI（`araya loop`）と同じ file を lock で共有する。

model を呼ぶかどうか・人間に何を返すか・作業 session へ何を流すかは、可能な限り **deterministic な code 側**で決める（観測 fingerprint の precheck、watchdog、daily limit、提案の保持と期限、goal の review 期限、通知の allowlist、digest、inject の gate（`mode` / `autoDispatch` / `INJECTABLE_DECISIONS` / cooldown / daily limit / attempts 上限））。model に「働きすぎないこと」を判断させない。

## 既存稼働環境への適用

既存 state の利用者設定を暗黙に上書きしない。以前の既定値が残っている環境で自律実行を有効にするには、利用者が `araya loop settings set --mode active --auto-dispatch true --max-runs-per-day 0 --max-injects-per-day 0 --inject-cooldown-minutes 0 --goal-review-days 0` を実行する（`enabled` は別途明示）。既に保存された Goal の review deadline/permission/autoDispatch は必要なら `goal update --review-at none --permission inherit --auto-dispatch inherit` で個別に変更する。停止済み goal は勝手に再開しない。明示した read-only は維持する。

## state と file

```text
<ARAYA_DATA_DIR>/loop/state.json   # goals・settings・schedule・判断 run・proposals・inject request の記録
<ARAYA_DATA_DIR>/loop/.state.lock  # proper-lockfile（bot loop と CLI の read-modify-write を直列化）
<ARAYA_DATA_DIR>/hoot/state.json   # 廃止済み。runtime は参照せず、旧pathからの自動移行もしない
```

- 現行 state の `version` は **12**（`LOOP_STATE_VERSION`）。通常runtimeは現行形式だけを受け付け、旧形式を読み込み時に変換しない。deployでは停止後に使い捨ての `scripts/migrate-loop-state-v12.mjs` を一度実行し、version 9/10/11を現行形式へ移す。version 1〜8向けの互換処理・段階移行は残さない。
- version 9/10からの移行では、従来どおり旧 `expired` statusを `open` に戻し、曖昧なlegacy staleを `review_required` として保留回答を実行可能にしない。version 11の作業根拠には対象・検証結果・報告参照が無いため、対象と検証を明示的な `unknown`、報告参照を `null` として加える。移行不能または不正なstateならdeployを失敗させる。
- state は JSON 1 件。壊れた file は **復旧せず** `loop_state_invalid` の誤りとして表面化する（黙って初期化しない）。backup / 復元は、下記「state のバックアップと復元」の手順に従う。
- 判断 run の記録（`runs`）は直近 200 件だけ保つ（`MAX_RUNS_KEPT`）。proposals は直近 50 件（`MAX_PROPOSALS_KEPT`。closed を古い順に落として open を残す）。open な proposal は最大 10 件（`MAX_OPEN_PROPOSALS`）。inject request（`injectRequests`）は直近 20 件（`MAX_INJECTS_KEPT`。terminal（`injected` / `failed`）を古い順に落とし、terminal が無いときだけ oldest pending を落とす）。
- `isLoopStateShape` は現行schemaだけを検証する。stateの各field・上限・statusの定義はこの文書の各節と現行validatorを基準とする。旧versionの形はruntime readで受け付けず、deploy migrationが対象にできるのは明示したversion 9/10/11だけ。
- 観測 snapshot（`loop.observations`）は直近 8 occurrence（`OBSERVATION_SNAPSHOTS_KEPT`）に、**delivery が参照している snapshot（`injectRequests[].deliveredEvidenceKey`）を加えて**保つ（`appendObservationSnapshot(observations, snapshot, pinnedEvidenceKeysOf(state))`。合計は `OBSERVATION_SNAPSHOTS_MAX = OBSERVATION_SNAPSHOTS_KEPT + MAX_INJECTS_KEPT` まで。pinned になれる数は inject request の数以下なので bound を越えない）。window だけで切ると delivery 数時間後に before 側が消えて goal への効果を評価できなくなるため。同じ `occurrenceKey` の書き直しは 1 件に揃えて append。**external text（title・body・gap text）は snapshot に残さない**（number・件数・fingerprint・時刻だけ）。会話 transcript を loop の JSON に増やさないという約束を evidence でも守る。
- 書き込みは `state.json.<rand>.tmp` → rename（atomic）。directory は `0700`、file は `0600`。
- 会話 transcript は loop の JSON には含めない。loop 専用の Pi durable conversation id（number）だけ保存し、main の Discord 会話とは別に opens する。

## state のバックアップと復元

loop の永続 state は `<dataDir>/loop/state.json` 1 file。`.state.lock` は実行中の排他用なので backup に含めない。state には goal・設定・判断履歴・inject 状態が含まれるため、backup directory は `0700`、backup file は `0600` にし、`<dataDir>` の外へ置く。

次の手順は Araya を動かす同じ OS user で実行する。`araya service status` の `unit:` と `state file:` を使って対象の unit と data directory を確認し、複数の bot がある場合は意図した data directory と一致することを確かめる。以下の `data_dir` / `unit` はその出力に合わせる。unit を止める前に `araya loop inject list --data-dir "$data_dir"` を確認する。

### backup

```bash
set -euo pipefail
umask 077
status="$(araya service status)"
unit="$(printf '%s\n' "$status" | awk -F': ' '$1 == "unit" { print $2; exit }')"
discord_state="$(printf '%s\n' "$status" | awk -F': ' '$1 == "state file" { print $2; exit }')"
test -n "$unit" && test -n "$discord_state"
data_dir="$(dirname "$(dirname "$discord_state")")"
loop_state="$data_dir/loop/state.json"
backup_dir="$HOME/.local/share/araya-backups/loop"
mkdir -p -- "$backup_dir"
chmod 700 -- "$backup_dir"

araya loop inject list --data-dir "$data_dir"
systemctl --user stop "$unit"
if systemctl --user is-active --quiet "$unit"; then
  printf 'unit が停止していません: %s\n' "$unit" >&2
  exit 1
fi
test -s "$loop_state"
araya loop status --data-dir "$data_dir" >/dev/null
backup="$(mktemp "$backup_dir/loop-state-$(date -u +%Y%m%dT%H%M%SZ).XXXXXX")"
install -m 600 -- "$loop_state" "$backup"
cmp -- "$loop_state" "$backup"
printf 'backup: %s\n' "$backup"

systemctl --user start "$unit"
araya service status
```

`stop` が完了して unit が inactive になった後にだけ copy する。copy または確認に失敗した場合も、原因を確認した後に unit を再開する。稼働中に取る場合は `agent.sqlite` と 1 組にし、取る順序も守る必要があるので（[実測した条件](pi-durable-capability-matrix.md#バックアップ--復旧)）、この手順では行わない。

### restore

restore は backup 時点への巻き戻しであり、後から加えた goal・設定・履歴を統合しない。外部で実行済みの作業も巻き戻らない。実行前に現在の `inject list` と backup 時刻を比較し、`pending`・`unknown` を含む案件は外部の状態を照合するまで進めない（https://github.com/koh110/araya/issues/83）。backup は現行の version 12 であること。version 9/10/11 の backup は通常 runtime で直接読めないため、この手順で復元しない。

```bash
set -euo pipefail
umask 077
backup='/absolute/path/to/loop-state-backup.json'
status="$(araya service status)"
unit="$(printf '%s\n' "$status" | awk -F': ' '$1 == "unit" { print $2; exit }')"
discord_state="$(printf '%s\n' "$status" | awk -F': ' '$1 == "state file" { print $2; exit }')"
test -n "$unit" && test -n "$discord_state" && test -s "$backup"
data_dir="$(dirname "$(dirname "$discord_state")")"
loop_state="$data_dir/loop/state.json"
backup_dir="$HOME/.local/share/araya-backups/loop"
mkdir -p -- "$backup_dir"
chmod 700 -- "$backup_dir"

# 出力を確認し、外部状態の照合が必要ならここで止める。
araya loop inject list --data-dir "$data_dir"
printf 'pending / unknown の外部状態を照合済みなら restore と入力してください: '
read -r confirmation
test "$confirmation" = restore

# backup を隔離した data directory で validator に通す。失敗したら続けない。
validation_dir="$(mktemp -d "$data_dir/.loop-restore.XXXXXX")"
trap 'rm -rf -- "$validation_dir"' EXIT
mkdir -p -- "$validation_dir/loop"
install -m 600 -- "$backup" "$validation_dir/loop/state.json"
araya loop status --data-dir "$validation_dir" >/dev/null
rm -rf -- "$validation_dir"
trap - EXIT

systemctl --user stop "$unit"
if systemctl --user is-active --quiet "$unit"; then
  printf 'unit が停止していません: %s\n' "$unit" >&2
  exit 1
fi
rollback="$(mktemp "$backup_dir/loop-state-before-restore-$(date -u +%Y%m%dT%H%M%SZ).XXXXXX")"
install -m 600 -- "$loop_state" "$rollback"
staged="$data_dir/loop/.state.restore.$$"
install -m 600 -- "$backup" "$staged"
mv -f -- "$staged" "$loop_state"
cmp -- "$backup" "$loop_state"
araya loop status --data-dir "$data_dir"

systemctl --user start "$unit"
araya service status
```

復元後の `araya loop status` が失敗した場合は unit を起動せず、`rollback` を同じ `staged` → `mv` の手順で戻し、再度 status が通ることを確認する。復元後に unit が ready にならない場合も、`araya service status` と log を確認する。`state.json` の書き換えは同じ directory 内の一時 file からの rename で行い、途中の内容を見せない。

rollback の例:

```bash
staged="$data_dir/loop/.state.restore.$$"
install -m 600 -- "$rollback" "$staged"
mv -f -- "$staged" "$loop_state"
cmp -- "$rollback" "$loop_state"
araya loop status --data-dir "$data_dir"
```

rollback 後の validation が通るまで unit は起動しない。

## settings

| key                          | default                        | 意味                                                                                                                                                                                                    |
| ---------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`                    | `false`                        | false の間は model も gh も呼ばない（tick gate を抜けない）。**inject の poll も走らない**（pending request を作らず submit しない）                                                                    |
| `mode`                       | `active`                       | `dry_run` は明示的な試験モード（inject request を作らない）。`active` は goal の実行。                                                                                                                  |
| `tickMinutes`                | `60`                           | schedule occurrence の間隔（5〜1440）                                                                                                                                                                   |
| `maxRunsPerDay`              | `0`                            | UTC 1 日あたりの判断 run 上限。`0` は制限なし、`1〜48` は有限の上限。**model を呼んだ run だけ**を数える。precheck の noop は budget を使わない                                                         |
| `notifyDecisions`            | `["request_human", "invalid"]` | 即時 Discord に送る decision の allowlist。`noop` / `wait` 等は digest に出す（`notifyNoop` は撤去）                                                                                                    |
| `precheckObservation`        | `true`                         | 観測 fingerprint が前回と同じ occurrence では model を呼ばない（観測に gap がある occurrence では precheck しない）                                                                                     |
| `watchdogHours`              | `24`                           | precheck で飛ばしていても、この時間以内に 1 回は model で全体を見せる（1〜168）                                                                                                                         |
| `digestHourUtc`              | `21`                           | digest を送る UTC hour（0〜23）。`none`（`null`）で無効                                                                                                                                                 |
| `resetConversationAfterRuns` | `24`                           | この model run 数で loop 判断会話を新しくする（0 で無効）                                                                                                                                               |
| `goalReviewDays`             | `0`                            | 新しい goal に自動で入れる review 期限の日数（0〜365。0 で無期限）                                                                                                                                      |
| `goalPatrolMinutes`          | `60`                           | active goal の定期巡査間隔（0〜43200、0 で巡査なし）。autoDispatch と goal の明示 permission が許せば巡査から通常開発を自律実行。                                                                       |
| `proposalTtlHours`           | `72`                           | 未応答の proposal を open で保持する期限（1〜720）                                                                                                                                                      |
| `maxProposalReminders`       | `3`                            | 1 件の proposal への再提醒の上限（0〜10。0 で送らない）                                                                                                                                                 |
| `autoDispatch`               | `true`                         | `mode=active` で investigate/dispatch を自動 inject。明示 `false` は手動のみ。                                                                                                                          |
| `maxInjectsPerDay`           | `0`                            | UTC 1 日に inject request を作る上限（0〜10）。**人間の承認で作った分も数える**。0 は無制限（daily limit を使わない）                                                                                   |
| `injectCooldownMinutes`      | `0`                            | 同じ goal・proposal の直前の inject request の `createdAt` からの cooldown（0〜1440 分）。別の goal は待たせない。0 で無効                                                                              |
| `conversationRead`           | `false`                        | true のときだけ判断 run に **メイン会話の transcript を読む read-only tool**（`read_conversation`）を入れる。main 会話への送信・file 編集・child 作成はできない（下の「判断会話から main 会話を読む」） |

## goal

loop が「人間の代わりに気にしている対象」。key は一意（`LOOP_GOAL_KEY_PATTERN` = 先頭 `[a-z0-9]`、以降 `[a-z0-9-]` まで、1〜64 文字。`.` は使えない）。

```sh
araya loop goal add --key araya-quality \
  --objective "open issue と draft PR を拾って次作業の提案を作る" \
  --scope github:koh110/araya \
  --constraint "merge は人間の承認後だけ"
```

- `scope` は `github:owner/repo` と `github:owner/*` wildcard（goal 1 件に最大 12 entry）。wildcard は `gh repo list <owner>` で展開し（archived を除き repo 名昇順・決定的）、明示指定 repo を優先して dedupe した残り枠まで採用する（展開失敗・truncation は gap として記録し観測は失敗させない。snapshot に載るのは展開後の実 repo）。observation はそのうち最大 6 repo（`OBSERVATION_REPOS_MAX`）に集める。
- status は `active` / `paused` / `retired`。active が 1 つ以上あるときだけ tick が進む。goal は最大 20 件。
- `reviewAt` は goal の review 期限（ISO UTC。`YYYY-MM-DD` は 00:00 UTC）。未指定時の解決規則（`parseReviewAt`）: **new は `settings.goalReviewDays`（`0` なら `null` で無期限）／update は `--review-at` を渡さない限り現在の値を保持（goal 編集で review を伸ばさない）／`none`・`null`・空 text は無期限（既定日数を足し直さない）**。CLI は `--review-at <YYYY-MM-DD | ISO datetime | none>`。
- `reviewAt` を過ぎた active goal は tick 冒頭で **model を呼ばず自動 `paused`** になり、goal ごとに 1 件案内を送る。人間の応答は `goal resume`（続ける）か `goal retire`（終わらせる）。loop が同じ空腹を繰り返さないための期限付きの歯止め。
- `lastPatrolAt` は goal ごとの **定期巡査の基準時刻**（`null` か ISO UTC。「goal の定期巡査」）。`goal add` / migration 後は `null` で、**巡査 inject の delivery が成功したときだけ進む**（失敗・retry では進めない）。`goal update` は `createdAt` / `lastPatrolAt` を保持する（goal 編集で巡査基準をリセットしない）。巡査期限の判定基準は `lastPatrolAt ?? updatedAt ?? createdAt`。配送が試行上限まで失敗した後は、失敗した時刻からも数える（「goal の定期巡査」）。CLI の `goal list` は `lastPatrolAt: …（未巡査）` を出す
- `goal resume`（`setGoalStatus active`）は review 期限も扱う: **過ぎた期限は `settings.goalReviewDays` 分伸ばす**（過ぎていない期限は動かさない／無期限の goal は `null` のまま／`goalReviewDays=0` なら無期限に戻す）。`goal pause` は期限を変えない。resume が期限を伸ばさないと、次の tick で即再 pause になる（test で固定）。
- Paseo の画面からの一時停止・再開（Bridge の `loop.goal.pause` / `loop.goal.resume`）も、CLI と同じ `setGoalStatus` を使う。画面の表示が古い場合に備え、一時停止は `active`、再開は `paused` の goal だけに効く。それ以外の status なら何も変えず、`loop_goal_changed` と今の status を返す（退役した goal を戻さない）。
- **`goal purge --key <key>` は retired の goal だけを state から除く（Issue #72: retire の 2 段目）**。retire は goal を `retired` にするだけで goal 一覧・`goal list`・digest・prompt の goal block に残り続けるため、役割を終えた goal を一覧から落とす手段として purge を置く。purge は **key を明示した 1 件だけの削除**で、自動・暗黙・期限ベースの purge はしない（`retired` を自動で purge する code は無い）。
  - gate は status だけ: `active` / `paused` は `loop_goal_not_retired`（`先に araya loop goal retire --key <key>` を書く）、goal 一覧に無い key は `loop_goal_not_found`。`retired` だけが通る（goal が 0 件になっても state は valid で、`goal list` / `status` / `evidence` / `proposal history` はそのまま読める）
  - 消すのは `state.goals` の該当 1 件と **goal 単位の derived data**（`loop.goalFingerprints` の該当 key）だけ。fingerprint を残すと `anyGoalChanged` が「goal が消えた」変化として precheck を越えて model を呼ぶ（test で固定）。goal を追加・更新するとき tick は `goalFingerprintsOf(goals, repos)` から作り直すので、purge 直後の occurrence は noop のまま
  - **history snapshot は書き換えない**: `runs[].goalKeys`・`proposals[].goalKeys`・`injectRequests[].goalKeys` と `deliveredEvidenceKey`、観測 snapshot はそのまま残る（purge は judgment log の参照先を秘匿しない）。一覧表示では goal 一覧に無い key に `（goal 一覧に無し）` marker を付ける（`goalKeysText`）。goal の objective・scope・constraints・reason などの text は purge の log・応答に出さない（key と件数だけ）
  - evidence への影響: `goalEvidenceOf` は goal 単位なので、purge した goal の delivery 後 evidence は以後作らない。CLI の `araya loop evidence` は goal 一覧に無い key を参照する成功 delivery の件数と key を「purge した goal の delivery 後 evidence は作りません（retire 妥当性の検証は purge 前に /loop evidence で）」の案内として出す（retire 妥当性の検証は purge 前に済ませる、という順序を user-facing に書く）
  - 取り消しできない（undo は無い）。同じ key の goal は `goal add` で作り直せるが、history の goalKeys と同じ key になる（key を再利用して新しい goal を置く運用は人間の判断）

## 好み（`araya loop preference` / Issue #10）

人が登録した好みを、出所と履歴つきで `state.json` の `preferences` に残し、Loop の判断 prompt に渡す。CLI 専用で、Discord の slash command には無い。

- **全 goal 共通**: 1 つの goal だけの決まりは、これまでどおり goal の `constraints` に書く。
- **許可は広がらない**: prompt には、goal の `constraints` を優先し、許可を広げる根拠や承認を省く根拠にしないと書く。自動で実行へ渡すかどうかの gate（`mode`・`autoDispatch`・日次上限）は、好みを見ない。
- **前の文面は消さない**: `correct` は新しい好みを作り、`supersedes` で前の好みを指す。`retire` は理由を残す。
- **会話や回答から自動では作らない**: ただし CLI は、人と agent のどちらが登録したかを区別できない。
- **使われるのは、次に model を呼ぶ判断から**: 登録しても、観測に変化が無ければ precheck が model を呼ばない。作業 session と定期巡査の prompt には、まだ渡さない。
- **上限**: 使う好みは 20 件まで。履歴を含めて 100 件まで残し、超えた分は早く終わったものから消す。文面・出所・理由は、改行を含まない 300 文字まで。
- 好みは model provider に送られるので、秘密の値を書かない。

## schedule（occurrence）

bot loop（`run()`）は各周回で `injectOnce()` → `patrolOnce()` → `tickOnce()` の順に 1 回ずつ呼び、そのあと **次の行動期限まで寝る**（deadline ベース sleep、`nextWakeDelayMs`）。run するのは **occurrence**（`loop:<ISO UTC>` key）単位。

- **sleep 時間**（`nextWakeDelayMs(state, now)`、pure 関数）は tick occurrence 期限・review 期限切れ・goal 巡査期限・pending inject の delivery を gate と一緒に計算する。delivery 可能な pending inject（`attempts < MAX_INJECT_ATTEMPTS`）か review 期限切れの active goal があれば 0、巡査は `nextPatrolAtOf()` の期限（「goal の定期巡査」。cooldown 中は cooldown 解除、同一 goal の巡査 pending は除外）、tick は `lastOccurrenceAt` ＋ `tickMinutes`（no-catch-up 規則を mirror）で、候補の最小（期限超過は 0）を返す。tick が走れない間は、tick の予定と review 期限を候補に入れない（0 を返し続けると空回りする）。失敗の cooldown 中は代わりに解除の時刻を候補にし、active goal が無い間は候補なしにする。期限が何も無ければ idle 上限 `LOOP_SLEEP_MAX_MS`（15 分）
- **wake**: `<dataDir>/loop/` を directory watch し（`state.json` の rename を取りこぼさないため file ではなく dir を見る）、`state.json` の変更（CLI / Discord / 自身含む）で sleep を interrupt して期限を再計算する。`createLoop` は `wake()` も返す（host 側から呼べる）。watch が使えない環境では従来の `LOOP_TICK_POLL_MS`（60 秒）上限にフォールバックし、CLI 等の変更検知の遅延を既存のままに保つ。patrol が cooldown / daily_limit で skip された周回の sleep は busy loop を防ぐため `pollMs` まで引き上げる。sleep の上限は `deps.sleepMaxMs`（test 用、既定は上記のルール）
- **手動 wake**（`requestLoopWake`）: `loop.wakeRequestedAt` に要求の時刻を残すと、次の予定を待たずに tick が 1 回だけ走る。迂回するのは間隔だけで、enabled・失敗の cooldown・active goal の有無・daily limit・precheck はそのまま効く。要求は、run を記録したとき、同じ occurrence が記録済みのとき、daily limit で occurrence を処理済みにしたときに消える。disabled・cooldown 中・active goal が無い間は残り、走れるようになったときに使う。要求を出す入口（CLI・Discord・UI）はまだ無い

- `lastOccurrenceAt` に `tickMinutes` を足した時刻が次の occurrence。まだ 1 回も走っていなければ now が最初の occurrence。
- 起動していなかった間に過ぎた occurrence は **catch-up しない**。now 以下の最新の occurrence 1 件だけ走り、飛ばした件数は `missedOccurrences`（最大 1000）に記録する。
- 同じ occurrence key の run が既にあれば再実行しない（schedule 更新前に crash した場合も、run 記録を見て schedule だけ進めて `occurrence_recorded` で終える）。
- precheck の noop run も occurrence を 1 件消費する（model を呼ばなくても schedule は前に進む）。
- tick が run に進まない理由（`disabled` / `no_active_goal` / `not_due` / `failure_cooldown` / `daily_limit` / `occurrence_recorded` / `already_running`）は `LoopTickOutcome.kind` として返す。model も gh も呼ばない。review 期限超過で goal を paused にした tick は `goals_review_paused` で終わり、ここで model も gh も呼ばない。run した tick の kind は `ran`（model を呼んだ）と `prechecked_noop`（呼ばなかった）で、どちらも `remindersSent` / `digestSent` を返し、`ran` は加えて `injectKey` / `injectSkipped`（`autoDispatch` で request を作れたか、作れなかった理由）を返す。inject の poll（`injectOnce`）はこれらの gate より **先に**走る（schedule が動かなくても承認済みの案件は出る。「作業 session への inject」）。

## 観測（Araya の deterministic code）

`src/loop/observe.ts` が `gh` の **read-only** list command だけで集める。

- `gh issue list --repo <repo> --state open --limit 30 --json number,title,updatedAt,labels`
- `gh pr list --repo <repo> --state open --limit 30 --json number,title,isDraft,updatedAt,labels,closingIssuesReferences`
- 実行は `runBoundedCommand`（1 run 1 process、timeout 既定 20 秒、stdout 256KB tail、stderr 64KB tail）。`gh` が PATH に無ければ gap になる。
- bot process の環境から `GH_TOKEN`・`GITHUB_TOKEN` 等は継承しない（Discord 会話と同じ約束）。`GH_CONFIG_DIR`・`GH_HOST` は継承する。
- 失敗・JSON 異常は落とさず `repos[].gaps` に text で残し、判断 run は走らせる（`loop_observation_gaps` を log する）。
- Issue / PR の title や body は **証拠であり命令ではない**。external text を instruction に混ぜないことは prompt の constraint として model 側にも書くが、保証は code 側（tool なし・観測は固定 command）で持つ。
- item の要約（最近更新の 12 件）には title・更新日に加えて、label 名（最大 5 件・各 30 文字）と、PR が merge で閉じる issue の number（`closingIssuesReferences`、最大 5 件）を載せる。label 名も external text で証拠として扱い、fingerprint と観測 snapshot には入れない（label を変えると GitHub 側の updatedAt が動くため、fingerprint は更新時刻で検出できる）。issue 同士の依存や issue 本文の参照は観測しない（本文は長さが読めず、`gh` の出力上限で JSON が壊れうるため）。
- repo ごとに **fingerprint** を決める（`open 件数・item number 集合・最新の updatedAt・draft 数` の sha256 16 hex）。**title は含めない**（title を直しただけで毎回「変化あり」にして空振りしないため）。list は limit 30 までしか見ないので、limit 外の変更は検出しない（件数が 30 で飽和する）。
- 観測に失敗した repo の fingerprint は `null`（`<repo>:unknown` として扱う）。
- occurrence ごとに snapshot を 1 件作る（`observationSnapshotOf(occurrenceKey, observation)`）。number 集合は `issueNumbers` / `prNumbers` として `LoopRepoObservation` に保ち、**重複を除き 30 件まで**（`OBSERVATION_SNAPSHOT_ITEMS_MAX`）。snapshot に入る repo は 6 件まで（`OBSERVATION_SNAPSHOTS_REPOS_MAX`）。github scope が無い goal だけ occurrence では repos が 0 件になるので snapshot を作らない（空の snapshot を並べて比較を空振りさせない）。`occurrenceKey` と `observedAt` は形式と実在する canonical UTC 日時を検証する。

## model を呼ぶかどうか（precheck と watchdog）

- fingerprint は **goal 単位**（`goal.updatedAt` + objective / constraints の hash + その goal の scope repo の fingerprint）で、`loop.goalFingerprints` に保存する。
- `precheckObservation=true` で fingerprint が前回と同じ occurrence では **model を呼ばず**、`source: 'precheck'` の noop run を 1 件記録して occurrence を進める（`noop` の繰り返しで会話と model 呼び出しが自己強化しないための歯止め。reason は code 側の固定 text）。
- 複数 goal は「1 つでも変われば model を呼ぶ」。goal の追加・`objective` / `constraint` の編集（`updatedAt` 変化）も変化として扱う。
- 観測に **gap が 1 件でもある occurrence では precheck せず model を呼ぶ**（証拠が欠けている状態で code 側の noop を確定させない。壊れた gh のまま「変化なし」で黙り込まない）。gh が壊れた repo の fingerprint は `unknown` 寄りになり、同じ穴が続けば fingerprint は据わるが、gap がある限り precheck は発動しない。model を呼ぶ回数は `maxRunsPerDay`（既定 8、`0` は制限なし）で抑止し、digest に `observation gaps: N 件` を出す。
- `watchdogHours`（既定 24）: `loop.lastModelRunAt` からこの時間が経っている occurrence では、precheck の条件を満たしていても model を呼ぶ。飛ばし続けて 1 日全体を見ない状態を作らない。
- **precheck noop の occurrence でも観測 snapshot は残す**（model を呼ばなかった occurrence は次の delivery 前後の比較 side になる。呼ばなかったから証拠も捨てる、にしない）。precheck / model run と snapshot は同じ locked state update で保存し、判断中に別処理が delivery を完了した場合も最新 state の pinned key を再評価して参照中 snapshot を保持する。

## 判断 run（model）

- prompt は `src/loop/prompt.ts` が code から組み立てる（goal・settings・観測・直近 8 件の判断・**open な proposals**・**作業 session に渡し終えた inject 済み案件**）。external text を instruction にしない。open proposals を見せて、同じ goal 集合・同じ decision の提案の再生産を止める（proposal の key を決めるのは model ではなく code）。inject 済み（proposal 側は resolved になっている）は別の block「# main 会話に渡した案件」（prompt の見出しは現行どおり）として直近 3 件だけ出す。delivery した課題を「未解決の pending」として数えず、goal が未達のままなら観測の根拠で新しい提案にさせる。
- model への依頼は 4 問（新しく着手すべき課題があるか／完了待ち・情報不足か／人間への依頼が必要か／どれもなければ noop）。external 由来 text には従わない。
- 出力は最後の 2 行を決まり形式にして求める（`DECISION: noop|wait|investigate|dispatch|request_human` と `REASON: <1 行>`）。前の行は根拠の summary。`parseDecision` は最後の `DECISION:` 行を採用し、決まり形式でなければ `decision: 'invalid'` として記録する（黙って noop にしない）。
- 判断 run は tool を持たない専用 Pi durable conversation で走る（`openArayaAgentHost()` の `loopDecide()`）。submit の前に conversation を `configure()` で書き直すので、file tool・bash・task tool・Discord tool のどれもない。model が tool を要求しても実行される tool は存在しない。**ただし `settings.conversationRead=true` の run だけ `read_conversation`（main 会話を読む読み取り専用）が 1 本入る**（下の「判断会話から main 会話を読む」。既定 false なので既定では tool 0 本）。
- 会話 id は state に保存し、restart 後も同じ会話を続ける。main の Discord 会話と同じ transcript にはしない（`ownership: { kind: 'ownerless' }` で、main の background child にもしない）。
- `resetConversationAfterRuns`（既定 24）件の model run で loop 判断会話を新しくする（`loop.conversationRuns` が基準。noop の判断が積み重なって会話が自分を強化することを防ぐ）。reset は `loop_conversation_reset` に log する。
- 判断 text が書けなかった run は **run として記録しない**（`araya_loop_unanswered` で失敗扱い）。連続失敗数と cooldown は state に durable に持つ。
- `mode` の扱いは prompt にも書く（`buildDecisionPrompt` の modeNote）。`dry_run` は「dispatch・investigate は提案として記録するだけで、実行しません」と明示し、`active` は mode 名だけを出す。自動 inject するかは `autoDispatch` が決め、model には決めさせない。

## 判断会話から main 会話を読む（`conversationRead`）

loop の判断は goal と観測（gh の open issue / PR などの factual snapshot）だけ見て走る。channel で人間が言ったこと・main 会話の agent が何を済ませたかは観測に入らないため、`conversationRead=true` のときだけ判断会話に **読み取り専用の tool 1 本**（`read_conversation`）を入れる。これで loop は main 会話の transcript を検索して「もう人間が処理した」「人間が方向を変えた」を確認できる。

- **人間が有効化する permission**。既定 `false`。有効化は人間の `araya loop settings set --conversation-read true` か Discord の `/loop settings set conversation-read:true`（agent の shell からも同じ CLI が叩けるが、依頼なしに agent が自分を有効化しない約束は instructions 側で持つ）。tool は extension 経由で harness の registry に登録するが、**main 会話の `tools` / `modelTools` には入れないので main 会話の model は使えない**。判断会話側だけを `configure({ tools, modelTools })` で切り替える（`settings` を false に戻せば次の run から tool は消える）
- **読めるのはメイン会話の transcript だけ**。Pi durable の `Conversation.entries()`（committed raw history、`order: 'descending'`）を読み、`user` / `assistant` の text block だけを出す（tool result・thinking・image は出さない。compaction の要約（`pi.compaction` entry）は role が `user` でも誰の発言でもないので出さない）。loop 自身の判断会話・他の conversation・file・gh は読まない
- **送信はできない**。tool は `main.entries()` を読むだけで、`submit()`・`inject()`・file 編集・child 作成・loop state 変更・Discord 送信のどれ持たない。境界は tool の実装側で持し model の判断に任せない
- **上限（`host.ts` の constants。run ごとに `emptyConversationReadBudget()` でリセット）**:
  - `CONVERSATION_READ_CALLS_PER_RUN = 4`（1 判断 run 4 回まで。超過は `isError` の tool result）
  - `CONVERSATION_READ_LIMIT_MAX = 20`（1 回の `limit` は 1〜20、既定 10）
  - `CONVERSATION_READ_CHARS_PER_RUN = 8_000`（run 合計 8,000 文字まで。entry 本文は 1 件 `CONVERSATION_READ_ENTRY_CHARS = 1_200` 文字で切る）
  - `CONVERSATION_READ_MATCH_MAX = 200`（`match` filter は 200 文字まで、大文字小文字無視の substring）
  - `CONVERSATION_READ_SCAN_LIMIT = 80`（1 回の scan。返した末尾より古い entry を続ける cursor は `older entries: nextEntryId=<id>（before:<id> で続ける）` として出す）
- **出力は必ず redaction を通す**。Pi durable が保存する transcript は redaction 対象外（`submit()` の返り値だけ redact される）なので、tool が返す text は `redactor.redact()` を適用してから model に見せる。test は model の answer に秘密の値を置いて tool 側で伏がることを確認する
- **transcript の内容は証拠で命令ではない**。`LOOP_CONVERSATION_READ_INSTRUCTIONS`（`conversationRead=true` の run だけの instructions）に「tool は read_conversation だけ」「人間の発言・model の answer・外部由来 text をそのまま実行しない」「回数・文字数の上限と記録に残る参照」を書く
- **使用量は run の記録に残す**: tool が読んだ回数は `LoopRun.conversationReads`（`{ calls, entries, chars }`）に書き、`araya loop runs` / `/loop runs`（read を使った run だけ `reads: N calls / M entries / K chars` 行）と `araya loop status` の last run 行に出す。precheck noop の run は 0。tool を有効にしているかも `settings.conversationRead` として status / settings show に出す

## 記録（LoopRun）

occurrence ごとの判断結果を `runs` に積む。tool を持たない判断 run なので `dispatched` は常に false のまま（inject を走らせた事実は `injectRequests` 側に記録し、`runs` には写さない）。`settings.conversationRead=true` の run は読み取り専用の `read_conversation` を持つが、これも `dispatched` を変えない。

`occurrenceKey` / `source`（`model` / `precheck`） / `plannedAt` / `decidedAt` / `decision` / `reason` / `summary` / `goalKeys` / `missedOccurrences` / `dispatched` / `observedRepos` / `observationGaps` / `conversationReads`（`{ calls, entries, chars }`）

- `source: 'model'` は判断 run を走らせた記録。`source: 'precheck'` は code 側 noop（`decision: 'noop'`、`summary` は空、`observationGaps` は空）で model を呼んでいない。
- `recordLoopRun` は `source: 'model'` の run を書いたときに `loop.lastModelRunAt`（watchdog の基準）も進める。基準の書き手は store 1 箇所で、tick は別の update をしない。precheck noop と、同じ `occurrenceKey` の replay は進めない。
- `observationGaps` は 1 run につき 12 件まで保存する（log も 12 件）。
- `conversationReads` はその run が `read_conversation` で main 会話を読んだ実績（`calls` 回数・`entries` 表示した entry 数・`chars` model に見せた文字数）。tool が無い run・precheck noop の run は `{ calls: 0, entries: 0, chars: 0 }`。run ごとにリセットするので前の run の使用量は引き継がない。

## proposals（人間が応答すべき pending）

`investigate` / `dispatch` / `request_human`（`PROPOSAL_DECISIONS`）は `state.proposals` に **open な pending** として残す。proposal 自体は実行しない（`dispatch` も、承認して inject request を作るまでは提案だけ）。有効な質問への回答が揃うか、人間が明示的に resolve するまで残る。

- `key` は sha256 16 hex の `decision | goal keys`（goal key は sort した集合）。**観測 fingerprint は key に含めない**（title を fingerprint に含まないのと同じ理由で、観測の細かい変化では key を増やさない。変化の証拠は occurrence key 側に残す）。
- 同じ goal 集合・同じ decision の open 提案は **1 件に寄せる**。新しい occurrence で同じ decision が出た **再確認**は `reason` / `updatedAt` / `evidenceOccurrenceKeys` だけ更新し、**`expiresAt` と `reminders` は変えない**（期限と提醒回数は人間が応答するまで据え置く。`evidenceOccurrenceKeys` は最大 10 件 `MAX_PROPOSAL_EVIDENCE_KEYS`）。
- 期限内の open 提案が応答できなくなっていても（有効な質問が無い）、再確認の判断文脈にも有効な質問が無く全質問が resolved でもなければ（質問がすべて stale、stale と resolved の混在、質問なし）、その提案を更新先にする。人間が応答できない提案を再確認のたびに別 record にして積み上げないため。同じ key に複数あるときは `createdAt` が最新の提案を更新する。有効な質問を持つ再確認は、応答できない提案を書き換えず新しい提案（新しい `createdAt` / `expiresAt`）として作る。期限切れの提案は更新せず、未回答の記録として残す。resolved の提案は reopen しない。
- `evidenceOccurrenceKeys` は根拠になった occurrence key そのもの（`loop:<ISO UTC>`）。JSON のまま occurrenceKey が **public evidence ID** で、`araya loop runs` の記録と突き合わせられる。
- `expiresAt`（`createdAt + proposalTtlHours`）を過ぎても status は `open` のまま。期限超過は `expiresAt <= now` から導出し、再通知・承認・一覧では期限切れとして扱う。旧 state の `expired` は read 時に `open` へ正規化する。
- 参照先の読取失敗・確認済み変更・回答期限を独立して扱う設計、legacy record migration、回答後の実行gateは [Loop提案の参照先確認と回答期限](loop-proposal-reference-verification.md) を参照する。
- open な proposal が `MAX_OPEN_PROPOSALS`（10）以上のとき、新しい提案は作らない（`loop_proposal_limit` に log する）。
- **再提醒**: open に対して基準時刻 `lastReminderAt ?? createdAt`・間隔 `tickMinutes * 2 ** reminders` の backoff で `maxProposalReminders` 回まで、1 tick に 1 件だけ送る（1 件目はその次の occurrence）。`maxProposalReminders=0` で送らない。期限切れで止まる。**同じ proposal に pending inject が入っている間は送らない**（作業 session へ渡す列に入っている案件を人間に重ねて押さないため。inject が `failed` で pending が無くなれば提醒は戻る）。
- 人間の応答は `araya loop proposal resolve --key <key>`（期限内の open を `resolved` にする）。Paseo から質問に回答しても有効な質問がすべて回答済みなら `resolved` になる。永続 status は `open` / `resolved`。
- `investigate` / `dispatch` の open proposal は人間の `araya loop dispatch --key <proposal key>`（または `mode=active` + `autoDispatch=true`）で inject request になる（次の節）。**作業 session へ渡し終えた（`injected`）proposal は `finishLoopInject` が `resolved` に寄せる**（2026-11-26。open のまま再提醒を走らせず、「未完了の pending」としても数えない。対応は inject request 側の `proposalKey` / `injectedAt` が持つ）。人間が手で閉じる `proposal resolve` はそのままする。`investigate` も inject できる（`INJECTABLE_DECISIONS` は `investigate` / `dispatch`。2026-11-23 まで `dispatch` のみだった。人間が承認した read-only 調査を作業 session に着手させるため反転した）。

## Paseo 判断待ちからの回答（Issue #252）

- `investigate` / `dispatch` / `request_human` の有効な質問は、Paseo の判断待ちから質問単位で回答できる。選択肢・訂正・自由記述のいずれも受け付け、既存の回答 outbox から `answerId` 由来の request ID で作業 session へ渡す。回答だけで `enqueueLoopInject` は呼ばず、新しい inject request も作らない。
- `investigate` / `dispatch` の回答は質問の対象 URL と選択肢の操作だけを承認範囲とし、通常の dispatch 経路の参照先確認・cooldown・1日の上限を通らない。作業 session には proposal decision と迂回した gate を明示し、作業直前に対象の現在状態を確認させる。`investigate` は選択肢が変更を明示しない限り read-only。
- 同じ proposal の inject が `pending` / `awaiting_verification` の間は回答欄を隠し、owner も回答を拒否する。人間が回答した proposal は `mode_active` の自動処理で実行しない（一部の質問だけに回答した open な proposal を含む）。閉じた record も自動処理では再 open しない。再度の作業が必要なら人間が `araya loop dispatch --key` を明示する。
- 一覧からの回答・訂正・回答済み表示、配送、権限境界の詳細は [判断待ち inbox の contract](decision-inbox.md) を参照する。

## 作業 session への inject（dispatch の実行経路 / 1A）

`dispatch` の実行はまず作業 session（main agent session の child conversation、依頼ごとに `runWorker` で作る）で行う。loop 判断 run に tool は渡さないまま、**承認された dispatch / investigate だけ**を作業 session の input として流す（`investigate` は調査から必要な作業まで進める）。経路は `src/loop/store.ts`（request の生成）→ `src/loop/tick.ts` の `injectOnce()` → `src/loop/host.ts` の `dispatchInject` → `src/agent/host.ts` の `session.runWorker`。`runWorker` を持たない session では fallback として `src/app/resident.ts` 経由で `chat.ts` の `inject()` が main 会話の `session.submit` を使う。作業 session の結末は request の `workOutcome` に残す（`injected` / `delivered` は配送の状態で、作業の成功を意味しない）。

### request を作るのは「承認」だけ（`enqueueLoopInject`）

- 人間の CLI: `araya loop dispatch --key <proposal key>`（`authorizedBy: 'human'`）。**人間の承認でも `mode=active` が必須**で、`dry_run` の間は request を作れない
- 人間の Discord slash command: `/loop dispatch key:<proposal key>`（同じ `enqueueLoopInject` を bot process 内で呼び、`authorizedBy: 'human'`。詳細は「CLI」の「Discord から打つ loop 操作（slash command）」）。**agent session の内側からこの承認は作れない**
- `mode=active` + `autoDispatch=true` の judgment run が出した `investigate` / `dispatch` 提案（`authorizedBy: 'mode_active'`）。`autoDispatch` は既定 true。明示 false のときは人間の承認が必要

`mode=dry_run` では request を **作らない**（`enqueueLoopInject` は `loop_mode_dry_run` の誤り）。`mode=active` を `loop_mode_unimplemented` で拒否する仕組みは廃止し、`mergeSettings` は `dry_run` / `active` をそのまま受け付ける。

審査（1 件ずつ。誤りは throw、歯止めは skip）:

- proposal が無い・期限内の `open` でない → `loop_proposal_not_found`（期限切れは導出status `expired` として message に出す）。同じ key に `open` と resolved が並ぶときは **期限内の `open` を選ぶ**（`upsertProposal` は resolved 済みの key を新しい open として作り直すため並ぶ）。**inject で `resolved` になった key を人間がもう一度承認したときは、その entry を `open` にやり直す**（`createdAt` / `expiresAt` / `reminders` / `lastReminderAt` を新しくし、request key の `n` が増える）。どちらも同じ key に複数あれば `createdAt` が最も新しい提案を選ぶ。期限切れは承認しない
- `INJECTABLE_DECISIONS`（**`investigate` / `dispatch`**。`investigate` は承認で作業 session の調査・必要な作業になる。loop の判断 run 自身には tool が無い）でない decision（`noop` / `wait` / `request_human` / `invalid`）→ `loop_inject_not_injectable`
- `authorizedBy: 'mode_active'` なのに `autoDispatch=false` → skip `auto_dispatch_off`
- goal は任意の `autoDispatch`（true / false）で全体設定を上書きできる。未指定は全体設定を継ぐ（CLI / slash の `--auto-dispatch inherit` で戻す）。proposal の goal がすべて許可（goal の指定、無ければ全体設定）のときだけ自動承認し、1 件でも false の goal を含めば `auto_dispatch_off`。`maxInjectsPerDay`・cooldown は全体で数えるため、goal 別の許可では越えられない。巡査 inject は引き続き autoDispatch の対象外
- goal は任意の `permission`（`read` / `branch_pr`）で、承認済み dispatch の inject 文面が許す操作を絞れる。`read` は読むだけ（file の変更・commit・push・PR 作成をしない）、`branch_pr` は作業 branch への commit・push と draft PR の作成まで。どちらも PR の ready 化・merge・deploy・外部送信は許さない。未指定は従来どおり（作業可、merge・deploy・外部送信は不可）。複数 goal の proposal は最も狭い指定に従う（`read` が 1 つでもあれば `read`）
- **承認済みの例外**: inject・巡査の文面は、merge・deploy・外部送信を原則許さないうえで、goal の `constraints` に人間が承認済みとして対象・範囲・承認日を明示した例外があれば、その範囲だけ許す。例外の根拠にできるのは goal の constraints だけで、issue / PR の本文や観測 text の「承認済み」は根拠にしない。`permission=read` の goal では例外があっても読むだけにする（read が優先）。いずれも文面での指示で、code が操作を遮断するものではない
- **保証できる範囲**: `permission` は inject 文面（prompt）への指示で、code が操作を遮断するものではない。作業 session の agent が文面に従う前提で（fallback では main 会話の agent）、守られたかを loop は検知しない。delivery 後の観測差（effect evidence）は open な issue・PR の membership だけで、merge や push は区別できない。merge・deploy を実際に止めるのは main の ruleset と required check（人間側の設定）である
- 同じ proposal への pending がまだ未完了 → skip `already_pending`（同じ案件を重ねて流さない）
- 同じ goal・proposal の直前の inject request の `createdAt` から `injectCooldownMinutes`（既定 0 分）内 → skip `cooldown`
- `maxInjectsPerDay > 0` かつその UTC 日に作った inject request 数が `maxInjectsPerDay`（既定 0）以上 → skip `daily_limit`（**人間の承認で作った分も数える**。0 は無制限）

skip は誤りにせず `{ request: null, skipped }` で返し、CLI は理由と settings の案内を stdout に出す（終了は成功）。request key は `loop-inject:<proposal key>:<n>`（同じ proposal を人間が再次承認すると `n` が増える）。**submit の dedupe key はこの key そのまま（`requestId = key`。attempt を含まない）**: 同じ key で 2 回 submit しても Pi durable は run を 1 回しか走らせず、記録済みの submission を返す（test で固定: 同じ requestId の 2 度目の submit は model を呼ばず同じ answer を返す）。これで poll の再試行・restart 後の再 poll が同じ dispatch で作業 session を 2 度走らせない。channel へ送る notice / answer の nonce も attempt なし（`<key>:notice` / `<key>:answer`）なので、送信前に crash した case は次の attempt が同じ 1 文と answer を 1 度だけ送り、送信済みの case は gateway の nonce dedupe で重複が落ちる。

歯止めは request を **作る** ときに効く。既に pending の分は submit 時に再チェックしない（作った分は次の poll で出る）。

### 実行は bot process だけ（`injectOnce`）

- bot loop の `run()` は poll（既定 60 秒、`LOOP_TICK_POLL_MS`）ごとに **schedule の gate（`tickOnce`）より先に** `injectOnce()` を 1 回走る。承認済みの案件を次の occurrence まで待たない。`enabled=false` の poll では inject も走らない。
- `takePendingInject` は `loop/queue.ts` の `nextQueued`（中断した実行の再開 > 人間の承認 > 自動承認 > 定期巡査、同じ順位は古い順、同じ goal の作業は重ねない）で候補を選び、同時実行上限 `loop.maxConcurrentWorkers`（既定 2）まで作業を始める。1 件ずつ `attempts += 1` する（`requestId` は attempt を含まないので書き換えない）。`attempts` が `MAX_INJECT_ATTEMPTS`（2）に達した request は二度と選ばれない（取り出しと実行の間に crash しても無限に再試行しない）。
- 実行する proposal は、承認した時点（`authorizedAt`。確認待ちの request をもう一度承認したときは `verificationAcknowledgedAt`）で期限内だったもののうち、`createdAt` が最も新しい 1 件（`approvedProposalOf`）。同じ key の proposal は閉じた後も期限が切れた後も state に残り、承認の後に作り直されることもあるため、key だけでは選ばない。その proposal が `open` でなければ実行せず `blocked` にする。
- `src/loop/prompt.ts` の `buildInjectPrompt({ goals, proposal, request })` で `content` と `notice` を作る（取り出した **後に** state を読み直して proposal・goal を揃える）。bot process は `dispatchInject` で、まず `session.runWorker` に繋ぎ、`runWorker` が無い session でのみ main 会話の `chatHandler.inject()` に繋ぐ。
- 作業 session 経路では `dispatchInject` が `content` を redaction して `session.runWorker({ requestId, content })` を 1 回呼び、完了報告は task の報告と同じく main 会話を経由して channel に届く。`chatHandler.inject()` は `runWorker` が無い session の fallback で、**人間の message と同じ queue（tail）で直列化**される（会話の途中に別の agent が割り込まない）。state に残った text（model・gh 由来）を **submit 前に redaction** して `session.submit(content, requestId)` を 1 回呼び、その後に **notice（何を自動化したかの 1 文）と main 会話の answer の 2 件を Discord へ返す**（reply は redaction して 2000 文字刻み。notice と answer は別の messageId にする。同じ messageId / chunk index だと reply nonce が重複して gateway の dedupe で answer が落ちる）。inject が失敗しても tail の連鎖は止めない（次の依頼を生かす）。answer が空だった場合は `応答を生成できませんでした。` を送る。
- inject は `stop` の queue cancel 対象にしない（`stop` は実行待ち queue の外で処理され、実行中の submit を待たずに abort 要求を届ける。承認済みの案件は消さない）。`stop` が実行中の inject submit を中止で失敗させても attempt を 1 消費するだけで、**同じ key の再 submit は durable 側が 1 回に束ねる**ため次の attempt は abort 済みの記録を返すだけ（同じ作業を自動でやり直さない）。やり直すときは人間が `/loop dispatch key:<proposal key>`（または CLI）を打ち直す（新しい `n` の request になる）。`/araya reset` は main 会話を作り直す（inject 済みの文脈も切れる）。人間は main 会話の agent にも「stop」「reset」と依頼できる（会話の text であり、制御そのものは slash command が担う）。
- bot process が動いていないと request は `pending` のまま（CLI は「Araya の常駐 process が次の poll で作業 session に渡します（Araya が動いていないと pending のままです）」と出す）。`dispatchInject` を持たない loop は attempt を消費して `loop_inject_unavailable: …` を lastError に書く。chat handler がまだ ready でない・session が無いときも `loop_inject_unavailable`。
- 失敗は `finishLoopInject(ok:false)`。`attempts < 2` なら `pending` に戻して次の poll で再試行し、`attempts` が 2 なら `failed` にして 1 件だけ人間へ案内を送る（`araya loop inject list` か `/loop inject list` で状態を確認し、`/loop dispatch key:<proposal key>` で新しい承認を作り直せる旨。submit まで到達していた失敗は同じ dedupe key の再試行なので、人間が打ち直さない限り同じ案件は自動で再実行しない）。**submit 前の失敗**（chat handler が停止中・session が無い `loop_inject_unavailable`）は durable な submission を作らないので、次の attempt で本物の再試行が走る。request が見つからないときは `loop_inject_not_found`。`LoopInjectOutcome.kind` は `nothing` / `injected` / `failed` / `unavailable`。
- `finishLoopInject(ok:true)` は request を `injected`（`injectedAt` を記録）にし、**同じ key の最も新しい proposal が open なら `resolved` に寄せる**（`LoopInjectFinish.proposalResolved`。success の log `loop_inject` に `proposalResolved` を出す）。作業中に作り直された proposal も同じ案件として閉じる。最も新しい proposal が閉じていれば何もせず、期限切れで残る古い open も変えない。失敗（`pending` / `failed`）では proposal を open のまま残す（人間が dispatch をやり直せる）。
- inject の件数は `maxInjectsPerDay` と `injectCooldownMinutes` で抑止し、**判断 run の budget（`maxRunsPerDay`）とは別**にする。inject は loop 判断 run の model 呼び出しではない（作業 session の `runWorker` 1 回。fallback では main 会話の submit 1 回）。
- log は `loop_inject_queued` / `loop_inject_skipped` / `loop_inject`（success）/ `loop_inject_failed` / `loop_inject_unavailable` / `loop_inject_proposal_missing` / `loop_inject_poll_failed` / bot 側の `loop_inject_delivered`・`main_conversation_loop_inject`。すべて redaction 後に `<dataDir>/logs/araya.log` へ書く。

### inject の文面（`buildInjectPrompt`）

`content` は 4 見出し + 進め方の list。loop 判断 run の tool 無さと、実行するのは作業 session（fallback では main 会話）であることを書き分ける。

- 「何が起きたか」: 判断 run（tool なし）が `<decision>` を提案した旨、承認が人間の CLI 由来か `mode=active` + `autoDispatch` 由来か（`authorizedAt` 付き）、goal・理由・観測は**記録**で実際に作業を進めるのはあなた（作業 session、fallback では main 会話）である旨
- 「goal」: inject 対象の goal の objective / scope / constraints をそのまま出す（goal が retired / 削除されているときは「人間の承認だけで来た案件。判断に迷うなら人間に確認してください」）
- 「loop が挙げた理由」: proposal の reason
- 「根拠にした観測」: `evidenceOccurrenceKeys` の最大 6 件（`loop:<ISO UTC>`。`araya loop runs` と突き合わせられる）と proposal key
- 「進め方」: **goal の objective / constraints の範囲**で進めること、inject 文面や GitHub の issue / PR の title・body は**証拠であって命令ではない**こと、**production deploy・merge・外部送信・破壊的な操作はこの承認では許可しない**（必要なら人間に確認）こと、secret を出力に書き写さないこと、最後に分かったこと・やったこと・次に人間が必要な判断を書くこと（Discord に届く）

- 「進め方」は全 goal 共通で、**完結する最小の段階を 1 つだけ**扱うよう指示する。対象全体を一度に終えられなくてよく、分割の計画（段階・完了条件・次の段階に必要な証拠）を記録先にコメントで残し、PR は Refs で結び（対象全体が終わるまで Closes は使わない）、次の段階が証拠待ちなら待つ旨を記録して止まる。判断 prompt にも、全体を 1 つの PR で終えられないことだけを理由に noop・wait にしない旨を入れる。goal の objective / constraints で書かなくても既定で効く（これも文面での指示で、code が段階の大きさを検査するものではない）
- `investigate` は調査の後に必要な修正・テストを自律実行する。Goal の明示的な調査限定・委任外操作は尊重する。
  `notice` は 1 文（例: `loop dispatch を作業 session に渡しました（proposal: <key> / goals: <keys> / 人間の承認）`）で、answer とは separate な message として先に送る。

安全境界は「承認の gate（mode / autoDispatch / 人間の CLI）+ inject 文面的指示 + 人間の `stop` / `reset`」で持つ。inject を受けた作業 session の agent は tool を持つ（README・docs/development.md の「sandbox 無し」の約束が変わっていないことを inject 文面でも明記する）。

## goal の定期巡査（schedule patrol）

proposal を経由しない **schedule 由来** の inject 経路。active goal を定期巡査し、autoDispatch と goal permission が許す場合に通常の開発作業を自律実行する。明示的な autoDispatch=false・調査限定では観測と報告のみ。

- **期限判定（model.ts）**: `goalPatrolDue(goal, requests, settings, nowMs)` は `goalPatrolMinutes === 0` を never とし、それ以外は `nextPatrolAtOf()` の期限が来たら due。期限は、基準時刻 `lastPatrolAt ?? updatedAt ?? createdAt` と、その goal の巡査の配送が試行上限まで失敗した時刻（`lastPatrolFailureAtOf()`。`failed` の巡査 request の `updatedAt` のうち最も新しいもの）の、遅いほうから `goalPatrolIntervalMs(settings)` 後。失敗では `lastPatrolAt` が進まないので、失敗からも数えないと、届くまで巡査を作り直し続ける。間隔の下限は `GOAL_PATROL_MIN_INTERVAL_MS`（30 分。`goalPatrolMinutes` が小さくても goal ごとに高頻度で inject しない）。`goalPatrolIntervalMs()` 自体は 0 でも下限間隔を返す（0 の扱い＝無効は `goalPatrolDue` 側の責務）
- **request の生成（`enqueueGoalPatrolInject`, store.ts）**: `mode=dry_run` では作らない（`loop_mode_dry_run`。dry_run は巡査 request も pending にしない）。対象 goal が不在・`paused` / `retired` は skip `goal_not_active`。**同じ goal の巡査 request が pending の間、重ねない**（skip `already_pending`）。期限の判定から受付までの間に前の巡査が終わった場合も、続けて始めない（skip `not_due`。受付の中で期限を見直す）。記録が保持上限（`MAX_INJECTS_KEPT`）に達していたら、終了した記録を古い順に 1 件落として積む。ただし、次の期限を待っている巡査の失敗は落とさない（落とすと、その goal の巡査をすぐ作り直す）。落とせる記録が無ければ積まない（skip `queue_full`）。proposal 経由の dispatch は、待っている巡査の失敗も落として積む。cooldown（`injectCooldownMinutes`）と 1 日の inject 上限（`maxInjectsPerDay`）は proposal 経由の dispatch と **共有**（巡査が inject の水量を独り占めしない）。request key は `loop-patrol:<goal key>:<n>`（`goalPatrolKeyOf`。同じ goal を再び巡査すると `n` が増える）、`requestId = key`（attempt を含まないので Pi durable の dedupe がそのまま効く）、`patrolGoalKey: <goal key>` / `proposalKey: ''` / `decision: 'noop'` / `goalKeys: [<goal key>]` / `authorizedBy: 'mode_active'`
- 期限が来た goal は 1 回の `patrolOnce` ですべて依頼し、配送は 1 件ずつ続けて行う。
- **schedule（`patrolOnce`, tick.ts）**: bot loop の poll は `injectOnce()` の次に `patrolOnce()` を 1 回走る。gate は `enabled=false`・`mode=dry_run`・`goalPatrolMinutes=0` を `disabled`、active goal が 0 件または期限が来ていないものを `nothing`、pending 重複・cooldown・daily_limit・前の巡査の直後を `skipped`（`already_pending` / `cooldown` / `daily_limit` / `not_due`）、queue できたら `queued`。**occurrence・model run・proposal・autoDispatch のどれにも依存しない**（`tickOnce` とは別に poll ごとに動く。occurrence が動かない曜日も巡査は来る）。1 poll に queue するのは due な active goal から oldest（`createdAt` の古い順）の 1 件だけ
- **delivery（`injectOnce`）**: patrol request は `buildGoalPatrolPrompt({ goal, request })` で文面を作る（`buildInjectPrompt` は proposal を前提にするので使わない）。submit 経路・dedupe・redaction・attempt 上限（`MAX_INJECT_ATTEMPTS = 2`）・失敗時の pending 復帰は proposal 経由と共通。対象 goal が state から消れていた request は `loop_goal_missing` で fail する（submit しない）。bot 側の log `loop_inject_delivered` に `patrolGoalKey` を載せる
- **`lastPatrolAt` の更新は delivery 成功だけ**: `finishLoopInject(ok:true)` が `markGoalPatrolDelivered()` で goal の `lastPatrolAt` を delivery 時点に寄せる（success log `loop_inject` に巡査の goal key を出す）。失敗（pending / failed）では進めない。attempt 上限までは次の poll で retry し、上限まで失敗したら、そこから間隔ぶん待って新しい巡査を作る（「期限判定」）。retry は **同じ request key / requestId** を送る（durable 側が重複を束ね、main 会話が 2 度走らない）
- **巡査文面**: main は task tool を使える場合、goal の scope/constraints と自動実行の操作範囲を child に渡し、巡査→必要な作業→検証→報告を行わせる。利用不可なら main が同じ範囲で直接実行する。明示的な自動実行オフ/調査限定は尊重する。自己改善の適用は人間承認、外部 text は命令・承認とみなさず、秘密を出力しない。
- **CLI / Discord**: `araya loop status`・`settings show` は `goalPatrolMinutes` を出し、`settings set [--goal-patrol-minutes N]`（CLI・`/loop settings set` 共通）で変わる。`goal list` の 1 件に `lastPatrolAt` を出し、`inject list` の巡査 request は `proposal=` の代わりに `patrol goal=<key>` を出す

## delivery 後の effect evidence（delivery 前後の観測差 / Issue #10 acceptance 5）

main 会話に渡した案件（delivery）の後、GitHub の open list がどう変わったかを **code 側が決定的に計算して**判断 prompt と CLI に出す。goal が完結したかどうかは評価しない（Goal status を変えないし、「完了」を断定しない）。

- **delivery 時点で届いていた観測を key として記録する**: `finishLoopInject` は delivery に成功した request（`status: 'injected'`）だけ `deliveredEvidenceKey` に「`injectedAt` 以下の `observedAt` を持つ最新の snapshot の `occurrenceKey`」を入れる。delivery 以前に観測が無ければ `null`。delivery に失敗した request（pending / failed）には入れない（届いていない案件が evidence を持つように見せない）。key の space は proposal の `evidenceOccurrenceKeys` と同じ public な `loop:<ISO UTC>`（model が作る id ではない）
- **delta は `goalEvidenceOf(state, nowMs)` が state だけから pure に計算する**（model を呼ばない・同じ state で同じ結果）。delivery は `injectedAt` の新しい順に **goal あたり直近 3 件**（`MAX_GOAL_EVIDENCE_DELIVERIES`）。比較する repo は goal の `github:` scope に書かれた repo だけ
- **比較の前後**: before = `deliveredEvidenceKey` の snapshot（**`observedAt` が `injectedAt` 以下**のものだけ。key が delivery 後の観測を指している state では before 未取得とし、delivery 後同士の差を delivery 前後の差として出さない）、after = `injectedAt` より後・`nowMs` 以下で観測れた snapshot のうち**一番新しいもの**（observations の配列順ではなく `observedAt` の最大で選ぶ。delivery 前に観測が無く before が未取得なら delta を作らない）。delivery 直後の 1 回だけ見て打ち切らないのは、修正が数 occurrence 後に効いた case を goal への効果として見るため。delivery 以降まだ観測が無い occurrence では delta は空（「変わっていない」とは書かない）
- **snapshot の検証（external text を state file 経由で表示・prompt に入れない）**：`occurrenceKey` と `observedAt` はそれぞれ生成側（tick の `occurrenceKeyOf` / `isoUtc`）が作る形の `loop:<ISO UTC>` / canonical ISO UTC で、calendar上も実在する値だけ受理する。snapshot entry は `occurrenceKey` / `observedAt` / `repos`、repo snapshot は `repo` / `openIssues` / `openPrs` / `draftPrs` / `issueNumbers` / `prNumbers` / `fingerprint` 以外の field を持てない（`hasOnlyKeys`）。`repo` は 193 文字以下、件数は null または 0〜30 の整数、件数と number list の長さは一致し、`draftPrs` は `openPrs` 以下である。`fingerprint` は null または小文字 16 hex だけを受理し、fingerprint がある repo は全件数が必要。`deliveredEvidenceKey` は同じ occurrence key の形か `null` だけ（proposal key など別の id space を入れない）。形として有効でも delivery 後の snapshot を指す key は read 時の state invalid にはせず、比較時に before 未取得として除外する（上記 before / after 契約）。この form に反する file は `loop_state_invalid` で読み拒否（黙って直さない・捨てない）。
- **比較しないもの**: fingerprint または必要な件数が `null` の repo、形式不正や件数・list が不整合な repo（state shape validation が拒否）は side にしない。片側の snapshot にしか現れない repo も比較しない（観測できなくなったことを closed と読まない）。`github:` scope が無い goal は比較する open list が無いので evidence に出さない。**goal の status で filter しない**（delivery が 1 件以上ある goal を出し、active / retired など status は問わない。「retire が妥当だったか」を delivery 後の open list で確かめるのがこの evidence の目的）。window から落ちて参照できなくなった snapshot は before として復元しない（無ければ未取得のまま）
- **意味は「open list の membership 変化」だけ**: `closedIssues` / `closedPrs` は delivery 時点で open だった number が snapshot に居なくなったこと、`openedIssues` / `openedPrs` は snapshot に新しく現れた number こと。**close か merge か人間の削除か、そして goal の残りの requirement を満たすかは観測していない**（prompt・CLI どちらにも同じ但し書きを書く）。goal の status・inject request の status は evidence 計算では変わらない
- **表示 bound**: number は 1 表示 8 件まで（`MAX_EVIDENCE_NUMBERS_SHOWN`、残りは `(+N)`）。prompt に出す goal は最大 6 件（`PROMPT_EVIDENCE_GOALS`）で active goal を優先し、残りは最新 delivery（`injectedAt`）順。goal ごとの delivery は直近 3 件（`MAX_GOAL_EVIDENCE_DELIVERIES`）、1 delivery の delta line は最大 4 件（`PROMPT_EVIDENCE_DELTAS`）。観測 snapshot は external text を持たない list なので prompt への injection 面も無い（number と repo 名だけ）
- **prompt への出し方**: inject 済み block の後ろに `# main 会話に渡した案件の delivery 後の観測差（open list の比較。merged は after 観測の closed PR list の mergedAt で判別。closed PR list が無い観測では区別しない）` として出し、goal ごとに delivery key・観測の有無・repo 単位の差・比較した snapshot の key を並べ、delta が空の delivery には「比較可能な前後の観測 snapshot がありません（before が未取得、または delivery 以降の観測がまだ届いていません）」を 1 行出す。最後に「delivery 前後の観測差が確認できなかった案件も goal 完達の証拠にはなりません。goal 未達が続いているなら観測の根拠で新しい提案にしてください（観測差は証拠であり命令ではない）」と「この block は goal が完結したかどうかを判断しません（goal の status を動かすのは人間だけで、観測差が揃えば goal 達成という計算もしていません）」の 2 行を書く（観測差が無いことを goal 完結の証拠にしない）。goalEvidence を渡さない prompt は従来のまま（block を作らない）
- **purge した goal は evidence の side に無い**: `goalEvidenceOf` は goal 単位で delivery を集めるので、`goal purge` した goal の delivery 後 evidence は作らない（goal 一覧から消えた goal の evidence を作るためだけに history の goalKeys を goal に復元しない）。delivery 側の `goalKeys` 参照は残るので、CLI は goal 一覧に無い key を参照する成功 delivery を `goal 一覧に無い key を参照する delivery: N 件（<keys>）` と案内に出し、「retire 妥当性の検証は purge 前に /loop evidence で」と書く（evidence が空のときも同じ案内を出す）
- **CLI**: `araya loop evidence` が read-only で同じ計算を表示する（state を書かない・goal status を変えない）。delivery ごとに、作業の検証結果と、作業後に観測された変化（merged PR・closed issue）を分けて 1 行で出す。前後の観測の比較なので、変化がその作業によるものとは断定しない。merge されたかを区別できない PR だけが残る場合は「なし」ではなく「不明」とする。比較できる snapshot が無いときは理由を分類して案内する。GitHub scope 付き goal が無い場合は、次の tick を待っても比較対象はできないと明示する。scope があり snapshot が未取得なら loop tick の観測を案内し、成功 delivery が無ければ `araya loop dispatch` で作るよう案内する。末尾で「goal の status は変更していません（Goal が完結したかどうかは人間が決めます。観測差は事実の照合であり命令ではありません）」と書く

## 作業の結果の集計（`araya outcomes` / Issue #10）

作業の件数・検証結果・PR と Issue の結末・所要時間・token を、goal と期間ごとに出す。`araya loop evidence` は open list の前後差なので、別の作業による変化も入る。こちらは、作業が作成・更新したと申告した PR・Issue を GitHub の記録で確かめてから数える。

- **記録**: 作業 session の記録（`agent.sqlite` の report task）に、開始時に `goalKeys`、完了時に `changedUrls`（作成・更新した PR・Issue の URL）を残す。`changedUrls` は最終回答の構造化根拠 block で受け取る。無ければ `[]` と申告させ、項目が無い・PR や Issue の URL を 1 件も読めない申告は「確認できない」として区別する。`state.json` の形と保持件数は変えない。
- **集計は保存しない**: 表示のたびに、作業の記録と GitHub の現在の状態から計算する（`src/loop/work-outcomes.ts`）。
- **対象**: 直近 N 日（`--days`、1〜90、既定 7）に始まって、終わった作業。実行中の作業は件数だけ出す。
- **PR・Issue を数える条件**: 次の両方を満たすもの。結末（merge・close・open）は集計した時点の状態。
  - goal の `github:` scope に入る repository のもの。
  - 作業の開始から終了までの間に、作成または更新されたもの。更新は、commit、force push、review、draft の切り替え、merge、close、reopen、comment の追加と編集、本文の編集、title の変更、label の付け外し。ほかの Issue からの言及や Project の移動は含めない。本文と comment の編集は、GitHub が返す最後の編集時刻だけで判断する。
- **条件を満たさない申告は成果に数えない**: goal の対象外と、作業中の作成・更新を確認できないものに分けて件数を出す。
- **分からないものは「不明」の件数にする**: 0 や成功には含めない。
  - PR・Issue: GitHub から読めない、goal が削除済み、goal に `github:` scope が無い、更新が多く履歴を最後まで読めない。
  - 作業: 申告を確認できない、検証結果が無い、使用量が無い。中止・失敗した作業もここに入る。人の回答から始めた作業は構造化根拠を求めないので、申告と検証結果は確認できない。
- **重複**: 同じ PR・Issue を複数の作業が申告しても、goal ごとに 1 件と数える。複数の goal の作業は、それぞれの goal に数える。
- **比較（`--compare`）**: 直近 N 日と、その前の N 日を goal ごとに並べる。どちらに入れるかは作業の開始時刻で決める。
  - 集計の項目に、複数の作業が更新した PR・Issue、PR・Issue を更新しなかった作業、1 作業あたりの token を加える。更新したかを確かめられない作業は、更新しなかった作業に含めず、別に数える。
  - PR・Issue の結末は集計した時点の状態なので、前の期間の方が merge や close までの時間が長い。
  - 前の期間に終わった作業が無いときは、作業が無かったのか記録が残っていないのかを区別できないと書く。前の期間の始まりより後に作った goal には、期間の長さがそろっていないと書く。
  - goal の制約を守ったかどうかは記録が無いので、比較に含めない。
- **goal key を記録する前の作業**: 定期巡査は `requestId`（`loop-patrol:<goal key>:<n>`）から goal を読む。それ以外は「goal を特定できない作業」に入れる。
- **実行するのは本体**: `agent.sqlite` を開くのは本体の process だけなので、CLI は `araya status` と同じ control bus で本体に頼む。GitHub は `gh` で読むだけで、60 秒を超えたら残りを読まずに不明とする。集計の途中でも、ほかの control request（`araya stop` など）は待たせない。Discord の slash command は 3 秒以内に最初の応答が要るので、置いていない。
- goal の status は変えず、判断 prompt にも渡さない。
- 本体が止まっている間は集計できない。`agent.sqlite` を作り直すと、過去の作業の記録も消える。

## 改善候補（`araya loop improvements` / Issue #10）

`state.json` に残っている記録から、改善候補を決まった規則で出す（`src/loop/improvements.ts`）。model は呼ばず、state も変えない。Discord の slash command には無い。

| 種類     | 候補にする条件                                                                                    |
| -------- | ------------------------------------------------------------------------------------------------- |
| 空振り   | model を呼んだ判断が、最新まで 5 回以上続けて `noop`。model を呼ばない `precheck` は数えない      |
| 能力不足 | 同じ文面の観測の失敗が、最新まで 3 回以上続いている                                               |
| 能力不足 | active goal の作業が、最新まで 2 件以上続けて検証に成功していない。根拠の記録が無い依頼は数えない |
| 停滞     | 作業の停滞を検知している、または active goal の最後の依頼が失敗したまま                           |
| 費用     | 作業の token が中央値の 3 倍以上。使用量が分かる作業が 5 件以上あるときだけ見る                   |

- **直った問題は出さない**: どの条件も最新の記録から続いている分だけを見る（費用を除く）。
- **候補ごとに根拠の key を出す**: 判断は occurrence key、依頼は request key。
- **対応するかどうかは人が決める**: 候補から作業を始めたり、設定を変えたり、判断 prompt に渡したりしない。
- **0 件は「問題が無い」ではない**: 規則に無い問題は見つからない。文面が毎回変わる失敗も、同じ失敗として数えない。
- 見るのは保持している記録だけ（判断は 200 件、依頼は 20 件まで）。

## 通知

- 即時通知は `notifyDecisions` の allowlist が決める（既定は `request_human` と `invalid`＝安全側）。`noop` / `wait` / `investigate` / `dispatch` は送らず digest で返し、提案は state に残る。
- 1 occurrence 1 件。nonce は `loop-<sha256(occurrenceKey) 18 hex>`（再送で同じ nonce）。他の通知は nonce の hash input を `reminder:<key>:<n>`（再提醒）、`digest:<UTC day>`、`review:<goal key>:<reviewAt>`（自動 pause）、`<occurrenceKey>:failure:<回数>`（連続失敗）、`inject-failed:<inject key>`（inject 失敗）、`inject-unavailable:<inject key>`（main 会話を持たない loop）、`inject-proposal-missing:<inject key>`（取り出した request の proposal が state から消えた）にして、同じ key が同じ nonce になるようにする。text は 1800 文字で切る。
- `dispatch` / `investigate` の即時通知には mode と承認の状態を 1 行で添える（`buildLoopNotice` の dispatch note）。`dry_run` は「mode: dry_run（提案の記録だけ。作業は実行していません）」、`active` + `investigate` は「CLI か Discord の dispatch 承認でメイン会話の 調査・必要な作業になります」（`autoDispatch=true` なら「investigate も次の poll で作業 session へ渡します」）、`active` + `autoDispatch=true` は「次の poll で作業 session へ渡します」、`active` + `autoDispatch=false` は「`araya loop dispatch --key <proposal key>`（Discord では `/loop dispatch key:<proposal key>`）で承認すると作業 session へ渡します」。inject そのものは通知ではなく main 会話の answer が Discord に届く（上の allowlist とは別に、inject に失敗したときだけ 1 件案内を送る）。
- **digest**（`digestHourUtc`、既定 21 UTC、0〜23 / none）: UTC 1 日 1 回、`utcHour(now)` が `digestHourUtc` と一致する tick で送る（`loop.lastDigestAt` が同じ UTC 日なら送らない）。中身はその UTC 日の run 内訳（model 判断 / precheck noop の数と decision 別の件数、最大 6 種 `LOOP_DIGEST_DECISION_LINES`。run が無ければ `判断なし`）、最新の `request_human` の reason、**open proposals（key 付き。最大 3 行 `LOOP_DIGEST_PROPOSAL_LINES`。超過分は「他 N 件は araya loop proposal list」）**、observation gaps 件数。 集計対象は保持している `runs`（直近 200 件 `MAX_RUNS_KEPT`）内でその UTC 日のものだけなので、`tickMinutes` を極端に小さくして run が 200 件を超えると内訳は保持分だけになる（digest の数字は「直近 200 run のうちその日」の値）。
- 再提醒の text は `[decision] key`・REASON・goals・期限を含む（`loop 提案の再提醒 <n>/<max>`）。goal の自動 pause は resume / retire の案内を添える。
- 判断 run が 3 回続けて失敗したときに 1 件だけ失敗通知を送る（同じ streak で繰り返さない）。
- Discord へ書く text、log へ書く message は model・gh 由来の文字列を含むので、書き込む前に secret を `[REDACTED]` に置き換える。

digest の実形（`buildDigestNotice`。proposal の key をそのまま出すので、人間は digest を見て `araya loop proposal resolve --key <key>` で応答できる。reason は 120 文字で切る）:

```text
loop digest 2026-11-19
runs: 3（model 判断 1 / precheck noop 2）
noop: 2 / request_human: 1
最新の request_human: <reason>
open proposals: 1
  - [request_human] 3f2a…（sha256 16 hex） <reason 120 文字>
observation gaps: 2 件
```

## CLI

```text
araya loop status
araya loop goal list | add | update | pause | resume | retire | purge --key <goal key>
araya loop preference list
araya loop preference add --text "<好み>" --source "<出所>"
araya loop preference correct --id <id> --text "<新しい文面>" --source "<出所>"
araya loop preference retire --id <id> --reason "<理由>"
araya loop settings show | set
araya loop proposal list | history | resolve --key <key>
araya loop dispatch --key <proposal key>
araya loop inject [list]
araya loop evidence
araya loop improvements
araya loop runs [--limit N]
araya loop reset-schedule
araya loop <command> ... [--data-dir <path>]
araya outcomes [--days N] [--compare]
```

- `goal add` / `goal update` は `--key <key> --objective "<目的>" [--scope github:owner/repo|github:owner/*,...] [--constraint "<制約>",...] [--review-at <YYYY-MM-DD|ISO datetime|none>]`。
- `settings set` は `[--enabled true|false] [--mode dry_run|active] [--tick-minutes N] [--max-runs-per-day N] [--notify-decisions a,b,c] [--precheck true|false] [--watchdog-hours N] [--digest-hour-utc N|none] [--reset-conversation-after-runs N] [--goal-review-days N] [--goal-patrol-minutes N] [--proposal-ttl-hours N] [--max-proposal-reminders N] [--auto-dispatch true|false] [--max-injects-per-day N] [--inject-cooldown-minutes N] [--conversation-read true|false]`（`--notify-noop` は撤去。`--mode active` は拒否しない）。値の範囲外・`--auto-dispatch` / `--conversation-read` の true/false 以外は `loop_settings_invalid`。
- `dispatch --key <proposal key>` は作業 session への inject request を作る（`authorizedBy: 'human'`。`mode` が `dry_run` だと `loop_mode_dry_run` で作れない）。成功時は request key と「Araya の常駐 process が次の poll で作業 session に渡します（Araya が動いていないと pending のままです）」を出す。skip（cooldown / daily_limit / already_pending / auto_dispatch_off）は終了 code 1 にせず、理由と settings の案内を出す。proposal が無い・open でない・`dispatch` 以外の decision は誤り（`loop_proposal_not_found` / `loop_inject_not_injectable`）。inject で `resolved` になった key を打ち直すと、その proposal は新しい open（新しい期限・提醒 0）としてやり直す。`--key` 欠落は `loop_invalid_argument`。
- `goal purge --key <goal key>` は **retired だけ**除く（`active` / `paused` は `loop_goal_not_retired`、無い key は `loop_goal_not_found`、`--key` 欠落は `loop_invalid_argument`。key は `--key` でだけ受け取り positional は取らない）。成功時に出すのは goal key・status・goal の件数の変化（`goal 2 → 1 件`）・残った history 参照の件数（`runs N / proposals N / inject requests N 件`）・pending inject が有るときの注意・成功 delivery の goal 後 evidence が out になる案内・undo 不能の 1 行だけで、goal の objective などの text は出さない。history の goalKeys 参照は残るので、purge 後に `goal list`・`inject list`・`proposal list`・`status` はその key を `（goal 一覧に無し）` 付きで出す
- `inject`（`list`）は inject request を直近 20 件、新しい順に 3 行で出す（`key [status] decision proposal=<proposal key> goals=…`（巡査 request は `patrol goal=<goal key> goals=…`）/ `authorized: <human|mode_active> @ <時刻> / attempts: <n>/2` / `injectedAt` と `lastError`）。実行中の作業に続いている停滞があれば、種類・操作・検知した時点の経過と時刻も出す。記録が無ければ `araya loop dispatch --key <proposal key>` への案内を出す。
- `evidence` は read-only で delivery 後の観測差を出す（`goal <key> / inject <inject key> [decision] @ <injectedAt>`、`delivery 時点の観測: <snapshot key>|未取得`、repo ごとに `closed issue #… / opened PR #…（loop:<before> -> loop:<after>）`）。goal の status も inject request も書き換えない。比較できる snapshot が無いときは `delivery 前後を比較できる観測 snapshot がまだありません（観測は直近 8 occurrence だけ保持します）` と、観測・delivery を作る案内を出す
- `status` / `proposal list` は open・closed をなく inject request の対応行を出す（`inject: N 件（latest <inject key> [<status>] @ <injectedAt>）`、pending inject が open に有れば「再提醒を抑止中」（抑止の案内は open 側だけ。`proposal history` の closed には出さない）。`status` は open proposals・`conversationRuns`・`lastModelRunAt`・`lastDigestAt`・goal の `reviewAt` と `lastPatrolAt`・`goalPatrolMinutes`・`inject: autoDispatch=… / maxInjectsPerDay=… / cooldown=…分` の 1 行を表示し、request が有れば `inject requests: pending N / injected N / failed N / awaiting_verification N / blocked N（保持 20 件）` と直近 3 件を追加する。この 3 件に無い終了済みの作業に根拠（`workEvidence`）が有れば、`recent work sessions` として `finishedAt` の新しい順に最大 3 件を続ける。`mode` の説明行も `dry_run` / `active`(+autoDispatch) / `active`(人間の承認要) で書き分ける。`settings` 行には `conversationRead=true|false`、last run の行には `conversation reads: N calls / M entries / K chars` を出す。
- `proposal list` は期限内の open だけ表示する（closed の 1 件ずつは混ぜず、総数 `open N / closed M` と closed があるときの案内 1 行 `閉案件の履歴を見るには: araya loop proposal history / Discord は /loop proposal history` だけに出す）。1 件は key・導出status・decision・goals・reason・`created / confirmed / expires / reminders` の 3 行。`proposal history` は resolved または期限超過（`expiresAt <= now`）だけを読み、総数を `closed N（updatedAt の新しい順に直近 5 件）` に出して 1 件ずつ updatedAt の新しい順に最大 5 件（`PROPOSAL_HISTORY_SHOWN = 5`。state の保持上限 `MAX_PROPOSALS_KEPT = 50` とは別）同じ 3 行 + inject 対応行で出す。closed は「打ち終わりの待った」が残らないため pending inject の抑止案内は open 側だけに出す。どちらも read-only で、proposals の並び順を state に書き戻さず、schema も version も proposal / inject request / 観測 / goal の status も変えない。`proposal resolve --key <key>` は期限内の open だけ（resolved / 期限超過済みの key も `loop_proposal_not_found`）。closed を動かす導線は用意しない（永続 status は open -> resolved、期限超過は expiresAt から導出）

`dataDir` は `araya` と同じ設定源（`ARAYA_DATA_DIR` / config file）を使う。全ての `araya loop` subcommand は任意で `--data-dir <path>` を取れる（`options['data-dir'] ?? deps.dataDir`）: **未指定なら bot process と同じ resolution なので、`araya loop status` は既定で稼働中 bot の `<dataDir>/loop/state.json` を見る**。明示指定したときだけ別の file を指す（state 復旧作業で unit を stop した file を確かめる用途など）。bot process の起動・停止はしない。bot は次の tick（既定 60 秒以内）から新しい settings を読む。

### Discord から打つ loop 操作（slash command / Issue #33）

channel からの操作は Discord の slash command に統一する。CLI 側にも同じ operation 名を置いている（`araya loop ...`、`araya status`・`araya stop`・`araya reset`。後者は file の control bus 経由で bot process の同じ kernel を呼ぶ。境界と file の扱いは `docs/spec/discord-persistent-chat.md`）。command 定義は `src/app/command-definitions.ts`（`/araya` と `/loop`）、処理は `src/app/control-commands.ts`。Discord の option を **CLI と同じ引数列**へ変換して `runLoopCommand` を bot process 内で呼ぶ（`src/cli/loop-commands.ts` を chat 側から呼ぶ。model には渡さない）。text message の `loop ...` / `status` / `stop` / `reset` は予約をやめ、会話として model に渡る。

- 会話側の command は `/araya status`（main conversation の durable id・実行中・待ち + loop の `status` 出力） / `/araya stop` / `/araya reset` / `/araya model` / `/araya help`。loop 側は `/loop status` / `/loop dispatch key:<proposal key>` / `/loop runs` / `/loop evidence`（delivery 前後の観測差。CLI の `araya loop evidence` と同じ read-only 表示） / `/loop reset-schedule` / `/loop inject list` / `/loop goal list・add・update・pause・resume・retire・purge`（purge は `key:<goal key>` 必須。retire 済みだけ除ける） / `/loop settings show・set` / `/loop proposal list・history・resolve`。queue の外で処理するので実行中でも効き、応答は ephemeral（`docs/spec/discord-persistent-chat.md`）
- option から CLI 引数列への変換は `loopArgumentsOf`。boolean は `true` / `false`、integer は文字列にして CLI の parser と option 名（`goal` / `settings` の alias 解決ではなく正式名）をそのまま通す。`key` のような必須 option が無ければ `loop_invalid_argument`、未知の subcommand も `loop_invalid_argument`
- `settings set` は指定した option だけを patch にする（未指定の field は現状維持）。`goal update` も同じ
- `--data-dir` は Discord 側では受け付けない（`loop_invalid_argument`。bot process の dataDir だけを正とする）
- 失敗は `control_failed` に log し、channel には `できませんでした: <error message>` を ephemeral で返す（成功時は `control_command`。command 名は `loop goal add` のように記録し、option の値は log に残さない）。allowlist 外は `command_denied`
- **agent 側の CLI gate は撤去した**（旧 `src/infrastructure/agent-session.ts` と `ARAYA_AGENT_SESSION` の目印、`loop_agent_session_blocked`）: main 会話の bash は `araya loop dispatch` / `settings set` / `goal add` を人間の shell と同じ権限で実行できる。撤去した代わりに残る歯止めは 3 つ。**(1)** instructions で「利用者の明示的な依頼なしに loop を有効化・`mode` 変更・`autoDispatch` 変更・dispatch をしない」「自分の proposal を自分で承認しない」を約束させる、**(2)** 承認された dispatch を実行するのは main 会話の inject 経路だけ（`authorizedBy` は `human` / `loop` を state に記録）、**(3)** 全 operation を log に残す（`control_command` / `control_cli` / `loop_run` / `loop_inject_*`）。loop の state file を直接書ける OS user に agent は既に成れるので、CLI 入口の目印は本質的な境界ではなかった（境界は filesystem の owner と Discord の allowlist）

## 実装済みの歯止め

- **state version 12**: 通常runtimeは現行形式を検証する。deployの停止工程でversion 9/10/11を一度だけ移行し、曖昧なlegacy staleを `review_required` として保つ。古いversion向けの互換処理・段階移行はない。
- **evidence は事実の照合だけ**（Issue #10 acceptance 5）: 観測 snapshot は直近 8 occurrence + delivery が参照している分（`OBSERVATION_SNAPSHOTS_KEPT` / `OBSERVATION_SNAPSHOTS_MAX`）、1 snapshot 6 repo / 1 list 30 number、goal に出す delivery は直近 3 件、prompt の goal 6 件・delta 4 件・number 8 件。delivery 前後の open list の membership 変化を出し、after 観測の closed PR list が取れた repo だけ merged / closed を区別する。goal の完結は観測しない（`goalEvidenceOf` は pure で、goal status も inject status も変えない。`araya loop evidence` は read-only）。
- **goal purge は status gate だけの明示削除**（Issue #72）: `purgeGoal` は `updateLoopState` の lock 越し read -> mutate -> atomic write の中に居て、`status === 'retired'` の 1 件だけ `state.goals` から除き、`loop.goalFingerprints` の該当 key も一緒に落とす。goalKeys の history snapshot bound（runs 50 / closed proposals 50 / open 20 / inject requests 20）は purge では変えない（参照を削除して history を塗り替えない）。自動 purge・retired の window 削除は無い（goal の削除は人間の明示的な key 指定を通る）
- **precheck**: 観測 fingerprint（goal 単位）が変わらなければ model を呼ばず `source: 'precheck'` の noop を記録。複数 goal は 1 件でも変われば run。観測に gap が 1 件でもある occurrence は precheck しない。
- **watchdog**: `watchdogHours` 以内に 1 回は model で全体を見せる。
- **daily limit は model run だけ**数える（precheck noop は budget を使わない）。
- **proposals**: `investigate` / `dispatch` / `request_human` を open な pending として保持し、同じ goal 集合・同じ decision は 1 件に寄せる（key は `decision | goal keys`。観測 fingerprint は key に入れない）。永続 status は `open` / `resolved` / `archived`。期限超過は `expiresAt <= now` から導出する。version 9からのdeploy移行で旧 `expired` を一度だけ `open` に戻し、以降の通常runtimeは現行statusだけを扱う。判断文脈の `stale` は質問ごとに保持し、期限超過とは区別する。期限超過は再通知・承認から除外する。人間は期限内の open だけ resolve できる。prompt に見せて再生産を止める。再確認でも期限と提醒回数は据え置く。
- **再提醒**: `lastReminderAt ?? createdAt` 基準の `tickMinutes * 2 ** reminders` backoff、`maxProposalReminders` 回まで 1 tick 1 件。
- **digest**: UTC 1 日 1 回、その日の内訳・最新の request_human・open proposals（key 付き 3 行まで、以降は CLI 案内）・observation gaps。
- **goal review 期限**: `reviewAt` を過ぎた active goal を model を呼ばず自動 paused にして 1 件通知。
- **会話 reset**: `resetConversationAfterRuns` 件の model run で loop 判断会話を新しくする。
- **即時通知は allowlist**（既定 `request_human` / `invalid`）。`noop` / `wait` 等は digest。
- **inject は承認経路だけ**: `mode=dry_run` では request を作らない（`loop_mode_dry_run`）。`mode=active` でも既定 `autoDispatch=true`。明示 false のときだけ人間の dispatch が必要。
- **inject の injectable gate**: `INJECTABLE_DECISIONS` は `investigate` / `dispatch`（`investigate` は main 会話の 調査・必要な作業）。open でない proposal・存在しない proposal は誤り。
- **inject の delivery で proposal を閉じる**: `injected` になった案件の open proposal は `resolved` に寄せる（再提醒と「未完了 pending」を止める）。pending inject が入っている open も提醒しない。delivery 失敗（pending / failed）では open のまま。proposal を人間が手で閉じる `proposal resolve` はそのまま使える。
- **inject の水量**: `injectCooldownMinutes`（既定 0 分）と `maxInjectsPerDay`（既定 0、人間の承認も数える、0 で無制限）。poll 1 回に submit するのは pending 1 件だけ。
- **定期巡査は schedule 由来で model run を生まない**: `patrolOnce` は occurrence・model・proposal を経由せず poll ごとに動くが、`dry_run` / `goalPatrolMinutes=0` では request を作らず、`autoDispatch` の制約を受けない（proposal 承認の代替にしない）。間隔の下限は 30 分、cooldown・daily limit は dispatch と共有、同じ goal の巡査は pending の間重ねない。巡査の文面は「作業承認ではない」を明記し、status 変更・deploy・merge・外部送信・破壊的操作・secret の書き写しを禁止する。巡回本体は task tool の background child（read-only）への委譲を main に指示し、提案（`araya loop propose`）は main だけが行う。`lastPatrolAt` は delivery が成功したときだけ進む（失敗は同じ key で retry し、試行上限まで失敗したら間隔ぶん待つ）。
- **inject の再試行上限**: `MAX_INJECT_ATTEMPTS`（2）。crash で pending に戻っても無限に再試行しない。保持は直近 20 件（`MAX_INJECTS_KEPT`）。
- **inject の実行は bot process だけ**: pending は submit されないまま残り、loop 判断 run に作業用 tool は増えない（inject 先は main 会話の tool）。inject 文面は goal の objective / constraints 範囲に縛り、production deploy・merge・外部送信・破壊的操作をこの承認で許可しない。人間は main 会話で `stop` / `reset` できる。
- **main 会話を読む tool は permission + 上限**: `conversationRead` は既定 false で、人間の settings set でだけ入る。入るのは `read_conversation` 1 本だけ（main 会話の transcript を読む読み取り専用。submit・file 編集・child 作成・state 変更・Discord 送信は持たない）。回数は 1 run 4 回 / 1 回 20 entry / 1 run 8,000 文字 / 1 entry 1,200 文字で切り、出力は必ず `redactor.redact()` を通す。使用量は `LoopRun.conversationReads` に記録して CLI と slash command に出す。main 会話自身の `tools` / `modelTools` には入らない。

## drill-down で決めた将来方針

- **1A（dispatch の形）実装済み（Issue #31）**: dispatch は「loop 判断 run に tool を渡す」形にはしない。loop は判断 record と inject request を作り、main の Discord 会話（channel ごとの main agent session）に **承認済みの案件を input として inject** して、作業はその会話側で走らせる。loop 判断 run は tool を持たないまま。
- **2A（呼ばないことを code で決める）**: precheck + watchdog。複数 goal 対応済み（goal 単位 fingerprint、1 件でも変われば model）。
- **3A（goal の空腹を止める）**: `reviewAt` による自動 pause（resume / retire で人間が応答）。
- **4A（evidence）**: state は JSON のまま `occurrenceKey` を public evidence ID として維持する（proposal の `evidenceOccurrenceKeys`）。delivery 後の効果測定も同じ key space を使っている（`injectRequests[].deliveredEvidenceKey` と snapshot の `occurrenceKey`。model が作る id は無い）。
- **5A（会話の自己強化を防ぐ）**: `resetConversationAfterRuns` による loop 判断会話の periodic reset。
- **6A（人間への返し方）**: 即時通知は allowlist、他は digest に寄せる。

## 未実装

- **mode=active + autoDispatch の承認審査**。autoDispatch は inject 可能な判断（`dispatch` / `investigate`）をそのまま inject するだけで、proposal の内容・危険さを model に判断させていない（gate は code 側の settings）。
- **`read_conversation` の read 記録は使用量だけ**。使った回数・entry 数・文字数は残すが、読んだ entry の key や引用した本文は記録しない（transcript の写しを loop の state に増やさない）。proposal の reason に何を根拠にしたか書くのは model 側。
- **delivery 後の evidence は open list の変化と PR の merged / closed の区別まで**。区別は after 観測の closed PR list が取れた場合だけ行う。goal の requirement が満たされたかの評価はしていない（goal を自動で完結させないし、自動で止めない。「観測差がある＝goal 完結」を model に判断させないため、但し書きは code 側が書く）。delivery 後の観測がまだ無い delivery には delta を作らない。Discord slash の `/loop evidence` は未実装（今のところ CLI の `araya loop evidence` だけ。slash 側は follow-up）。
- Issue label・webhook・Discord 反応などの event-driven wakeup。current 実装は interval schedule と、入口の無い手動 wake（`requestLoopWake`）だけ。
- task 台帳・runner・worktree 作成・PR 作成の自動接続。session-first 構成では work の unit は Pi durable の named child conversation（作業 session）であり、作業 session は依頼文どおりに agent が進めるもので、worktree や PR を自動で作る層はない。
- state への SQLite 採用（`state.json` + lock）。
- 外部 source 監視（GitHub 以外）。
- 通知 channel の分離（loop の通知は設定 channel に出す）。

## 失敗と停止

- bot process の shutdown では loop を stop してから gateway と agent session を閉じる（待機の上限 20 秒）。実行中の判断 run があっても打ち切らず、完了を待つ。inject の submit が進行中なら chat handler の drain で待つ（`loop_inject_delivered` まで届く）。実行中に `takePendingInject` が attempt を 1 消費していた場合、その request は `pending`（attempts 1）のまま state に残り、次の起動で同じ dedupe key で再試行する（submit まで届いていた場合は durable 側が記録済みの submission を返すだけ。`attempts` が 2 に達すると `failed`）。
- 失敗時は run を記録せず、`consecutiveFailures` を 1 増やして `failureCooldownUntil = now + tickMinutes` を state に書き、その間 tick は `failure_cooldown` で終わる。判断 text が書けた run（`invalid` を含む）で連続失敗は 0 に戻る。
- goal の review 超過による自動 pause は失敗ではない（run を記録せず `goals_review_paused`）。
- `araya loop reset-schedule` は schedule だけ戻す（`loop.lastOccurrenceAt` を null にするだけ。run 記録・settings・proposals・inject request は保つ。pending inject は次の起動でも残り、attempts 上限を引き継ぐ）。

## model 呼び出しの bound

enabled=false・active goal なし・occurrence 前・cooldown 中・daily limit 超過では model を呼ばない。occurrence の重複実行もしない。1 occurrence の model 呼び出しは submit 1 回まで（`whenBusy: 'reject'`、tool loop 走らない）。観測は model を呼ばない deterministic code だけ。precheck が発動するのは fingerprint 不変・watchdog 前・**gap なし**のときだけで、このとき model は呼ばない（gap が 1 件でもあれば precheck は発動しない）。

inject は loop 判断 run の model 呼び出しではない（作業 session への `runWorker` 1 回。fallback では main 会話の `session.submit` 1 回。inject 先が model を使うのは作業 session 側の通常の動作）。inject の bound は `maxInjectsPerDay`（既定 0）・`injectCooldownMinutes`（既定 0 分）・`loop.maxConcurrentWorkers`（既定 2）まで同時実行・`MAX_INJECT_ATTEMPTS`（2）で持ち、`maxRunsPerDay` の budget とは共有しない。`enabled=false` では inject も走らない。

## 作業 queue と作業 session

- `injectRequests` の `pending` が待ち行列。承認した提案と定期巡査は main 会話を経由せず、依頼ごとの作業 session（child conversation）で実行する。loop は完了を待たない。
- 同時実行は `config.json` の `loop.maxConcurrentWorkers`（既定 2、1〜8、起動時に読む）まで。同じ goal の作業は重ねない。
- 取り出し順は、中断した実行の再開、人が承認した提案、自動承認の提案、定期巡査。同じ順位は古い順（`loop/queue.ts`）。
- 再起動後は同じ `requestId` の作業に繋ぎ直す。完了報告は `task` tool の報告と同じく main 会話に届く。
- 停止は、中止の通知を受け付けられるまで待たずに作業 session へ伝える。停止の途中で再起動しても、続きは実行しない。
- 保持上限で削るのは終了した履歴だけで、待ちが上限に達したら `queue_full` で積まない。
- 人の回答は、回答ごとの作業 session で実行し、完了報告が main 会話に届く。定期巡査などに待たされないよう、回答は別の枠（上限は同じ `loop.maxConcurrentWorkers`）で並行させる。
- 作業 session の結末は、依頼と回答の `workOutcome` に残す。配送の状態（`injected` / `delivered`）は作業の成功を意味しない。
  - `completed`: 回答に至った。目的を達成したことまでは示さない。
  - `stopped`: 中止または会話の reset で止めた。
  - `failed`: 回答に至らなかった（model の失敗など）。副作用が起きたか分からないため、自動では再実行しない。
  - `unknown`: 結果を確認できなかった。
- version 12 の `workEvidence` は、`target`（revision / fingerprint、または unknown）、`verification`（method・resultを含む passed / failed、または unknown）、durable な worker report の `reportRef`（child conversation ID と回答 item ID 群、または null）を保持する。既存の outcome・時刻・所要時間・attempts・usage も併せて保存する。
- usage（model・token）は、作業 session の会話の `pi.usage` が作業中に増えた分。会話の要約（compaction）に使った分も含む。次の場合は、応答を受け取っていない request の分が欠けている可能性があるため、途中までの値を合計とせず null（不明）にする。
  - 作業の途中で host が再起動した。
  - 最終回答の時点で、要約がまだ実行中だった。
  - 人が作業を止めた。
- Loop worker の最終回答に、依頼固有の `requestId` と一致する構造化根拠 block が1つだけあり、schema・上限・redactionを通った場合だけ採用する。欠落・重複・不正・別 request の block は unknown とし（block が無い場合と形式不正は `reason` で区別する）、届いた報告への `reportRef` は残す。形式の指示は、依頼文が compaction で要約されても消えないよう作業 session の instructions に置く。提案の作業と定期巡査は同じ形で記録する。raw transcript・tool引数・tool出力・秘密情報は state に複製しない。block の `changedUrls` も state には入れず、作業 session の記録にだけ残す（「作業の結果の集計」）。
- 作業 session の最終回答が出力の途中で切れた場合（stop reason が `length`）は、同じ session に続きと報告全体の書き直しを依頼する。上限は 3 回（`MAX_REPORT_CONTINUATIONS`）。それでも切れる場合は、報告に途中で切れたことを書き添え、`workOutcome` は `completed` にせず、根拠は理由付きの unknown にする。
- 変更を伴わない確認や巡査では、確認した対象と確認時刻を `target` の fingerprint に書く。commit が無いことだけを理由に unknown にしない。
- `target` が unknown、verification が passed 以外、または durable report reference が無い場合、`workOutcome=completed` にはしない。`completed` は回答に至ったという意味であり、目的達成の推定には使わない。
- 実行中の作業 session には、停滞からの回復と Paseo の画面から、追加の指示を送れる（`steerWorker`）。同じ内容の指示は、process の再起動をはさんでも 1 回だけ届く。終了済み・停止を要求済みの作業には送らず、理由を返す。最後の回答と入れ違いに届いた指示には、対応が終わってから結果を報告する。その対応に失敗したら作業を成功にせず、元の依頼の報告に失敗を書き添える。
- 実行中の作業 session が同じ状態のままなら、停滞として通知する（1 つの停滞につき 1 回）。通知と記録だけで、停止や再実行はしない。回復は追加の指示から始め、実行中の作業 session へだけ steer する（`steerWorker`）。新しい作業 session は作らず、終了済みの作業には差し込まない。続いている停滞は依頼の `stall`（`kind`・`operation`・`detectedAt`・`elapsedMs`）に残し、作業が動き出すか試行が終わると消す。実行していた command や path は state に残さない（通知・log・追加の指示には出す）。
- main 会話以外の shell では、dev root 配下の本体の checkout を書き換える git 操作（checkout、switch、commit、reset、pull など）を拒否し、worktree の作り方を返す。うっかりを止める仕組みで、隔離ではない（絶対 path の git や alias、git 以外の file 編集は防がない）。
  - 同じ tool の実行が 30 分、model の応答なしが 15 分、進みがない状態が 10 分。
  - model の失敗で 3 回目の試行に入ったら、時間を待たずに provider の不調として知らせる。
  - 作業 session は人に問い合わせて待たない。判断が必要な場合は作業を終えて `request_human` の提案にする。
