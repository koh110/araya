// `araya mission`: list は DB を読むだけ。cancel は実行を持つ bot process へ control request で依頼する
import { join } from 'node:path'
import { parseArgs } from 'node:util'

import { readMissions } from '../core/chord-mission-store.ts'
import { projectMissionList } from '../core/mission-projection.ts'
import { requestControl } from './control-commands.ts'

const USAGE =
  'usage: araya mission list [--json] [--limit 1..100] | araya mission cancel <mission id>'

export async function runMissionCommand(
  args: readonly string[],
  deps: {
    dataDir: string
    nowMs(): number
    stdout(text: string): void
    waitMs?: number
    pollMs?: number
  },
): Promise<void> {
  const { positionals, values } = parseArgs({
    args: args.slice(),
    options: { json: { type: 'boolean' }, limit: { type: 'string', default: '20' } },
    allowPositionals: true,
    strict: true,
  })
  const missionId = positionals[1]
  if (positionals.length === 2 && positionals[0] === 'cancel' && missionId !== undefined) {
    const result = await requestControl({ command: 'mission-cancel', missionId }, deps)
    if (result === null) {
      throw new Error(
        'araya_control_unavailable: 稼働中の araya bot が停止の要求を受け付けませんでした。araya discord status で確かめてください',
      )
    }
    if (!result.ok) {
      throw new Error(`araya_control_failed: ${result.error ?? 'bot 側の処理に失敗しました'}`)
    }
    deps.stdout(result.output)
    return
  }
  if (positionals.length !== 1 || positionals[0] !== 'list') {
    throw new Error(USAGE)
  }
  const limit = Number(values.limit)
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('--limit は 1..100 の整数を指定してください')
  }
  const list = projectMissionList(
    readMissions(join(deps.dataDir, 'missions.sqlite')),
    new Map(),
    { observedAt: new Date(deps.nowMs()).toISOString(), staleAfterMs: 0 },
    limit,
  )
  if (values.json === true) {
    deps.stdout(JSON.stringify(list))
    return
  }
  if (list.total === 0) {
    deps.stdout('Mission はありません')
    return
  }
  for (const item of list.items) {
    // 本文の改行・制御文字で列と行が崩れないようにする
    const objective = item.objective.replaceAll(/\p{Cc}+/gu, ' ').slice(0, 80)
    deps.stdout([item.id, item.state, item.updatedAt, item.targetKey, objective].join('\t'))
  }
  if (list.truncated) {
    deps.stdout(`（${list.total} 件中 ${list.items.length} 件を表示）`)
  }
}
