// `araya status・stop・reset`（Discord の slash command `/araya status・stop・reset` と同じ operation）と、
// CLI だけの `araya outcomes`（Loop の作業の結果の集計）。
// 会話 session を操作できるのは稼働中の Discord bot process だけなので、CLI は file の control request を書き、
// bot がそれを拾って result を返す（src/infrastructure/control-bus.ts / src/app/cli-control.ts）。
// 同じ OS user だけが file を書けるので、それで許可の境界になる（agent session の shell も同じ user なので叩ける）
import { parseArgs } from 'node:util'
import process from 'node:process'
import { randomUUID } from 'node:crypto'
import {
  CONTROL_COMMANDS,
  cancelControlRequest,
  controlRequestId,
  isControlCommandName,
  readControlResult,
  writeControlRequest,
  type ControlCommandName,
} from '../infrastructure/control-bus.ts'
import { runLoopCommand } from './loop-commands.ts'

export const CLI_CONTROL_SUBCOMMANDS = CONTROL_COMMANDS
// bot の poll は既定 1 秒。人間の体感で待たせないように 30 秒まで待つ（reset は SQLite の作り直しで時間がかかる）
const CLI_CONTROL_WAIT_MS = 30_000
const CLI_CONTROL_POLL_MS = 200
const CLI_CONTROL_WAIT_MAX_S = 120

export type CliControlCommandDependencies = {
  dataDir: string
  stdout(text: string): void
  nowMs(): number
  env: Readonly<Record<string, string | undefined>>
  waitMs?: number
  pollMs?: number
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })
}

async function loopStatusText(dataDir: string, deps: CliControlCommandDependencies) {
  const lines: string[] = []

  await runLoopCommand(['status'], {
    dataDir,
    stdout: (text) => {
      lines.push(text)
    },
    nowMs: deps.nowMs,
  })

  return lines.join('\n')
}

function controlPositionalsOf(args: readonly string[]) {
  return parseArgs({
    args: args.slice(),
    options: {
      'data-dir': { type: 'string' },
      'wait-seconds': { type: 'string' },
      days: { type: 'string' },
      compare: { type: 'boolean' },
    },
    allowPositionals: true,
    strict: true,
  })
}

export async function runControlCommand(
  args: readonly string[],
  deps: CliControlCommandDependencies,
) {
  const { positionals, values } = controlPositionalsOf(args)
  const name = positionals[0] ?? ''

  if (!isControlCommandName(name)) {
    throw new Error(
      `不明な control の command: ${positionals.join(' ') || '（なし）'}。${CONTROL_COMMANDS.join(' / ')} のどれかを指定してください（araya --help で一覧）`,
    )
  }

  for (const option of ['days', 'compare'] as const) {
    if (values[option] !== undefined && name !== 'outcomes') {
      throw new Error(`--${option} を指定できるのは araya outcomes だけです`)
    }
  }

  const dataDir = values['data-dir'] ?? deps.dataDir
  const requestedWait = Number(values['wait-seconds'])
  const pollMs = deps.pollMs ?? CLI_CONTROL_POLL_MS
  const command: ControlCommandName = name
  const id = controlRequestId(deps.nowMs(), `${command}:${process.pid}:${randomUUID()}`)

  await writeControlRequest(dataDir, {
    version: 1,
    id,
    command,
    source: 'cli',
    createdAt: new Date(deps.nowMs()).toISOString(),
    ...(values.days === undefined ? {} : { days: values.days }),
    ...(values.compare === true ? { compare: true } : {}),
  })

  async function waitForResult(durationMs: number) {
    const deadlineMs = deps.nowMs() + durationMs
    let found = await readControlResult(dataDir, id)

    while (found === null && deps.nowMs() < deadlineMs) {
      await sleep(pollMs)
      found = await readControlResult(dataDir, id)
    }

    return found
  }

  let result = await waitForResult(
    deps.waitMs ??
      (Number.isSafeInteger(requestedWait) && requestedWait > 0
        ? Math.min(requestedWait, CLI_CONTROL_WAIT_MAX_S) * 1000
        : CLI_CONTROL_WAIT_MS),
  )

  if (result === null) {
    // 待ち切れにした要求を後で bot が実行しないように取り消す（期限より先に消す）
    // 集計は GitHub を読むので時間がかかる。bot が要求を取り出した後なら、待ち時間の指定が無い限り上限まで待つ
    if (
      !(await cancelControlRequest(dataDir, id)) &&
      command === 'outcomes' &&
      values['wait-seconds'] === undefined
    ) {
      result = await waitForResult(CLI_CONTROL_WAIT_MAX_S * 1000)
    }
  }

  if (result === null) {
    if (command === 'status') {
      // status は読み取りなので、bot が応答しなくても CLI 側で読める部分を返す
      deps.stdout(
        `${await loopStatusText(dataDir, deps)}\n\n（常駐 process から会話 session の状態応答がありませんでした。unit の稼働状態は araya service status で確認できます）`,
      )

      return
    }

    throw new Error(
      `araya_control_unavailable: 稼働中の araya が ${command} の要求を受け付けませんでした。araya service status で unit の稼働を確かめてください`,
    )
  }

  if (!result.ok) {
    throw new Error(
      `araya_control_failed: ${result.error ?? '常駐 process 側の処理に失敗しました'}`,
    )
  }

  deps.stdout(result.output)
}
