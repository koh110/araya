/**
 * server ↔ client で共有する RPC 定義。
 * @getpaseo/plugin の defineRpc + zod スキーマ (確認センター plugin と同 way)。
 */
import { defineRpc, defineSubscription } from '@getpaseo/plugin'
import { z } from 'zod'
import { DECISION_INBOX_DELIVERY_STATUSES } from '@araya/shared'
import type { SessionState } from './core/classify.ts'
import type {
  LoopGoalSummary,
  LoopInjectSummary,
  LoopOverview,
  LoopProposalSummary,
} from './core/types.ts'
import type { SessionSummary, TailEntry, TailEntryKind } from './core/types.ts'

const sessionStateSchema = z.enum(['running', 'waiting', 'idle', 'finished'])
const sessionRoleSchema = z.enum(['main', 'child'])
const tailEntryKindSchema = z.enum([
  'assistant',
  'user',
  'tool-result',
  'compaction',
  'reset',
  'system',
  'unknown',
])

export const decisionInboxItemSchema = z.object({
  id: z.string(),
  source: z.enum(['loop-proposal', 'goal-review', 'agent-decision', 'project-action']),
  sourceKey: z.string(),
  owner: z.string().nullable(),
  status: z.enum(['pending', 'stale']),
  title: z.string(),
  question: z.string(),
  context: z.string(),
  choices: z.array(z.object({ id: z.string(), label: z.string(), reply: z.string() })),
  createdAt: z.string(),
  updatedAt: z.string(),
  dueAt: z.string().nullable(),
  verificationStatus: z
    .enum(['verified', 'unavailable', 'unsupported', 'review_required'])
    .nullable()
    .optional(),
  lastAttemptAt: z.string().nullable().optional(),
  lastVerifiedAt: z.string().nullable().optional(),
  failureCode: z
    .enum([
      'timeout',
      'transport_error',
      'authentication_or_permission',
      'target_missing_or_inaccessible',
      'command_failed',
      'invalid_response',
      'unsupported_reference',
    ])
    .nullable()
    .optional(),
  executionStatus: z
    .enum(['pending', 'awaiting_verification', 'blocked', 'injected', 'failed'])
    .nullable()
    .optional(),
  goalKeys: z.array(z.string()),
  evidenceOccurrenceKeys: z.array(z.string()),
  questions: z
    .array(
      z.object({
        id: z.string(),
        number: z.number().int(),
        ask: z.string(),
        choices: z.array(z.object({ id: z.string(), meaning: z.string() })),
        answer: z
          .object({
            id: z.string(),
            choiceId: z.string().nullable(),
            text: z.string(),
            answeredAt: z.string(),
            supersedes: z.string().nullable(),
            delivery: z.object({
              status: z.enum(['pending', 'delivered', 'failed', 'superseded']),
              attempts: z.number().int(),
              deliveredAt: z.string().nullable(),
              lastError: z.string().nullable(),
              responseItemId: z.string().nullable(),
            }),
          })
          .nullable(),
      }),
    )
    .optional(),
})

// 全質問に回答して閉じた項目。未解決の項目（pending / stale）とは別の一覧に載り、status は answered になる
const decisionInboxAnsweredItemSchema = decisionInboxItemSchema.extend({
  status: z.literal('answered'),
})

export const decisionInboxSnapshotSchema = z.object({
  items: z.array(decisionInboxItemSchema),
  answered: z.array(decisionInboxAnsweredItemSchema).default([]),
  totalUnresolved: z.number().int().nonnegative(),
  nextCursor: z.string().nullable(),
  checkedAt: z.string(),
  complete: z.boolean(),
  sources: z.array(
    z.object({
      source: z.enum(['loop', 'agent-decision', 'project-action']),
      available: z.boolean(),
      checkedAt: z.string(),
      warnings: z.array(z.string()),
    }),
  ),
})
export type DecisionInboxSnapshot = z.infer<typeof decisionInboxSnapshotSchema>

export const workGroupDecisionItemSchema = z.object({
  id: z.string(),
  kind: z.literal('work-group-decision'),
  workGroupId: z.string().min(1).max(128),
  revision: z.number().int().positive(),
  target: z.object({
    repository: z.string().min(1).max(512),
    pullRequestUrl: z.string().max(2048).nullable(),
    branch: z.string().min(1).max(512),
    headSha: z.string().min(1).max(128),
  }),
  questions: z
    .array(
      z.object({
        questionId: z.string().min(1).max(128),
        question: z.string().max(1200),
        context: z.string().max(6000),
        allowFreeText: z.boolean(),
        choices: z
          .array(
            z.object({
              id: z.string().min(1).max(80),
              label: z.string().max(180),
              meaning: z.string().max(2000),
            }),
          )
          .max(12),
      }),
    )
    .min(1)
    .max(12),
  createdAt: z.string(),
})
export type WorkGroupDecisionItem = z.infer<typeof workGroupDecisionItemSchema>

export const workGroupDecisionListSnapshotSchema = z.object({
  available: z.boolean(),
  items: z.array(workGroupDecisionItemSchema),
  warnings: z.array(z.string()),
})
export type WorkGroupDecisionListSnapshot = z.infer<typeof workGroupDecisionListSnapshotSchema>

export const workGroupDecisionAnswerInputSchema = z.object({
  workGroupId: z
    .string()
    .min(1)
    .max(128)
    .refine((value) => {
      return new TextEncoder().encode(value).byteLength <= 128
    }),
  expectedRevision: z.number().int().positive(),
  answerRequestId: z
    .string()
    .min(1)
    .max(512)
    .refine((value) => {
      return new TextEncoder().encode(value).byteLength <= 512
    }),
  answers: z
    .array(
      z.object({
        questionId: z
          .string()
          .min(1)
          .max(128)
          .refine((value) => {
            return new TextEncoder().encode(value).byteLength <= 128
          }),
        choiceId: z
          .string()
          .max(80)
          .refine((value) => {
            return new TextEncoder().encode(value).byteLength <= 80
          })
          .nullable(),
        text: z
          .string()
          .max(16_000)
          .refine((value) => {
            return new TextEncoder().encode(value).byteLength <= 16_000
          })
          .nullable(),
      }),
    )
    .min(1)
    .max(12),
})
export type WorkGroupDecisionAnswerInput = z.infer<typeof workGroupDecisionAnswerInputSchema>

const decisionInboxArchivedAnsweredItemSchema = decisionInboxAnsweredItemSchema.refine((item) => {
  return item.source === 'loop-proposal' && item.questions === undefined
})

export const decisionInboxArchiveEntrySchema = z.object({
  item: z.union([
    decisionInboxItemSchema.refine((item) => {
      return item.status === 'stale' && item.source !== 'goal-review'
    }),
    decisionInboxArchivedAnsweredItemSchema,
  ]),
  archivedAt: z.string(),
})

export const decisionInboxArchiveSnapshotSchema = z.object({
  items: z.array(decisionInboxArchiveEntrySchema),
  totalArchived: z.number().int().nonnegative(),
  nextCursor: z.string().nullable(),
  checkedAt: z.string(),
})
export type DecisionInboxArchiveSnapshot = z.infer<typeof decisionInboxArchiveSnapshotSchema>

export const sessionSummarySchema = z.object({
  conversationId: z.number().int(),
  role: sessionRoleSchema,
  name: z.string().nullable(),
  parentConversationId: z.number().int().nullable(),
  state: sessionStateSchema,
  lastActivityAt: z.number().int().nullable(),
  activeTaskCount: z.number().int(),
  waitingTaskCount: z.number().int(),
  terminalTaskCount: z.number().int(),
  loopWork: z
    .object({
      requestId: z.string(),
      kind: z.enum(['patrol', 'answer', 'proposal']),
      goalKeys: z.array(z.string()),
    })
    .nullable(),
})

export const tailEntrySchema = z.object({
  entryId: z.number().int(),
  conversationId: z.number().int(),
  timestamp: z.number().int().nullable(),
  kind: tailEntryKindSchema,
  summary: z.string(),
  toolName: z.string().nullable(),
  isError: z.boolean().nullable(),
})

export const loopGoalSummarySchema = z.object({
  key: z.string(),
  status: z.string(),
  objective: z.string(),
  scope: z.array(z.string()),
  constraints: z.array(z.string()),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  reviewAt: z.string().nullable(),
  lastPatrolAt: z.string().nullable(),
})

export const loopProposalSummarySchema = z.object({
  key: z.string(),
  decision: z.string(),
  reason: z.string(),
  goalKeys: z.array(z.string()),
  goals: z.array(loopGoalSummarySchema),
  status: z.string(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  lastReminderAt: z.string().nullable(),
  reminders: z.number().int().nullable(),
  expiresAt: z.string().nullable(),
  evidenceOccurrenceKeys: z.array(z.string()),
})

export const loopInjectSummarySchema = z.object({
  key: z.string(),
  status: z.string(),
  decision: z.string(),
  injectedAt: z.string().nullable(),
  proposalKey: z.string().nullable(),
  patrolGoalKey: z.string().nullable(),
  goalKeys: z.array(z.string()),
  authorizedBy: z.string().nullable(),
  authorizedAt: z.string().nullable(),
  requestId: z.string().nullable(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  attempts: z.number().int().nullable(),
  lastError: z.string().nullable(),
  deliveredEvidenceKey: z.string().nullable(),
  startedAt: z.string().nullable(),
  workOutcome: z.string().nullable(),
  proposalReason: z.string().nullable(),
  proposalEvidenceOccurrenceKeys: z.array(z.string()),
  goals: z.array(loopGoalSummarySchema),
  patrolGoal: loopGoalSummarySchema.nullable(),
})

export const listSessionsRpc = defineRpc({
  name: 'session-monitor.list-sessions',
  input: z.object({}),
  output: z.object({
    sessions: z.array(sessionSummarySchema),
    total: z.number().int().nonnegative(),
    warnings: z.array(z.string()),
  }),
})

export const mainConversationHistoryRpc = defineRpc({
  name: 'session-monitor.main-conversation-history',
  input: z.object({
    conversationId: z.number().int().positive().optional(),
    instanceId: z.string().min(1).optional(),
    beforeEntryId: z.number().int().positive().optional(),
  }),
  output: z.object({
    conversationId: z.number().int().positive(),
    instanceId: z.string().min(1),
    entries: z.array(tailEntrySchema),
    hasMore: z.boolean(),
    warnings: z.array(z.string()),
  }),
})

export const mainConversationSubmitRpc = defineRpc({
  name: 'session-monitor.main-conversation-submit',
  input: z.object({
    conversationId: z.number().int().positive(),
    instanceId: z.string().min(1),
    requestId: z.string().min(1).max(128),
    content: z.string().min(1).max(32_000),
  }),
  output: z.object({ accepted: z.boolean() }),
})

/**
 * Main conversation の新着 entry を push する subscription。
 * server 側は Araya Bridge の conversation.watch を購読し、changed 通知のたびに
 * agent DB から cursor より新しい entry を読んで push する。
 * input の identity は履歴取得済みの cache 値を freeze して渡す (再購読防止)。
 * sinceEntryId は cache が持つ最大 entryId。省略時は server 側の最新 entryId を基準にする。
 */
export const mainConversationWatchRpc = defineSubscription({
  name: 'session-monitor.main-conversation-watch',
  input: z.object({
    conversationId: z.number().int().positive().optional(),
    instanceId: z.string().min(1).optional(),
    sinceEntryId: z.number().int().nonnegative().optional(),
  }),
  event: z.object({
    conversationId: z.number().int().positive(),
    instanceId: z.string().min(1),
    entries: z.array(tailEntrySchema),
    warnings: z.array(z.string()),
  }),
})

export const mainConversationStopRpc = defineRpc({
  name: 'session-monitor.main-conversation-stop',
  input: z.object({
    conversationId: z.number().int().positive(),
    instanceId: z.string().min(1),
  }),
  output: z.object({ stopped: z.literal(true) }),
})

export const sessionStopRpc = defineRpc({
  name: 'session-monitor.session-stop',
  input: z.object({
    conversationId: z.number().int().positive(),
    parentConversationId: z.number().int().positive(),
  }),
  output: z.object({ stopped: z.literal(true) }),
})

export const sessionSteerResultSchema = z.object({
  /** accepted 以外は送っていない。duplicate: 同じ内容を受付済み / stopping: 停止を要求済み */
  status: z.enum(['accepted', 'duplicate', 'finished', 'stopping', 'not_found']),
})

/** 実行中の作業 session へ追加の指示を送る。 */
export const sessionSteerRpc = defineRpc({
  name: 'session-monitor.session-steer',
  input: z.object({
    conversationId: z.number().int().positive(),
    parentConversationId: z.number().int().positive(),
    content: z.string().min(1).max(32_000),
  }),
  output: sessionSteerResultSchema,
})

export const tailSessionRpc = defineRpc({
  name: 'session-monitor.tail-session',
  input: z.object({
    conversationId: z.number().int(),
    limit: z.number().int().positive().max(200).optional(),
    beforeEntryId: z.number().int().positive().optional(),
  }),
  output: z.object({
    entries: z.array(tailEntrySchema),
    warnings: z.array(z.string()),
  }),
})

export const tailEntryTextRpc = defineRpc({
  name: 'session-monitor.tail-entry-text',
  input: z.object({
    conversationId: z.number().int().positive(),
    entryId: z.number().int().positive(),
  }),
  output: z.object({
    text: z.string().nullable(),
    warnings: z.array(z.string()),
  }),
})

export const loopOverviewRpc = defineRpc({
  name: 'session-monitor.loop-overview',
  input: z.object({}),
  output: z.object({
    overview: z.object({
      statePath: z.string(),
      available: z.boolean(),
      goalEditingEnabled: z.boolean(),
      settings: z.object({
        enabled: z.boolean().nullable(),
        mode: z.string().nullable(),
        tickMinutes: z.number().nullable(),
        maxRunsPerDay: z.number().nullable(),
      }),
      loop: z.object({
        consecutiveFailures: z.number().nullable(),
        failureCooldownUntil: z.number().nullable(),
        observationCount: z.number().int(),
      }),
      goals: z.array(loopGoalSummarySchema),
      pendingProposals: z.array(loopProposalSummarySchema),
      recentRuns: z.object({
        count: z.number().int(),
        lastRunAt: z.string().nullable(),
      }),
      injectRequests: z.array(loopInjectSummarySchema),
      recentWorkSessions: z.array(
        z.object({
          key: z.string(),
          requestId: z.string().nullable(),
          decision: z.string(),
          patrolGoalKey: z.string().nullable(),
          goalKeys: z.array(z.string()),
          outcome: z.string(),
          startedAt: z.string().nullable(),
          finishedAt: z.string().nullable(),
          durationMs: z.number().int().nullable(),
          attempts: z.number().int().nullable(),
          targetKind: z.string(),
          hasReportRef: z.boolean(),
          verificationStatus: z.string(),
          verificationMethod: z.string().nullable(),
          verificationResult: z.string().nullable(),
        }),
      ),
      workerSessions: z.object({
        running: z.number().int(),
        finished: z.number().int(),
        noRecord: z.number().int(),
      }),
      warnings: z.array(z.string()),
    }),
  }),
})

export const decisionInboxRpc = defineRpc({
  name: 'session-monitor.decision-inbox',
  input: z.object({
    cursor: z.string().max(4096).nullable().optional(),
    limit: z.number().int().positive().max(20).optional(),
  }),
  output: z.object({ snapshot: decisionInboxSnapshotSchema }),
})

export const decisionWorkGroupListRpc = defineRpc({
  name: 'session-monitor.decision-work-groups-list',
  input: z.object({}),
  output: workGroupDecisionListSnapshotSchema,
})

export const decisionWorkGroupAnswerRpc = defineRpc({
  name: 'session-monitor.decision-work-groups-answer',
  input: workGroupDecisionAnswerInputSchema,
  output: z.object({
    answered: z.literal(true),
    answerSetId: z.string().min(1),
    created: z.boolean(),
  }),
})

export const decisionInboxArchiveListRpc = defineRpc({
  name: 'session-monitor.decision-inbox-archive-list',
  input: z.object({
    cursor: z.string().max(4096).nullable().optional(),
    limit: z.number().int().positive().max(20).optional(),
  }),
  output: z.object({ snapshot: decisionInboxArchiveSnapshotSchema }),
})

export const decisionInboxArchiveItemRpc = defineRpc({
  name: 'session-monitor.decision-inbox-archive',
  input: z.object({
    itemId: z
      .string()
      .min(1)
      .max(512)
      .refine((value) => {
        return new TextEncoder().encode(value).byteLength <= 512
      }),
  }),
  output: z.object({ archived: z.literal(true) }),
})

export const decisionInboxAnswerRpc = defineRpc({
  name: 'session-monitor.decision-inbox-answer',
  input: z.object({
    itemId: z.string().min(1).max(512),
    questionId: z.string().min(1).max(512),
    choiceId: z.string().nullable(),
    text: z.string().max(4000),
    correctsAnswerId: z.string().nullable(),
    requestId: z.string().min(1).max(160),
  }),
  output: z.object({
    answerId: z.string(),
    deliveryStatus: z.enum(DECISION_INBOX_DELIVERY_STATUSES),
  }),
})

const MAX_LOOP_STATE_JSON_RPC_CHARS = 5 * 1024 * 1024
const loopStateJsonRevisionSchema = z.string().regex(/^[0-9a-f]{64}$/u)

export const loopStateJsonReadRpc = defineRpc({
  name: 'session-monitor.read-loop-state-json',
  input: z.object({}),
  output: z.object({
    json: z.string().max(MAX_LOOP_STATE_JSON_RPC_CHARS),
    revision: loopStateJsonRevisionSchema,
  }),
})

export const loopStateJsonWriteRpc = defineRpc({
  name: 'session-monitor.write-loop-state-json',
  input: z.object({
    json: z.string().max(MAX_LOOP_STATE_JSON_RPC_CHARS),
    expectedRevision: loopStateJsonRevisionSchema,
  }),
  output: z.object({ revision: loopStateJsonRevisionSchema }),
})
export type LoopStateJsonSnapshot = z.infer<(typeof loopStateJsonReadRpc)['output']>

const MAX_LOOP_REVIEW_AT_INPUT_BYTES = 64

// 画面で伏せた文を、そのまま保存してはならない。伏せ字は元の秘密を失わせるので、保存すれば戻らない
const REDACTED_MARKER = '[REDACTED]'
function isNotRedacted(value: string) {
  return !value.includes(REDACTED_MARKER)
}

const loopGoalUpdateInputSchema = z
  .object({
    key: z.string().min(1).max(64),
    objective: z
      .string()
      .min(1)
      .max(1_500)
      .refine((value) => {
        return value.trim() !== ''
      })
      .refine(isNotRedacted, {
        message: '伏せ字を含む文は保存できません。元の文を入力してください。',
      })
      .optional(),
    scope: z
      .array(
        z
          .string()
          .min(1)
          .max(200)
          .refine((value) => {
            return value.trim() !== ''
          })
          .refine(isNotRedacted, {
            message: '伏せ字を含む文は保存できません。元の文を入力してください。',
          }),
      )
      .max(12)
      .optional(),
    constraints: z
      .array(
        z
          .string()
          .min(1)
          .max(300)
          .refine((value) => {
            return value.trim() !== ''
          })
          .refine(isNotRedacted, {
            message: '伏せ字を含む文は保存できません。元の文を入力してください。',
          }),
      )
      .max(12)
      .optional(),
    reviewAt: z
      .string()
      .refine((value) => {
        return new TextEncoder().encode(value).byteLength <= MAX_LOOP_REVIEW_AT_INPUT_BYTES
      })
      .refine((value) => {
        const trimmed = value.trim()
        return trimmed === '' || trimmed.toLowerCase() === 'none' || isLoopReviewAt(trimmed)
      })
      .nullable()
      .optional(),
  })
  .refine(
    (value) => {
      return Object.keys(value).some((key) => {
        return key !== 'key'
      })
    },
    {
      message: '変更するGoal項目がありません。',
    },
  )
  .refine(isLoopGoalUpdateWithinTransportLimits, {
    message: 'Loop goal の更新内容が Araya Bridge の上限を超えています。',
  })

const MAX_LOOP_GOAL_OPTION_BYTES = 16 * 1024
const MAX_LOOP_GOAL_FRAME_BYTES = 32 * 1024
const SAMPLE_REQUEST_ID = '00000000-0000-0000-0000-000000000000'

type LoopGoalUpdateTransportInput = {
  key: string
  objective?: string
  scope?: string[]
  constraints?: string[]
  reviewAt?: string | null
}

type LoopGoalTransportError = { field: keyof LoopGoalEditorFields; message: string }

function loopGoalUpdateTransportError(value: LoopGoalUpdateTransportInput) {
  const options: Record<string, string> = { key: value.key }
  if (value.objective !== undefined) {
    options.objective = value.objective
  }
  if (value.scope !== undefined) {
    options.scope = JSON.stringify(value.scope)
  }
  if (value.constraints !== undefined) {
    options.constraint = JSON.stringify(value.constraints)
  }
  if (value.reviewAt !== undefined) {
    options['review-at'] = value.reviewAt ?? 'none'
  }
  for (const [name, option] of Object.entries(options)) {
    const optionBytes = new TextEncoder().encode(option).byteLength
    if (name === 'review-at' && optionBytes > MAX_LOOP_REVIEW_AT_INPUT_BYTES) {
      return {
        field: 'reviewAt',
        message: 'レビュー期限は前後の空白を含めてUTF-8の64 byte以内で入力してください。',
      } satisfies LoopGoalTransportError
    }
    if (optionBytes > MAX_LOOP_GOAL_OPTION_BYTES) {
      const field = name === 'scope' ? 'scope' : name === 'constraint' ? 'constraints' : 'objective'
      return {
        field,
        message: `${field} の JSON は Araya Bridge の16 KiB上限を超えています。`,
      } satisfies LoopGoalTransportError
    }
  }
  const { byteLength } = new TextEncoder().encode(
    `${JSON.stringify({
      version: 1,
      id: SAMPLE_REQUEST_ID,
      op: 'control.execute',
      requestId: SAMPLE_REQUEST_ID,
      commandName: 'loop',
      subcommandGroup: 'goal',
      subcommand: 'update',
      requiredCapability: 'loop.goal.update.receipt.v1',
      options,
    })}\n`,
  )
  if (byteLength > MAX_LOOP_GOAL_FRAME_BYTES) {
    return {
      field: 'constraints',
      message: 'Loop goal の更新内容が Araya Bridge の32 KiB上限を超えています。',
    } satisfies LoopGoalTransportError
  }
  return null
}

function isLoopGoalUpdateWithinTransportLimits(value: LoopGoalUpdateTransportInput) {
  return loopGoalUpdateTransportError(value) === null
}

export const loopGoalUpdateRpc = defineRpc({
  name: 'session-monitor.update-loop-goal',
  input: loopGoalUpdateInputSchema,
  output: z.object({ updated: z.literal(true) }),
})

const loopGoalIdentitySchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u)
const loopGoalDeletionRevisionSchema = z.string().regex(/^[0-9a-f]{64}$/u)
const loopGoalKeySchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u)
export const loopGoalDeletionPreviewSchema = z.object({
  goal: loopGoalSummarySchema.extend({
    identity: loopGoalIdentitySchema,
    status: z.enum(['active', 'paused', 'retired']),
  }),
  revision: loopGoalDeletionRevisionSchema,
})
const loopGoalPurgeReferencesSchema = z.object({
  runs: z.number().int().nonnegative(),
  proposals: z.number().int().nonnegative(),
  injectRequests: z.number().int().nonnegative(),
  pendingInjectRequests: z.number().int().nonnegative(),
  injectedDeliveries: z.number().int().nonnegative(),
})

/** Goal を一時停止・再開する。CLI の araya loop goal pause / resume と同じ処理を使う。 */
export const loopGoalSwitchRpc = defineRpc({
  name: 'session-monitor.switch-loop-goal',
  input: z.object({ key: loopGoalKeySchema, action: z.enum(['pause', 'resume']) }),
  output: z.object({ status: z.enum(['active', 'paused']) }),
})
export type LoopGoalSwitchInput = z.infer<typeof loopGoalSwitchRpc.input>
export type LoopGoalSwitchStatus = z.infer<typeof loopGoalSwitchRpc.output>['status']

export const loopGoalDeletePrepareRpc = defineRpc({
  name: 'session-monitor.prepare-loop-goal-deletion',
  input: z.object({ key: loopGoalKeySchema }),
  output: loopGoalDeletionPreviewSchema,
})

const loopGoalDeleteExpectationSchema = z.object({
  key: loopGoalKeySchema,
  identity: loopGoalIdentitySchema,
  revision: loopGoalDeletionRevisionSchema,
})
export type LoopGoalDeleteExpectation = z.infer<typeof loopGoalDeleteExpectationSchema>
export type LoopGoalDeletionPreview = z.infer<typeof loopGoalDeletionPreviewSchema>

export const loopGoalDeleteRetireRpc = defineRpc({
  name: 'session-monitor.retire-loop-goal',
  input: loopGoalDeleteExpectationSchema,
  output: z.object({ retired: z.literal(true) }),
})

export const loopGoalDeletePurgeRpc = defineRpc({
  name: 'session-monitor.purge-loop-goal',
  input: loopGoalDeleteExpectationSchema,
  output: z.object({
    purged: z.literal(true),
    references: loopGoalPurgeReferencesSchema,
  }),
})

export type LoopGoalEditorFields = {
  objective: string
  scope: string
  constraints: string
  reviewAt: string
}

export type LoopGoalEditorResult =
  | { success: true; input: LoopGoalUpdateInput }
  | { success: false; field: keyof LoopGoalEditorFields; message: string }

// 返り値の型を書かずに、各 return を LoopGoalEditorResult の文脈で型付けする
function asLoopGoalEditorResult(parse: () => LoopGoalEditorResult) {
  return parse()
}

export function parseLoopGoalEditorInput(key: string, fields: Partial<LoopGoalEditorFields>) {
  return asLoopGoalEditorResult(() => {
    const input: Record<string, unknown> = { key }
    for (const entry of [
      { field: 'scope', value: fields.scope, maxChars: 200 },
      { field: 'constraints', value: fields.constraints, maxChars: 300 },
    ] as const) {
      if (entry.value === undefined) {
        continue
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(entry.value)
      } catch {
        return {
          success: false,
          field: entry.field,
          message: `${entry.field} は文字列のJSON配列で入力してください。`,
        }
      }

      if (
        !Array.isArray(parsed) ||
        !parsed.every((value: unknown): value is string => {
          return typeof value === 'string'
        })
      ) {
        return {
          success: false,
          field: entry.field,
          message: `${entry.field} は文字列のJSON配列で入力してください。`,
        }
      }

      if (
        parsed.some((value) => {
          return value.trim() === ''
        })
      ) {
        return {
          success: false,
          field: entry.field,
          message: `${entry.field} は空白だけの値を含めず、最大12件で入力してください。`,
        }
      }
      if (
        parsed.length > 12 ||
        parsed.some((value) => {
          return value.length > entry.maxChars
        })
      ) {
        return {
          success: false,
          field: entry.field,
          message: `${entry.field} は最大12件、各${entry.maxChars}文字以内で入力してください。`,
        }
      }
      input[entry.field] = parsed
    }

    if (fields.objective !== undefined) {
      if (fields.objective.trim() === '' || fields.objective.length > 1_500) {
        return {
          success: false,
          field: 'objective',
          message: 'objective は1〜1,500文字で入力してください。',
        }
      }
      input.objective = fields.objective
    }

    if (fields.reviewAt !== undefined) {
      if (new TextEncoder().encode(fields.reviewAt).byteLength > MAX_LOOP_REVIEW_AT_INPUT_BYTES) {
        return {
          success: false,
          field: 'reviewAt',
          message: 'レビュー期限は前後の空白を含めてUTF-8の64 byte以内で入力してください。',
        }
      }
      const reviewAt = fields.reviewAt.trim()
      if (reviewAt !== '' && reviewAt.toLowerCase() !== 'none' && !isLoopReviewAt(reviewAt)) {
        return {
          success: false,
          field: 'reviewAt',
          message: 'レビュー期限は YYYY-MM-DD または ISO datetime で入力してください。',
        }
      }
      input.reviewAt = reviewAt === '' || reviewAt.toLowerCase() === 'none' ? null : reviewAt
    }

    if (Object.keys(input).length === 1) {
      return {
        success: false,
        field: 'objective',
        message: '変更する項目を入力してください。',
      }
    }

    const transportError = loopGoalUpdateTransportError({
      key,
      ...(typeof input.objective === 'string' ? { objective: input.objective } : {}),
      ...(Array.isArray(input.scope) &&
      input.scope.every((value) => {
        return typeof value === 'string'
      })
        ? { scope: input.scope }
        : {}),
      ...(Array.isArray(input.constraints) &&
      input.constraints.every((value) => {
        return typeof value === 'string'
      })
        ? { constraints: input.constraints }
        : {}),
      ...(typeof input.reviewAt === 'string' || input.reviewAt === null
        ? { reviewAt: input.reviewAt }
        : {}),
    })
    if (transportError !== null) {
      return { success: false, ...transportError }
    }

    const parsedInput = loopGoalUpdateInputSchema.safeParse(input)
    if (parsedInput.success) {
      return { success: true, input: parsedInput.data }
    }

    switch (parsedInput.error.issues[0]?.path[0]) {
      case 'scope':
        return {
          success: false,
          field: 'scope',
          message: 'scope は最大12件、各200文字以内で入力してください。',
        }
      case 'constraints':
        return {
          success: false,
          field: 'constraints',
          message: 'constraints は最大12件、各300文字以内で入力してください。',
        }
      case 'reviewAt':
        return {
          success: false,
          field: 'reviewAt',
          message: 'レビュー期限は YYYY-MM-DD または ISO datetime で入力してください。',
        }
      case 'objective':
        return {
          success: false,
          field: 'objective',
          message: 'objective は1〜1,500文字で入力してください。',
        }
      default:
        return {
          success: false,
          field: 'objective',
          message: '目標データが不正です。ダイアログを閉じて再読み込みしてください。',
        }
    }
  })
}

function isLoopReviewAt(value: string) {
  if (/^\d{4}-\d{2}-\d{2}$/u.test(value)) {
    return isValidCalendarDate(value)
  }
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value)
  ) {
    return false
  }
  return isValidCalendarDate(value.slice(0, 10)) && Number.isFinite(Date.parse(value))
}

function isValidCalendarDate(value: string) {
  const parsed = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

export type SessionStateType = SessionState
export type SessionSummaryType = SessionSummary
export type TailEntryType = TailEntry
export type TailEntryKindType = TailEntryKind
export type LoopOverviewType = LoopOverview
export type LoopGoalSummaryType = LoopGoalSummary
export type LoopProposalSummaryType = LoopProposalSummary
export type LoopInjectSummaryType = LoopInjectSummary
export type LoopGoalUpdateInput = z.infer<typeof loopGoalUpdateInputSchema>
export type SessionSteerStatus = z.infer<typeof sessionSteerResultSchema>['status']
export type MainConversationHistoryPage = z.infer<(typeof mainConversationHistoryRpc)['output']>
export type MainConversationWatchInput = z.infer<(typeof mainConversationWatchRpc)['input']>
export type MainConversationWatchEvent = z.infer<(typeof mainConversationWatchRpc)['event']>
