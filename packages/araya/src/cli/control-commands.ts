// `araya status・stop・reset`（Discord の slash command `/araya status・stop・reset` と同じ operation）。
// 会話 session を操作できるのは稼働中の Discord bot process だけなので、CLI は file の control request を書き、
// bot がそれを拾って result を返す（src/infrastructure/control-bus.ts / src/discord/cli-control.ts）。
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
  type BusCommandName,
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
  const parsed = parseArgs({
    args: args.slice(),
    options: {
      'data-dir': { type: 'string' },
      'wait-seconds': { type: 'string' },
    },
    allowPositionals: true,
    strict: true,
  })

  return parsed
}

// request を書いて result を待つ。応答が無ければ、後で bot が実行しないように取り消して null を返す
export async function requestControl(
  request: { command: BusCommandName; missionId?: string },
  deps: { dataDir: string; nowMs(): number; waitMs?: number; pollMs?: number },
) {
  const id = controlRequestId(deps.nowMs(), `${request.command}:${process.pid}:${randomUUID()}`)
  await writeControlRequest(deps.dataDir, {
    version: 1,
    id,
    ...request,
    source: 'cli',
    createdAt: new Date(deps.nowMs()).toISOString(),
  })
  const deadlineMs = deps.nowMs() + (deps.waitMs ?? CLI_CONTROL_WAIT_MS)
  let result = await readControlResult(deps.dataDir, id)
  while (result === null && deps.nowMs() < deadlineMs) {
    await sleep(deps.pollMs ?? CLI_CONTROL_POLL_MS)
    result = await readControlResult(deps.dataDir, id)
  }
  if (result === null) {
    await cancelControlRequest(deps.dataDir, id)
  }
  return result
}

export async function runControlCommand(
  args: readonly string[],
  deps: CliControlCommandDependencies,
): Promise<void> {
  const { positionals, values } = controlPositionalsOf(args)
  const name = positionals[0] ?? ''

  if (!isControlCommandName(name)) {
    throw new Error(
      `不明な control の command: ${positionals.join(' ') || '（なし）'}。${CONTROL_COMMANDS.join(' / ')} のどれかを指定してください（araya --help で一覧）`,
    )
  }

  const dataDir = values['data-dir'] ?? deps.dataDir
  const requestedWait = Number(values['wait-seconds'])
  const waitMs =
    deps.waitMs ??
    (Number.isSafeInteger(requestedWait) && requestedWait > 0
      ? Math.min(requestedWait, CLI_CONTROL_WAIT_MAX_S) * 1000
      : CLI_CONTROL_WAIT_MS)
  const pollMs = deps.pollMs ?? CLI_CONTROL_POLL_MS
  const command: ControlCommandName = name
  const result = await requestControl({ command }, { ...deps, dataDir, waitMs, pollMs })

  if (result === null) {
    if (command === 'status') {
      // status は読み取りなので、bot が応答しなくても CLI 側で読める部分を返す
      const loopText = await loopStatusText(dataDir, deps)

      deps.stdout(
        `${loopText}\n\n（bot から会話 session の状態応答がありませんでした。bot unit の稼働状態は araya discord status で確認できます）`,
      )

      return
    }

    throw new Error(
      `araya_control_unavailable: 稼働中の araya bot が ${command} の要求を受け付けませんでした。araya discord status で unit の稼働を確かめてください`,
    )
  }

  if (!result.ok) {
    throw new Error(`araya_control_failed: ${result.error ?? 'bot 側の処理に失敗しました'}`)
  }

  deps.stdout(result.output)
}
