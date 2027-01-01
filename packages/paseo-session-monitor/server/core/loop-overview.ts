/**
 * loop 概況の読み込み。
 *
 * loop の状態は `~/.araya/loop/state.json` に永続化される (stateFile は
 * packages/araya/src/config.ts で確定)。この checkout では loop.sqlite が
 * 存在しないため、state.json を正とする。読み取り専用で開き、書かない。
 */
import { readFileSync, existsSync } from 'node:fs'
import { redactSecrets } from '@araya/shared/redaction'
import type {
  LoopGoalSummary,
  LoopInjectSummary,
  LoopOverview,
  LoopProposalSummary,
  LoopWorkSessionSummary,
} from '../../shared/core/types.ts'
import { truncate } from './truncate.ts'

export type { LoopOverview }

const MAX_TEXT = 160

function truncateText(value: unknown) {
  if (typeof value !== 'string') {
    return ''
  }
  const collapsed = value.replace(/\s+/g, ' ').trim()
  return collapsed.length > MAX_TEXT ? `${collapsed.slice(0, MAX_TEXT - 1)}…` : collapsed
}

function stringList(value: unknown) {
  if (!Array.isArray(value)) {
    return []
  }

  const result: string[] = []
  for (const entry of value) {
    if (typeof entry === 'string') {
      result.push(entry)
    }
  }
  return result
}

// 終了済み作業 session の根拠（workEvidence）を表示用サマリにする。workEvidence が無ければ null。
// verification の method / result は切り詰め + redaction し、target の value・reportRef の本文は持たせない。
function workSessionSummary(inject: Record<string, unknown>) {
  const evidence = inject.workEvidence
  if (!isRecord(evidence)) {
    return null
  }
  const verification = isRecord(evidence.verification) ? evidence.verification : {}
  const status = nullableString(verification.status)
  return {
    key: String(inject.key ?? ''),
    requestId: nullableString(inject.requestId),
    decision: String(inject.decision ?? ''),
    patrolGoalKey: nullableString(inject.patrolGoalKey),
    goalKeys: stringList(inject.goalKeys),
    outcome: nullableString(evidence.outcome) ?? nullableString(inject.workOutcome) ?? '',
    startedAt: nullableString(evidence.startedAt),
    finishedAt: nullableString(evidence.finishedAt),
    durationMs: typeof evidence.durationMs === 'number' ? evidence.durationMs : null,
    attempts: typeof evidence.attempts === 'number' ? evidence.attempts : null,
    targetKind:
      (isRecord(evidence.target) ? nullableString(evidence.target.kind) : null) ?? 'unknown',
    hasReportRef: isRecord(evidence.reportRef),
    verificationStatus: status ?? 'unknown',
    verificationMethod:
      status === 'passed' || status === 'failed'
        ? truncate(redactSecrets(String(verification.method ?? '')), MAX_TEXT) || null
        : null,
    verificationResult:
      status === 'passed' || status === 'failed'
        ? truncate(redactSecrets(String(verification.result ?? '')), MAX_TEXT) || null
        : status === 'unknown'
          ? truncate(redactSecrets(String(verification.reason ?? '')), MAX_TEXT) || null
          : null,
  } satisfies LoopWorkSessionSummary
}

function nullableString(value: unknown) {
  return typeof value === 'string' ? value : null
}

// 人や agent が書いた文。key や依頼 ID は、伏せると操作の対象を示せなくなるので通さない
function nullableText(value: unknown) {
  return typeof value === 'string' ? redactSecrets(value) : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function goalSummary(goal: Record<string, unknown>) {
  return {
    key: truncateText(goal.key),
    status: truncateText(goal.status),
    objective: nullableText(goal.objective) ?? '',
    scope: stringList(goal.scope).map(redactSecrets),
    constraints: stringList(goal.constraints).map(redactSecrets),
    createdAt: nullableString(goal.createdAt),
    updatedAt: nullableString(goal.updatedAt),
    reviewAt: nullableString(goal.reviewAt),
    lastPatrolAt: nullableString(goal.lastPatrolAt),
  } satisfies LoopGoalSummary
}

// 返り値の型を書かずに、loopOverview の各 return を LoopOverview にそろえる
function asLoopOverview(overview: LoopOverview) {
  return overview
}

// proposal の永続 status は open / resolved。期限切れは expiresAt から算出する。
// 「承認待ち」は期限内の open。"pending" は inject の語彙で proposal には存在しない
function summarizePendingProposals(
  proposals: Record<string, unknown>[],
  goalsByKey: Map<string, Record<string, unknown>>,
  now: number,
) {
  return proposals
    .filter((proposal) => {
      const expiresAt =
        typeof proposal.expiresAt === 'string' ? Date.parse(proposal.expiresAt) : Number.NaN
      return (
        proposal.status === 'open' &&
        (typeof proposal.context === 'object' &&
        proposal.context !== null &&
        'questions' in proposal.context &&
        Array.isArray(proposal.context.questions)
          ? proposal.context.questions
          : []
        ).some((question) => {
          return (
            typeof question === 'object' &&
            question !== null &&
            'status' in question &&
            question.status === 'active'
          )
        }) &&
        (!Number.isFinite(expiresAt) || expiresAt > now)
      )
    })
    .map((proposal) => {
      const goalKeys = stringList(proposal.goalKeys)
      return {
        key: String(proposal.key ?? ''),
        decision: String(proposal.decision ?? ''),
        reason: nullableText(proposal.reason) ?? '',
        goalKeys,
        goals: [...new Set(goalKeys)].flatMap((key) => {
          const goal = goalsByKey.get(key)
          return goal === undefined ? [] : [goalSummary(goal)]
        }),
        status: String(proposal.status ?? ''),
        createdAt: nullableString(proposal.createdAt),
        updatedAt: nullableString(proposal.updatedAt),
        lastReminderAt: nullableString(proposal.lastReminderAt),
        reminders: typeof proposal.reminders === 'number' ? proposal.reminders : null,
        expiresAt: nullableString(proposal.expiresAt),
        evidenceOccurrenceKeys: stringList(proposal.evidenceOccurrenceKeys),
      } satisfies LoopProposalSummary
    })
}

// 作業 session の集計は全 injectRequest を対象にする（表示用 injectRequests は未解決のみ）。
// 配送状態とは分けて数える。startedAt があり workOutcome が未記録のものだけ running、
// workOutcome が未記録は成功としない（CLI の loop status と同一の判定）。
function countWorkerSessions(injects: Record<string, unknown>[]) {
  return injects.reduce<{ running: number; finished: number; noRecord: number }>(
    (counts, inject) => {
      if (typeof inject.workOutcome === 'string') {
        return { ...counts, finished: counts.finished + 1 }
      }
      // 実行直前の確認で止めた依頼は、以前の版が残した startedAt があっても実行中ではない
      if (
        typeof inject.startedAt === 'string' &&
        inject.status !== 'blocked' &&
        inject.status !== 'awaiting_verification'
      ) {
        return { ...counts, running: counts.running + 1 }
      }
      return { ...counts, noRecord: counts.noRecord + 1 }
    },
    { running: 0, finished: 0, noRecord: 0 },
  )
}

// inject の status 語彙は pending / injected / failed（araya 側 LOOP_INJECT_STATUSES）。
// 未解決 = まだ main 会話へ届いていない（pending か failed）。"resolved" は proposal の語彙
function summarizeInjectRequests(
  injects: Record<string, unknown>[],
  goalsByKey: Map<string, Record<string, unknown>>,
  proposalsByKey: Map<string, Record<string, unknown>>,
) {
  return injects
    .filter((inject) => {
      return inject.status === 'pending' || inject.status === 'failed'
    })
    .slice(-10)
    .map((inject) => {
      const proposalKey = nullableString(inject.proposalKey)
      const patrolGoalKey = nullableString(inject.patrolGoalKey)
      const proposal = proposalKey ? proposalsByKey.get(proposalKey) : undefined
      const patrolGoal = patrolGoalKey ? goalsByKey.get(patrolGoalKey) : undefined
      const goalKeys = stringList(inject.goalKeys)
      const relatedGoalKeys = new Set(goalKeys)
      if (patrolGoalKey !== null) {
        relatedGoalKeys.add(patrolGoalKey)
      }
      return {
        key: String(inject.key ?? ''),
        status: String(inject.status ?? ''),
        decision: String(inject.decision ?? ''),
        injectedAt: nullableString(inject.injectedAt),
        proposalKey,
        patrolGoalKey,
        goalKeys,
        authorizedBy: nullableString(inject.authorizedBy),
        authorizedAt: nullableString(inject.authorizedAt),
        requestId: nullableString(inject.requestId),
        createdAt: nullableString(inject.createdAt),
        updatedAt: nullableString(inject.updatedAt),
        attempts: typeof inject.attempts === 'number' ? inject.attempts : null,
        lastError: nullableText(inject.lastError),
        deliveredEvidenceKey: nullableString(inject.deliveredEvidenceKey),
        startedAt: nullableString(inject.startedAt),
        workOutcome: nullableString(inject.workOutcome),
        proposalReason: nullableText(proposal?.reason),
        proposalEvidenceOccurrenceKeys: proposal ? stringList(proposal.evidenceOccurrenceKeys) : [],
        goals: [...relatedGoalKeys].flatMap((key) => {
          const goal = goalsByKey.get(key)
          return goal === undefined ? [] : [goalSummary(goal)]
        }),
        patrolGoal: patrolGoal ? goalSummary(patrolGoal) : null,
      } satisfies LoopInjectSummary
    })
}

export function loopOverview(statePath: string, now = Date.now(), goalEditingEnabled = true) {
  const emptyWarnings: string[] = []
  if (!existsSync(statePath)) {
    return asLoopOverview({
      statePath,
      available: false,
      goalEditingEnabled,
      settings: { enabled: null, mode: null, tickMinutes: null, maxRunsPerDay: null },
      loop: { consecutiveFailures: null, failureCooldownUntil: null, observationCount: 0 },
      goals: [],
      pendingProposals: [],
      recentRuns: { count: 0, lastRunAt: null },
      injectRequests: [],
      recentWorkSessions: [],
      workerSessions: { running: 0, finished: 0, noRecord: 0 },
      warnings: [`loop state.json が見つかりません: ${statePath}`],
    })
  }
  let raw: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(readFileSync(statePath, 'utf8'))
    if (!isRecord(parsed)) {
      throw new Error('loop state.json must contain an object')
    }
    raw = parsed
  } catch (error) {
    // JSON.parse の SyntaxError は、読めなかった箇所の前後の文字を message に含む
    emptyWarnings.push(
      `loop state.json を読めません: ${
        error instanceof SyntaxError
          ? 'JSON の形式が正しくありません'
          : error instanceof Error
            ? error.message
            : String(error)
      }`,
    )
    return asLoopOverview({
      statePath,
      available: false,
      goalEditingEnabled,
      settings: { enabled: null, mode: null, tickMinutes: null, maxRunsPerDay: null },
      loop: { consecutiveFailures: null, failureCooldownUntil: null, observationCount: 0 },
      goals: [],
      pendingProposals: [],
      recentRuns: { count: 0, lastRunAt: null },
      injectRequests: [],
      recentWorkSessions: [],
      workerSessions: { running: 0, finished: 0, noRecord: 0 },
      warnings: emptyWarnings,
    })
  }

  const settings = isRecord(raw.settings) ? raw.settings : {}
  const loop = isRecord(raw.loop) ? raw.loop : {}
  const goals = Array.isArray(raw.goals) ? raw.goals.filter(isRecord) : []
  const proposals = Array.isArray(raw.proposals) ? raw.proposals.filter(isRecord) : []
  const runs = Array.isArray(raw.runs) ? raw.runs.filter(isRecord) : []
  const injects = Array.isArray(raw.injectRequests) ? raw.injectRequests.filter(isRecord) : []
  const goalsByKey = new Map(
    goals.map((goal) => {
      return [String(goal.key ?? ''), goal]
    }),
  )

  const lastRunAt = runs.length > 0 ? runs[runs.length - 1]?.updatedAt : null
  const lastRun = runs.length > 0 ? runs[runs.length - 1] : undefined

  return asLoopOverview({
    statePath,
    available: true,
    goalEditingEnabled,
    settings: {
      enabled: typeof settings.enabled === 'boolean' ? settings.enabled : null,
      mode: typeof settings.mode === 'string' ? settings.mode : null,
      tickMinutes: typeof settings.tickMinutes === 'number' ? settings.tickMinutes : null,
      maxRunsPerDay: typeof settings.maxRunsPerDay === 'number' ? settings.maxRunsPerDay : null,
    },
    loop: {
      consecutiveFailures:
        typeof loop.consecutiveFailures === 'number' ? loop.consecutiveFailures : null,
      failureCooldownUntil:
        typeof loop.failureCooldownUntil === 'number' && loop.failureCooldownUntil > now
          ? loop.failureCooldownUntil
          : null,
      observationCount: Array.isArray(loop.observations) ? loop.observations.length : 0,
    },
    goals: goals.map((goal) => {
      return goalSummary(goal)
    }),
    pendingProposals: summarizePendingProposals(proposals, goalsByKey, now),
    recentRuns: {
      count: runs.length,
      lastRunAt:
        typeof lastRun?.updatedAt === 'string'
          ? lastRun.updatedAt
          : typeof lastRunAt === 'string'
            ? lastRunAt
            : null,
    },
    injectRequests: summarizeInjectRequests(
      injects,
      goalsByKey,
      new Map(
        proposals.map((proposal) => {
          return [String(proposal.key ?? ''), proposal]
        }),
      ),
    ),
    // 終了済み作業 session の根拠は未解決 injectRequests とは別に直近 10 件出す（workEvidence 無しは成功としない）
    recentWorkSessions: injects
      .flatMap((inject) => {
        const summary = workSessionSummary(inject)
        return summary === null ? [] : [summary]
      })
      .slice(-10),
    workerSessions: countWorkerSessions(injects),
    warnings: [],
  })
}
