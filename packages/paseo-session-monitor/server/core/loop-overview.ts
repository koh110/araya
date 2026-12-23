/**
 * loop 概況の読み込み。
 *
 * loop の状態は `~/.araya/loop/state.json` に永続化される (stateFile は
 * packages/araya/src/config.ts で確定)。この checkout では loop.sqlite が
 * 存在しないため、state.json を正とする。読み取り専用で開き、書かない。
 */
import { readFileSync, existsSync } from 'node:fs'
import type {
  LoopGoalSummary,
  LoopInjectSummary,
  LoopOverview,
  LoopProposalSummary,
} from '../../shared/core/types.ts'

export type { LoopOverview }

const MAX_TEXT = 160

function truncateText(value: unknown): string {
  if (typeof value !== 'string') {
    return ''
  }
  const collapsed = value.replace(/\s+/g, ' ').trim()
  return collapsed.length > MAX_TEXT ? `${collapsed.slice(0, MAX_TEXT - 1)}…` : collapsed
}

function stringList(value: unknown): string[] {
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

function nullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function goalSummary(goal: Record<string, unknown>): LoopGoalSummary {
  return {
    key: truncateText(goal.key),
    status: truncateText(goal.status),
    objective: typeof goal.objective === 'string' ? goal.objective : '',
    scope: stringList(goal.scope),
    constraints: stringList(goal.constraints),
    createdAt: nullableString(goal.createdAt),
    updatedAt: nullableString(goal.updatedAt),
    reviewAt: nullableString(goal.reviewAt),
    lastPatrolAt: nullableString(goal.lastPatrolAt),
  }
}

export function loopOverview(
  statePath: string,
  now = Date.now(),
  goalEditingEnabled = true,
): LoopOverview {
  const emptyWarnings: string[] = []
  if (!existsSync(statePath)) {
    return {
      statePath,
      available: false,
      goalEditingEnabled,
      settings: { enabled: null, mode: null, tickMinutes: null, maxRunsPerDay: null },
      loop: { consecutiveFailures: null, failureCooldownUntil: null, observationCount: 0 },
      goals: [],
      pendingProposals: [],
      recentRuns: { count: 0, lastRunAt: null },
      injectRequests: [],
      warnings: [`loop state.json が見つかりません: ${statePath}`],
    }
  }
  let raw: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(readFileSync(statePath, 'utf8'))
    if (!isRecord(parsed)) {
      throw new Error('loop state.json must contain an object')
    }
    raw = parsed
  } catch (error) {
    emptyWarnings.push(
      `loop state.json を読めません: ${error instanceof Error ? error.message : String(error)}`,
    )
    return {
      statePath,
      available: false,
      goalEditingEnabled,
      settings: { enabled: null, mode: null, tickMinutes: null, maxRunsPerDay: null },
      loop: { consecutiveFailures: null, failureCooldownUntil: null, observationCount: 0 },
      goals: [],
      pendingProposals: [],
      recentRuns: { count: 0, lastRunAt: null },
      injectRequests: [],
      warnings: emptyWarnings,
    }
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
  const proposalsByKey = new Map(
    proposals.map((proposal) => {
      return [String(proposal.key ?? ''), proposal]
    }),
  )

  // proposal の永続 status は open / resolved。期限切れは expiresAt から算出する。
  // 「承認待ち」は期限内の open。"pending" は inject の語彙で proposal には存在しない
  const pendingProposals: LoopProposalSummary[] = proposals
    .filter((proposal) => {
      const expiresAt =
        typeof proposal.expiresAt === 'string' ? Date.parse(proposal.expiresAt) : Number.NaN
      const questions =
        typeof proposal.context === 'object' &&
        proposal.context !== null &&
        'questions' in proposal.context &&
        Array.isArray(proposal.context.questions)
          ? proposal.context.questions
          : []
      const hasActiveQuestion = questions.some((question) => {
        return (
          typeof question === 'object' &&
          question !== null &&
          'status' in question &&
          question.status === 'active'
        )
      })
      return (
        proposal.status === 'open' &&
        hasActiveQuestion &&
        (!Number.isFinite(expiresAt) || expiresAt > now)
      )
    })
    .map((proposal) => {
      const goalKeys = stringList(proposal.goalKeys)
      const goals = [...new Set(goalKeys)].flatMap((key) => {
        const goal = goalsByKey.get(key)
        return goal === undefined ? [] : [goalSummary(goal)]
      })
      return {
        key: String(proposal.key ?? ''),
        decision: String(proposal.decision ?? ''),
        reason: typeof proposal.reason === 'string' ? proposal.reason : '',
        goalKeys,
        goals,
        status: String(proposal.status ?? ''),
        createdAt: nullableString(proposal.createdAt),
        updatedAt: nullableString(proposal.updatedAt),
        lastReminderAt: nullableString(proposal.lastReminderAt),
        reminders: typeof proposal.reminders === 'number' ? proposal.reminders : null,
        expiresAt: nullableString(proposal.expiresAt),
        evidenceOccurrenceKeys: stringList(proposal.evidenceOccurrenceKeys),
      }
    })

  const lastRunAt = runs.length > 0 ? runs[runs.length - 1]?.updatedAt : null
  const lastRun = runs.length > 0 ? runs[runs.length - 1] : undefined

  // inject の status 語彙は pending / injected / failed（araya 側 LOOP_INJECT_STATUSES）。
  // 未解決 = まだ main 会話へ届いていない（pending か failed）。"resolved" は proposal の語彙
  const injectSummaries: LoopInjectSummary[] = injects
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
      const relatedGoals = [...relatedGoalKeys].flatMap((key) => {
        const goal = goalsByKey.get(key)
        return goal === undefined ? [] : [goalSummary(goal)]
      })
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
        lastError: nullableString(inject.lastError),
        deliveredEvidenceKey: nullableString(inject.deliveredEvidenceKey),
        proposalReason: proposal && typeof proposal.reason === 'string' ? proposal.reason : null,
        proposalEvidenceOccurrenceKeys: proposal ? stringList(proposal.evidenceOccurrenceKeys) : [],
        goals: relatedGoals,
        patrolGoal: patrolGoal ? goalSummary(patrolGoal) : null,
      }
    })

  return {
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
    pendingProposals,
    recentRuns: {
      count: runs.length,
      lastRunAt:
        typeof lastRun?.updatedAt === 'string'
          ? lastRun.updatedAt
          : typeof lastRunAt === 'string'
            ? lastRunAt
            : null,
    },
    injectRequests: injectSummaries,
    warnings: [],
  }
}
