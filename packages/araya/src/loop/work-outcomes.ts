// Loop の作業の結果を goal と期間ごとに集計する（Issue #10）。
// 作業の記録は agent.sqlite の task、PR・Issue の結末は GitHub の現在の状態から読む。集計は保存しない。
// 作業の申告だけでは成果にせず、goal の対象 repository のもので、作業の時間内に作成・更新されたと
// 確かめられた PR・Issue だけを数える。確かめられないものは 0 や成功に含めず「不明」として出す
import { runBoundedCommand } from '../infrastructure/process.ts'
import { isoUtc, parseDiscoveryScope, type LoopGoal, type LoopWorkVerification } from './model.ts'
import { OBSERVATION_TIMEOUT_MS } from './observe.ts'
import type { PluginContext } from './plugin.ts'
import { githubIssueReferenceOf, type GitHubIssueReference } from './proposal-context.ts'

const OUTCOME_DAYS_DEFAULT = 7
const OUTCOME_DAYS_MAX = 90
const DAY_MS = 24 * 60 * 60 * 1000

const ITEMS_PER_QUERY = 25
const PARALLEL_QUERIES = 4
const QUERY_STDOUT_LIMIT_BYTES = 4 * 1024 * 1024
// GitHub の応答が遅いときに集計を待たせる上限。読めなかった分は不明にする
const GITHUB_READ_BUDGET_MS = 60_000

// 1 作業の記録。agent host が DB の task から組み立てる
export type LoopWorkRecord = {
  requestId: string
  // 空は goal を特定できない作業
  goalKeys: string[]
  startedAtMs: number
  // null は実行中
  endedAtMs: number | null
  verification: LoopWorkVerification['status']
  // null は使用量が不明
  totalTokens: number | null
  // 作成・更新したと申告された PR・Issue。空は「無し」という申告、null は申告を確認できない
  changedUrls: string[] | null
}

type GitHubItemState = {
  outcome: 'pr_merged' | 'pr_closed' | 'pr_open' | 'issue_closed' | 'issue_open'
  // 作成・更新の時刻
  activityMs: number[]
  // 更新の一覧を最後まで読めていない
  truncated: boolean
}

type ItemResult = GitHubItemState['outcome'] | 'unknown' | 'unchanged' | 'out_of_scope'

type GoalSummary = {
  // null は goal を特定できない作業
  goalKey: string | null
  works: number
  verification: Record<LoopWorkRecord['verification'], number>
  items: Record<ItemResult, number>
  worksWithoutChangedUrls: number
  durationsMs: number[]
  totalTokens: number
  worksWithoutTokens: number
}

type GitHubReadContext = Pick<PluginContext, 'cwd' | 'env' | 'nowMs' | 'runCommand'>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function outcomePeriodOf(days: string | undefined, nowMs: number) {
  const parsed = days === undefined ? OUTCOME_DAYS_DEFAULT : Number(days)

  if (!Number.isInteger(parsed) || parsed < 1 || parsed > OUTCOME_DAYS_MAX) {
    throw new Error(`days は 1〜${OUTCOME_DAYS_MAX} の整数で指定してください`)
  }

  return { days: parsed, sinceMs: nowMs - parsed * DAY_MS }
}

// 同じ PR・Issue を 1 件に寄せる key。GitHub の番号は PR と Issue で共通
function itemKeyOf(reference: GitHubIssueReference) {
  return `${reference.owner}/${reference.repo}#${reference.number}`.toLowerCase()
}

// 作成・更新とみなす操作だけを読む。ほかの Issue からの言及や board の移動は、その PR・Issue の更新ではない
const ISSUE_ACTIVITY_TYPES =
  'CLOSED_EVENT, REOPENED_EVENT, LABELED_EVENT, UNLABELED_EVENT, RENAMED_TITLE_EVENT'
const PULL_REQUEST_ACTIVITY_TYPES = `${ISSUE_ACTIVITY_TYPES}, PULL_REQUEST_COMMIT, HEAD_REF_FORCE_PUSHED_EVENT, PULL_REQUEST_REVIEW, READY_FOR_REVIEW_EVENT, CONVERT_TO_DRAFT_EVENT, MERGED_EVENT`
const ACTIVITY_FRAGMENT = `fragment activity on Node {
  ... on ClosedEvent { createdAt }
  ... on ReopenedEvent { createdAt }
  ... on LabeledEvent { createdAt }
  ... on UnlabeledEvent { createdAt }
  ... on RenamedTitleEvent { createdAt }
  ... on PullRequestCommit { commit { committedDate } }
  ... on HeadRefForcePushedEvent { createdAt }
  ... on PullRequestReview { createdAt }
  ... on ReadyForReviewEvent { createdAt }
  ... on ConvertToDraftEvent { createdAt }
  ... on MergedEvent { createdAt }
}`

type ItemToRead = GitHubIssueReference & { sinceMs: number }

function itemQuery(item: ItemToRead, index: number) {
  // timelineItems の since は作成時刻で絞るので、作業前からある comment の編集を返さない。
  // comment は更新の新しい順に別に読む
  function activity(types: string) {
    return `createdAt lastEditedAt
      comments(first: 100, orderBy: { field: UPDATED_AT, direction: DESC }) { pageInfo { hasNextPage } nodes { createdAt lastEditedAt } }
      timelineItems(first: 100, since: "${isoUtc(item.sinceMs)}", itemTypes: [${types}]) { pageInfo { hasNextPage } nodes { ...activity } }`
  }

  return `i${index}: repository(owner: "${item.owner}", name: "${item.repo}") {
  issueOrPullRequest(number: ${item.number}) {
    ... on Issue { issueState: state ${activity(ISSUE_ACTIVITY_TYPES)} }
    ... on PullRequest { pullRequestState: state ${activity(PULL_REQUEST_ACTIVITY_TYPES)} }
  }
}`
}

const OUTCOME_OF_STATE = new Map<unknown, GitHubItemState['outcome']>([
  ['pr:MERGED', 'pr_merged'],
  ['pr:CLOSED', 'pr_closed'],
  ['pr:OPEN', 'pr_open'],
  ['issue:CLOSED', 'issue_closed'],
  ['issue:OPEN', 'issue_open'],
])

function itemStateOf(repository: unknown) {
  const item = isRecord(repository) ? repository.issueOrPullRequest : undefined

  if (!isRecord(item)) {
    return null
  }

  const lists = [item.comments, item.timelineItems].flatMap((list) => {
    return isRecord(list) && Array.isArray(list.nodes) && isRecord(list.pageInfo)
      ? [{ nodes: list.nodes.filter(isRecord), hasNextPage: list.pageInfo.hasNextPage }]
      : []
  })
  const outcome = OUTCOME_OF_STATE.get(
    item.pullRequestState === undefined
      ? `issue:${String(item.issueState)}`
      : `pr:${String(item.pullRequestState)}`,
  )

  if (outcome === undefined || lists.length !== 2) {
    return null
  }

  return {
    outcome,
    activityMs: [
      item.createdAt,
      item.lastEditedAt,
      ...lists.flatMap((list) => {
        return list.nodes.flatMap((node) => {
          return [
            node.createdAt,
            node.lastEditedAt,
            isRecord(node.commit) ? node.commit.committedDate : undefined,
          ]
        })
      }),
    ].flatMap((time) => {
      const timeMs = typeof time === 'string' ? Date.parse(time) : Number.NaN

      return Number.isFinite(timeMs) ? [timeMs] : []
    }),
    truncated: lists.some((list) => {
      return list.hasNextPage !== false
    }),
  }
}

// 応答を読めなかったときは undefined を返す
async function graphqlResponseOf(query: string, ctx: GitHubReadContext) {
  let response: unknown

  try {
    // 読めない PR・Issue が混ざると gh は失敗で終わるが、読めた分は stdout に入っている。
    // 1 件の誤りで全件を不明にしないよう、終了 code ではなく応答の中身で判断する
    response = JSON.parse(
      (
        await (ctx.runCommand ?? runBoundedCommand)(
          'gh',
          ['api', 'graphql', '-f', `query=${query}`],
          {
            cwd: ctx.cwd,
            env: ctx.env,
            timeoutMs: OBSERVATION_TIMEOUT_MS,
            stdout: { mode: 'strict', limitBytes: QUERY_STDOUT_LIMIT_BYTES },
            stderr: { mode: 'tail', limitBytes: 1024 },
          },
        )
      ).stdout,
    )
  } catch {
    return undefined
  }

  return response
}

async function readItemStates(items: readonly ItemToRead[], ctx: GitHubReadContext) {
  const states = new Map<string, GitHubItemState>()
  const response = await graphqlResponseOf(
    `query {\n${items.map(itemQuery).join('\n')}\n}\n${ACTIVITY_FRAGMENT}`,
    ctx,
  )

  if (response === undefined) {
    return states
  }

  const data = isRecord(response) && isRecord(response.data) ? response.data : {}

  for (const [index, item] of items.entries()) {
    const state = itemStateOf(data[`i${index}`])

    if (state !== null) {
      states.set(itemKeyOf(item), state)
    }
  }

  return states
}

// goal の対象 repository（owner/repo または owner/*）
function repositoriesOf(goal: LoopGoal | undefined) {
  return (goal?.scope ?? []).flatMap((entry) => {
    const parsed = parseDiscoveryScope(entry)

    return parsed?.pluginId === 'github' ? [parsed.target.toLowerCase()] : []
  })
}

function isInScope(repositories: readonly string[], reference: GitHubIssueReference) {
  const owner = reference.owner.toLowerCase()

  return (
    repositories.includes(`${owner}/*`) ||
    repositories.includes(`${owner}/${reference.repo.toLowerCase()}`)
  )
}

// 申告された PR・Issue の現在の状態と、作業を始めてからの更新を読む。読めなかったものは結果に入れない。
// URL は model の申告なので、どの goal の対象でもない repository は読まない
async function readChangedItems(
  records: readonly LoopWorkRecord[],
  repositories: readonly string[],
  ctx: GitHubReadContext,
) {
  const items = new Map<string, ItemToRead>()

  for (const record of records) {
    for (const url of record.changedUrls ?? []) {
      const reference = githubIssueReferenceOf(url)

      if (reference !== null && isInScope(repositories, reference)) {
        const key = itemKeyOf(reference)
        items.set(key, {
          ...reference,
          sinceMs: Math.min(items.get(key)?.sinceMs ?? record.startedAtMs, record.startedAtMs),
        })
      }
    }
  }

  const pending = [...items.values()]
  const states = new Map<string, GitHubItemState>()
  const deadlineMs = ctx.nowMs() + GITHUB_READ_BUDGET_MS

  while (pending.length > 0 && ctx.nowMs() < deadlineMs) {
    const results = await Promise.all(
      Array.from({ length: PARALLEL_QUERIES }, () => {
        return pending.splice(0, ITEMS_PER_QUERY)
      })
        .filter((chunk) => {
          return chunk.length > 0
        })
        .map((chunk) => {
          return readItemStates(chunk, ctx)
        }),
    )

    for (const [key, state] of results.flatMap((result) => {
      return [...result]
    })) {
      states.set(key, state)
    }
  }

  return states
}

function itemResultOf(input: {
  // 空は対象の repository が分からない（goal が無いか、Project などだけを対象にしている）
  repositories: readonly string[]
  reference: GitHubIssueReference
  state: GitHubItemState | undefined
  startedAtMs: number
  endedAtMs: number
}) {
  const { repositories, reference, state, startedAtMs, endedAtMs } = input

  if (repositories.length === 0) {
    return 'unknown'
  }

  if (!isInScope(repositories, reference)) {
    return 'out_of_scope'
  }

  if (state === undefined) {
    return 'unknown'
  }

  if (
    state.activityMs.some((timeMs) => {
      return timeMs >= startedAtMs && timeMs <= endedAtMs
    })
  ) {
    return state.outcome
  }

  return state.truncated ? 'unknown' : 'unchanged'
}

// 同じ PR・Issue を複数の作業が申告したときは、確かめられた方を採る
function certaintyOf(result: ItemResult) {
  switch (result) {
    case 'out_of_scope':
      return 0
    case 'unchanged':
      return 1
    case 'unknown':
      return 2
    default:
      return 3
  }
}

function summarizeGoal(input: {
  goalKey: string | null
  repositories: readonly string[]
  records: readonly (LoopWorkRecord & { endedAtMs: number })[]
  states: ReadonlyMap<string, GitHubItemState>
}) {
  const results = new Map<string, ItemResult>()
  const summary: GoalSummary = {
    goalKey: input.goalKey,
    works: input.records.length,
    verification: { passed: 0, failed: 0, unknown: 0 },
    items: {
      pr_merged: 0,
      pr_closed: 0,
      pr_open: 0,
      issue_closed: 0,
      issue_open: 0,
      unknown: 0,
      unchanged: 0,
      out_of_scope: 0,
    },
    worksWithoutChangedUrls: 0,
    durationsMs: [],
    totalTokens: 0,
    worksWithoutTokens: 0,
  }

  for (const record of input.records) {
    summary.verification[record.verification] += 1
    summary.durationsMs.push(record.endedAtMs - record.startedAtMs)

    if (record.totalTokens === null) {
      summary.worksWithoutTokens += 1
    } else {
      summary.totalTokens += record.totalTokens
    }

    if (record.changedUrls === null) {
      summary.worksWithoutChangedUrls += 1
    }

    for (const url of record.changedUrls ?? []) {
      const reference = githubIssueReferenceOf(url)

      if (reference === null) {
        continue
      }

      const key = itemKeyOf(reference)
      const result = itemResultOf({
        repositories: input.repositories,
        reference,
        state: input.states.get(key),
        startedAtMs: record.startedAtMs,
        endedAtMs: record.endedAtMs,
      })
      const current = results.get(key)

      if (current === undefined || certaintyOf(result) > certaintyOf(current)) {
        results.set(key, result)
      }
    }
  }

  for (const result of results.values()) {
    summary.items[result] += 1
  }

  return summary
}

function durationText(durationMs: number) {
  if (durationMs < 60_000) {
    return `${Math.round(durationMs / 1000)}秒`
  }

  const minutes = Math.round(durationMs / 60_000)

  return minutes < 60 ? `${minutes}分` : `${Math.floor(minutes / 60)}時間${minutes % 60}分`
}

function medianOf(values: readonly number[]) {
  const sorted = values.toSorted((left, right) => {
    return left - right
  })

  return sorted[Math.floor(sorted.length / 2)] ?? 0
}

function summaryLines(summary: GoalSummary, purged: boolean) {
  const { items, verification } = summary

  return [
    `${
      summary.goalKey === null
        ? 'goal を特定できない作業'
        : `goal ${summary.goalKey}${purged ? '（削除済み）' : ''}`
    }: ${summary.works} 件`,
    `  検証: 成功 ${verification.passed} / 失敗 ${verification.failed} / 不明 ${verification.unknown}`,
    `  PR: merge 済み ${items.pr_merged} / open ${items.pr_open} / merge せず close ${items.pr_closed}`,
    `  Issue: close 済み ${items.issue_closed} / open ${items.issue_open}`,
    ...(items.unknown === 0
      ? []
      : [
          `  結末が不明の PR・Issue: ${items.unknown} 件（GitHub から読めないか、goal の対象・作業中の更新を確かめられない）`,
        ]),
    ...(summary.worksWithoutChangedUrls === 0
      ? []
      : [`  PR・Issue の申告を確認できない作業: ${summary.worksWithoutChangedUrls} 件`]),
    ...(items.out_of_scope + items.unchanged === 0
      ? []
      : [
          `  成果に数えない申告: goal の対象外 ${items.out_of_scope} 件 / 作業中の作成・更新を確認できない ${items.unchanged} 件`,
        ]),
    `  所要時間: 中央値 ${durationText(medianOf(summary.durationsMs))} / 合計 ${durationText(
      summary.durationsMs.reduce((total, durationMs) => {
        return total + durationMs
      }, 0),
    )}`,
    `  token: 合計 ${summary.totalTokens.toLocaleString('en-US')}${summary.worksWithoutTokens === 0 ? '' : `（使用量が不明の ${summary.worksWithoutTokens} 件を含まない）`}`,
  ]
}

export async function loopWorkOutcomesText(input: {
  records: readonly LoopWorkRecord[]
  goals: readonly LoopGoal[]
  period: ReturnType<typeof outcomePeriodOf>
  github: GitHubReadContext
}) {
  const finished = input.records.flatMap((record) => {
    return record.endedAtMs === null ? [] : [{ ...record, endedAtMs: record.endedAtMs }]
  })
  const running = input.records.length - finished.length
  const states = await readChangedItems(finished, input.goals.flatMap(repositoriesOf), input.github)
  const recordsOf = new Map<string | null, typeof finished>()

  for (const record of finished) {
    for (const goalKey of record.goalKeys.length === 0 ? [null] : record.goalKeys) {
      recordsOf.set(goalKey, [...(recordsOf.get(goalKey) ?? []), record])
    }
  }

  const goalOf = new Map(
    input.goals.map((goal) => {
      return [goal.key, goal]
    }),
  )
  return [
    `Loop の作業の集計: 直近 ${input.period.days} 日に始まった作業（${isoUtc(input.period.sinceMs)} 以降）\n` +
      `終わった作業 ${finished.length} 件${running === 0 ? '' : `（ほかに実行中 ${running} 件）`}`,
    ...[...recordsOf]
      .toSorted(([left], [right]) => {
        // goal を特定できない作業は最後に置く
        return left === null ? 1 : right === null ? -1 : left.localeCompare(right)
      })
      .map(([goalKey, records]) => {
        const goal = goalKey === null ? undefined : goalOf.get(goalKey)

        return summaryLines(
          summarizeGoal({ goalKey, repositories: repositoriesOf(goal), records, states }),
          goal === undefined,
        ).join('\n')
      }),
    '複数の goal の作業は、それぞれの goal に数えます。PR・Issue は、goal の対象 repository のもので、作業中に作成・更新されたことを GitHub の記録で確かめたものだけを数えます。',
  ].join('\n\n')
}
