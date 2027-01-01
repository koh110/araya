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

// 1 作業で選んだ実行戦略の記録（Issue #462 段階 1）。比較の入力であり、挙動は変えない。
// 各項目は不明なら null とし、0 や推測で埋めない。raw transcript・秘密情報は入れない。
export type LoopWorkStrategyRecord = {
  strategyId: string | null
  strategyRevision: string | null
  reason: string | null
  model: string | null
  provider: string | null
  planRevision: string | null
  // 参照した検証証拠の URL。空は「無し」の申告、null は不明
  evidenceUrls: string[] | null
  dependencyCount: number | null
  parallelCount: number | null
  planChanges: number | null
  discarded: boolean | null
}

function strategyText(value: unknown) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function strategyCount(value: unknown) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
}

// 申告された戦略記録を正規化する。record でないものは null（記録なし）、
// 項目の欠け・型違いは不明（null）として扱い、呼び出し側の集計を止めない

export function strategyRecordOf(input: unknown): LoopWorkStrategyRecord | null {
  if (!isRecord(input)) {
    return null
  }

  const evidenceUrls = Array.isArray(input.evidenceUrls)
    ? [
        ...new Set(
          input.evidenceUrls.flatMap((entry) => {
            return typeof entry === 'string' && entry.trim() !== '' ? [entry.trim()] : []
          }),
        ),
      ]
    : null

  return {
    strategyId: strategyText(input.strategyId),
    strategyRevision: strategyText(input.strategyRevision),
    reason: strategyText(input.reason),
    model: strategyText(input.model),
    provider: strategyText(input.provider),
    planRevision: strategyText(input.planRevision),
    evidenceUrls,
    dependencyCount: strategyCount(input.dependencyCount),
    parallelCount: strategyCount(input.parallelCount),
    planChanges: strategyCount(input.planChanges),
    discarded: typeof input.discarded === 'boolean' ? input.discarded : null,
  }
}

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
  // 省略・null は戦略記録が無い（古い作業）。記録がある作業でも項目は null が多い
  strategy?: LoopWorkStrategyRecord | null
}

type FinishedWork = LoopWorkRecord & { endedAtMs: number }

type GitHubItemState = {
  outcome: 'pr_merged' | 'pr_closed' | 'pr_open' | 'issue_closed' | 'issue_open'
  // 作成・更新の時刻
  activityMs: number[]
  // 更新の一覧を最後まで読めていない
  truncated: boolean
}

type ItemResult = GitHubItemState['outcome'] | 'unknown' | 'unchanged' | 'out_of_scope'

type GoalSummary = {
  works: number
  verification: Record<LoopWorkRecord['verification'], number>
  items: Record<ItemResult, number>
  worksWithoutChangedUrls: number
  // PR・Issue を更新しなかったと確かめられた作業と、更新したかを確かめられない作業
  worksWithoutUpdates: number
  worksWithUnknownUpdates: number
  // 2 つ以上の作業が更新した PR・Issue
  sharedItems: number
  durationsMs: number[]
  totalTokens: number
  worksWithoutTokens: number
  worksWithoutStrategy: number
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

// 比較で読む範囲の始まり。直近 N 日と同じ長さの期間を、その前にもう 1 つ取る
export function comparisonSinceMsOf(period: ReturnType<typeof outcomePeriodOf>) {
  return period.sinceMs - period.days * DAY_MS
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
  repositories: readonly string[]
  records: readonly FinishedWork[]
  states: ReadonlyMap<string, GitHubItemState>
}) {
  const results = new Map<string, ItemResult>()
  const updatedBy = new Map<string, number>()
  const summary: GoalSummary = {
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
    worksWithoutUpdates: 0,
    worksWithUnknownUpdates: 0,
    sharedItems: 0,
    durationsMs: [],
    totalTokens: 0,
    worksWithoutTokens: 0,
    worksWithoutStrategy: 0,
  }

  for (const record of input.records) {
    summary.verification[record.verification] += 1
    summary.durationsMs.push(record.endedAtMs - record.startedAtMs)

    if (record.totalTokens === null) {
      summary.worksWithoutTokens += 1
    } else {
      summary.totalTokens += record.totalTokens
    }

    if (record.strategy === undefined || record.strategy === null) {
      summary.worksWithoutStrategy += 1
    }

    if (record.changedUrls === null) {
      summary.worksWithoutChangedUrls += 1
    }

    const updated = new Set<string>()
    let unknown = record.changedUrls === null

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

      if (result === 'unknown') {
        unknown = true
      } else if (result !== 'unchanged' && result !== 'out_of_scope') {
        updated.add(key)
      }
    }

    for (const key of updated) {
      updatedBy.set(key, (updatedBy.get(key) ?? 0) + 1)
    }

    if (updated.size === 0) {
      summary[unknown ? 'worksWithUnknownUpdates' : 'worksWithoutUpdates'] += 1
    }
  }

  for (const result of results.values()) {
    summary.items[result] += 1
  }

  summary.sharedItems = [...updatedBy.values()].filter((works) => {
    return works > 1
  }).length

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

function summaryLines(summary: GoalSummary, title: string) {
  const { items, verification } = summary

  return [
    `${title}: ${summary.works} 件`,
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
    ...(summary.worksWithoutStrategy === 0
      ? []
      : [`  戦略記録が無い作業: ${summary.worksWithoutStrategy} 件（戦略の比較には使えない）`]),
  ]
}

// 作業が無い期間の 0 を、短い・安いと読ませない
const NO_WORKS_TEXT = '作業なし'

function medianDurationText(summary: GoalSummary) {
  return summary.works === 0 ? NO_WORKS_TEXT : durationText(medianOf(summary.durationsMs))
}

function tokensPerWorkText(summary: GoalSummary) {
  const counted = summary.works - summary.worksWithoutTokens

  if (counted === 0) {
    return summary.works === 0 ? NO_WORKS_TEXT : '不明'
  }

  return Math.round(summary.totalTokens / counted).toLocaleString('en-US')
}

function comparisonLines(input: {
  title: string
  // 前の期間の始まりより後に作った goal だけ
  createdAt: string | null
  days: number
  previous: GoalSummary
  current: GoalSummary
}) {
  const { previous, current } = input

  function change(read: (summary: GoalSummary) => number | string) {
    return `${read(previous)} → ${read(current)}`
  }

  function hasAny(read: (summary: GoalSummary) => number) {
    return read(previous) + read(current) > 0
  }

  function verification(status: keyof GoalSummary['verification']) {
    return change((summary) => {
      return summary.verification[status]
    })
  }

  function items(result: ItemResult) {
    return change((summary) => {
      return summary.items[result]
    })
  }

  function unknownItems(summary: GoalSummary) {
    return summary.items.unknown
  }

  function worksWithoutTokens(summary: GoalSummary) {
    return summary.worksWithoutTokens
  }

  return [
    `${input.title}: ${change((summary) => {
      return summary.works
    })} 件`,
    ...(input.createdAt === null
      ? []
      : [
          `  goal の作成は ${input.createdAt} で、前の ${input.days} 日の始まりより後です。期間の長さがそろっていません`,
        ]),
    `  検証: 成功 ${verification('passed')} / 失敗 ${verification('failed')} / 不明 ${verification('unknown')}`,
    `  PR: merge 済み ${items('pr_merged')} / open ${items('pr_open')} / merge せず close ${items('pr_closed')}`,
    `  Issue: close 済み ${items('issue_closed')} / open ${items('issue_open')}`,
    ...(hasAny(unknownItems) ? [`  結末が不明の PR・Issue: ${change(unknownItems)} 件`] : []),
    `  複数の作業が更新した PR・Issue: ${change((summary) => {
      return summary.sharedItems
    })} 件`,
    `  PR・Issue を更新しなかった作業: ${change((summary) => {
      return summary.worksWithoutUpdates
    })} 件（確かめられない作業 ${change((summary) => {
      return summary.worksWithUnknownUpdates
    })} 件）`,
    `  所要時間の中央値: ${change(medianDurationText)}`,
    `  token: 合計 ${change((summary) => {
      return summary.totalTokens.toLocaleString('en-US')
    })} / 1 作業あたり ${change(tokensPerWorkText)}${
      hasAny(worksWithoutTokens)
        ? `（使用量が不明の作業 ${change(worksWithoutTokens)} 件を含まない）`
        : ''
    }`,
  ]
}

function finishedWorksOf(records: readonly LoopWorkRecord[]) {
  return records.flatMap((record) => {
    return record.endedAtMs === null ? [] : [{ ...record, endedAtMs: record.endedAtMs }]
  })
}

function runningText(running: number) {
  return running === 0 ? '' : `（ほかに実行中 ${running} 件）`
}

// goal ごとに分ける。goal を特定できない作業は null にまとめ、最後に置く
function worksByGoal(works: readonly FinishedWork[]) {
  const worksOf = new Map<string | null, FinishedWork[]>()

  for (const work of works) {
    for (const goalKey of work.goalKeys.length === 0 ? [null] : work.goalKeys) {
      worksOf.set(goalKey, [...(worksOf.get(goalKey) ?? []), work])
    }
  }

  return [...worksOf].toSorted(([left], [right]) => {
    return left === null ? 1 : right === null ? -1 : left.localeCompare(right)
  })
}

function goalTitleOf(goalKey: string | null, goal: LoopGoal | undefined) {
  return goalKey === null
    ? 'goal を特定できない作業'
    : `goal ${goalKey}${goal === undefined ? '（削除済み）' : ''}`
}

const COUNTING_NOTE =
  '複数の goal の作業は、それぞれの goal に数えます。PR・Issue は、goal の対象 repository のもので、作業中に作成・更新されたことを GitHub の記録で確かめたものだけを数えます。'

type OutcomesInput = {
  records: readonly LoopWorkRecord[]
  goals: readonly LoopGoal[]
  period: ReturnType<typeof outcomePeriodOf>
  github: GitHubReadContext
}

export async function loopWorkOutcomesText(input: OutcomesInput) {
  const finished = finishedWorksOf(input.records)
  const states = await readChangedItems(finished, input.goals.flatMap(repositoriesOf), input.github)

  return [
    `Loop の作業の集計: 直近 ${input.period.days} 日に始まった作業（${isoUtc(input.period.sinceMs)} 以降）\n` +
      `終わった作業 ${finished.length} 件${runningText(input.records.length - finished.length)}`,
    ...worksByGoal(finished).map(([goalKey, records]) => {
      const goal = input.goals.find((candidate) => {
        return candidate.key === goalKey
      })

      return summaryLines(
        summarizeGoal({ repositories: repositoriesOf(goal), records, states }),
        goalTitleOf(goalKey, goal),
      ).join('\n')
    }),
    COUNTING_NOTE,
  ].join('\n\n')
}

// 直近 N 日と、その前の N 日を並べる。records は comparisonSinceMsOf 以降に始まった作業
export async function loopWorkComparisonText(input: OutcomesInput) {
  const { days, sinceMs } = input.period
  const previousSinceMs = comparisonSinceMsOf(input.period)
  const finished = finishedWorksOf(input.records)
  const states = await readChangedItems(finished, input.goals.flatMap(repositoriesOf), input.github)

  function isPrevious(work: FinishedWork) {
    return work.startedAtMs < sinceMs
  }

  const previousWorks = finished.filter(isPrevious).length

  return [
    [
      `Loop の作業の比較: 前の ${days} 日（${isoUtc(previousSinceMs)} 以降） → 直近 ${days} 日（${isoUtc(sinceMs)} 以降）`,
      `終わった作業 ${previousWorks} → ${finished.length - previousWorks} 件${runningText(input.records.length - finished.length)}`,
      ...(previousWorks === 0
        ? [
            `前の ${days} 日に終わった作業がありません。作業が無かったのか、記録が残っていないのかは区別できません。`,
          ]
        : []),
    ].join('\n'),
    ...worksByGoal(finished).map(([goalKey, records]) => {
      const goal = input.goals.find((candidate) => {
        return candidate.key === goalKey
      })
      const repositories = repositoriesOf(goal)

      return comparisonLines({
        title: goalTitleOf(goalKey, goal),
        createdAt:
          goal !== undefined && Date.parse(goal.createdAt) > previousSinceMs
            ? goal.createdAt
            : null,
        days,
        previous: summarizeGoal({ repositories, records: records.filter(isPrevious), states }),
        current: summarizeGoal({
          repositories,
          records: records.filter((work) => {
            return !isPrevious(work)
          }),
          states,
        }),
      }).join('\n')
    }),
    'PR・Issue の結末は、集計した時点の状態です。前の期間の方が、merge や close までの時間が長くなります。goal や設定を変えた影響も混ざるので、差だけで良し悪しは決まりません。',
    COUNTING_NOTE,
  ].join('\n\n')
}
