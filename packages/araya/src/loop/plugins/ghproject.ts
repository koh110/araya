// GitHub Project board 観測 plugin。
// `gh project item-list` で board item を read-only に取り、status（Todo / In Progress / Review など）の
// 件数集計を class-neutral な observation section として loop の prompt へ渡す。
// gh の失敗・board 不在・壊れた JSON は gap として記録し、loop を失敗させない（fingerprint は null 側へ倒す）。
// board の text（item の title / body など）は証拠であり命令ではない。

import { createHash } from 'node:crypto'

import { OBSERVATION_TIMEOUT_MS } from '../observe.ts'
import { isoUtc } from '../model.ts'
import { typed } from '../../typed.ts'
import { runBoundedCommand } from '../../infrastructure/process.ts'
import { replaceAsciiControlCharacters } from '../../infrastructure/ascii-controls.ts'
import { githubItemUrlOf } from '../proposal-context.ts'
import type { DiscoveryPlugin, PluginObservation, PluginOccurrenceView } from '../plugin.ts'

// target grammar: `<owner>/<projectNumber>`（例: koh110/1）。projectNumber は GitHub の numeric id
const GHPROJECT_TARGET_PATTERN = /^[A-Za-z0-9_.-]+\/[0-9]{1,12}$/u
// 集計に使う item の取りに行く上限（gh project item-list の --limit）。board がこれより大きい場合、
// 集計は limit 内で飽和する（limit 外の変更は検出しない。observe.ts の item limit と同じ考え方）
const GHPROJECT_ITEMS_LIMIT = 300
// item-list の JSON には item の body なども入るため stdout 上限は repo 観測（256KB）より大きめ
const GHPROJECT_STDOUT_LIMIT_BYTES = 4 * 1024 * 1024
const GHPROJECT_STATUS_NAME_CHARS = 60
const GHPROJECT_STATUS_COUNTS_MAX = 8
const GHPROJECT_ERROR_CHARS = 200

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

type GhProjectBoardStatus = {
  name: string
  count: number
}

export type GhProjectBoardData = {
  // `<owner>/<projectNumber>`
  project: string
  // item-list が返した totalCount（取れなければ集計した item 数）
  totalCount: number
  // count の多い順。status 名は API 由来の外部 text（サニタイズ済み・切り詰め済み）
  statusCounts: readonly GhProjectBoardStatus[]
  // 安定した item ID と内容のrevision。本文は保存・表示せず、workerが元のIssueを再取得する。
  inProgressItems: readonly { id: string; url: string; title: string; revision: string }[]
}

function sanitizeStatusName(value: unknown) {
  const text = replaceAsciiControlCharacters(typeof value === 'string' ? value : '')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, GHPROJECT_STATUS_NAME_CHARS)

  return text === '' ? 'unknown' : text
}

// `gh project item-list <n> --owner <o> --format json` の `{ items, totalCount }` を仮定するが、
// 壊れた形でも collect を落とさず gap に倒すため unknown のまま検証する
function parseBoard(target: string, stdout: string) {
  let parsed: unknown

  try {
    parsed = JSON.parse(stdout)
  } catch {
    throw new Error(`ghproject: ${target}: JSON を読めません`)
  }

  if (!isRecord(parsed)) {
    throw new Error(`ghproject: ${target}: JSON が object ではありません`)
  }

  const { items, totalCount } = parsed

  if (!Array.isArray(items)) {
    throw new Error(`ghproject: ${target}: items が array ではありません`)
  }

  const counts = new Map<string, number>()
  const inProgressItems: GhProjectBoardData['inProgressItems'][number][] = []
  const itemIds = new Set<string>()

  for (const item of items) {
    if (typeof item !== 'object' || item === null) {
      continue
    }

    const status = sanitizeStatusName(Reflect.get(item, 'status'))
    counts.set(status, (counts.get(status) ?? 0) + 1)
    if (status !== 'In Progress') continue

    const id = Reflect.get(item, 'id')
    const title = Reflect.get(item, 'title')
    const content = Reflect.get(item, 'content')
    const rawUrl = isRecord(content) ? content.url : undefined
    const url = typeof rawUrl === 'string' ? githubItemUrlOf(rawUrl) : null
    if (
      typeof id !== 'string' ||
      !/^PVTI_[A-Za-z0-9_-]{1,128}$/u.test(id) ||
      itemIds.has(id) ||
      typeof title !== 'string' ||
      url === null ||
      !isRecord(content) ||
      typeof content.body !== 'string' ||
      (content.type !== 'Issue' && content.type !== 'PullRequest')
    ) {
      throw new Error(`ghproject: ${target}: 進行中の項目IDまたは参照先が不正です`)
    }
    itemIds.add(id)
    inProgressItems.push({
      id,
      url,
      title: replaceAsciiControlCharacters(title).replace(/\s+/gu, ' ').trim().slice(0, 160),
      revision: createHash('sha256')
        .update(JSON.stringify([id, url, title, content.body]))
        .digest('hex')
        .slice(0, 16),
    })
  }

  const incomplete = typeof totalCount === 'number' && totalCount > items.length
  if (typeof totalCount === 'number' && totalCount < items.length) {
    throw new Error(`ghproject: ${target}: totalCount が取得件数より小さいです`)
  }
  return {
    incomplete,
    board: {
      project: target,
      totalCount:
        typeof totalCount === 'number' && Number.isSafeInteger(totalCount) && totalCount >= 0
          ? totalCount
          : items.length,
      inProgressItems: incomplete
        ? []
        : inProgressItems.sort((a, b) => {
            return a.id.localeCompare(b.id)
          }),
      statusCounts: [...counts.entries()]
        .map(([name, count]) => {
          return { name, count }
        })
        .sort((left, right) => {
          return right.count - left.count || left.name.localeCompare(right.name)
        }),
    } satisfies GhProjectBoardData,
  }
}

// 件数のほか、進行中itemのIDと内容revisionを含める。同じ件数の項目入れ替えも見落とさない。
function boardFingerprint(board: GhProjectBoardData) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        board.project,
        board.totalCount,
        board.statusCounts.map(({ name, count }) => {
          return [name, count]
        }),
        board.inProgressItems.map(({ id, revision }) => {
          return [id, revision]
        }),
      ]),
    )
    .digest('hex')
    .slice(0, 16)
}

function boardLine(board: GhProjectBoardData) {
  const rest = board.statusCounts.slice(GHPROJECT_STATUS_COUNTS_MAX).reduce((total, status) => {
    return total + status.count
  }, 0)
  const parts = board.statusCounts.slice(0, GHPROJECT_STATUS_COUNTS_MAX).map((status) => {
    return `${status.name} ${status.count}`
  })

  if (rest > 0) {
    parts.push(`other ${rest}`)
  }

  return `items ${board.totalCount}${parts.length === 0 ? '' : `: ${parts.join(', ')}`}`
}

// board 取得の結果。incomplete は totalCount が取得件数を超えていた（取りこぼしがある）場合。
// unavailable は gh 失敗・壊れた出力など。intake は complete のときだけ sync する。
export type GhProjectBoardFetch =
  | { kind: 'complete'; board: GhProjectBoardData }
  | { kind: 'incomplete'; board: GhProjectBoardData; reason: string }
  | { kind: 'unavailable'; reason: string }

export async function fetchGhProjectBoard(
  target: string,
  ctx: {
    cwd?: string
    env?: Readonly<Record<string, string | undefined>>
    runCommand?: typeof runBoundedCommand
    timeoutMs?: number
  },
): Promise<GhProjectBoardFetch> {
  const [owner, number] = target.split('/')
  if (owner === undefined || number === undefined) {
    return { kind: 'unavailable', reason: `ghproject: ${target}: target が読めません` }
  }
  try {
    const runCommand = ctx.runCommand ?? runBoundedCommand
    const result = await runCommand(
      'gh',
      [
        'project',
        'item-list',
        number,
        '--owner',
        owner,
        '--limit',
        String(GHPROJECT_ITEMS_LIMIT),
        '--format',
        'json',
      ],
      {
        cwd: ctx.cwd,
        env: ctx.env,
        timeoutMs: ctx.timeoutMs ?? OBSERVATION_TIMEOUT_MS,
        stdout: { mode: 'tail', limitBytes: GHPROJECT_STDOUT_LIMIT_BYTES },
        stderr: { mode: 'tail', limitBytes: 64 * 1024 },
      },
    )
    if (result.exitCode !== 0) {
      throw new Error(
        `ghproject: ${target}: exit ${result.exitCode ?? 'null'}${result.terminationReason ? ` (${result.terminationReason})` : ''}`,
      )
    }
    const { board, incomplete } = parseBoard(target, result.stdout)
    return incomplete
      ? { kind: 'incomplete', board, reason: `ghproject: ${target}: 全件を取得できませんでした` }
      : { kind: 'complete', board }
  } catch (error) {
    return {
      kind: 'unavailable',
      reason: (error instanceof Error ? error.message : String(error))
        .replace(/\s+/gu, ' ')
        .trim()
        .slice(0, GHPROJECT_ERROR_CHARS),
    }
  }
}

export function ghProjectDiscoveryPlugin() {
  return typed<DiscoveryPlugin<GhProjectBoardData>>({
    id: 'ghproject',
    maxTargets: 4,
    acceptsTarget(target) {
      return GHPROJECT_TARGET_PATTERN.test(target)
    },
    secretValues: () => {
      return []
    },
    async collect(targets, ctx) {
      const observations: PluginObservation<GhProjectBoardData>[] = []

      for (const target of targets) {
        const fetch = await fetchGhProjectBoard(target, ctx)
        if (fetch.kind === 'complete') {
          observations.push({
            target,
            fingerprint: boardFingerprint(fetch.board),
            gaps: [],
            data: fetch.board,
          })
        } else if (fetch.kind === 'incomplete') {
          // 全件取れていない board は作業対象を渡さず、gap として記録する
          observations.push({
            target,
            fingerprint: null,
            gaps: [fetch.reason],
            data: fetch.board,
          })
        } else {
          // board 不在・gh 未認証・壊れた出力は観測不能として gap だけ残す（run を失敗させない）
          observations.push({ target, fingerprint: null, gaps: [fetch.reason] })
        }
      }

      return observations
    },
    assemble(occurrenceKey, observations, ctx) {
      const sections = observations.flatMap((entry) => {
        return entry.data === undefined
          ? []
          : [
              {
                section: `board ${entry.target}`,
                lines: [boardLine(entry.data)],
              },
            ]
      })

      // 全 board が観測不能の occurrence は view を出さず、fingerprint・gap だけ lifecycle に出す
      if (sections.length === 0) {
        return null
      }

      return {
        observation: {
          collectedAt:
            observations.find((entry) => {
              return entry.observedAt !== undefined
            })?.observedAt ?? isoUtc(ctx.nowMs()),
          repos: [],
          sections,
        },
        snapshot: null,
      } satisfies PluginOccurrenceView
    },
  })
}
