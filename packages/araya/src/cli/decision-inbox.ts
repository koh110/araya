import { parseArgs } from 'node:util'

import {
  DECISION_INBOX_DEFAULT_LIMIT,
  DECISION_INBOX_MAX_LIMIT,
  listPaseoDecisionInbox,
  type DecisionInboxSnapshot,
} from '../decision-inbox.ts'

const SOURCE_LABELS = {
  'loop-proposal': 'Loop proposal',
  'goal-review': 'Goal review',
  'agent-decision': 'Agent decision',
  'project-action': 'Project item',
} as const

function renderSnapshot(snapshot: DecisionInboxSnapshot) {
  const lines = [
    `判断待ち: ${snapshot.totalUnresolved}件${snapshot.complete ? '' : '（一覧不完全）'}`,
    `確認時刻: ${snapshot.checkedAt}`,
  ]
  for (const source of snapshot.sources) {
    lines.push(`source ${source.source}: ${source.available ? '利用可能' : '利用不可'}`)
    for (const warning of source.warnings) lines.push(`  注意: ${warning}`)
  }
  if (snapshot.items.length === 0) {
    lines.push(
      snapshot.complete ? '未解決の判断はありません。' : '確認できた範囲に項目はありません。',
    )
  }
  for (const item of snapshot.items) {
    lines.push(
      '',
      `[${item.status === 'stale' ? '期限切れ・要確認' : '判断待ち'}] ${SOURCE_LABELS[item.source]}: ${item.title}`,
      `ID: ${item.id}`,
      `質問: ${item.question}`,
    )
    if (item.owner !== null) lines.push(`担当: ${item.owner}`)
    if (item.context !== '') lines.push(`背景: ${item.context}`)
    if (item.dueAt !== null) lines.push(`期限: ${item.dueAt}`)
    if (item.goalKeys.length > 0) lines.push(`goal: ${item.goalKeys.join(', ')}`)
    if (item.choices.length > 0) {
      lines.push(
        `選択肢: ${item.choices
          .map((choice) => {
            return `${choice.label} (${choice.id})`
          })
          .join(' / ')}`,
      )
    }
  }
  if (snapshot.nextCursor !== null)
    lines.push('', `次ページ: araya decisions list --cursor ${snapshot.nextCursor}`)
  return lines.join('\n')
}

export async function runDecisionInboxCommand(
  args: readonly string[],
  deps: {
    dataDir: string
    nowMs: () => number
    stdout: (text: string) => void
    legacyPaseoHome?: string
  },
) {
  let values: ReturnType<typeof parseArgs>['values']
  let positionals: string[]
  try {
    ;({ values, positionals } = parseArgs({
      args: [...args],
      options: {
        json: { type: 'boolean', default: false },
        cursor: { type: 'string' },
        limit: { type: 'string' },
      },
      allowPositionals: true,
      strict: true,
    }))
  } catch {
    throw new Error(
      'decision_inbox_invalid_argument: --json / --cursor <cursor> / --limit <1..100> を指定してください',
    )
  }
  if (positionals.length !== 1 || positionals[0] !== 'list') {
    throw new Error('decision_inbox_invalid_argument: araya decisions list を指定してください')
  }
  const limit = values.limit === undefined ? DECISION_INBOX_DEFAULT_LIMIT : Number(values.limit)
  if (!Number.isInteger(limit) || limit < 1 || limit > DECISION_INBOX_MAX_LIMIT) {
    throw new Error(`decision_inbox_invalid_limit: --limit は1〜${DECISION_INBOX_MAX_LIMIT}です`)
  }
  const snapshot = await listPaseoDecisionInbox(deps.dataDir, {
    nowMs: deps.nowMs(),
    cursor: typeof values.cursor === 'string' ? values.cursor : null,
    limit,
    legacyPaseoHome: deps.legacyPaseoHome,
  })
  deps.stdout(values.json === true ? JSON.stringify(snapshot, null, 2) : renderSnapshot(snapshot))
  if (!snapshot.complete)
    throw new Error('decision_inbox_incomplete: 一部の判断元を読み込めませんでした')
}
