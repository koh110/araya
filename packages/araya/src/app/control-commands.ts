// Discord の slash command から会話 session と loop を操作する control plane（Issue #33）。
// channel からの操作は slash command に統一する（message 解析はしない。解析は Discord が行う）。
// interaction は queue の外で処理するので、会話の実行中・待ち状態でも常に効く。
// 人間の interaction だけがこの function 群に到達するので、loop の承認は agent 経由ではない
import path from 'node:path'
import { runLoopCommand } from '../cli/loop-commands.ts'
import { PROGRESS_OPERATION_LABELS, type ProgressSnapshot } from '../agent/progress.ts'
import { loadConfigFile, saveAgentModel } from '../config/file.ts'
import type { ObservationDependencies } from '../loop/observe.ts'
import { readLoopState } from '../loop/store.ts'
import {
  comparisonSinceMsOf,
  loopWorkComparisonText,
  loopWorkOutcomesText,
  outcomePeriodOf,
  type LoopWorkRecord,
} from '../loop/work-outcomes.ts'
import {
  formatModel,
  isThinkingLevel,
  parseModelReference,
  THINKING_LEVELS,
  type ConfigModel,
  type ModelReference,
  type SessionModel,
  type ThinkingLevel,
} from '../config/model.ts'
import {
  LOOP_COMMAND_NAME,
  REMOVED_COMMAND_REPLY,
  REMOVED_TASK_SUBCOMMANDS,
  SESSION_COMMAND_NAME,
} from './command-definitions.ts'
import type { CommandEmbed, CommandRequest } from './command-types.ts'

// bridge（Paseo）向けの構造化 timeline card。text / embeds が基本契約で、card は追加 payload。
// host 側 renderer（plugin client）が kind に応じて描画し、巨大な text blob を避ける
export type ControlCardPayload = {
  kind: 'model-list'
  total: number
  shown: number
  overflow: number
  current: { provider: string; id: string } | null
  groups: { provider: string; models: { id: string; current: boolean }[] }[]
  // 選択構文の使い方のヒント。host の renderer が一覧の下に表示する（card と text の両方に載せる）
  hint: string
}

// model 一覧（card / markdown text）に添える選択構文のヒント。positional も受理するので一番単純な
// form を示す。provider は一覧の見出し、model id はその中の項目
export const MODEL_LIST_USAGE_HINT =
  '切りかた: /araya model <provider>/<model id> [--thinking <level>]'

// 送信 edge が表現を選ぶ: Discord edge は embeds、bridge edge は content（markdown）+ card
type DiscordControlSend = (
  content: string,
  embeds?: readonly CommandEmbed[],
  card?: ControlCardPayload,
) => Promise<void>

export type ControlContext = {
  // main conversation の durable id（session が未開なら null）
  conversationId: number | null
  runningCount: number
  // 実行中の turn が始まってからの経過時間（ms）。実行中 0 件なら null
  runningElapsedMs?: number | null
  queuedCount: number
  sessionAvailable: boolean
  progress?: ProgressSnapshot | null
  // Bridge RPC では command の失敗を reply text に変換せず呼び出し元へ返す
  propagateErrors?: boolean
  // 応答は chat handler 側で redaction して送る。Discord edge は embeds を 1 message、bridge edge は content を text として使う
  send: DiscordControlSend
  // 受付済みで未開始の message を無効化し、件数を返す
  cancelQueued(): number
  stopSession(): Promise<string>
  resetSession(requestId: string): Promise<string>
  // /araya model: main conversation の model を切り替える。設定ファイルへの書き戻しは
  // この control plane の仕事。session が切り替え未対応のときは省略される
  setModel?(model: ConfigModel): Promise<SessionModel>
  // /araya model（引数なし）: 選択できる model の一覧。session が一覧未対応のときは省略される
  listModels?(): Promise<readonly ModelReference[]>
  // /araya outcomes: sinceMs 以降に始まった Loop の作業の記録。session が未対応のときは省略される
  workRecords?(sinceMs: number): Promise<readonly LoopWorkRecord[]>
}

export type ControlDependencies = {
  dataDir: string
  nowMs(): number
  log(entry: Record<string, unknown>): void
  // /araya outcomes が PR・Issue の状態を読む gh の実行環境。省略時はこの process の環境を使う
  env?: Readonly<Record<string, string | undefined>>
  runCommand?: ObservationDependencies['runCommand']
}

export type ControlCommands = {
  handle(request: CommandRequest, context: ControlContext): Promise<void>
}

export const DISCORD_CONTROL_USAGE = [
  'Discord slash command（ephemeral であなただけに見えます。text message はそのまま会話として model に渡ります）:',
  '  /araya status  … 会話 session と loop の状態（1 画面）',
  '  /araya stop    … 実行中の submit と実行待ちの依頼へ中止を要求',
  '  /araya reset   … この channel の会話を作り直す（inject 済みの文脈も切れる）',
  '  /araya model [<provider>/<model id>] [thinking:<level>] … 引数なしなら選択できる model の一覧、指定なら main conversation の model を切り替える（設定ファイルにも書き戻す）',
  '  /araya help    … この一覧',
  '  /loop status   … loop の状態（goal / proposal / inject queue / 歯止め）',
  '  /loop dispatch key:<proposal key> … 承認済みの dispatch を main 会話へ inject する承認',
  '  /loop inject list … inject request の状態',
  '  /loop runs     … 判断 run の記録',
  '  /loop evidence … delivery 前後の観測差（open list の比較。read-only）',
  '  /loop goal list / pause / resume / retire / purge key:<key> … goal の一覧と status 変更（purge は retired だけ除ける）',
  '  /loop goal add key:<key> objective:<1 文> [scope:github:owner/repo,...] [constraint:...] [review-at:YYYY-MM-DD|none]',
  '  /loop goal update key:<key> … 指定した field だけ更新（未指定は現状維持。constraint は全置換、追記は constraint-append）',
  '  /loop proposal list / history / resolve key:<key> … 提案の一覧（open のみ）・closed 履歴・解決済み化',
  '  /loop settings show / set … 設定（enabled・mode・auto-dispatch・conversation-read・max-injects-per-day・inject-cooldown-minutes など）',
  '  /loop reset-schedule … schedule だけ戻す（run 記録・settings・proposals・inject request は保つ）',
  '（loop の operation は人間の CLI・Discord の slash command・agent の shell のどこからでも同じ kernel を通ります。作業を実行するのは承認済みの dispatch を受け取った main 会話だけ）',
].join('\n')

// loop command の option を CLI の引数配列へ変換する対応表。Discord 側は option 名だけを渡す
const LOOP_TOP_SUBCOMMANDS = new Set(['status', 'dispatch', 'runs', 'evidence', 'reset-schedule'])
const LOOP_GOAL_SUBCOMMANDS = new Set([
  'list',
  'add',
  'update',
  'pause',
  'resume',
  'retire',
  'purge',
])
const LOOP_SETTINGS_SUBCOMMANDS = new Set(['show', 'set'])
const LOOP_PROPOSAL_SUBCOMMANDS = new Set(['list', 'history', 'resolve'])
const LOOP_INJECT_SUBCOMMANDS = new Set(['list'])
const LOOP_SETTINGS_FLAGS = [
  'enabled',
  'mode',
  'tick-minutes',
  'max-runs-per-day',
  'notify-decisions',
  'precheck',
  'watchdog-hours',
  'digest-hour-utc',
  'reset-conversation-after-runs',
  'goal-review-days',
  'goal-patrol-minutes',
  'proposal-ttl-hours',
  'max-proposal-reminders',
  'auto-dispatch',
  'conversation-read',
  'max-injects-per-day',
  'inject-cooldown-minutes',
] as const

const MAX_CONTROL_ARGUMENT_CHARS = 4_000

// session が model 切り替え未対応のとき（古い session fake や未配線の session）に log へ残す印
export const MODEL_SWITCH_UNSUPPORTED = 'araya_model_switch_unsupported'

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function elapsedLabel(nowMs: number, startedAtMs: number | null, isEstimated: boolean) {
  if (startedAtMs === null || !Number.isFinite(startedAtMs)) {
    return '開始時刻不明'
  }

  const totalSeconds = Math.max(0, Math.floor((nowMs - startedAtMs) / 1_000))
  let label: string

  if (totalSeconds < 60) {
    label = `${totalSeconds.toString()}秒`
  } else {
    const minutes = Math.floor(totalSeconds / 60)
    const seconds = totalSeconds % 60

    if (minutes < 60) {
      label =
        seconds === 0 ? `${minutes.toString()}分` : `${minutes.toString()}分${seconds.toString()}秒`
    } else {
      const hours = Math.floor(minutes / 60)
      const remainingMinutes = minutes % 60

      label =
        remainingMinutes === 0
          ? `${hours.toString()}時間`
          : `${hours.toString()}時間${remainingMinutes.toString()}分`
    }
  }

  return isEstimated ? `少なくとも${label}（観測時点から）` : label
}

function durationLabel(elapsedMs: number | null | undefined) {
  // 開始直後（< 1 秒）の「うち 0秒」は情報にならないので出さない。停滞を見たいときの表示
  if (
    elapsedMs === null ||
    elapsedMs === undefined ||
    !Number.isFinite(elapsedMs) ||
    elapsedMs < 1_000
  ) {
    return ''
  }

  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1_000))

  if (totalSeconds < 60) {
    return `（うち ${totalSeconds.toString()}秒）`
  }

  const minutes = Math.floor(totalSeconds / 60)

  if (minutes < 60) {
    return `（うち ${minutes.toString()}分）`
  }

  return `（うち ${Math.floor(minutes / 60).toString()}時間${(minutes % 60).toString()}分）`
}

function detailSuffix(activity: { detail?: string | null }) {
  return activity.detail === null || activity.detail === undefined ? '' : `: ${activity.detail}`
}

function progressLines(progress: ProgressSnapshot, nowMs: number, runningCount: number) {
  const lines: string[] = []

  if (progress.main !== null) {
    lines.push(
      `現在の処理: ${PROGRESS_OPERATION_LABELS[progress.main.operation]}${detailSuffix(progress.main)}（この工程 ${elapsedLabel(nowMs, progress.main.phaseStartedAtMs, progress.main.phaseStartedAtIsEstimated)}）`,
    )
  }

  for (const child of progress.children) {
    const elapsed = [
      `この工程 ${elapsedLabel(nowMs, child.phaseStartedAtMs, child.phaseStartedAtIsEstimated)}`,
    ]

    if (child.requestStartedAtMs !== undefined) {
      elapsed.push(`依頼から ${elapsedLabel(nowMs, child.requestStartedAtMs, false)}`)
    }

    lines.push(
      `task[${child.name.replace(/[^A-Za-z0-9-]/gu, '?').slice(0, 64) || 'child'}]: ${PROGRESS_OPERATION_LABELS[child.operation]}${detailSuffix(child)}（${elapsed.join(' / ')}）`,
    )
  }

  return lines.length === 0
    ? [
        runningCount > 0
          ? '進捗: 実行中の作業詳細を取得できません'
          : '進捗: 実行中の作業はありません',
      ]
    : lines
}

function invalid(message: string) {
  return new Error(`loop_invalid_argument: ${message}`)
}

function optionValue(options: CommandRequest['options'], name: string) {
  const value = options[name]

  if (value === undefined) {
    return undefined
  }

  if (typeof value === 'boolean') {
    return value ? 'true' : 'false'
  }

  return String(value)
}

function requiredOptionValue(options: CommandRequest['options'], name: string, where: string) {
  const value = optionValue(options, name)

  if (value === undefined || value.trim() === '') {
    throw invalid(`${where} は ${name} が必要です`)
  }

  return value
}

function pushFlag(args: string[], options: CommandRequest['options'], name: string) {
  const value = optionValue(options, name)

  if (value === undefined) {
    return
  }

  args.push(`--${name}`, value)
}

// Discord の option を `araya loop` と同じ引数列にする。--data-dir は Discord からは渡れない
// （option 定義に無いが、万一来ても拒否して bot process の dataDir を正とする）
export function loopArgumentsOf(request: CommandRequest) {
  const options = request.options ?? {}

  if (optionValue(options, 'data-dir') !== undefined) {
    throw invalid('Discord から --data-dir は指定できません（常駐 process の dataDir を使います）')
  }

  const group = (request.subcommandGroup ?? '').toLowerCase()
  const subcommand = (request.subcommand ?? '').toLowerCase()

  if (group === '') {
    if (!LOOP_TOP_SUBCOMMANDS.has(subcommand)) {
      throw invalid(`/loop ${subcommand} は知りません（/araya help で一覧）`)
    }

    if (subcommand === 'dispatch') {
      return ['dispatch', '--key', requiredOptionValue(options, 'key', '/loop dispatch')]
    }

    return [subcommand]
  }

  if (group === 'goal') {
    if (!LOOP_GOAL_SUBCOMMANDS.has(subcommand)) {
      throw invalid(
        `/loop goal ${subcommand} は知りません（list / add / update / pause / resume / retire / purge）`,
      )
    }

    const args = ['goal', subcommand]

    if (subcommand === 'list') {
      return args
    }

    args.push('--key', requiredOptionValue(options, 'key', `/loop goal ${subcommand}`))

    if (subcommand === 'add' || subcommand === 'update') {
      if (subcommand === 'add') {
        args.push('--objective', requiredOptionValue(options, 'objective', '/loop goal add'))
      } else {
        pushFlag(args, options, 'objective')
      }

      pushFlag(args, options, 'scope')
      pushFlag(args, options, 'constraint')

      if (subcommand === 'update') {
        pushFlag(args, options, 'constraint-append')
      }

      pushFlag(args, options, 'review-at')
      pushFlag(args, options, 'auto-dispatch')
      pushFlag(args, options, 'permission')
    }

    return args
  }

  if (group === 'settings') {
    if (!LOOP_SETTINGS_SUBCOMMANDS.has(subcommand)) {
      throw invalid(`/loop settings ${subcommand} は知りません（show / set）`)
    }

    const args = ['settings', subcommand]

    if (subcommand === 'show') {
      return args
    }

    for (const flag of LOOP_SETTINGS_FLAGS) {
      pushFlag(args, options, flag)
    }

    if (args.length === 2) {
      throw invalid('/loop settings set は 1 つ以上の field が必要です')
    }

    return args
  }

  if (group === 'proposal') {
    if (!LOOP_PROPOSAL_SUBCOMMANDS.has(subcommand)) {
      throw invalid(`/loop proposal ${subcommand} は知りません（list / history / resolve）`)
    }

    const args = ['proposal', subcommand]

    if (subcommand === 'resolve') {
      args.push('--key', requiredOptionValue(options, 'key', '/loop proposal resolve'))
    }

    return args
  }

  if (group === 'inject') {
    if (!LOOP_INJECT_SUBCOMMANDS.has(subcommand)) {
      throw invalid(`/loop inject ${subcommand} は知りません（list）`)
    }

    return ['inject', 'list']
  }

  throw invalid(`/loop ${group} は知りません（/araya help で一覧）`)
}

export function createControlCommands(deps: ControlDependencies) {
  // /araya model の書き戻し先。config.ts の loadConfig と同じ位置の file とする
  const configPath = path.join(deps.dataDir, 'config.json')

  async function runLoop(args: readonly string[]) {
    const lines: string[] = []

    await runLoopCommand(args, {
      dataDir: deps.dataDir,
      stdout: (text) => {
        lines.push(text)
      },
      nowMs: deps.nowMs,
    })

    return lines.join('\n')
  }

  function commandLabel(request: CommandRequest) {
    return `${request.commandName} ${request.subcommandGroup ?? ''} ${request.subcommand ?? ''}`
      .replace(/\s+/gu, ' ')
      .trim()
      .slice(0, 200)
  }

  // /araya model（引数なし）の一覧の上限。超えたら残件数を示す
  const MODEL_LIST_MAX_ITEMS = 50

  // model 一覧の本文行（provider 付き・（current） marker・残件数）。embed と plain text で共有する
  function modelListLines(
    models: readonly ModelReference[],
    current: { provider: string; id: string } | null,
  ) {
    const shown = models.slice(0, MODEL_LIST_MAX_ITEMS)
    const lines = shown.map((model) => {
      return current !== null && current.provider === model.provider && current.id === model.id
        ? `- ${formatModel(model)}（current）`
        : `- ${formatModel(model)}`
    })

    if (models.length > shown.length) {
      lines.push(`… ほか ${String(models.length - shown.length)} 件`)
    }

    return lines
  }

  // Discord embed: description は等幅表示のコードブロック（≤4096 字。一覧は約 1.2k 字で余裕がある）
  function formatModelListEmbed(
    models: readonly ModelReference[],
    current: { provider: string; id: string } | null,
  ) {
    return {
      title: `選択できる model（${String(models.length)}）`,
      description: '```\n' + modelListLines(models, current).join('\n') + '\n```',
    } satisfies CommandEmbed
  }

  // model 一覧を provider ごとに grouping した構造（上限適用済み）。markdown と card で共有する
  function modelListGroupings(
    models: readonly ModelReference[],
    current: { provider: string; id: string } | null,
  ) {
    const groups: { provider: string; models: { id: string; current: boolean }[] }[] = []
    const index = new Map<
      string,
      { provider: string; models: { id: string; current: boolean }[] }
    >()
    let shown = 0

    for (const model of models) {
      if (shown >= MODEL_LIST_MAX_ITEMS) {
        break
      }
      shown += 1

      let group = index.get(model.provider)
      if (group === undefined) {
        group = { provider: model.provider, models: [] }
        index.set(model.provider, group)
        groups.push(group)
      }
      group.models.push({
        id: model.id,
        current: current !== null && current.provider === model.provider && current.id === model.id,
      })
    }

    return { groups, shown }
  }

  // bridge（Paseo）向けの構造化 card: host 側 renderer が provider ごとに grouping し、
  // current を強調する。text blob を描画させないのが目的。current は contract 上 {provider, id} のみ
  function formatModelListCard(
    models: readonly ModelReference[],
    current: { provider: string; id: string } | null,
  ) {
    const { groups, shown } = modelListGroupings(models, current)

    return {
      kind: 'model-list',
      total: models.length,
      shown,
      overflow: models.length - shown,
      current: current === null ? null : { provider: current.provider, id: current.id },
      groups,
      hint: MODEL_LIST_USAGE_HINT,
    } satisfies ControlCardPayload
  }

  // bridge（Paseo）向けの text: provider ごとに見出しと code fence で grouping して、
  // 60 行超の blob を一度に見せない（card renderer が無い host への fallback 兼 CLI 用）
  function formatModelListMarkdown(
    models: readonly ModelReference[],
    current: { provider: string; id: string } | null,
  ) {
    const { groups, shown } = modelListGroupings(models, current)

    const sections = groups.map((group) => {
      return `### ${group.provider}（${String(group.models.length)} 件）\n\`\`\`\n${group.models
        .map((model) => {
          return model.current ? `- ${model.id}（current）` : `- ${model.id}`
        })
        .join('\n')}\n\`\`\``
    })

    if (models.length > shown) {
      sections.push(`… ほか ${String(models.length - shown)} 件`)
    }

    sections.push(MODEL_LIST_USAGE_HINT)

    return sections.join('\n\n')
  }

  // /araya model <provider>/<model id> [thinking:<level>]: main conversation の model を切り替える。
  // 実行中の turn は前の model のまま残り、次の submit から新しい model を使う。切り替えた model は
  // config.json へ書き戻す（agent.compaction などの既存 key はそのまま保つ）。
  // 引数なしのときは選択できる model の一覧を出す（切り替えないし、書き戻しもしない）
  async function handleModel(request: CommandRequest, context: ControlContext) {
    const options = request.options ?? {}
    let model: ConfigModel

    try {
      if (!context.sessionAvailable) {
        throw new Error(
          '切り替え先の agent session がありません（/araya status で状態を見られます）',
        )
      }

      if (context.setModel === undefined) {
        throw new Error('この session は model 切り替えに対応していません')
      }

      // requiredOptionValue は loop 用の error code を付けるので、ここは素の Error で返す
      const modelRef = optionValue(options, 'model')

      if (modelRef === undefined || modelRef.trim() === '') {
        // 引数なし: 選択できる model の一覧を出す（切り替えない）。session が一覧未対応のときは
        // 従来どおり「model が必要です」の error に戻す
        if (context.listModels === undefined) {
          throw new Error('/araya model は model が必要です')
        }

        const models = await context.listModels()
        // （current） mark は best-effort: 設定ファイルが壊れていても一覧だけは成功させる
        const current =
          (
            await loadConfigFile(configPath).catch(() => {
              return null
            })
          )?.agentModel ?? null

        deps.log({
          type: 'control_command',
          command: 'araya model list',
          count: models.length,
        })

        if (models.length === 0) {
          await context.send(
            '選択できる model がありません（認証済みの provider が設定されていません）',
          )

          return
        }

        // 3 通りの表現を渡す: Discord edge は embed、bridge edge は markdown text + 構造化 card
        await context.send(
          formatModelListMarkdown(models, current),
          [formatModelListEmbed(models, current)],
          formatModelListCard(models, current),
        )

        return
      }

      const reference = parseModelReference(modelRef)

      if (reference === undefined) {
        throw new Error(
          'model の形が不正です。<provider>/<model id> の形で指定してください（一覧は /araya model）',
        )
      }

      const thinking = optionValue(options, 'thinking')
      let thinkingLevel: ThinkingLevel | undefined

      if (thinking !== undefined) {
        if (!isThinkingLevel(thinking)) {
          throw new Error(`thinking は ${THINKING_LEVELS.join(' / ')} のどれかで指定してください`)
        }

        thinkingLevel = thinking
      }

      // thinking の指定が無いときは設定ファイルの現在の thinkingLevel を保つ（null なら Pi の既定へ委ねる）。
      // file が壊れているときは session も config も触らず、ここで失敗として伝える
      const { agentModel } = await loadConfigFile(configPath)
      model = {
        provider: reference.provider,
        id: reference.id,
        thinkingLevel: thinkingLevel ?? agentModel?.thinkingLevel ?? null,
      }
    } catch (error) {
      deps.log({
        type: 'control_failed',
        command: 'araya model',
        message: errorMessage(error).slice(0, 500),
      })
      await context.send(`できませんでした: ${errorMessage(error)}`)

      return
    }

    let applied: SessionModel

    try {
      applied = await context.setModel(model)
    } catch (error) {
      const message = errorMessage(error)

      deps.log({
        type: 'control_failed',
        command: 'araya model',
        message: message.slice(0, 500),
      })
      await context.send(
        message.includes(MODEL_SWITCH_UNSUPPORTED)
          ? 'できませんでした: この session は model 切り替えに対応していません'
          : `できませんでした: model を切り替えられませんでした: ${message}`,
      )

      return
    }

    // 設定ファイルへの書き戻し。失敗しても live session の切り替えは取り消さず、混在状態をそのまま伝える
    let configNote = ''

    try {
      await saveAgentModel(configPath, model)
    } catch (error) {
      configNote = `（ただし設定ファイルへの書き戻しに失敗しました: ${errorMessage(error)}）`
      deps.log({
        type: 'control_failed',
        command: 'araya model config',
        message: errorMessage(error).slice(0, 500),
      })
    }

    const label = formatModel({ provider: applied.provider, id: applied.id })

    deps.log({
      type: 'control_command',
      command: 'araya model',
      model: label,
      thinkingLevel: applied.thinkingLevel,
    })
    await context.send(
      `model を ${label}（thinking: ${applied.thinkingLevel}） に切り替えました。実行中の turn は前の model のままで、` +
        `次の依頼から新しい model を使います。設定ファイルにも書き戻しました${configNote}`,
    )
  }

  // 実行結果を受け取ってから記録し、返信する本文をそのまま返す
  function logReply(text: string, entry: Record<string, unknown>) {
    deps.log(entry)

    return text
  }

  // /araya outcomes [days:<n>] [compare:true]: Loop の作業の結果を goal ごとに集計する。
  // compare は直前の同じ長さの期間と並べる。失敗は呼び出し元へ返す
  async function handleOutcomes(request: CommandRequest, context: ControlContext) {
    const options = request.options ?? {}
    const period = outcomePeriodOf(optionValue(options, 'days'), deps.nowMs())
    const compare = options.compare === true

    if (context.workRecords === undefined) {
      throw new Error('この session は作業の集計に対応していません')
    }

    const [records, state] = await Promise.all([
      context.workRecords(compare ? comparisonSinceMsOf(period) : period.sinceMs),
      readLoopState(deps.dataDir),
    ])

    await context.send(
      logReply(
        await (compare ? loopWorkComparisonText : loopWorkOutcomesText)({
          records,
          goals: state.goals,
          period,
          github: {
            cwd: deps.dataDir,
            env: deps.env,
            nowMs: deps.nowMs,
            runCommand: deps.runCommand,
          },
        }),
        { type: 'control_command', command: 'araya outcomes', works: records.length },
      ),
    )
  }

  async function handle(request: CommandRequest, context: ControlContext) {
    const commandName = (request.commandName ?? '').toLowerCase()
    const subcommand = (request.subcommand ?? '').toLowerCase()

    if (commandName === SESSION_COMMAND_NAME) {
      // guild に古い /araya task ... の定義が残っている人へは、打った subcommand を示す撤去案内を返す
      if (
        (request.subcommandGroup ?? '').toLowerCase() === 'task' ||
        REMOVED_TASK_SUBCOMMANDS.some((removed) => {
          return removed === subcommand
        })
      ) {
        deps.log({ type: 'control_command', command: `araya (removed) ${subcommand}` })
        await context.send(REMOVED_COMMAND_REPLY)

        return
      }

      if (subcommand === 'help') {
        deps.log({ type: 'control_command', command: 'araya help' })
        await context.send(DISCORD_CONTROL_USAGE)

        return
      }

      if (subcommand === 'status') {
        deps.log({ type: 'control_command', command: 'araya status' })
        let loopText: string

        try {
          loopText = await runLoop(['status'])
        } catch (error) {
          deps.log({
            type: 'control_failed',
            command: 'araya status',
            message: errorMessage(error).slice(0, 500),
          })
          loopText = `loop の状態を読めませんでした: ${errorMessage(error)}`
        }

        await context.send(
          [
            context.conversationId === null
              ? '会話 session は開けていません（agent session がありません）'
              : `会話: main conversation #${context.conversationId.toString()} / 実行中 ${context.runningCount.toString()}${
                  context.runningCount > 0 ? durationLabel(context.runningElapsedMs) : ''
                } / 待ち ${context.queuedCount.toString()}`,
            ...(context.progress === undefined || context.progress === null
              ? context.runningCount > 0
                ? ['進捗: 実行中の作業詳細を取得できません']
                : []
              : progressLines(context.progress, deps.nowMs(), context.runningCount)),
            loopText,
          ].join('\n\n'),
        )

        return
      }

      if (subcommand === 'stop') {
        const cancelled = context.cancelQueued()
        const text = await context.stopSession()
        deps.log({ type: 'control_command', command: 'araya stop', cancelled })
        await context.send(
          cancelled > 0 ? `${text}（実行待ち ${cancelled.toString()} 件を取り消しました）` : text,
        )

        return
      }

      if (subcommand === 'reset') {
        // interaction id を durable submit の requestId にする（同じ interaction を繰り返さない）
        await context.send(
          logReply(await context.resetSession(request.interactionId), {
            type: 'control_command',
            command: 'araya reset',
          }),
        )

        return
      }

      if (subcommand === 'model') {
        await handleModel(request, context)

        return
      }

      if (subcommand === 'outcomes') {
        await handleOutcomes(request, context)

        return
      }

      deps.log({ type: 'control_failed', command: `araya ${subcommand}` })
      await context.send(
        `できませんでした: /araya ${subcommand} は知りません（/araya help で一覧）`,
      )

      return
    }

    if (commandName !== LOOP_COMMAND_NAME) {
      deps.log({ type: 'control_failed', command: commandName.slice(0, 200) })
      await context.send('できませんでした: /araya か /loop を使ってください')

      return
    }

    const label = commandLabel(request)
    let args: string[]

    try {
      args = loopArgumentsOf(request)
    } catch (error) {
      if (context.propagateErrors) {
        throw error
      }
      deps.log({
        type: 'control_failed',
        command: label,
        message: errorMessage(error).slice(0, 500),
      })
      await context.send(`できませんでした: ${errorMessage(error)}`)

      return
    }

    if (args.join(' ').length > MAX_CONTROL_ARGUMENT_CHARS) {
      deps.log({ type: 'control_failed', command: label, message: 'too_long' })
      await context.send('できませんでした: 入力が長すぎます')

      return
    }

    let output: string

    try {
      output = await runLoop(args)
    } catch (error) {
      if (context.propagateErrors) {
        throw error
      }
      deps.log({
        type: 'control_failed',
        command: label,
        message: errorMessage(error).slice(0, 500),
      })
      await context.send(`できませんでした: ${errorMessage(error)}`)

      return
    }

    deps.log({
      type: 'control_command',
      command: label,
      args: args.join(' ').slice(0, 200),
    })
    await context.send(output === '' ? '出力はありません' : output)
  }

  return { handle } satisfies ControlCommands
}
