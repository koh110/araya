import { defineRpc } from '@getpaseo/plugin'
import { z } from 'zod'

export const INBOX_TEXT_LIMIT = 60_000

const permissionItemSchema = z.object({
  id: z.string(),
  kind: z.literal('permission'),
  agentId: z.string(),
  agentName: z.string(),
  permissionId: z.string(),
  permissionKind: z.string(),
  title: z.string(),
  description: z.string(),
  input: z.record(z.string(), z.unknown()).optional(),
  actions: z.array(
    z.object({ id: z.string(), label: z.string(), behavior: z.enum(['allow', 'deny']) }),
  ),
})

const decisionItemSchema = z.object({
  id: z.string(),
  kind: z.literal('decision'),
  scheduleId: z.string(),
  scheduleName: z.string(),
  runId: z.string(),
  agentId: z.string(),
  agentName: z.string(),
  decisionId: z.string(),
  title: z.string(),
  question: z.string(),
  context: z.string(),
  choices: z.array(z.object({ id: z.string(), label: z.string(), reply: z.string() })),
  allowFreeform: z.boolean(),
})

const agentDecisionItemSchema = z.object({
  id: z.string(),
  kind: z.literal('agent-decision'),
  agentId: z.string().optional(),
  agentName: z.string(),
  requestId: z.string(),
  title: z.string(),
  question: z.string(),
  context: z.string(),
  choices: z.array(z.object({ id: z.string(), label: z.string(), reply: z.string() })),
  createdAt: z.string(),
})

const workGroupDecisionItemSchema = z.object({
  id: z.string(),
  kind: z.literal('work-group-decision'),
  workGroupId: z.string(),
  revision: z.number().int().positive(),
  target: z.object({
    repository: z.string(),
    pullRequestUrl: z.string().nullable(),
    branch: z.string(),
    headSha: z.string(),
  }),
  questions: z
    .array(
      z.object({
        questionId: z.string(),
        question: z.string(),
        context: z.string(),
        allowFreeText: z.boolean(),
        choices: z.array(z.object({ id: z.string(), label: z.string(), meaning: z.string() })),
      }),
    )
    .min(1)
    .max(12),
  createdAt: z.string(),
})

const legacyItemSchema = z.object({
  id: z.string(),
  kind: z.literal('legacy-report'),
  scheduleId: z.string(),
  scheduleName: z.string(),
  runId: z.string(),
  agentId: z.string(),
  agentName: z.string(),
  output: z.string(),
})

const failedReportItemSchema = z.object({
  id: z.string(),
  kind: z.literal('failed-report'),
  scheduleId: z.string(),
  scheduleName: z.string(),
  runId: z.string(),
  agentId: z.string(),
  agentName: z.string(),
  error: z.string(),
  output: z.string().nullable(),
})

const newAgentReportItemSchema = z.object({
  id: z.string(),
  kind: z.literal('new-agent-report'),
  scheduleId: z.string(),
  scheduleName: z.string(),
  runId: z.string(),
  startedAt: z.string(),
  status: z.enum(['succeeded', 'failed']),
  output: z.string().max(INBOX_TEXT_LIMIT).nullable(),
  error: z.string().max(INBOX_TEXT_LIMIT).nullable(),
})

export const publishedResultItemSchema = z.object({
  id: z.string(),
  kind: z.literal('published-result'),
  source: z.object({ system: z.string(), type: z.enum(['cron', 'session']), id: z.string() }),
  execution: z.object({ id: z.string(), startedAt: z.string() }),
  result: z.object({
    status: z.enum(['completed', 'failed']),
    title: z.string(),
    body: z.string(),
  }),
  revision: z.number().int().positive(),
  updatedAt: z.string(),
})

export const inboxItemSchema = z.union([
  permissionItemSchema,
  decisionItemSchema,
  agentDecisionItemSchema,
  workGroupDecisionItemSchema,
  legacyItemSchema,
  failedReportItemSchema,
  newAgentReportItemSchema,
  publishedResultItemSchema,
])

export const listInboxRpc = defineRpc({
  name: 'confirmation-center.list',
  input: z.object({}),
  output: z.object({ items: z.array(inboxItemSchema), warnings: z.array(z.string()) }),
})

export const answerDecisionRpc = defineRpc({
  name: 'confirmation-center.answer',
  input: z.object({
    scheduleId: z.string(),
    runId: z.string(),
    agentId: z.string(),
    decisionId: z.string(),
    answer: z.string(),
  }),
  output: z.object({ sent: z.literal(true) }),
})

export const answerAgentDecisionRpc = defineRpc({
  name: 'confirmation-center.answer-agent-decision',
  input: z.object({ requestId: z.string(), answer: z.string() }),
  output: z.object({ answered: z.literal(true) }),
})

export const answerWorkGroupDecisionRpc = defineRpc({
  name: 'confirmation-center.answer-work-group',
  input: z.object({
    workGroupId: z.string().min(1).max(128),
    expectedRevision: z.number().int().positive(),
    answerRequestId: z.string().min(1).max(512),
    answers: z
      .array(
        z.object({
          questionId: z.string().min(1).max(128),
          choiceId: z.string().max(80).nullable(),
          text: z.string().max(2000).nullable(),
        }),
      )
      .min(1)
      .max(12),
  }),
  output: z.object({ answered: z.literal(true), answerSetId: z.string(), created: z.boolean() }),
})

export type AnswerWorkGroupDecisionInput = z.output<typeof answerWorkGroupDecisionRpc.input>

export const answerLegacyReportRpc = defineRpc({
  name: 'confirmation-center.answer-legacy-report',
  input: z.object({
    scheduleId: z.string(),
    runId: z.string(),
    agentId: z.string(),
    answer: z.string(),
  }),
  output: z.object({ sent: z.literal(true) }),
})

export const answerNewAgentReportRpc = defineRpc({
  name: 'confirmation-center.answer-new-agent-report',
  input: z.object({ scheduleId: z.string(), runId: z.string(), answer: z.string() }),
  output: z.object({ sent: z.literal(true), agentId: z.string() }),
})

export const dismissInboxItemRpc = defineRpc({
  name: 'confirmation-center.dismiss-item',
  input: z.object({ id: z.string(), revision: z.number().int().positive().optional() }),
  output: z.object({ dismissed: z.literal(true) }),
})

export const respondPermissionRpc = defineRpc({
  name: 'confirmation-center.respond-permission',
  input: z.object({
    agentId: z.string(),
    permissionId: z.string(),
    behavior: z.enum(['allow', 'deny']),
    selectedActionId: z.optional(z.string()),
    updatedInput: z.optional(z.record(z.string(), z.unknown())),
  }),
  output: z.object({ resolved: z.literal(true) }),
})

export type InboxItem = z.output<typeof inboxItemSchema>
