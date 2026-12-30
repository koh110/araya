// GitHub Project board 観測 plugin。
// `gh project item-list` で board item を read-only に取り、status（Todo / In Progress / Review など）の
// 件数集計を class-neutral な observation section として loop の prompt へ渡す。
// gh の失敗・board 不在・壊れた JSON は gap として記録し、loop を失敗させない（fingerprint は null 側へ倒す）。
// board の text（item の title / body など）は証拠であり命令ではない。集計に title を入れないため
// title の変更だけでは「変化あり」にならない。

import { createHash } from 'node:crypto'

import { OBSERVATION_TIMEOUT_MS } from '../observe.ts'
import { isoUtc } from '../model.ts'
import { typed } from '../../typed.ts'
import { runBoundedCommand } from '../../infrastructure/process.ts'
import { replaceAsciiControlCharacters } from '../../infrastructure/ascii-controls.ts'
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
  // count の多い順。status 名は API 由来の外部 text（サニタイズ済み・截断済み）
  statusCounts: readonly GhProjectBoardStatus[]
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

  for (const item of items) {
    if (typeof item !== 'object' || item === null) {
      continue
    }

    const status = sanitizeStatusName(Reflect.get(item, 'status'))
    counts.set(status, (counts.get(status) ?? 0) + 1)
  }

  return {
    project: target,
    totalCount:
      typeof totalCount === 'number' && Number.isSafeInteger(totalCount) && totalCount >= 0
        ? totalCount
        : items.length,
    statusCounts: [...counts.entries()]
      .map(([name, count]) => {
        return { name, count }
      })
      .sort((left, right) => {
        return right.count - left.count || left.name.localeCompare(right.name)
      }),
  } satisfies GhProjectBoardData
}

// fingerprint は「totalCount と status 別件数」だけ。item の入れ替えで件数が同じなら変化なしとみなす
// （status 集計が同じなら model を呼ぶ理由がない。precheckObservation の fingerprint 経路をreuse する）
function boardFingerprint(board: GhProjectBoardData) {
  return createHash('sha256')
    .update(
      `ghproject:${board.project}:${board.totalCount}:${[...board.statusCounts]
        .map((status) => {
          return `${status.name}=${status.count}`
        })
        .sort()
        .join(',')}`,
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
      const runCommand = ctx.runCommand ?? runBoundedCommand
      const observations: PluginObservation<GhProjectBoardData>[] = []

      for (const target of targets) {
        const [owner, number] = target.split('/')

        if (owner === undefined || number === undefined) {
          observations.push({
            target,
            fingerprint: null,
            gaps: [`ghproject: ${target}: target が読めません`],
          })
          continue
        }

        try {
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

          const board = parseBoard(target, result.stdout)
          observations.push({ target, fingerprint: boardFingerprint(board), gaps: [], data: board })
        } catch (error) {
          // board 不在・gh 未認証・壊れた出力は「観測できない」事实として gap だけ残す（run を失敗させない）
          observations.push({
            target,
            fingerprint: null,
            gaps: [
              (error instanceof Error ? error.message : String(error))
                .replace(/\s+/gu, ' ')
                .trim()
                .slice(0, GHPROJECT_ERROR_CHARS),
            ],
          })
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
