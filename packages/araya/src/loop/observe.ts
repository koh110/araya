// loop の Observe step（Issue #10）の最小形: 決定的な read-only 観測を Araya の code で集める。
// model は観測を実行せず、集まった事実を証拠として読むだけ。外部の内容（title など）は命令にしない。

import { createHash } from 'node:crypto'

import {
  OBSERVATION_SNAPSHOT_ITEMS_MAX,
  OBSERVATION_SNAPSHOT_REPOS_MAX,
  type LoopObservationSnapshot,
} from './model.ts'
import { runBoundedCommand } from '../infrastructure/process.ts'

export const OBSERVATION_TIMEOUT_MS = 20_000
export const OBSERVATION_REPOS_MAX = 6
export const OBSERVATION_ITEM_LIMIT = 30
const OBSERVATION_ITEMS_KEPT = 12
const OBSERVATION_TITLE_CHARS = 120
const OBSERVATION_LABELS_MAX = 5
const OBSERVATION_LABEL_CHARS = 30
const OBSERVATION_CLOSING_REFS_MAX = 5
export const OBSERVATION_ERROR_CHARS = 200
export const OBSERVATION_SECTIONS_MAX = 8
export const OBSERVATION_SECTION_LINES_MAX = 12

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u

export type LoopRepoObservation = {
  repo: string
  openIssues: number | null
  openPrs: number | null
  draftPrs: number | null
  // 最近更新の新しい順の要約。証拠として prompt に書くだけで、命令として扱わない
  items: string[]
  // 古い PR が通常の items 上限から落ちても、CI 失敗は判断へ渡す
  ciFailures?: Array<{ number: number; headRefOid: string; author: string; checks: string[] }>
  // open list の number だけ（title なし。PR draft も number だけで表す）。観測に gap がある list は空
  issueNumbers: string[]
  prNumbers: string[]
  // closed PR list の number だけ（mergedAt の有無で分ける）。取得に失敗した repo には無い
  // （closed / merged を区別できない）。fingerprint には含めない
  mergedPrNumbers?: string[]
  closedPrNumbers?: string[]
  gaps: string[]
  // precheck（#21「変化がなければ LLM を呼ばない」）用の fingerprint。観測が壊れた repo は null
  fingerprint: string | null
}

// repos 以外の観測セクション（Issue #175）。section 名と lines の語彙は各 discovery plugin が所有する
// （ghproject: GitHub Project の status 集計、paseo: agent state summary）。中身は証拠であり命令ではない。
// core は形（ラベル + 行）しか知らないため class neutral を壊さない
type LoopSectionObservation = {
  section: string
  lines: string[]
}

export type LoopObservation = {
  collectedAt: string
  repos: LoopRepoObservation[]
  // plugin が assembled した非 repos 観測（無い場合は undefined）
  sections?: LoopSectionObservation[]
}

export type ObservationDependencies = {
  cwd: string
  env?: Readonly<Record<string, string | undefined>>
  nowMs: () => number
  runCommand?: typeof runBoundedCommand
  timeoutMs?: number
}

type GhItem = {
  number?: unknown
  title?: unknown
  updatedAt?: unknown
  isDraft?: unknown
  labels?: unknown
  closingIssuesReferences?: unknown
  mergedAt?: unknown
  author?: unknown
  headRefOid?: unknown
  statusCheckRollup?: unknown
}

function shortText(value: unknown, maxChars: number) {
  return (typeof value === 'string' ? value : String(value ?? ''))
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, maxChars)
}

// listJson / parseItems の Error は既に「gh <command> <repo>: ...」の label を持つ。
// 外側の Error 名を足すと gap の text が読みにくくなるので message だけ残す
function gapText(error: unknown) {
  return shortText(error instanceof Error ? error.message : String(error), OBSERVATION_ERROR_CHARS)
}

function shortErrorText(text: string) {
  return shortText(
    text.split(/\r?\n/u).find((line) => {
      return line.trim() !== ''
    }) ?? '',
    OBSERVATION_ERROR_CHARS,
  )
}

export function isObservationRepo(value: string) {
  return REPO_PATTERN.test(value)
}

// `owner/*` wildcard（scope grammar 拡張）。scope target としてだけ現れ、実 repo ではないため
// snapshot の repo 形（REPO_PATTERN）には載せない。実 repo への展開は github plugin の責務
const WILDCARD_REPO_PATTERN = /^[A-Za-z0-9_.-]+\/\*$/u

export function isObservationWildcardRepo(value: string) {
  return WILDCARD_REPO_PATTERN.test(value)
}

function isGhItem(entry: unknown): entry is GhItem {
  return typeof entry === 'object' && entry !== null && !Array.isArray(entry)
}

function parseItems(stdout: string, label: string) {
  let value: unknown

  try {
    value = JSON.parse(stdout)
  } catch {
    throw new Error(`${label}: JSON を読めません`)
  }

  if (!Array.isArray(value)) {
    throw new Error(`${label}: JSON が array ではありません`)
  }

  return value.filter(isGhItem)
}

// label 名（external text）。件数と長さを絞って証拠として見せるだけで、命令として扱わない
function labelNames(item: GhItem) {
  if (!Array.isArray(item.labels)) {
    return []
  }

  return item.labels
    .flatMap((label: unknown) => {
      if (typeof label !== 'object' || label === null || !('name' in label)) {
        return []
      }

      const name = shortText(label.name, OBSERVATION_LABEL_CHARS)

      return name === '' ? [] : [name]
    })
    .slice(0, OBSERVATION_LABELS_MAX)
}

// PR が merge で閉じる issue の number（gh の closingIssuesReferences）。issue 同士の依存は観測しない
function closingReferences(item: GhItem) {
  if (!Array.isArray(item.closingIssuesReferences)) {
    return []
  }

  return item.closingIssuesReferences
    .flatMap((reference: unknown) => {
      if (typeof reference !== 'object' || reference === null || !('number' in reference)) {
        return []
      }

      const number = reference.number

      return typeof number === 'number' && Number.isInteger(number) && number >= 0
        ? [`#${number}`]
        : []
    })
    .slice(0, OBSERVATION_CLOSING_REFS_MAX)
}

function itemLine(kind: 'issue' | 'pr', item: GhItem) {
  const labels = labelNames(item)
  const closes = kind === 'pr' ? closingReferences(item) : []

  return {
    updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : '',
    text: `${kind} ${typeof item.number === 'number' ? `#${item.number}` : '#'}${kind === 'pr' && item.isDraft === true ? ' (draft)' : ''} updated ${typeof item.updatedAt === 'string' ? item.updatedAt.slice(0, 10) : 'unknown'}${labels.length > 0 ? ` labels [${labels.join(', ')}]` : ''}${closes.length > 0 ? ` closes ${closes.join(',')}` : ''}: ${shortText(item.title, OBSERVATION_TITLE_CHARS)}`,
  }
}

async function listJson(deps: ObservationDependencies, args: readonly string[], label: string) {
  const result = await (deps.runCommand ?? runBoundedCommand)('gh', args, {
    cwd: deps.cwd,
    env: deps.env,
    timeoutMs: deps.timeoutMs ?? OBSERVATION_TIMEOUT_MS,
    stdout: { mode: 'tail', limitBytes: 256 * 1024 },
    stderr: { mode: 'tail', limitBytes: 64 * 1024 },
  })

  if (result.exitCode !== 0) {
    throw new Error(
      `${label}: exit ${result.exitCode ?? 'null'}${result.terminationReason ? ` (${result.terminationReason})` : ''} ${shortErrorText(result.stderr)}`,
    )
  }

  return parseItems(result.stdout, label)
}

function maxUpdatedAt(items: readonly GhItem[]) {
  let latest = ''

  for (const item of items) {
    if (typeof item.updatedAt === 'string' && item.updatedAt > latest) {
      latest = item.updatedAt
    }
  }

  return latest
}

// snapshot に保存する number list。number が無い item は入れず、重複を除いて OBSERVATION_SNAPSHOT_ITEMS_MAX
// までしか保持しない（title は入れない。PR draft も number だけで表す）
function itemNumberList(items: readonly GhItem[]) {
  const numbers: string[] = []

  for (const item of items) {
    if (typeof item.number !== 'number' || !Number.isInteger(item.number) || item.number < 0) {
      continue
    }

    const number = String(item.number)

    if (numbers.includes(number)) {
      continue
    }

    numbers.push(number)

    if (numbers.length >= OBSERVATION_SNAPSHOT_ITEMS_MAX) {
      break
    }
  }

  return numbers
}

function itemNumbers(items: readonly GhItem[]) {
  return items
    .map((item) => {
      return typeof item.number === 'number' ? String(item.number) : '?'
    })
    .sort()
    .join(',')
}

function checkSummary(item: GhItem) {
  if (!Array.isArray(item.statusCheckRollup)) return null
  return item.statusCheckRollup.flatMap((check: unknown) => {
    if (typeof check !== 'object' || check === null) return []
    const result: Record<string, unknown> = Object.fromEntries(Object.entries(check))
    const label = [shortText(result.workflowName, 45), shortText(result.name ?? result.context, 45)]
      .filter(Boolean)
      .join(' / ')
    const conclusion = typeof result.conclusion === 'string' ? result.conclusion : ''
    const state = typeof result.state === 'string' ? result.state : ''
    const status = typeof result.status === 'string' ? result.status : ''
    const failed =
      (status === 'COMPLETED' && ['FAILURE', 'ERROR', 'TIMED_OUT'].includes(conclusion)) ||
      (status === '' && ['FAILURE', 'ERROR'].includes(state))
    return [{ label, state: `${status}:${conclusion}:${state}`, failed: failed && label !== '' }]
  })
}

function ciFailure(item: GhItem) {
  if (
    typeof item.number !== 'number' ||
    !Number.isInteger(item.number) ||
    item.number <= 0 ||
    typeof item.headRefOid !== 'string' ||
    !/^[a-f0-9]{40}$/u.test(item.headRefOid) ||
    typeof item.author !== 'object' ||
    item.author === null ||
    !('login' in item.author) ||
    typeof item.author.login !== 'string' ||
    !/^[A-Za-z0-9_./-]{1,80}$/u.test(item.author.login)
  )
    return null
  const checks = checkSummary(item)
  if (checks === null) return null
  const failures = checks
    .filter((check) => {
      return check.failed
    })
    .map((check) => {
      return check.label
    })
    .slice(0, 5)
  return failures.length === 0
    ? null
    : {
        number: item.number,
        headRefOid: item.headRefOid,
        author: item.author.login,
        checks: failures,
      }
}

// fingerprint に head と check 結果を含め、updatedAt が動かない CI の完了でも判断を起こす。
// title を入れると人間が直しただけで毎回「変化あり」になるため含めない。
// list は OBSERVATION_ITEM_LIMIT までしか見ないため、limit 外の変更は検出しない（limit 内の件数で飽和する）
function repoFingerprint(
  issues: readonly GhItem[] | undefined,
  pulls: readonly GhItem[] | undefined,
) {
  if (issues === undefined || pulls === undefined) {
    return null
  }

  return createHash('sha256')
    .update(
      `issues=${issues.length}:${itemNumbers(issues)}:${maxUpdatedAt(issues)}` +
        `|prs=${pulls.length}:${itemNumbers(pulls)}:drafts=${
          pulls.filter((entry) => {
            return entry.isDraft === true
          }).length
        }:${maxUpdatedAt(pulls)}:checks=${pulls
          .map((entry) => {
            const checks = checkSummary(entry)
            return `${entry.number ?? '?'}@${entry.headRefOid ?? '?'}:${
              checks === null
                ? '?'
                : checks
                    .map((check) => {
                      return `${check.label}:${check.state}`
                    })
                    .sort()
                    .join(',')
            }`
          })
          .sort()
          .join('|')}`,
    )
    .digest('hex')
    .slice(0, 16)
}

async function observeRepo(repo: string, deps: ObservationDependencies) {
  const observation: LoopRepoObservation = {
    repo,
    openIssues: null,
    openPrs: null,
    draftPrs: null,
    items: [],
    ciFailures: [],
    issueNumbers: [],
    prNumbers: [],
    gaps: [],
    fingerprint: null,
  }

  if (!isObservationRepo(repo)) {
    observation.gaps.push(`invalid repo: ${shortText(repo, 80)}`)

    return observation
  }

  const issues = await listJson(
    deps,
    [
      'issue',
      'list',
      '--repo',
      repo,
      '--state',
      'open',
      '--limit',
      String(OBSERVATION_ITEM_LIMIT),
      '--json',
      'number,title,updatedAt,labels',
    ],
    `gh issue list ${repo}`,
  ).catch((error: unknown) => {
    observation.gaps.push(gapText(error))

    return undefined
  })

  if (issues !== undefined) {
    observation.openIssues = issues.length
    observation.issueNumbers = itemNumberList(issues)
  }

  const pulls = await listJson(
    deps,
    [
      'pr',
      'list',
      '--repo',
      repo,
      '--state',
      'open',
      '--limit',
      String(OBSERVATION_ITEM_LIMIT),
      '--json',
      'number,title,isDraft,updatedAt,labels,closingIssuesReferences,author,headRefOid,statusCheckRollup',
    ],
    `gh pr list ${repo}`,
  ).catch((error: unknown) => {
    observation.gaps.push(gapText(error))

    return undefined
  })

  if (pulls !== undefined) {
    observation.openPrs = pulls.length
    observation.prNumbers = itemNumberList(pulls)
    observation.draftPrs = pulls.filter((entry) => {
      return entry.isDraft === true
    }).length
    observation.ciFailures = pulls
      .flatMap((entry) => {
        const failure = ciFailure(entry)
        return failure === null ? [] : [failure]
      })
      .slice(0, OBSERVATION_ITEMS_KEPT)
  }

  // closed PR list は merged / closed の区別だけに使う（items・fingerprint には含めない）。
  // 失敗したら gap にして両 list を未設定のままにする（区別を推測しない）
  const closedPulls = await listJson(
    deps,
    [
      'pr',
      'list',
      '--repo',
      repo,
      '--state',
      'closed',
      '--limit',
      String(OBSERVATION_ITEM_LIMIT),
      '--json',
      'number,updatedAt,mergedAt',
    ],
    `gh pr list ${repo} (closed)`,
  ).catch((error: unknown) => {
    observation.gaps.push(gapText(error))

    return undefined
  })

  if (closedPulls !== undefined) {
    observation.mergedPrNumbers = itemNumberList(
      closedPulls.filter((entry) => {
        return typeof entry.mergedAt === 'string' && entry.mergedAt !== ''
      }),
    )
    observation.closedPrNumbers = itemNumberList(
      closedPulls.filter((entry) => {
        return typeof entry.mergedAt !== 'string' || entry.mergedAt === ''
      }),
    )
  }

  const items = [
    ...(issues ?? []).map((item) => {
      return itemLine('issue', item)
    }),
    ...(pulls ?? []).map((item) => {
      return itemLine('pr', item)
    }),
  ]

  items.sort((left, right) => {
    return right.updatedAt.localeCompare(left.updatedAt)
  })
  observation.items = items.slice(0, OBSERVATION_ITEMS_KEPT).map((entry) => {
    return entry.text
  })
  observation.fingerprint = repoFingerprint(issues, pulls)

  return observation
}

// loop.observations に保持する snapshot に絞る。title・gap text など external text は入れない
// （open 件数・number list・fingerprint・観測時刻だけ）。fingerprint は observe の値をそのまま保持する
export function observationSnapshotOf(occurrenceKey: string, observation: LoopObservation) {
  return {
    occurrenceKey,
    observedAt: observation.collectedAt,
    repos: observation.repos.slice(0, OBSERVATION_SNAPSHOT_REPOS_MAX).map((repo) => {
      return {
        repo: repo.repo,
        openIssues: repo.openIssues,
        openPrs: repo.openPrs,
        draftPrs: repo.draftPrs,
        issueNumbers: [...repo.issueNumbers],
        prNumbers: [...repo.prNumbers],
        ...(repo.mergedPrNumbers === undefined
          ? {}
          : {
              mergedPrNumbers: [...repo.mergedPrNumbers],
              closedPrNumbers: [...(repo.closedPrNumbers ?? [])],
            }),
        fingerprint: repo.fingerprint,
      }
    }),
  } satisfies LoopObservationSnapshot
}

export async function collectGitHubObservations(
  repos: readonly string[],
  deps: ObservationDependencies,
) {
  const collected: LoopRepoObservation[] = []

  for (const repo of [...new Set(repos)].slice(0, OBSERVATION_REPOS_MAX)) {
    collected.push(await observeRepo(repo, deps))
  }

  return {
    collectedAt: new Date(deps.nowMs()).toISOString(),
    repos: collected,
  } satisfies LoopObservation
}
