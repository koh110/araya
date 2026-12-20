import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile as readTextFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { test } from 'vite-plus/test'
import type { PluginHandlerContext, PluginServerContext } from '@getpaseo/plugin/server'
import { z } from 'zod'
import {
  answerAgentDecisionRpc,
  answerDecisionRpc,
  answerLegacyReportRpc,
  answerNewAgentReportRpc,
  answerWorkGroupDecisionRpc,
  dismissInboxItemRpc,
  inboxItemSchema,
  listInboxRpc,
  respondPermissionRpc,
} from '../shared/inbox'

type InboxItem = z.output<typeof inboxItemSchema>
const inboxListResultSchema = z.object({
  items: z.array(inboxItemSchema),
  warnings: z.array(z.string()),
})

type InboxListResult = z.output<typeof inboxListResultSchema>

function isInboxItemKind<Kind extends InboxItem['kind']>(
  item: InboxItem,
  kind: Kind,
): item is Extract<InboxItem, { kind: Kind }> {
  return item.kind === kind
}

function findInboxItem<Kind extends InboxItem['kind']>(items: InboxItem[], kind: Kind) {
  return items.find((item) => {
    return isInboxItemKind(item, kind)
  })
}

function parseInboxListResult(value: unknown): InboxListResult {
  return inboxListResultSchema.parse(value)
}
import { registerInboxHandlers } from '../server/inbox'
import {
  createAgentDecisionRequest,
  listAgentDecisionRequests,
  readAgentDecisionRequest,
} from '../server/decision-requests'
import { upsertPublishedResult } from '../server/published-results'
import { readWorkGroupDecisionItems } from '../server/work-group-decisions'

const agentId = '22222222-2222-4222-8222-222222222222'
const scheduleId = '33333333-3333-4333-8333-333333333333'
const runId = '44444444-4444-4444-8444-444444444444'

type Handler = (input: unknown, context: unknown) => Promise<unknown>
type AgentCreateOptions = Parameters<PluginHandlerContext['paseo']['agents']['create']>[0]
type AgentListOptions = Parameters<PluginHandlerContext['paseo']['agents']['list']>[0]

type ProviderId = Parameters<PluginHandlerContext['paseo']['providers']['listModels']>[0]
type ProviderOptions = Parameters<PluginHandlerContext['paseo']['providers']['listModels']>[1]
type ProviderModelsResult = Awaited<
  ReturnType<PluginHandlerContext['paseo']['providers']['listModels']>
>
function makeProviderModelsResult(
  provider: ProviderId,
  models: NonNullable<ProviderModelsResult['models']>,
  error: ProviderModelsResult['error'] = null,
): ProviderModelsResult {
  return {
    provider,
    models,
    error,
    fetchedAt: '2026-12-01T00:00:00.000Z',
    requestId: 'confirmation-center-test',
  }
}

function makeHarness(
  agent: Record<string, unknown> | undefined,
  archivedAgents: Record<string, unknown>[] = [],
  archivedLookupFailure = false,
  historicalPageInfo?: unknown | ((cursor: string | undefined) => unknown),
  timelineEntries: Array<{ item: { type: string; text?: string } }> = [],
  listModelsImpl?: (provider: ProviderId, cwd?: string) => Promise<ProviderModelsResult>,
  workGroupDecisionReader?: typeof readWorkGroupDecisionItems,
) {
  const handlers = new Map<string, Handler>()
  const server = {
    addHook: () => {
      return () => {}
    },
    on: () => {
      return () => {}
    },
    before: () => {
      return () => {}
    },
    registerSettings: () => {
      throw new Error('Settings are not used by this test harness')
    },
    handle(contract: { name: string }, registeredHandler: unknown) {
      if (typeof registeredHandler !== 'function') {
        throw new TypeError(`Handler for ${contract.name} must be a function`)
      }
      handlers.set(contract.name, async (input, handlerContext) => {
        return Reflect.apply(registeredHandler, undefined, [input, handlerContext])
      })
    },
    registerProvider: () => {},
    registerUsageSource: () => {},
    registerWorktreeManager: () => {
      return () => {}
    },
    registerTunnelProvider: () => {
      return () => {}
    },
    notifications: {
      send: async () => {
        throw new Error('Notifications are not used by this test harness')
      },
    },
  } satisfies PluginServerContext
  registerInboxHandlers(server, {
    readWorkGroupDecisionItems:
      workGroupDecisionReader ??
      (async () => {
        return { items: [], warnings: [] }
      }),
  })
  const sent: string[] = []
  const permissions: unknown[] = []
  const created: AgentCreateOptions[] = []
  const agentListCalls: Array<{ includeArchived: boolean; cursor?: string }> = []
  const timelineRefetchCalls: unknown[] = []
  const providerModelCalls: Array<{ provider: string; cwd?: string }> = []
  const activeAgents = agent ? [agent] : []
  const context = {
    paseo: {
      agents: {
        create: async (options: AgentCreateOptions) => {
          created.push(options)
          return { id: 'followup-agent' }
        },
        list: async (options?: AgentListOptions) => {
          if (options?.filter?.includeArchived && archivedLookupFailure) {
            throw new Error('archived agent lookup unavailable')
          }
          const includeArchived = options?.filter?.includeArchived ?? false
          const cursor = options?.page?.cursor
          agentListCalls.push({ includeArchived, ...(cursor ? { cursor } : {}) })
          const allAgents = includeArchived ? [...activeAgents, ...archivedAgents] : activeAgents
          const offset = cursor ? Number(cursor) : 0
          const limit = options?.page?.limit ?? 200
          const pageEntries = allAgents.slice(offset, offset + limit)
          const nextOffset = offset + pageEntries.length
          const hasMore = nextOffset < allAgents.length
          const configuredPageInfo =
            includeArchived && typeof historicalPageInfo === 'function'
              ? historicalPageInfo(cursor)
              : historicalPageInfo
          return {
            entries: pageEntries.map((listedAgent) => {
              return { agent: listedAgent }
            }),
            pageInfo:
              includeArchived && historicalPageInfo !== undefined
                ? configuredPageInfo
                : { hasMore, nextCursor: hasMore ? String(nextOffset) : null },
          }
        },
        ref: () => {
          return {
            send: async (message: string) => {
              sent.push(message)
            },
            respondToPermission: async (response: unknown) => {
              permissions.push(response)
            },
            timeline: {
              refetch: async (options: unknown) => {
                timelineRefetchCalls.push(options)
                return { entries: timelineEntries }
              },
            },
          }
        },
      },
      providers: {
        listModels: async (provider: ProviderId, options?: ProviderOptions) => {
          providerModelCalls.push({ provider, cwd: options?.cwd })
          if (listModelsImpl) return listModelsImpl(provider, options?.cwd)
          return makeProviderModelsResult(provider, [
            {
              provider,
              id: 'hermes-default',
              label: '既定モデル',
              isDefault: true,
              isSelectable: true,
            },
          ])
        },
      },
    },
  }
  return {
    handlers,
    context,
    sent,
    permissions,
    created,
    agentListCalls,
    timelineRefetchCalls,
    providerModelCalls,
  }
}

async function listInbox(
  harness: ReturnType<typeof makeHarness>,
  handler = harness.handlers.get(listInboxRpc.name),
): Promise<InboxListResult> {
  assert.ok(handler)
  return parseInboxListResult(await handler({}, harness.context))
}

function firstCreatedAgent(harness: ReturnType<typeof makeHarness>): AgentCreateOptions {
  const created = harness.created[0]
  assert.ok(created)
  return created
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new TypeError(`${field} must be a string`)
  return value
}

const storedScheduleSchema = z.object({
  runs: z.array(
    z.object({
      status: z.enum(['running', 'succeeded', 'failed']),
      output: z.string().nullable(),
    }),
  ),
})

async function readStoredSchedule(path: string) {
  const value: unknown = JSON.parse(await readTextFile(path, 'utf8'))
  return storedScheduleSchema.parse(value)
}

async function createHome(
  t: { onTestFinished(callback: () => void | Promise<void>): void },
  schedules: unknown[],
) {
  const root = await mkdtemp(join(process.env.TMPDIR ?? process.cwd(), 'confirmation-center-test-'))
  const previous = process.env.PASEO_HOME
  const previousDataDir = process.env.ARAYA_DATA_DIR
  process.env.PASEO_HOME = root
  process.env.ARAYA_DATA_DIR = root
  await mkdir(join(root, 'schedules'), { recursive: true })
  for (const [index, schedule] of schedules.entries()) {
    await writeFile(
      join(root, 'schedules', `${scheduleId}-${index}.json`),
      JSON.stringify(schedule),
    )
  }
  t.onTestFinished(async () => {
    if (previous === undefined) delete process.env.PASEO_HOME
    else process.env.PASEO_HOME = previous
    if (previousDataDir === undefined) delete process.env.ARAYA_DATA_DIR
    else process.env.ARAYA_DATA_DIR = previousDataDir
    await rm(root, { recursive: true, force: true })
  })
  return root
}

function makeSchedule(
  output: string,
  id = scheduleId,
  scheduledRunId = runId,
  status: 'active' | 'paused' | 'completed' = 'active',
  targetAgentId = agentId,
) {
  return {
    id,
    name: '巡回報告',
    status,
    target: { type: 'agent', agentId: targetAgentId },
    runs: [
      {
        id: scheduledRunId,
        startedAt: '2026-12-04T00:00:00.000Z',
        status: 'succeeded',
        agentId: targetAgentId,
        output,
      },
    ],
  }
}

function makeFailedSchedule(error: string, output: string | null = null) {
  return {
    id: scheduleId,
    name: '巡回報告',
    status: 'active',
    target: { type: 'agent', agentId },
    runs: [
      {
        id: runId,
        startedAt: '2026-12-05T02:00:00.000Z',
        status: 'failed',
        agentId: null,
        output,
        error,
      },
    ],
  }
}

function makeNewAgentSchedule(runs: unknown[], id = scheduleId, provider = 'hermes') {
  return {
    id,
    name: '新規agent巡回',
    status: 'active',
    target: { type: 'new-agent', config: { provider, cwd: '/workspace' } },
    runs,
  }
}

function makeAgent(pendingPermissions: unknown[] = []) {
  return { id: agentId, title: '巡回エージェント', status: 'idle', pendingPermissions }
}

function makeDecisionOutput(decisionId: string) {
  const manifest = JSON.stringify({
    version: 1,
    decisions: [
      {
        id: decisionId,
        title: '判断',
        question: '続けますか？',
        context: '',
        choices: [{ id: 'yes', label: 'はい', reply: '続ける' }],
        allowFreeform: false,
      },
    ],
  })
  return `\`\`\`paseo-decision-inbox-v1\n${manifest}\n\`\`\``
}

test('inbox lists a legacy completed report without inferring a pending decision', async (t) => {
  await createHome(t, [makeSchedule('## 巡回報告\n\n判断待ちの項目があります。')])
  const harness = makeHarness(makeAgent())
  const result = await listInbox(harness)
  assert.equal(result.items.length, 1)
  const item = findInboxItem(result.items, 'legacy-report')
  assert.ok(item)
  assert.equal(item.kind, 'legacy-report')
  assert.equal(item.runId, runId)
})

test('inbox automatically lists a new-agent schedule result without MCP publication', async (t) => {
  await createHome(t, [
    makeNewAgentSchedule([
      {
        id: 'new-agent-run',
        startedAt: '2026-12-06T00:00:00.000Z',
        status: 'succeeded',
        agentId: 'new-agent-id',
        output: '巡回結果',
        error: null,
      },
    ]),
  ])
  const harness = makeHarness(undefined)
  const result = await listInbox(harness)
  assert.equal(result.items.length, 1)
  assert.deepEqual(result.items[0], {
    id: `new-agent-report:${scheduleId}:new-agent-run`,
    kind: 'new-agent-report',
    scheduleId,
    scheduleName: '新規agent巡回',
    runId: 'new-agent-run',
    startedAt: '2026-12-06T00:00:00.000Z',
    status: 'succeeded',
    output: '巡回結果',
    error: null,
  })
})

test('new-agent inbox keeps the latest completed result visible while a newer run is running', async (t) => {
  await createHome(t, [
    makeNewAgentSchedule([
      {
        id: 'completed-run',
        startedAt: '2026-12-06T00:00:00.000Z',
        status: 'succeeded',
        agentId: 'agent-1',
        output: '前回の結果',
      },
      {
        id: 'running-run',
        startedAt: '2026-12-06T01:00:00.000Z',
        status: 'running',
        agentId: null,
        output: null,
      },
    ]),
  ])
  const harness = makeHarness(undefined)
  const result = await listInbox(harness)
  assert.equal(result.items.length, 1)
  const item = findInboxItem(result.items, 'new-agent-report')
  assert.ok(item)
  assert.equal(item.runId, 'completed-run')
  assert.equal(item.output, '前回の結果')
})

test('new-agent failed run appears with its error even when it has no output', async (t) => {
  await createHome(t, [
    makeNewAgentSchedule([
      {
        id: 'failed-run',
        startedAt: '2026-12-06T02:00:00.000Z',
        status: 'failed',
        agentId: null,
        output: null,
        error: 'Internal error',
      },
    ]),
  ])
  const harness = makeHarness(undefined)
  const result = await listInbox(harness)
  assert.equal(result.items.length, 1)
  const item = findInboxItem(result.items, 'new-agent-report')
  assert.ok(item)
  assert.equal(item.runId, 'failed-run')
  assert.equal(item.status, 'failed')
  assert.equal(item.output, null)
  assert.equal(item.error, 'Internal error')
})

test('new-agent failed error is truncated to the inbox text limit', async (t) => {
  const error = 'e'.repeat(60_123)
  await createHome(t, [
    makeNewAgentSchedule([
      {
        id: 'long-error-run',
        startedAt: '2026-12-06T02:00:00.000Z',
        status: 'failed',
        agentId: null,
        output: null,
        error,
      },
    ]),
  ])
  const harness = makeHarness(undefined)
  const result = await listInbox(harness)
  const failedReport = findInboxItem(result.items, 'new-agent-report')
  assert.ok(failedReport)
  assert.equal(failedReport.error?.length, 60_000)
  assert.equal(failedReport.error, error.slice(0, 60_000))
})

test('new-agent report schema rejects oversized output and error text', () => {
  const item = {
    id: 'new-agent-report',
    kind: 'new-agent-report',
    scheduleId,
    scheduleName: '新規agent巡回',
    runId: 'run-1',
    startedAt: '2026-12-06T02:00:00.000Z',
    status: 'failed',
    output: null,
    error: null,
  }
  assert.equal(inboxItemSchema.safeParse({ ...item, output: 'o'.repeat(60_001) }).success, false)
  assert.equal(inboxItemSchema.safeParse({ ...item, error: 'e'.repeat(60_001) }).success, false)
})

test('new-agent report instruction creates a follow-up agent with the report and instruction', async (t) => {
  await createHome(t, [
    makeNewAgentSchedule([
      {
        id: 'new-agent-run',
        startedAt: '2026-12-06T00:00:00.000Z',
        status: 'succeeded',
        agentId: 'archived-agent',
        output: '巡回結果: 変更なし',
        error: null,
      },
    ]),
  ])
  const harness = makeHarness(undefined)
  const handler = harness.handlers.get(answerNewAgentReportRpc.name)
  assert.ok(handler)
  const result = answerNewAgentReportRpc.output.parse(
    await handler?.(
      { scheduleId, runId: 'new-agent-run', answer: 'プロジェクト2も確認して' },
      harness.context,
    ),
  )
  assert.equal(result.sent, true)
  assert.equal(result.agentId, 'followup-agent')
  assert.equal(harness.created.length, 1)
  const creation = firstCreatedAgent(harness)
  assert.equal(requireString(creation.config.provider, 'agent provider'), 'hermes/hermes-default')
  assert.deepEqual(harness.providerModelCalls, [{ provider: 'hermes', cwd: '/workspace' }])
  assert.equal(requireString(creation.cwd, 'agent cwd'), '/workspace')
  assert.match(requireString(creation.title, 'agent title'), /新規agent巡回/)
  assert.match(requireString(creation.prompt, 'agent prompt'), /巡回結果: 変更なし/)
  assert.match(requireString(creation.prompt, 'agent prompt'), /プロジェクト2も確認して/)
  assert.match(requireString(creation.prompt, 'agent prompt'), /スケジュール/)
  assert.equal(
    requireString(creation.idempotencyKey, 'idempotency key'),
    `confirmation-center-new-agent-answer:${scheduleId}:new-agent-run`,
  )
  const listed = await listInbox(harness)
  assert.equal(
    listed.items.filter((item) => {
      return item.kind === 'new-agent-report'
    }).length,
    0,
  )
})

test('second new-agent report instruction is rejected and does not create another agent', async (t) => {
  await createHome(t, [
    makeNewAgentSchedule([
      {
        id: 'new-agent-run',
        startedAt: '2026-12-06T00:00:00.000Z',
        status: 'succeeded',
        agentId: 'archived-agent',
        output: '巡回結果',
        error: null,
      },
    ]),
  ])
  const harness = makeHarness(undefined)
  const handler = harness.handlers.get(answerNewAgentReportRpc.name)
  assert.ok(handler)
  await handler?.({ scheduleId, runId: 'new-agent-run', answer: '最初の指示' }, harness.context)
  await assert.rejects(async () => {
    await handler?.({ scheduleId, runId: 'new-agent-run', answer: '2回目の指示' }, harness.context)
  }, /すでに/)
  assert.equal(harness.created.length, 1)
})

test('new-agent report instruction rejects unknown and running runs', async (t) => {
  await createHome(t, [
    makeNewAgentSchedule([
      {
        id: 'running-run',
        startedAt: '2026-12-06T01:00:00.000Z',
        status: 'running',
        agentId: null,
        output: null,
      },
    ]),
  ])
  const harness = makeHarness(undefined)
  const handler = harness.handlers.get(answerNewAgentReportRpc.name)
  assert.ok(handler)
  await assert.rejects(async () => {
    await handler?.({ scheduleId, runId: 'missing-run', answer: '指示' }, harness.context)
  }, /run/)
  await assert.rejects(async () => {
    await handler?.({ scheduleId, runId: 'running-run', answer: '指示' }, harness.context)
  }, /run/)
  assert.equal(harness.created.length, 0)
})

test('new-agent report instruction requires a non-empty answer', async (t) => {
  await createHome(t, [
    makeNewAgentSchedule([
      {
        id: 'new-agent-run',
        startedAt: '2026-12-06T00:00:00.000Z',
        status: 'succeeded',
        agentId: 'archived-agent',
        output: '巡回結果',
        error: null,
      },
    ]),
  ])
  const harness = makeHarness(undefined)
  const handler = harness.handlers.get(answerNewAgentReportRpc.name)
  assert.ok(handler)
  await assert.rejects(async () => {
    await handler?.({ scheduleId, runId: 'new-agent-run', answer: '   ' }, harness.context)
  }, /1〜4000文字/)
  assert.equal(harness.created.length, 0)
})

test('new-agent report instruction uses the failed run error when there is no output', async (t) => {
  await createHome(t, [
    makeNewAgentSchedule([
      {
        id: 'failed-run',
        startedAt: '2026-12-06T02:00:00.000Z',
        status: 'failed',
        agentId: null,
        output: null,
        error: 'Internal error',
      },
    ]),
  ])
  const harness = makeHarness(undefined)
  const handler = harness.handlers.get(answerNewAgentReportRpc.name)
  assert.ok(handler)
  await handler?.(
    { scheduleId, runId: 'failed-run', answer: '失敗原因を調査して' },
    harness.context,
  )
  const creation = firstCreatedAgent(harness)
  assert.match(requireString(creation.prompt, 'agent prompt'), /Internal error/)
  assert.match(requireString(creation.prompt, 'agent prompt'), /失敗原因を調査して/)
})

test('new-agent report instruction prefers the provider default model over other selectable models', async (t) => {
  await createHome(t, [
    makeNewAgentSchedule([
      {
        id: 'new-agent-run',
        startedAt: '2026-12-06T00:00:00.000Z',
        status: 'succeeded',
        agentId: 'archived-agent',
        output: '巡回結果',
        error: null,
      },
    ]),
  ])
  const harness = makeHarness(undefined, [], false, undefined, [], async (provider) => {
    return makeProviderModelsResult(provider, [
      { provider, id: 'plain-model', label: '通常モデル', isSelectable: true },
      { provider, id: 'default-model', label: '既定モデル', isDefault: true, isSelectable: true },
    ])
  })
  const handler = harness.handlers.get(answerNewAgentReportRpc.name)
  assert.ok(handler)
  await handler?.({ scheduleId, runId: 'new-agent-run', answer: '指示' }, harness.context)
  const creation = firstCreatedAgent(harness)
  assert.equal(requireString(creation.config.provider, 'agent provider'), 'hermes/default-model')
})

test('new-agent report instruction falls back to the first selectable model when no default exists', async (t) => {
  await createHome(t, [
    makeNewAgentSchedule([
      {
        id: 'new-agent-run',
        startedAt: '2026-12-06T00:00:00.000Z',
        status: 'succeeded',
        agentId: 'archived-agent',
        output: '巡回結果',
        error: null,
      },
    ]),
  ])
  const harness = makeHarness(undefined, [], false, undefined, [], async (provider) => {
    return makeProviderModelsResult(provider, [
      { provider, id: 'first-model', label: '最初', isSelectable: true },
      { provider, id: 'second-model', label: '二番目', isSelectable: true },
    ])
  })
  const handler = harness.handlers.get(answerNewAgentReportRpc.name)
  assert.ok(handler)
  await handler?.({ scheduleId, runId: 'new-agent-run', answer: '指示' }, harness.context)
  const creation = firstCreatedAgent(harness)
  assert.equal(requireString(creation.config.provider, 'agent provider'), 'hermes/first-model')
})

test('new-agent report instruction skips non-selectable and legacy models', async (t) => {
  await createHome(t, [
    makeNewAgentSchedule([
      {
        id: 'new-agent-run',
        startedAt: '2026-12-06T00:00:00.000Z',
        status: 'succeeded',
        agentId: 'archived-agent',
        output: '巡回結果',
        error: null,
      },
    ]),
  ])
  const harness = makeHarness(undefined, [], false, undefined, [], async (provider) => {
    return makeProviderModelsResult(provider, [
      { provider, id: 'legacy-default', label: '旧既定', isDefault: true, isSelectable: false },
      { provider, id: 'legacy-hidden', label: '非表示', isSelectable: true, legacy: true },
      { provider, id: 'usable-model', label: '利用可能', isSelectable: true },
    ])
  })
  const handler = harness.handlers.get(answerNewAgentReportRpc.name)
  assert.ok(handler)
  await handler?.({ scheduleId, runId: 'new-agent-run', answer: '指示' }, harness.context)
  const creation = firstCreatedAgent(harness)
  assert.equal(requireString(creation.config.provider, 'agent provider'), 'hermes/usable-model')
})

test('new-agent report instruction fails closed when the model list cannot be fetched', async (t) => {
  await createHome(t, [
    makeNewAgentSchedule([
      {
        id: 'new-agent-run',
        startedAt: '2026-12-06T00:00:00.000Z',
        status: 'succeeded',
        agentId: 'archived-agent',
        output: '巡回結果',
        error: null,
      },
    ]),
  ])
  const harness = makeHarness(undefined, [], false, undefined, [], async (provider) => {
    return makeProviderModelsResult(provider, [], 'provider snapshot unavailable')
  })
  const handler = harness.handlers.get(answerNewAgentReportRpc.name)
  assert.ok(handler)
  await assert.rejects(async () => {
    await handler?.({ scheduleId, runId: 'new-agent-run', answer: '指示' }, harness.context)
  }, /モデル一覧を取得できなかった.*provider snapshot unavailable/)
  assert.equal(harness.created.length, 0)
  // fail-closed: handled記録も残さないため、再試行時はモデル解決からやり直す
  await assert.rejects(async () => {
    await handler?.({ scheduleId, runId: 'new-agent-run', answer: '指示' }, harness.context)
  }, /モデル一覧を取得できなかった/)
  assert.equal(harness.providerModelCalls.length, 2)
})

test('new-agent report instruction fails closed when no selectable model exists', async (t) => {
  await createHome(t, [
    makeNewAgentSchedule([
      {
        id: 'new-agent-run',
        startedAt: '2026-12-06T00:00:00.000Z',
        status: 'succeeded',
        agentId: 'archived-agent',
        output: '巡回結果',
        error: null,
      },
    ]),
  ])
  const harness = makeHarness(undefined, [], false, undefined, [], async (provider) => {
    return makeProviderModelsResult(provider, [
      { provider, id: 'hidden-model', label: '非表示', isSelectable: false },
    ])
  })
  const handler = harness.handlers.get(answerNewAgentReportRpc.name)
  assert.ok(handler)
  await assert.rejects(async () => {
    await handler?.({ scheduleId, runId: 'new-agent-run', answer: '指示' }, harness.context)
  }, /利用可能なモデルが見つからない/)
  assert.equal(harness.created.length, 0)
})

test('new-agent report instruction passes a provider/model target through without a model lookup', async (t) => {
  await createHome(t, [
    makeNewAgentSchedule(
      [
        {
          id: 'new-agent-run',
          startedAt: '2026-12-06T00:00:00.000Z',
          status: 'succeeded',
          agentId: 'archived-agent',
          output: '巡回結果',
          error: null,
        },
      ],
      scheduleId,
      'codex/gpt-5',
    ),
  ])
  const harness = makeHarness(undefined)
  const handler = harness.handlers.get(answerNewAgentReportRpc.name)
  assert.ok(handler)
  await handler?.({ scheduleId, runId: 'new-agent-run', answer: '指示' }, harness.context)
  assert.equal(harness.providerModelCalls.length, 0)
  const creation = firstCreatedAgent(harness)
  assert.equal(requireString(creation.config.provider, 'agent provider'), 'codex/gpt-5')
})

test('dismissing a new-agent result hides that run but a later run appears', async (t) => {
  const root = await createHome(t, [
    makeNewAgentSchedule([
      {
        id: 'first-run',
        startedAt: '2026-12-06T00:00:00.000Z',
        status: 'succeeded',
        agentId: 'agent-1',
        output: '初回',
      },
    ]),
  ])
  const harness = makeHarness(undefined)
  const listHandler = harness.handlers.get(listInboxRpc.name)
  const dismissHandler = harness.handlers.get(dismissInboxItemRpc.name)
  assert.ok(listHandler)
  assert.ok(dismissHandler)
  const before = await listInbox(harness)
  const firstResult = findInboxItem(before.items, 'new-agent-report')
  assert.ok(firstResult)
  await dismissHandler({ id: firstResult.id }, harness.context)
  const dismissed = await listInbox(harness)
  assert.equal(
    dismissed.items.some((item) => {
      return item.kind === 'new-agent-report'
    }),
    false,
  )

  await writeFile(
    join(root, 'schedules', `${scheduleId}-0.json`),
    JSON.stringify(
      makeNewAgentSchedule([
        {
          id: 'first-run',
          startedAt: '2026-12-06T00:00:00.000Z',
          status: 'succeeded',
          agentId: 'agent-1',
          output: '初回',
        },
        {
          id: 'second-run',
          startedAt: '2026-12-06T01:00:00.000Z',
          status: 'succeeded',
          agentId: 'agent-2',
          output: '次回',
        },
      ]),
    ),
  )
  const nextRun = await listInbox(harness)
  const nextResult = findInboxItem(nextRun.items, 'new-agent-report')
  assert.ok(nextResult)
  assert.equal(nextResult.id, `new-agent-report:${scheduleId}:second-run`)
  assert.equal(nextResult.runId, 'second-run')
})

test('inbox shows a failed schedule run and recovers only its explicitly correlated agent report', async (t) => {
  const output = `# 巡回報告\n\nschedule ${scheduleId} / run ${runId.slice(0, 8)}\n\n実測結果`
  await createHome(t, [makeFailedSchedule('Internal error')])
  const harness = makeHarness(makeAgent(), [], false, undefined, [
    { item: { type: 'assistant_message', text: output } },
  ])
  const result = await listInbox(harness)
  assert.equal(result.items.length, 1)
  const item = findInboxItem(result.items, 'failed-report')
  assert.ok(item)
  assert.equal(item.id, `failed:${scheduleId}:${runId}`)
  assert.equal(item.runId, runId)
  assert.equal(item.output, output)
  assert.equal(item.error, 'Internal error')
  assert.deepEqual(harness.timelineRefetchCalls, [
    { direction: 'tail', limit: 1, wholeTurns: true },
  ])
})

test('inbox does not attach an uncorrelated timeline message to a failed schedule run', async (t) => {
  await createHome(t, [makeFailedSchedule('Internal error')])
  const harness = makeHarness(makeAgent(), [], false, undefined, [
    { item: { type: 'assistant_message', text: '別のrunの報告' } },
  ])
  const result = await listInbox(harness)
  assert.equal(result.items.length, 1)
  const item = findInboxItem(result.items, 'failed-report')
  assert.ok(item)
  assert.equal(item.output, null)
  assert.equal(item.error, 'Internal error')
})

test('inbox rejects a longer schedule ID when recovering a failed report', async (t) => {
  await createHome(t, [makeFailedSchedule('Internal error')])
  const text = `schedule ${scheduleId}-other / run ${runId}\n別scheduleの報告`
  const harness = makeHarness(makeAgent(), [], false, undefined, [
    { item: { type: 'assistant_message', text } },
  ])
  const result = await listInbox(harness)
  const item = findInboxItem(result.items, 'failed-report')
  assert.ok(item)
  assert.equal(item.output, null)
})

test('inbox rejects a longer run ID when recovering a failed report', async (t) => {
  await createHome(t, [makeFailedSchedule('Internal error')])
  const text = `schedule ${scheduleId} / run ${runId}-other\n別runの報告`
  const harness = makeHarness(makeAgent(), [], false, undefined, [
    { item: { type: 'assistant_message', text } },
  ])
  const result = await listInbox(harness)
  const item = findInboxItem(result.items, 'failed-report')
  assert.ok(item)
  assert.equal(item.output, null)
})

test('inbox does not use an ambiguous run ID prefix to recover a timeline report', async (t) => {
  const schedule = makeFailedSchedule('Internal error')
  schedule.runs.push({
    id: `${runId.slice(0, 8)}-0000-0000-0000-000000000000`,
    startedAt: '2026-12-05T01:00:00.000Z',
    status: 'failed',
    agentId: null,
    output: null,
    error: 'Internal error',
  })
  const text = `schedule ${scheduleId} / run ${runId.slice(0, 8)}\n本文`
  await createHome(t, [schedule])
  const harness = makeHarness(makeAgent(), [], false, undefined, [
    { item: { type: 'assistant_message', text } },
  ])
  const result = await listInbox(harness)
  assert.equal(result.items.length, 2)
  assert.ok(
    result.items.every((item) => {
      return item.kind === 'failed-report' && item.output === null
    }),
  )
})

test('inbox recovers a correlated timeline report when the saved output is empty', async (t) => {
  await createHome(t, [makeFailedSchedule('Internal error', '')])
  const output = `schedule ${scheduleId} / run ${runId}\n復元対象の報告`
  const harness = makeHarness(makeAgent(), [], false, undefined, [
    { item: { type: 'assistant_message', text: output } },
  ])
  const result = await listInbox(harness)
  const item = findInboxItem(result.items, 'failed-report')
  assert.ok(item)
  assert.equal(item.output, output)
})

test('inbox recovers a correlated timeline report while the agent is running', async (t) => {
  await createHome(t, [makeFailedSchedule('Internal error', '')])
  const output = `schedule ${scheduleId} / run ${runId}\n復元対象の報告`
  const harness = makeHarness({ ...makeAgent(), status: 'running' }, [], false, undefined, [
    { item: { type: 'assistant_message', text: output } },
  ])
  const result = await listInbox(harness)
  const item = findInboxItem(result.items, 'failed-report')
  assert.ok(item)
  assert.equal(harness.timelineRefetchCalls.length, 1)
  assert.equal(item.output, output)
})

test('failed report can be dismissed without changing the failed schedule record', async (t) => {
  const root = await createHome(t, [makeFailedSchedule('Internal error')])
  const harness = makeHarness(makeAgent())
  const listHandler = harness.handlers.get(listInboxRpc.name)
  const dismissHandler = harness.handlers.get(dismissInboxItemRpc.name)
  assert.ok(listHandler)
  assert.ok(dismissHandler)
  const before = await listInbox(harness, listHandler)
  const failedReport = findInboxItem(before.items, 'failed-report')
  assert.ok(failedReport)
  await dismissHandler({ id: failedReport.id }, harness.context)
  const after = await listInbox(harness, listHandler)
  assert.equal(findInboxItem(after.items, 'failed-report'), undefined)
  const stored = await readStoredSchedule(join(root, 'schedules', `${scheduleId}-0.json`))
  assert.equal(stored.runs[0]?.status, 'failed')
  assert.equal(stored.runs[0]?.output, null)
})

test('published results appear in the inbox, dismiss by revision, and reappear when updated', async (t) => {
  await createHome(t, [])
  const source = { system: 'araya', type: 'session', id: 'araya:session-123' } satisfies Parameters<
    typeof upsertPublishedResult
  >[0]['source']
  const first = await upsertPublishedResult({
    source,
    execution: { id: 'run-1', startedAt: '2026-12-01T01:00:00.000Z' },
    result: { status: 'completed', title: '初回結果', body: '最初の本文' },
  })
  assert.equal(first.status, 'created')
  const harness = makeHarness(makeAgent())
  const listHandler = harness.handlers.get(listInboxRpc.name)
  const dismissHandler = harness.handlers.get(dismissInboxItemRpc.name)
  assert.ok(listHandler)
  assert.ok(dismissHandler)

  const firstList = await listInbox(harness, listHandler)
  const firstItem = findInboxItem(firstList.items, 'published-result')
  assert.ok(firstItem)
  assert.equal(firstItem.id, first.itemId)
  assert.equal(firstItem.revision, 1)
  await dismissHandler({ id: firstItem.id, revision: firstItem.revision }, harness.context)

  const hiddenList = await listInbox(harness, listHandler)
  assert.equal(
    hiddenList.items.some((item) => {
      return item.kind === 'published-result'
    }),
    false,
  )

  const updated = await upsertPublishedResult({
    source,
    execution: { id: 'run-2', startedAt: '2026-12-02T01:00:00.000Z' },
    result: { status: 'failed', title: '最新結果', body: '更新された本文' },
  })
  assert.equal(updated.status, 'updated')
  assert.equal(updated.revision, 2)
  const latestList = await listInbox(harness, listHandler)
  const latestItem = findInboxItem(latestList.items, 'published-result')
  assert.ok(latestItem)
  assert.equal(latestItem.id, firstItem.id)
  assert.equal(latestItem.revision, 2)
  await assert.rejects(
    dismissHandler({ id: latestItem.id, revision: firstItem.revision }, harness.context),
    /更新されています/u,
  )
  await dismissHandler({ id: latestItem.id, revision: latestItem.revision }, harness.context)
  const dismissedList = await listInbox(harness, listHandler)
  assert.equal(
    dismissedList.items.some((item) => {
      return item.kind === 'published-result'
    }),
    false,
  )
})

test('dismiss hides a report from this inbox without deleting its schedule or hiding a native permission', async (t) => {
  const output = 'legacy report output'
  const decisionOutput = `\`\`\`paseo-decision-inbox-v1\n{"version":1,"decisions":[{"id":"dismiss-me","title":"判断","question":"続けますか？","context":"","choices":[{"id":"yes","label":"はい","reply":"続ける"}],"allowFreeform":false}]}\n\`\`\``
  const root = await createHome(t, [
    makeSchedule(output),
    makeSchedule(decisionOutput, 'decision-schedule', 'decision-run'),
  ])
  const permission = {
    id: 'permission-1',
    name: 'shell',
    kind: 'tool',
    actions: [{ id: 'allow-once', label: '許可', behavior: 'allow' }],
  }
  const harness = makeHarness(makeAgent([permission]))
  const listHandler = harness.handlers.get(listInboxRpc.name)
  const dismissHandler = harness.handlers.get(dismissInboxItemRpc.name)
  assert.ok(listHandler)
  assert.ok(dismissHandler)
  const before = await listInbox(harness, listHandler)
  const report = findInboxItem(before.items, 'legacy-report')
  const decision = findInboxItem(before.items, 'decision')
  const permissionItem = findInboxItem(before.items, 'permission')
  assert.ok(report)
  assert.ok(decision)
  assert.ok(permissionItem)
  await assert.rejects(
    dismissHandler({ id: permissionItem.id }, harness.context),
    /Paseoの承認待ちは削除できません/u,
  )
  await dismissHandler({ id: report.id }, harness.context)
  await dismissHandler({ id: decision.id }, harness.context)
  const after = await listInbox(harness, listHandler)
  assert.deepEqual(
    after.items.map((item) => {
      return item.kind
    }),
    ['permission'],
  )
  assert.equal(after.items[0]?.id, permissionItem.id)
  const storedSchedule = await readStoredSchedule(join(root, 'schedules', `${scheduleId}-0.json`))
  const storedDecisionSchedule = await readStoredSchedule(
    join(root, 'schedules', `${scheduleId}-1.json`),
  )
  assert.equal(storedSchedule.runs[0]?.output, output)
  assert.equal(storedDecisionSchedule.runs[0]?.output, decisionOutput)
})

test('inbox lists only validated structured decisions for user action', async (t) => {
  const output = `\`\`\`paseo-decision-inbox-v1\n{"version":1,"decisions":[{"id":"task-order","title":"タスクの着手順","question":"どちらから？","context":"2候補","choices":[{"id":"one","label":"候補1から","reply":"候補1を先に実施"}],"allowFreeform":true}]}\n\`\`\``
  await createHome(t, [makeSchedule(output)])
  const harness = makeHarness(makeAgent())
  const result = await listInbox(harness)
  const decision = findInboxItem(result.items, 'decision')
  assert.equal(result.items.length, 1)
  assert.equal(result.items[0]?.kind, 'decision')
  assert.equal(decision?.decisionId, 'task-order')
})

test('does not warn about unavailable agents when schedules have no structured pending decision', async (t) => {
  await createHome(t, [
    makeSchedule('', 'empty-schedule', 'empty-run', 'completed'),
    makeSchedule('legacy report output', 'legacy-schedule', 'legacy-run', 'completed'),
  ])
  const harness = makeHarness(undefined)
  const result = await listInbox(harness)
  assert.deepEqual(result.items, [])
  assert.deepEqual(result.warnings, [])
})

test('warns accurately when an unhandled decision belongs to a closed agent', async (t) => {
  await createHome(t, [
    makeSchedule(
      makeDecisionOutput('closed-agent-decision'),
      'closed-agent-schedule',
      'closed-agent-run',
      'completed',
    ),
  ])
  const closedAgent = { ...makeAgent(), status: 'closed' }
  const harness = makeHarness(undefined, [closedAgent])
  const result = await listInbox(harness)
  assert.deepEqual(result.items, [])
  assert.deepEqual(result.warnings, [
    '巡回報告: 対象エージェントは終了済みまたはアーカイブ済みのため、判断への回答はできません',
  ])
})

test('identifies an archived agent from its archive timestamp', async (t) => {
  await createHome(t, [makeSchedule(makeDecisionOutput('archived-agent-decision'))])
  const archivedAgent = { ...makeAgent(), archivedAt: '2026-12-03T00:00:00.000Z' }
  const harness = makeHarness(undefined, [archivedAgent])
  const result = await listInbox(harness)
  assert.deepEqual(result.warnings, [
    '巡回報告: 対象エージェントは終了済みまたはアーカイブ済みのため、判断への回答はできません',
  ])
})

test('searches later archived-agent pages before reporting that the agent is missing', async (t) => {
  await createHome(t, [
    makeSchedule(
      makeDecisionOutput('later-page-agent-decision'),
      'later-page-agent-schedule',
      'later-page-agent-run',
      'completed',
    ),
  ])
  const closedAgent = { ...makeAgent(), status: 'closed' }
  const earlierAgents = Array.from({ length: 200 }, (_, index) => {
    return {
      id: `earlier-archived-agent-${index}`,
      status: 'closed',
    }
  })
  const harness = makeHarness(undefined, [...earlierAgents, closedAgent])
  const result = await listInbox(harness)
  assert.deepEqual(result.warnings, [
    '巡回報告: 対象エージェントは終了済みまたはアーカイブ済みのため、判断への回答はできません',
  ])
  assert.deepEqual(
    harness.agentListCalls
      .filter((call) => {
        return call.includeArchived
      })
      .map((call) => {
        return call.cursor
      }),
    [undefined, '200'],
  )
})

test('stops historical lookup after finding the target on a page with more results', async (t) => {
  await createHome(t, [makeSchedule(makeDecisionOutput('early-match-agent'))])
  const closedAgent = { ...makeAgent(), status: 'closed' }
  const otherAgents = Array.from({ length: 200 }, (_, index) => {
    return {
      id: `other-archived-agent-${index}`,
      status: 'closed',
    }
  })
  const harness = makeHarness(undefined, [closedAgent, ...otherAgents])
  const result = await listInbox(harness)
  assert.deepEqual(result.warnings, [
    '巡回報告: 対象エージェントは終了済みまたはアーカイブ済みのため、判断への回答はできません',
  ])
  assert.equal(
    harness.agentListCalls.filter((call) => {
      return call.includeArchived
    }).length,
    1,
  )
})

test('continues historical lookup for later schedules after an early target match', async (t) => {
  const firstAgentId = 'early-match-agent'
  const laterAgentId = 'later-page-agent'
  const firstSchedule = makeSchedule(
    makeDecisionOutput('early-match-decision'),
    'early-match-schedule',
    'early-match-run',
    'completed',
    firstAgentId,
  )
  firstSchedule.name = 'first-page schedule'
  const laterSchedule = makeSchedule(
    makeDecisionOutput('later-page-decision'),
    'later-page-schedule',
    'later-page-run',
    'completed',
    laterAgentId,
  )
  laterSchedule.name = 'later-page schedule'
  const root = await createHome(t, [firstSchedule, laterSchedule])
  const scheduleFiles = await readdir(join(root, 'schedules'))
  assert.equal(scheduleFiles.length, 2)
  await writeFile(join(root, 'schedules', scheduleFiles[0]!), JSON.stringify(firstSchedule))
  await writeFile(join(root, 'schedules', scheduleFiles[1]!), JSON.stringify(laterSchedule))

  const firstAgent = { id: firstAgentId, status: 'closed' }
  const earlierAgents = Array.from({ length: 199 }, (_, index) => {
    return {
      id: `earlier-archived-agent-${index}`,
      status: 'closed',
    }
  })
  const laterAgent = { id: laterAgentId, status: 'closed' }
  const harness = makeHarness(undefined, [firstAgent, ...earlierAgents, laterAgent])
  const result = await listInbox(harness)

  assert.deepEqual(result.items, [])
  assert.deepEqual(result.warnings, [
    'first-page schedule: 対象エージェントは終了済みまたはアーカイブ済みのため、判断への回答はできません',
    'later-page schedule: 対象エージェントは終了済みまたはアーカイブ済みのため、判断への回答はできません',
  ])
  assert.deepEqual(
    harness.agentListCalls
      .filter((call) => {
        return call.includeArchived
      })
      .map((call) => {
        return call.cursor
      }),
    [undefined, '200'],
  )
})

test('bounds historical lookup when every page returns a fresh cursor', async (t) => {
  await createHome(t, [makeSchedule(makeDecisionOutput('fresh-cursor-loop'))])
  let pageNumber = 0
  const harness = makeHarness(undefined, [], false, () => {
    pageNumber += 1
    if (pageNumber > 50) throw new Error('historical pagination exceeded the test bound')
    return { hasMore: true, nextCursor: `fresh-${pageNumber}` }
  })
  const result = await listInbox(harness)
  assert.deepEqual(result.warnings, [
    '巡回報告: 対象エージェントの状態を確認できないため、判断への回答はできません',
  ])
  assert.equal(pageNumber, 50)
  assert.equal(
    harness.agentListCalls.filter((call) => {
      return call.includeArchived
    }).length,
    50,
  )
})

const invalidPageInfoCases: Array<[string, unknown]> = [
  ['missing hasMore', { nextCursor: null }],
  ['non-string nextCursor', { hasMore: true, nextCursor: 200 }],
  ['repeated nextCursor', { hasMore: true, nextCursor: 'repeat' }],
]

for (const [caseName, pageInfo] of invalidPageInfoCases) {
  test(`keeps agent state unknown for ${caseName}`, async (t) => {
    await createHome(t, [makeSchedule(makeDecisionOutput(`invalid-page-${caseName}`))])
    const harness = makeHarness(undefined, [], false, pageInfo)
    const result = await listInbox(harness)
    assert.deepEqual(result.warnings, [
      '巡回報告: 対象エージェントの状態を確認できないため、判断への回答はできません',
    ])
  })
}

test('distinguishes an unhandled decision with no matching agent record', async (t) => {
  await createHome(t, [makeSchedule(makeDecisionOutput('missing-agent-decision'))])
  const harness = makeHarness(undefined)
  const result = await listInbox(harness)
  assert.deepEqual(result.warnings, [
    '巡回報告: 対象エージェントが見つからないため、判断への回答はできません',
  ])
})

test('keeps the inbox available when historical agent lookup fails', async (t) => {
  await createHome(t, [makeSchedule(makeDecisionOutput('lookup-failure-decision'))])
  const harness = makeHarness(undefined, [], true)
  const result = await listInbox(harness)
  assert.deepEqual(result.items, [])
  assert.deepEqual(result.warnings, [
    '巡回報告: 対象エージェントの状態を確認できないため、判断への回答はできません',
  ])
})

test('does not warn when the only structured decision was already handled', async (t) => {
  const decisionId = 'already-handled'
  const root = await createHome(t, [makeSchedule(makeDecisionOutput(decisionId))])
  const handledDirectory = join(root, 'plugin-data', 'confirmation-center')
  await mkdir(handledDirectory, { recursive: true })
  await writeFile(
    join(handledDirectory, 'handled.json'),
    JSON.stringify([`decision:${scheduleId}:${decisionId}`]),
  )
  const closedAgent = { ...makeAgent(), status: 'closed' }
  const harness = makeHarness(undefined, [closedAgent])
  const result = await listInbox(harness)
  assert.deepEqual(result.warnings, [])
})

test('agent decision tool requests appear in the inbox and the human answer resolves the waiting request', async (t) => {
  await createHome(t, [])
  const request = await createAgentDecisionRequest({
    agentName: 'hermes-agent-verify',
    title: 'local-only commit の扱い',
    question: '唯一のコピーとなっているcommitをどう扱いますか？',
    context: 'hermes-agent-verify はdumpではなく、local-only commitの唯一のコピーです。',
    choices: [{ id: 'preserve', label: '保全する', reply: 'commitを保全してください。' }],
  })
  const harness = makeHarness(makeAgent())
  const listHandler = harness.handlers.get(listInboxRpc.name)
  const answerHandler = harness.handlers.get(answerAgentDecisionRpc.name)
  assert.ok(listHandler)
  assert.ok(answerHandler)
  const listed = await listInbox(harness, listHandler)
  const item = findInboxItem(listed.items, 'agent-decision')
  assert.equal(item?.requestId, request.id)
  assert.equal(item?.agentName, 'hermes-agent-verify')
  assert.match(item?.question ?? '', /唯一のコピー/u)
  await answerHandler({ requestId: request.id, answer: '保全してください' }, harness.context)
  assert.equal((await readAgentDecisionRequest(request.id))?.answer, '保全してください')
  assert.deepEqual(await listAgentDecisionRequests(), [])
  await assert.rejects(
    answerHandler({ requestId: request.id, answer: '別の回答' }, harness.context),
    /解決済み/u,
  )
})

test('warns about untraceable GitHub references in structured decisions without blocking the card', async (t) => {
  const output = `\`\`\`paseo-decision-inbox-v1\n{"version":1,"decisions":[{"id":"task-order","title":"タスクの着手順","question":"#199 をどうしますか？","context":"https://github.com/koh110/araya/pull/199 と koh110/araya#200","choices":[{"id":"one","label":"候補1から","reply":"候補1を先に実施"}],"allowFreeform":true}]}\n\`\`\``
  await createHome(t, [makeSchedule(output)])
  const harness = makeHarness(makeAgent())
  const result = await listInbox(harness)
  assert.equal(result.items.length, 1)
  assert.equal(result.items[0]?.kind, 'decision')
  assert.equal(result.warnings.length, 1)
  assert.match(result.warnings[0] ?? '', /判断「タスクの着手順」に追跡不能なGitHub参照/u)
  assert.match(result.warnings[0] ?? '', /question: #199/u)
  assert.match(result.warnings[0] ?? '', /koh110\/araya#200/u)
})

test('does not warn about structured decisions whose GitHub references are full URLs', async (t) => {
  const output = `\`\`\`paseo-decision-inbox-v1\n{"version":1,"decisions":[{"id":"task-order","title":"タスクの着手順","question":"https://github.com/koh110/araya/pull/199 をマージしますか？","context":"","choices":[{"id":"one","label":"マージする","reply":"https://github.com/koh110/araya/pull/199 をマージしてください。"}],"allowFreeform":true}]}\n\`\`\``
  await createHome(t, [makeSchedule(output)])
  const harness = makeHarness(makeAgent())
  const result = await listInbox(harness)
  assert.equal(result.items.length, 1)
  assert.equal(result.items[0]?.kind, 'decision')
  assert.deepEqual(result.warnings, [])
})

test('warns about untraceable GitHub references in agent decision requests', async (t) => {
  await createHome(t, [])
  await createAgentDecisionRequest({
    agentName: 'hermes-agent-verify',
    title: 'PRの扱い',
    question: '#199 をマージしますか？',
    context: '詳細は https://github.com/koh110/araya/pull/199 。',
    choices: [],
  })
  const harness = makeHarness(makeAgent())
  const result = await listInbox(harness)
  assert.equal(
    result.items.some((item) => {
      return item.kind === 'agent-decision'
    }),
    true,
  )
  assert.equal(result.warnings.length, 1)
  assert.match(
    result.warnings[0] ?? '',
    /hermes-agent-verifyの判断依頼「PRの扱い」に追跡不能なGitHub参照/u,
  )
  assert.match(result.warnings[0] ?? '', /#199/u)
})

test('answer decision follow-up asks the agent to convert untraceable references to full URLs', async (t) => {
  const output = `\`\`\`paseo-decision-inbox-v1\n{"version":1,"decisions":[{"id":"task-order","title":"タスクの着手順","question":"#199 をどうしますか？","context":"","choices":[{"id":"one","label":"候補1から","reply":"候補1を先に実施"}],"allowFreeform":true}]}\n\`\`\``
  await createHome(t, [makeSchedule(output)])
  const harness = makeHarness(makeAgent())
  const handler = harness.handlers.get(answerDecisionRpc.name)
  assert.ok(handler)
  await handler(
    {
      scheduleId,
      runId,
      agentId,
      decisionId: 'task-order',
      answer: '候補1を先に実施してください',
    },
    harness.context,
  )
  assert.equal(harness.sent.length, 1)
  assert.match(harness.sent[0] ?? '', /追跡不能なGitHub参照/u)
  assert.match(harness.sent[0] ?? '', /question: #199/u)
  assert.match(harness.sent[0] ?? '', /フルURL/u)
  assert.match(harness.sent[0] ?? '', /候補1を先に実施してください/u)
})

test('legacy report reply sends a follow-up to the same agent and suppresses duplicate answers', async (t) => {
  await createHome(t, [makeSchedule('legacy report output')])
  const harness = makeHarness(makeAgent())
  const handler = harness.handlers.get(answerLegacyReportRpc.name)
  assert.ok(handler)
  const request = { scheduleId, runId, agentId, answer: '候補1から進めてください' }
  await handler(request, harness.context)
  assert.equal(harness.sent.length, 1)
  assert.match(harness.sent[0] ?? '', /候補1から進めてください/u)
  assert.match(harness.sent[0] ?? '', /これはrunの再開ではなく/u)
  await assert.rejects(handler(request, harness.context), /すでに回答済み/u)
})

test('permission response is tied to a still-pending request', async (t) => {
  await createHome(t, [])
  const permission = {
    id: 'permission-1',
    name: 'Question',
    kind: 'question',
    title: '候補の選択',
    input: {
      questions: [
        {
          header: 'priority',
          question: 'どちらから？',
          options: [{ label: '候補1' }, { label: '候補2' }],
          multiSelect: false,
        },
      ],
    },
    actions: [],
  }
  const harness = makeHarness(makeAgent([permission]))
  const handler = harness.handlers.get(respondPermissionRpc.name)
  assert.ok(handler)
  await handler(
    {
      agentId,
      permissionId: 'permission-1',
      behavior: 'allow',
      updatedInput: { answers: { priority: '候補1' } },
    },
    harness.context,
  )
  assert.deepEqual(harness.permissions, [
    {
      requestId: 'permission-1',
      response: { behavior: 'allow', updatedInput: { answers: { priority: '候補1' } } },
    },
  ])
})

test('work-group inbox: one active group is listed once and one submit saves its entire answer set', async (t) => {
  const root = await createHome(t, [])
  const previousSocket = process.env.ARAYA_FRONTEND_BRIDGE_SOCKET
  const socketPath = join(root, 'bridge.sock')
  process.env.ARAYA_FRONTEND_BRIDGE_SOCKET = socketPath
  let answered = false
  const group = {
    workGroupId: 'group-1',
    revision: 1,
    target: {
      repositoryId: '123456',
      repository: 'koh110/araya',
      branch: 'refs/heads/feature/work-groups',
      headSha: '0123456789abcdef0123456789abcdef01234567',
      pullRequestUrl: 'https://github.com/koh110/araya/pull/123',
    },
    questions: [
      {
        questionId: 'question-1',
        question: '変更を含めますか？',
        context: '確認待ちの例です。',
        allowFreeText: false,
        choices: [{ id: 'include', label: '含める', meaning: 'この変更を許可する' }],
      },
    ],
    createdAt: 1_700_000_000_000,
  }
  const bridge = createServer((socket) => {
    let buffer = ''
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      const parsed: unknown = JSON.parse(buffer.slice(0, newline))
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        socket.destroy()
        return
      }
      const request = Object.fromEntries(Object.entries(parsed))
      const result =
        request.op === 'decision.work-groups.list'
          ? { groups: answered ? [] : [group] }
          : ((answered = true), { answered: true, answerSetId: 'answer-set-1', created: true })
      socket.end(`${JSON.stringify({ version: 1, id: request.id, ok: true, result })}\n`)
    })
  })

  try {
    await new Promise<void>((resolve, reject) => {
      bridge.once('error', reject)
      bridge.listen(socketPath, () => {
        return resolve()
      })
    })
    const harness = makeHarness(
      undefined,
      [],
      false,
      undefined,
      [],
      undefined,
      readWorkGroupDecisionItems,
    )
    const listed = await listInbox(harness)
    const groupItems = listed.items.filter((item) => {
      return item.kind === 'work-group-decision'
    })
    assert.equal(groupItems.length, 1)
    assert.equal(groupItems[0]?.workGroupId, group.workGroupId)
    assert.equal(groupItems[0]?.questions.length, 1)

    const answerHandler = harness.handlers.get(answerWorkGroupDecisionRpc.name)
    assert.ok(answerHandler)
    const answer = await answerHandler(
      {
        workGroupId: group.workGroupId,
        expectedRevision: 1,
        answerRequestId: 'confirmation-center-answer-1',
        answers: [{ questionId: group.questions[0]!.questionId, choiceId: 'include', text: null }],
      },
      harness.context,
    )
    assert.deepEqual(answer, { answered: true, answerSetId: 'answer-set-1', created: true })

    const hiddenAfterAnswer = (await listInbox(harness)).items.filter((item) => {
      return item.kind === 'work-group-decision'
    })
    assert.equal(hiddenAfterAnswer.length, 0)
  } finally {
    await new Promise<void>((resolve, reject) => {
      bridge.close((error) => {
        return error ? reject(error) : resolve()
      })
    })
    if (previousSocket === undefined) delete process.env.ARAYA_FRONTEND_BRIDGE_SOCKET
    else process.env.ARAYA_FRONTEND_BRIDGE_SOCKET = previousSocket
  }
})
