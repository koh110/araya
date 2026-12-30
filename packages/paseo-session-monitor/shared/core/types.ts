/**
 * client / shared / server から共有する型のみのモジュール。
 *
 * Paseo の plugin build は shared bundle に node 組み込みモジュール
 * (node:sqlite / node:fs 等) を含められないため、実装
 * (server/core/agent-db.ts・server/core/loop-overview.ts) が返すデータを
 * ここに切り出してある。実行時 import は禁止。
 */
import type { SessionState } from './classify.ts'

/** Loop の作業 session が、どの依頼のどの goal の作業か。 */
export type SessionLoopWork = {
  /** 作業を始めた依頼の ID。Loop 概況の requestId と一致する。 */
  readonly requestId: string
  /** patrol: goal の巡査 / answer: 判断待ちへの回答を受けた作業 / proposal: 承認された提案の作業 */
  readonly kind: 'patrol' | 'answer' | 'proposal'
  /** 対象の goal。記録が無ければ空。 */
  readonly goalKeys: string[]
}

export type SessionSummary = {
  readonly conversationId: number
  readonly role: 'main' | 'child'
  /** child session の名前 (reporter task の input.name)。main は null。 */
  readonly name: string | null
  /** child session の親 (main) conversation id。main は null。 */
  readonly parentConversationId: number | null
  readonly state: SessionState
  /** 最終 entry の書き込み時刻 (epoch ms)。entry が無ければ null。 */
  readonly lastActivityAt: number | null
  readonly activeTaskCount: number
  readonly waitingTaskCount: number
  readonly terminalTaskCount: number
  /** Loop の作業 session でない、または依頼を確認できなければ null。 */
  readonly loopWork: SessionLoopWork | null
}

export type TailEntryKind =
  | 'assistant'
  | 'user'
  | 'tool-result'
  | 'compaction'
  | 'reset'
  | 'system'
  | 'unknown'

export type TailEntry = {
  readonly entryId: number
  readonly conversationId: number
  readonly timestamp: number | null
  readonly kind: TailEntryKind
  /** redaction 済み・切り詰め済みの要約。 */
  readonly summary: string
  readonly toolName: string | null
  readonly isError: boolean | null
}

export type LoopGoalSummary = {
  readonly key: string
  readonly status: string
  readonly objective: string
  readonly scope: string[]
  readonly constraints: string[]
  readonly createdAt: string | null
  readonly updatedAt: string | null
  readonly reviewAt: string | null
  readonly lastPatrolAt: string | null
}

export type LoopProposalSummary = {
  readonly key: string
  readonly decision: string
  readonly reason: string
  readonly goalKeys: string[]
  readonly goals: LoopGoalSummary[]
  readonly status: string
  readonly createdAt: string | null
  readonly updatedAt: string | null
  readonly lastReminderAt: string | null
  readonly reminders: number | null
  readonly expiresAt: string | null
  readonly evidenceOccurrenceKeys: string[]
}

export type LoopInjectSummary = {
  readonly key: string
  readonly status: string
  readonly decision: string
  readonly injectedAt: string | null
  readonly proposalKey: string | null
  readonly patrolGoalKey: string | null
  readonly goalKeys: string[]
  readonly authorizedBy: string | null
  readonly authorizedAt: string | null
  readonly requestId: string | null
  readonly createdAt: string | null
  readonly updatedAt: string | null
  readonly attempts: number | null
  readonly lastError: string | null
  readonly deliveredEvidenceKey: string | null
  /** 作業 session の開始時刻。未記録は null（配送状態とは分ける）。 */
  readonly startedAt: string | null
  /** 作業 session の完了の根拠。未記録は null で、成功としない。 */
  readonly workOutcome: string | null
  readonly proposalReason: string | null
  readonly proposalEvidenceOccurrenceKeys: string[]
  /** requestの関連Goalと、別参照のpatrol Goalを重複なく含む全文とmetadata。 */
  readonly goals: LoopGoalSummary[]
  readonly patrolGoal: LoopGoalSummary | null
}

/**
 * 終了した作業 session の根拠サマリ（Issue #91）。workEvidence を短い表示用に整形したもの。
 * verification の method / result は 160 文字に切り、秘密らしき値は redaction 済み。
 * target.value / reportRef の本文は持たない（kind と有無だけ）。
 */
export type LoopWorkSessionSummary = {
  readonly key: string
  readonly requestId: string | null
  readonly decision: string
  /** goal の巡査なら対象の goal。巡査の decision は noop になる。 */
  readonly patrolGoalKey: string | null
  readonly goalKeys: string[]
  readonly outcome: string
  readonly startedAt: string | null
  readonly finishedAt: string | null
  readonly durationMs: number | null
  readonly attempts: number | null
  readonly targetKind: string
  readonly hasReportRef: boolean
  readonly verificationStatus: string
  readonly verificationMethod: string | null
  readonly verificationResult: string | null
}

export type LoopOverview = {
  readonly statePath: string
  readonly available: boolean
  readonly goalEditingEnabled: boolean
  readonly settings: {
    readonly enabled: boolean | null
    readonly mode: string | null
    readonly tickMinutes: number | null
    readonly maxRunsPerDay: number | null
  }
  readonly loop: {
    readonly consecutiveFailures: number | null
    readonly failureCooldownUntil: number | null
    readonly observationCount: number
  }
  readonly goals: LoopGoalSummary[]
  readonly pendingProposals: LoopProposalSummary[]
  readonly recentRuns: { readonly count: number; readonly lastRunAt: string | null }
  readonly injectRequests: LoopInjectSummary[]
  /** workEvidence を持つ終了済み作業 session（直近 10 件）。未解決の injectRequests とは別。 */
  readonly recentWorkSessions: LoopWorkSessionSummary[]
  /** 全 injectRequest を配送状態とは別に数えた作業 session の集計。 */
  readonly workerSessions: {
    readonly running: number
    readonly finished: number
    readonly noRecord: number
  }
  readonly warnings: string[]
}
