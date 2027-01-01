import os from 'node:os'
import { parseArgs } from 'node:util'

import { parseCliArguments } from './arguments.ts'
import { runAcpAgent } from './acp.ts'
import {
  isPaseoChatProcess,
  loadConfig,
  loadPiSdk,
  withPiEnvironment,
} from '../config/environment.ts'
import { frontendBridgeSocketPath } from '../frontend/bridge.ts'
import { runDecisionInboxCommand } from './decision-inbox.ts'
import { loopSubcommandHelp, runLoopCommand } from './loop-commands.ts'
import { CLI_CONTROL_SUBCOMMANDS, runControlCommand } from './control-commands.ts'
import {
  createSystemdOps,
  resolveDiscordEnvRunnerEntrypoint,
  resolveDiscordOpRunnerEntrypoint,
  resolveOpCliPath,
} from '../infrastructure/systemd.ts'
import { assertSupportedPlatform, type CliCommandDependencies } from './command-support.ts'
import { runDiscordCommand, type DiscordCommandDependencies } from './discord-commands.ts'
import { main as runMain } from '../main.ts'
import { runCiRepairPush } from './ci-repair-push.ts'
import type { resumeMainSession } from './resume.ts'

async function launchPi(args: string[], agentDir: string) {
  const { main } = await loadPiSdk(agentDir)
  await withPiEnvironment(agentDir, async () => {
    await main(args)
  })
}

async function launchResume(input: Parameters<typeof resumeMainSession>[0]) {
  // 画面の module は引数なしの起動だけで使うので、他の command の起動時間に含めない
  await (await import('./resume.ts')).resumeMainSession(input)
}

function printHelp() {
  console.log(`araya MVP

使い方:
  araya
    引数なし: 稼働中の bot が持つ main session（Discord・Paseo と同じ会話）に接続し、直近の会話から端末で再開する。
    常駐の service か araya paseo run の稼働と、対話端末が必要。
    画面では /araya・/loop の command が使える。/quit（Ctrl+D）で閉じても main session は動き続ける。

  araya pi [arguments...]
    Pi の interactive TUI を同じプロセス内で起動する（指定した引数は Pi に渡す）。/login と /model の設定はこちら。

  araya acp
    ACP stdio agent として稼働中の Araya main conversation に接続する。
    常駐の service か araya paseo run が稼働している必要がある。

  araya --help
    このヘルプを表示する。

  araya pr push --repo OWNER/REPO --number N --expected-head SHA --cwd WORKTREE
    本人または Dependabot 作成の既存 PR head へ、検証済み commit を通常 push し、PR と remote を読み戻す。
    CI の状態や draft による制限はない。PR head が変わっていたら拒否し、merge・deploy は行わない。

  araya discord init
    <ARAYA_DATA_DIR>/.env（既定: ~/.araya/.env）を mode 0600 で作る。既存 file は上書きしない。
  araya service install [--auth-mode env-file|1password]
    Araya を常駐の process（araya-<hash>.service）として入れる。unit file を書き、有効にして起動し直す。.env が無ければ Discord なしで入れる。
    以前の araya-discord-<hash>.service は止めて消す。
    既定は平文 .env mode で、1Password CLI は使わない。1Password Service Account launcher を使う場合は --auth-mode 1password を明示する。
    Bot token は unit file・Environment=・bot process の起動引数に書かない。linger は変えない（無効なら bot が止まる）。
  araya service uninstall
    Araya の unit を止めて無効にし、unit file を消す。state.json と agent session の SQLite（<ARAYA_DATA_DIR>/agent/）は残す。
    Discord 側の slash command 定義は残る（Discord 側で削除する）。
  araya service run
    unit 稼働の確かめをせず、foreground で常駐 process を 1 度動かす（試験起動）。Ctrl+C で止める。
    1Password の op:// 参照を使う場合は op run で設定を解決してから実行する。
  araya paseo run
    Discord の設定なしで、同じ main conversation を Paseo Bridge のみで foreground 稼働する。Ctrl+C で止める。
  araya service status
    unit の稼働状態を読むだけ（unit file の有無・ActiveState / SubState・restart 回数・last ready・state file の path）。
    token は読みません。bot が応答しないときの最初の確かめに使う。

  araya status | stop | reset
    Discord の slash command /araya status・stop・reset と同じ operation（bot process 内の同じ kernel を呼ぶ）。
    会話 session を操作できるのは稼働中の bot だけなので、要求は <ARAYA_DATA_DIR>/control/requests/ に書き、
    bot が次の poll（既定 1 秒）で実行して <ARAYA_DATA_DIR>/control/results/ に応答を書く。
    [--wait-seconds N]（既定 30、上限 120）。bot が応答しないときは araya service status で稼働を確かめる。
    境界は <ARAYA_DATA_DIR> の control dir を書ける OS user（bot process と同じ user なら agent の shell からも叩ける）。
  araya outcomes [--days N] [--compare]
    直近 N 日（1〜90、既定 7）の Loop の作業を goal ごとに集計する（read-only。CLI 専用）。作業の件数・検証結果・PR と Issue の結末・
    所要時間・token を出し、確かめられないものは「不明」として数える。稼働中の bot が GitHub を読むので 1 分以上かかることがある。
    --compare を付けると、その前の N 日と並べる。

  Discord slash command と CLI の対応（loop は subcommand・option 名まで同じ。slash 側は -- を使わない）:
    /araya status・stop・reset                       = araya status・stop・reset
    /araya help                                       = araya --help（この一覧）
    /loop status・runs・reset-schedule               = araya loop status・runs・reset-schedule
    /loop inject list                                = araya loop inject list
    /loop dispatch key:<key>                          = araya loop dispatch --key <key>
    /loop goal list・add・update・pause・resume・retire・purge  = araya loop goal …（--key --objective --scope --constraint --review-at）
    /loop settings show・set                           = araya loop settings show・set（16 の field 名が同じ）
    /loop proposal list・history・resolve key:<key> = araya loop proposal list・history・resolve --key <key>
    araya discord init と araya service install・uninstall・run・status は CLI 専用（unit・token を触る操作を Discord からは叩かない）
    /loop evidence                                   = araya loop evidence（delivery 前後の観測差。read-only）
    --data-dir は CLI だけ（Discord 側は bot process の dataDir だけを正とする）

  会話: 設定 channel に発言すると agent session が応答する。agent が report delivery を依頼した送信依頼は、
  設定 channel へ届くまで再送される。task ledger・runner・/araya task slash command は撤去済み。
  古い slash command 定義が残っている guild では、実行すると「撤去されました」の応答だけ返る。Discord 側で削除してください。

  araya service は Linux と systemd（254 以降）の user manager が必要。

  araya loop status
    loop の goal・settings・schedule・直近の判断 run・open な proposal を表示する。
  araya loop goal list | add | update | pause | resume | retire | purge
    目的（goal）の一覧と変更。add / update は --key <key> --objective "<目的>" [--scope github:owner/repo|github:owner/*,...] [--constraint "<制約>",...]
    （update の --constraint は全置換。追記は --constraint-append。update 後は変更前後を表示。araya loop goal update --help で詳細）
    [--review-at <YYYY-MM-DD|ISO datetime|none>]（goal の review 期限。過ぎた active goal は model を呼ばず自動 paused になる）
    purge は --key <key> の 1 件だけ state から除く。status=retired 以外は loop_goal_not_retired で拒否し、自動・暗黙の purge はしない
    （runs / proposals / inject request の goalKeys 参照と観測 snapshot は残る。purge した goal の delivery 後 evidence は出ない）
  araya loop settings show | set
    動作設定の表示・変更。set は [--enabled true|false] [--tick-minutes N] [--max-runs-per-day N] [--notify-decisions a,b,c]
    [--precheck true|false] [--watchdog-hours N] [--digest-hour-utc N|none] [--reset-conversation-after-runs N]
    [--goal-review-days N] [--goal-patrol-minutes N] [--proposal-ttl-hours N] [--max-proposal-reminders N]
    [--auto-dispatch true|false] [--max-injects-per-day N] [--inject-cooldown-minutes N]
    [--conversation-read true|false]（true で loop 判断 run にメイン会話の transcript を読む read-only tool が入る。既定 false）
    mode は既定 dry_run（判断の記録だけ。作業は実行しない）。mode=active は「承認済みの dispatch proposal をメイン会話へ
    inject してよい」という gate で、autoDispatch（既定 false）を true にしたときだけ loop 自身の判断で inject します。
  araya loop preference list | add | correct | retire
    人が登録した好み（全 goal 共通。CLI 専用）の一覧と変更。add は --text "<好み>" --source "<出所>"、
    correct は --id <id> --text "<新しい文面>" --source "<出所>"、retire は --id <id> --reason "<理由>"。前の文面は履歴に残る。
    使っている好みは、次に model を呼ぶ判断の prompt に入る。goal の許可は広がらない。
  araya loop dispatch --key <proposal key>
    proposal list の key を人間が承認して、メイン会話へ流す inject request を作る（bot process の次の poll で届く）。
    inject してよい decision は dispatch / investigate（investigate も原因調査から必要な修正・検証まで進める）。dry_run では作りません。mode=active でも autoDispatch=false ならこの command が承認です。
  araya loop inject list
    inject request（pending / injected / failed）を新しい順に表示する。失敗が重なったら proposal list で作り直す。
  araya loop proposal list | history | resolve --key <key>
    人間の応答を待つ未解決の提案（investigate / dispatch / request_human）の一覧と解決。list は open だけを出し、closed
    になった案件は総数と「araya loop proposal history」への案内だけに出します。期限超過は expiresAt から判定します。
  araya loop proposal history
    closed になった proposal の履歴を総数付きで読む（updatedAt の新しい順に最大 5 件。1 件ずつ key・status・decision・
    goals・reason・created / confirmed / expires / reminders・inject 対応の latest / oldest を出す。read-only で proposal・
    inject request・観測・goal の status を書き換えず、state の schema も version も変えない）。
  araya loop evidence
    main 会話に渡した案件（delivery）の前後で GitHub の open list がどう変わったかを、state file の観測 snapshot から
    決定的に計算して表示する（read-only。closed PR の mergedAt による merged / closed の区別は after 観測の closed PR list が取れた repo でだけ行い、goal の status は変更しません）。
    観測 snapshot は直近 8 occurrence（delivery が参照する snapshot はそれより古くても保持）、goal に出す delivery は直近 3 件まで。
  araya loop improvements
    残っている記録から、空振り・能力不足・停滞・費用の改善候補を、決まった規則で出す（read-only。CLI 専用。model は呼ばない）。
    候補は記録が規則に当てはまったことだけを示し、goal・設定・作業は変えない。
  araya loop runs [--limit N]
    判断 run の記録（decision と reason、source は model / precheck）を新しい順に表示する。
  araya loop reset-schedule
    schedule をリセットする（次の tick が次の occurrence になる）。
  araya decisions list [--json] [--cursor <cursor>] [--limit 1..100]
    Loop proposal・期限到来 goal review・agent decision の未解決項目を一覧する。未完了の判断元がある場合は終了 code 1。
  araya loop <command> [--data-dir <path>]
    state file を読む data directory を明示する。未指定なら稼働中 bot と同じ resolution（ARAYA_DATA_DIR /
    config file）で <ARAYA_DATA_DIR>/loop/state.json を見る。明示指定したときだけ別の file を指す（state
    復旧作業で unit を stop した file を確かめる用途など）。

  loop は <ARAYA_DATA_DIR>/loop/state.json（version 10。deploy時に直前形式から一度だけ移行し、通常起動は現行形式のみ受け付けます）を使い、Discord bot process の loop が
  interval ごとに tick します。enabled=false または active goal が無ければ model も gh も呼びません。判断 run は tool を持たない専用の
  会話で走り、観測は Araya の code が gh の read-only command で集めます。観測 fingerprint が前回と同じ occurrence では model を呼ばず
  noop を記録し、観測に gap が 1 件でもある occurrence では precheck せず model を呼びます。watchdogHours 以内に 1 回は model で全体を
  見ます。即時の Discord 通知は notifyDecisions（既定 request_human / invalid）だけで、他は UTC 1 日 1 回の digest にまとめます
  （digest には open proposal の key も出るので proposal resolve --key の key はそこから使えます）。inject は人間の message と同じ queue で
  main 会話に submit し、届いたことは Discord の message にも出ます（loop 判断 run 自体は tool を持たない）。

設定ファイル:
  <ARAYA_DATA_DIR>/config.json（既定: ~/.araya/config.json）
    agent session の model と thinking level、loop.maxConcurrentWorkers（作業 session の並列数、1〜8、既定 2）を指定する。起動時に 1 回読む。

内蔵 Pi の設定:
  <ARAYA_DATA_DIR>/pi（既定: ~/.araya/pi）に settings.json・auth.json・models.json・models-store.json・sessions/・Pi SDK が管理する bin/ を置く。
  Pi SDK は ARAYA_CODING_AGENT_DIR を使う。
  araya pi で /login と /model を設定する。

環境変数:
  ARAYA_DATA_DIR
  ARAYA_DEV_ROOT
  ARAYA_DISCORD_APPLICATION_ID・ARAYA_DISCORD_GUILD_ID・ARAYA_DISCORD_CHANNEL_ID・ARAYA_DISCORD_BOT_TOKEN・ARAYA_DISCORD_ALLOWED_USER_IDS
    （Discord の設定。通常は araya discord init で作る <ARAYA_DATA_DIR>/.env（mode 0600）を使う。1Password の op:// 参照は任意）
`)
}

// この環境では araya discord を unit として使えないことを表す誤りの code
const UNSUPPORTED_ENVIRONMENT_CODES = ['unsupported_platform', 'systemd_unavailable']
// その誤りの終了 code（sysexits.h の EX_UNAVAILABLE）。Node.js が自分の誤りに使う終了 code（14 以下、124、128 より大きい値）と重ならない。
// npm run deploy は、この終了 code のときに Discord bot の unit を入れずに成功で終わる
const UNSUPPORTED_ENVIRONMENT_EXIT_CODE = 69

// CLI の誤りの終了 code。この環境では使えない誤りは UNSUPPORTED_ENVIRONMENT_EXIT_CODE、それ以外は 1
export function exitCodeOf(error: unknown) {
  if (
    error instanceof Error &&
    'code' in error &&
    typeof error.code === 'string' &&
    UNSUPPORTED_ENVIRONMENT_CODES.includes(error.code)
  ) {
    return UNSUPPORTED_ENVIRONMENT_EXIT_CODE
  }

  return 1
}

function defaultCommandDependencies(env: Readonly<Record<string, string | undefined>>) {
  return {
    platform: process.platform,
    env,
    stdout: (text) => {
      return console.log(text)
    },
    stderr: (text) => {
      return console.error(text)
    },
    nowMs: () => {
      return Date.now()
    },
    createSystemdOps,
    nodePath: process.execPath,
    homeDir: os.homedir(),
    uid: process.getuid?.() ?? -1,
    sleep: (ms) => {
      return new Promise((resolve) => {
        setTimeout(resolve, ms)
      })
    },
  } satisfies CliCommandDependencies
}

// env と commandDependencies は test 用。省略時は loadConfig が process.env を読む
export async function runCli(
  args: string[],
  startPi = launchPi,
  env?: NodeJS.ProcessEnv,
  commandDependencies: Partial<DiscordCommandDependencies> = {},
  runMainFn: typeof runMain = runMain,
  resumeSession = launchResume,
  pushPr = runCiRepairPush,
) {
  if (args.length === 0) {
    const config = loadConfig(env)
    await resumeSession({
      socketPath: frontendBridgeSocketPath(config.dataDir),
      agentDir: config.piAgentDir,
    })
    return
  }

  if (args[0] === 'pi') {
    await startPi(args.slice(1), loadConfig(env).piAgentDir)
    return
  }

  if (args[0] === 'acp') {
    if (args.slice(1).includes('--help') || args.slice(1).includes('-h')) {
      printHelp()
      return
    }
    await runAcpAgent(frontendBridgeSocketPath(loadConfig(env).dataDir), {
      deferModelOptions: isPaseoChatProcess(env),
    })
    return
  }

  if (args[0] === 'pr') {
    if (args.slice(1).includes('--help') || args.slice(1).includes('-h')) {
      printHelp()
      return
    }
    if (args[1] !== 'push') {
      throw new Error(
        'usage: araya pr push --repo OWNER/REPO --number N --expected-head SHA --cwd WORKTREE',
      )
    }
    const { values } = parseArgs({
      args: args.slice(2),
      allowPositionals: false,
      options: {
        repo: { type: 'string' },
        number: { type: 'string' },
        'expected-head': { type: 'string' },
        cwd: { type: 'string' },
      },
    })
    if (
      values.repo === undefined ||
      values.number === undefined ||
      values['expected-head'] === undefined ||
      values.cwd === undefined
    ) {
      throw new Error(
        'usage: araya pr push --repo OWNER/REPO --number N --expected-head SHA --cwd WORKTREE',
      )
    }
    const pushed = await pushPr(
      {
        repo: values.repo,
        number: Number(values.number),
        expectedHead: values['expected-head'],
        cwd: values.cwd,
      },
      { env },
    )
    console.log(`${pushed.url} head ${pushed.headRefOid}`)
    return pushed
  }

  if (args[0] === 'paseo') {
    if (args.slice(1).includes('--help') || args.slice(1).includes('-h')) {
      printHelp()
      return
    }
    if (args[1] !== 'run' || args.length !== 2) {
      throw new Error('usage: araya paseo run')
    }
    const config = loadConfig(env)
    return await runMainFn({
      dataDir: config.dataDir,
      env: config.env,
      discord: { paseoOnly: true, verifyUnit: false },
    })
  }

  // Discord の command は独自の option を持つので、共通の引数の解析より先に振り分ける
  if (args[0] === 'discord' || args[0] === 'service') {
    if (args.slice(1).includes('--help') || args.slice(1).includes('-h')) {
      printHelp()

      return
    }

    assertSupportedPlatform(commandDependencies.platform ?? process.platform)
    const config = loadConfig(env)
    await runDiscordCommand(args[0], args.slice(1), config, {
      ...defaultCommandDependencies(config.env),
      ...commandDependencies,
      resolveDiscordEnvRunnerEntrypoint:
        commandDependencies.resolveDiscordEnvRunnerEntrypoint ??
        (async () => {
          return resolveDiscordEnvRunnerEntrypoint()
        }),
      resolveDiscordOpRunnerEntrypoint:
        commandDependencies.resolveDiscordOpRunnerEntrypoint ??
        (async () => {
          return resolveDiscordOpRunnerEntrypoint()
        }),
      resolveOpCliPath:
        commandDependencies.resolveOpCliPath ??
        ((searchPath) => {
          return resolveOpCliPath(searchPath)
        }),
    })

    return
  }

  // Discord の slash command と同じ operation を CLI にも置く（araya status・stop・reset。outcomes は CLI だけ）。
  // 会話 session を操作するのは bot process なので、要求は file の control request で渡す
  if (
    CLI_CONTROL_SUBCOMMANDS.some((subcommand) => {
      return subcommand === args[0]
    })
  ) {
    if (args.slice(1).includes('--help') || args.slice(1).includes('-h')) {
      printHelp()

      return
    }

    const controlConfig = loadConfig(env)
    await runControlCommand(args, {
      dataDir: controlConfig.dataDir,
      stdout: (text) => {
        return console.log(text)
      },
      nowMs: () => {
        return Date.now()
      },
      env: controlConfig.env,
    })

    return
  }

  if (args[0] === 'decisions') {
    const decisionArgs = args.slice(1)
    if (decisionArgs.includes('--help') || decisionArgs.includes('-h')) {
      printHelp()
      return
    }
    await runDecisionInboxCommand(decisionArgs, {
      dataDir: loadConfig(env).dataDir,
      stdout: (text) => {
        return console.log(text)
      },
      nowMs: () => {
        return Date.now()
      },
    })
    return
  }

  // loop の command も独自の option を持つので、共通の引数の解析より先に振り分ける
  if (args[0] === 'loop') {
    const loopArgs = args.slice(1)

    if (loopArgs.includes('--help') || loopArgs.includes('-h')) {
      const subcommandHelp = loopSubcommandHelp(loopArgs)

      if (subcommandHelp === null) {
        printHelp()
      } else {
        console.log(subcommandHelp)
      }

      return
    }

    await runLoopCommand(loopArgs, {
      dataDir: loadConfig(env).dataDir,
      stdout: (text) => {
        return console.log(text)
      },
      nowMs: () => {
        return Date.now()
      },
    })

    return
  }

  const { help, positionals } = parseCliArguments(args)
  const command = positionals[0] ?? 'help'

  if (help || command === 'help') {
    printHelp()
    return
  }

  printHelp()
  throw new Error(`不明な command: ${command}`)
}
