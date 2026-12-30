// Discord の slash command 定義（Issue #33）。channel からの操作は message 解析ではなく
// slash command に統一する: 解析は Discord がやるので、bot 側は subcommand と option だけ受け取る。
// guild 登録は createDiscordGateway の registerCommands（application.commands.set）で行う。
// 型は discord.js の実行時 import を避けるため REST payload の形のまま手で書く。
// option type: 1 = SUB_COMMAND / 2 = SUB_COMMAND_GROUP / 3 = STRING / 4 = INTEGER / 5 = BOOLEAN

import { THINKING_LEVELS } from '../config/model.ts'
import type { APIApplicationCommandOption, ApplicationCommandOptionType } from 'discord.js'

const SLASH_SUB_COMMAND_TYPE: ApplicationCommandOptionType.Subcommand = 1
export const SLASH_SUB_COMMAND_GROUP_TYPE: ApplicationCommandOptionType.SubcommandGroup = 2
const SLASH_STRING_TYPE: ApplicationCommandOptionType.String = 3
const SLASH_INTEGER_TYPE: ApplicationCommandOptionType.Integer = 4
const SLASH_BOOLEAN_TYPE: ApplicationCommandOptionType.Boolean = 5

// 会話 session を操作する command と、loop を操作する command の 2 本。
// Discord の subcommand は「group -> subcommand」の 2 段までなので `loop goal add` は /loop の group にした
const ARAYA_COMMAND_NAMES = ['araya', 'loop'] as const
export const SESSION_COMMAND_NAME = 'araya'
export const LOOP_COMMAND_NAME = 'loop'

type SlashStringOption = Extract<
  APIApplicationCommandOption,
  { type: ApplicationCommandOptionType.String }
>
type SlashIntegerOption = Extract<
  APIApplicationCommandOption,
  { type: ApplicationCommandOptionType.Integer }
>
type SlashBooleanOption = Extract<
  APIApplicationCommandOption,
  { type: ApplicationCommandOptionType.Boolean }
>
type SlashOption = SlashStringOption | SlashIntegerOption | SlashBooleanOption

export type SlashSubCommand = {
  type: typeof SLASH_SUB_COMMAND_TYPE
  name: string
  description: string
  options?: SlashOption[]
}

type SlashSubCommandGroup = {
  type: typeof SLASH_SUB_COMMAND_GROUP_TYPE
  name: string
  description: string
  options: SlashSubCommand[]
}

export type SlashCommand = {
  name: string
  description: string
  options: (SlashSubCommand | SlashSubCommandGroup)[]
}

function stringOption(name: string, description: string, required = false) {
  return { name, description, type: SLASH_STRING_TYPE, required } satisfies SlashStringOption
}

function booleanOption(name: string, description: string) {
  return {
    name,
    description,
    type: SLASH_BOOLEAN_TYPE,
    required: false,
  } satisfies SlashBooleanOption
}

function integerOption(name: string, description: string) {
  return {
    name,
    description,
    type: SLASH_INTEGER_TYPE,
    required: false,
  } satisfies SlashIntegerOption
}

function subcommand(name: string, description: string, options?: SlashOption[]) {
  return (
    options === undefined
      ? { type: SLASH_SUB_COMMAND_TYPE, name, description }
      : { type: SLASH_SUB_COMMAND_TYPE, name, description, options }
  ) satisfies SlashSubCommand
}

// Discord の subcommand は 2 段まで（group -> subcommand）。loop goal add は group 'goal' 配下にする
function group(name: string, description: string, options: SlashSubCommand[]) {
  return {
    type: SLASH_SUB_COMMAND_GROUP_TYPE,
    name,
    description,
    options,
  } satisfies SlashSubCommandGroup
}

const GOAL_KEY_OPTION = stringOption('key', 'goal key（araya loop goal list で見られる key）', true)
const GOAL_OBJECTIVE_OPTION = stringOption('objective', '目的（1 文。goal の objective）')
const GOAL_SCOPE_OPTION = stringOption(
  'scope',
  '対象 scope。複数あるときは , で並べる（例: github:koh110/araya）',
)
const GOAL_CONSTRAINT_OPTION = stringOption('constraint', '制約。複数あるときは , で並べる')
const GOAL_CONSTRAINT_APPEND_OPTION = stringOption(
  'constraint-append',
  '既存の制約に追記する制約。複数あるときは , で並べる（constraint は全置換、同時指定は不可）',
)
const GOAL_REVIEW_AT_OPTION = stringOption('review-at', 'review 期限 YYYY-MM-DD、無制限なら none')
const GOAL_PERMISSION_OPTION = stringOption(
  'permission',
  'inject で許す操作。read（読むだけ）/ branch_pr（branch への commit・push と draft PR まで）/ inherit（未指定へ戻す）',
)
const GOAL_AUTO_DISPATCH_OPTION = stringOption(
  'auto-dispatch',
  'この goal の proposal を自動承認するか。true / false / inherit（全体設定を継ぐ）',
)

const SETTINGS_SET_OPTIONS: SlashOption[] = [
  booleanOption('enabled', 'loop を有効/無効にする'),
  {
    name: 'mode',
    description: 'inject gate の mode（dry_run は提案のみ）',
    type: SLASH_STRING_TYPE,
    required: false,
    choices: [
      { name: 'dry_run（提案のみ・実行しない）', value: 'dry_run' },
      { name: 'active（承認済み dispatch を inject する）', value: 'active' },
    ],
  },
  integerOption('tick-minutes', 'poll 間隔（分）'),
  integerOption('max-runs-per-day', '1 UTC 日の model 判断 run 上限'),
  stringOption(
    'notify-decisions',
    '即時通知する decision。, で並べる（noop,wait,investigate,dispatch,request_human,invalid）',
  ),
  booleanOption('precheck', '観測 fingerprint が同じ occurrence で model を呼ばない precheck'),
  integerOption('watchdog-hours', 'この時間内に 1 回 model で全体を見る（watchdog）'),
  stringOption('digest-hour-utc', 'digest を送る UTC 時（0-23）、出さないなら none'),
  integerOption('reset-conversation-after-runs', 'この回数 run を重ねた会話 session を作り直す'),
  integerOption('goal-review-days', '新しい goal の review 期限（日）'),
  integerOption(
    'goal-patrol-minutes',
    'active goal の定期巡査間隔（分。0 で巡査なし、30 で 30 分間隔）',
  ),
  integerOption('proposal-ttl-hours', 'open proposal の期限（時間）'),
  integerOption('max-proposal-reminders', 'open proposal の再提醒の上限（回）'),
  booleanOption('auto-dispatch', 'mode=active のとき dispatch を自動 inject する'),
  booleanOption(
    'conversation-read',
    'true で loop 判断 run に main 会話 transcript を読む read-only tool が入る（既定 false）',
  ),
  integerOption('max-injects-per-day', '1 UTC 日の inject 上限（人間の承認も含む）'),
  integerOption('inject-cooldown-minutes', 'inject 同士の間隔（分）'),
]

const SESSION_COMMAND: SlashCommand = {
  name: SESSION_COMMAND_NAME,
  description: 'Araya の会話 session を操作する（実行中・待ちでも効く。model には渡さない）',
  options: [
    subcommand('status', '会話 session と loop の状態を 1 画面で返す'),
    subcommand('stop', '実行中の submit と実行待ちの依頼へ中止を要求する'),
    subcommand('reset', 'この channel の会話 session を作り直す（inject 済みの文脈も切れる）'),
    subcommand(
      'model',
      'main conversation の model を切り替える（引数なしなら選択できる model の一覧。設定ファイルにも書き戻す）',
      [
        stringOption(
          'model',
          'model reference <provider>/<model id>（例: anthropic/claude-sonnet-4-5）。省略すると選択できる model の一覧',
          false,
        ),
        {
          name: 'thinking',
          description: 'thinking level（省略時は設定ファイルの値を保つ）',
          type: SLASH_STRING_TYPE,
          required: false,
          choices: THINKING_LEVELS.map((level) => {
            return { name: level, value: level }
          }),
        },
      ],
    ),
    subcommand('help', 'command 一覧と loop の使い方を返す'),
  ],
}

export const LOOP_COMMAND: SlashCommand = {
  name: LOOP_COMMAND_NAME,
  description: '課題発見 loop を人間が操作する（承認・goal・設定・提案・inject queue）',
  options: [
    subcommand('status', 'loop の状態（goal / proposal / inject queue / 歯止め）'),
    subcommand('dispatch', '承認済みの dispatch をメイン会話へ inject する承認', [
      stringOption('key', 'proposal key（araya loop proposal list / digest に出る key）', true),
    ]),
    subcommand('runs', '判断 run の記録（直近）'),
    group('inject', 'inject request を操作・一覧する', [
      subcommand('list', 'inject request を直近 20 件、新しい順に出す'),
    ]),
    subcommand('evidence', 'delivery 前後の観測差（open list の比較。read-only）'),
    group('goal', 'goal を追加・変更・停止・除去する', [
      subcommand('list', 'goal 一覧'),
      subcommand('add', 'goal を追加する', [
        GOAL_KEY_OPTION,
        { ...GOAL_OBJECTIVE_OPTION, required: true },
        GOAL_SCOPE_OPTION,
        GOAL_CONSTRAINT_OPTION,
        GOAL_REVIEW_AT_OPTION,
        GOAL_AUTO_DISPATCH_OPTION,
        GOAL_PERMISSION_OPTION,
      ]),
      subcommand('update', 'goal を更新する（未指定の field は現状維持）', [
        GOAL_KEY_OPTION,
        GOAL_OBJECTIVE_OPTION,
        GOAL_SCOPE_OPTION,
        GOAL_CONSTRAINT_OPTION,
        GOAL_CONSTRAINT_APPEND_OPTION,
        GOAL_REVIEW_AT_OPTION,
        GOAL_AUTO_DISPATCH_OPTION,
        GOAL_PERMISSION_OPTION,
      ]),
      subcommand('pause', 'goal を paused にする', [GOAL_KEY_OPTION]),
      subcommand('resume', 'goal を active に戻す', [GOAL_KEY_OPTION]),
      subcommand('retire', 'goal を retired にする', [GOAL_KEY_OPTION]),
      subcommand('purge', 'retired の goal だけ state から除去する（履歴の goalKeys 参照は残る）', [
        GOAL_KEY_OPTION,
      ]),
    ]),
    group('settings', 'loop の設定を見る・変更する', [
      subcommand('show', '現在の settings'),
      subcommand('set', 'settings を変更する（指定した field だけ変わる）', SETTINGS_SET_OPTIONS),
    ]),
    group('proposal', '提案を見る・解決済みにする', [
      subcommand('list', 'open な proposal 一覧（closed は総数と履歴への案内だけ）'),
      subcommand('history', 'closed になった proposal の履歴（updatedAt の新しい順に最大 5 件）'),
      subcommand('resolve', 'proposal を resolved にする', [
        stringOption('key', 'proposal key', true),
      ]),
    ]),
    subcommand(
      'reset-schedule',
      'schedule だけ戻す（run 記録・settings・proposals・inject request は保つ）',
    ),
  ],
}

export const ARAYA_SLASH_COMMANDS: SlashCommand[] = [SESSION_COMMAND, LOOP_COMMAND]

// task 機構の撤去後に返す案内（古い guild 定義を残している人向けの静的 text）
export const REMOVED_COMMAND_REPLY =
  'araya の task 機構（/araya task ...）は撤去しました。会話は channel の message で、操作は /araya status・/araya stop・/araya reset・/loop ... の slash command でお願いします'

// 撤去済みの subcommand 名（guild に古い定義が残っている場合に分かる形での案内を返す）
export const REMOVED_TASK_SUBCOMMANDS = [
  'task',
  'spawn',
  'watch',
  'submit',
  'cancel',
  'retry',
  'list',
  'show',
] as const

// 登録済み command 名かどうか（未知の name の interaction は無視する）
export function isArayaCommandName(name: string) {
  return ARAYA_COMMAND_NAMES.some((commandName) => {
    return commandName === name.toLowerCase()
  })
}

// Discord の subcommand name は `[a-z0-9_-]{1,32}`。定義が壊れていない startup 時に確かめる
export function validateArayaSlashCommands(commands: readonly SlashCommand[]) {
  const problems: string[] = []
  const namePattern = /^[a-z0-9_-]{1,32}$/u

  for (const command of commands) {
    if (!namePattern.test(command.name)) {
      problems.push(`command name が不正: ${command.name}`)
    }

    if (command.description.length === 0 || command.description.length > 100) {
      problems.push(`command description が不正: ${command.name}`)
    }

    if (command.options.length > 25) {
      problems.push(`${command.name} の subcommand が 25 件を超えています`)
    }

    for (const entry of command.options) {
      if (!namePattern.test(entry.name)) {
        problems.push(`subcommand name が不正: ${command.name} ${entry.name}`)
      }

      if (entry.type === SLASH_SUB_COMMAND_GROUP_TYPE) {
        if (entry.options.length > 25) {
          problems.push(`${command.name} ${entry.name} の subcommand が 25 件を超えています`)
        }

        for (const option of entry.options) {
          if (option.type !== SLASH_SUB_COMMAND_TYPE) {
            problems.push(`${command.name} ${entry.name} の下に subcommand 以外があります`)
          }

          validateOptions(
            `${command.name} ${entry.name} ${option.name}`,
            option.options ?? [],
            problems,
          )
        }

        continue
      }

      validateOptions(`${command.name} ${entry.name}`, entry.options ?? [], problems)
    }
  }

  return problems
}

function validateOptions(where: string, options: readonly SlashOption[], problems: string[]) {
  const namePattern = /^[a-z0-9_-]{1,32}$/u

  if (options.length > 25) {
    problems.push(`${where} の option が 25 件を超えています`)
  }

  for (const option of options) {
    const optionType: number = option.type

    if (!namePattern.test(option.name)) {
      problems.push(`option name が不正: ${where} ${option.name}`)
    }

    if (option.description.length === 0 || option.description.length > 100) {
      problems.push(`option description が不正: ${where} ${option.name}`)
    }

    if (
      optionType !== SLASH_STRING_TYPE &&
      optionType !== SLASH_INTEGER_TYPE &&
      optionType !== SLASH_BOOLEAN_TYPE
    ) {
      problems.push(`option type が不正: ${where} ${option.name}`)
    }
  }
}
