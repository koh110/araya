// `araya mission list`: bot が持つ Mission の状態を読むだけの command。DB へは書かない
import { join } from 'node:path'
import { parseArgs } from 'node:util'

import { readMissions } from '../core/chord-mission-store.ts'
import { projectMissionList } from '../core/mission-projection.ts'

const USAGE = 'usage: araya mission list [--json] [--limit 1..100]'

export async function runMissionCommand(
  args: readonly string[],
  deps: { dataDir: string; nowMs(): number; stdout(text: string): void },
): Promise<void> {
  const { positionals, values } = parseArgs({
    args: args.slice(),
    options: { json: { type: 'boolean' }, limit: { type: 'string', default: '20' } },
    allowPositionals: true,
    strict: true,
  })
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
