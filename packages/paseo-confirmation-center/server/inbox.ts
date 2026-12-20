import { homedir } from 'node:os'
import { readdir, readFile, mkdir, writeFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import type { PluginHandlerContext, PluginServerContext } from '@getpaseo/plugin/server'
import { z } from 'zod'
import {
  answerDecisionRpc,
  answerAgentDecisionRpc,
  answerWorkGroupDecisionRpc,
  answerLegacyReportRpc,
  answerNewAgentReportRpc,
  dismissInboxItemRpc,
  INBOX_TEXT_LIMIT,
  listInboxRpc,
  respondPermissionRpc,
  type InboxItem,
} from '../shared/inbox'
import { parseDecisionManifest, type DecisionRequest } from '../shared/decision-manifest'
import {
  describeUntraceableReferences,
  FULL_URL_REFERENCE_GUIDANCE,
  lintDecisionReferences,
} from '../shared/github-reference-lint'
import {
  answerAgentDecisionRequest,
  listAgentDecisionRequests,
  readAgentDecisionRequest,
} from './decision-requests'
import { answerWorkGroupDecision, readWorkGroupDecisionItems } from './work-group-decisions'
import {
  dismissPublishedResult,
  listPublishedResults,
  toPublishedResultItem,
} from './published-results'

const scheduleSchema = z.object({
  id: z.string(),
  name: z.string().nullable().optional(),
  status: z.enum(['active', 'paused', 'completed']),
  target: z.union([
    z.object({ type: z.literal('agent'), agentId: z.string() }),
    z.object({
      type: z.literal('new-agent'),
      config: z.object({ provider: z.string(), cwd: z.string() }),
    }),
  ]),
  runs: z.array(
    z.object({
      id: z.string(),
      startedAt: z.string(),
      status: z.enum(['running', 'succeeded', 'failed']),
      agentId: z.string().nullable(),
      output: z.string().nullable(),
      error: z.string().nullable().optional(),
    }),
  ),
})

const OUTPUT_LIMIT = INBOX_TEXT_LIMIT
const SENT_LIMIT = 5_000
const MAX_HISTORICAL_AGENT_PAGES = 50

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  return typeof error.code === 'string' ? error.code : undefined
}

type Schedule = z.output<typeof scheduleSchema>
type Decision = DecisionRequest
type AnswerInput = {
  scheduleId: string
  runId: string
  agentId: string
  decisionId: string
  answer: string
}
type LegacyAnswerInput = { scheduleId: string; runId: string; agentId: string; answer: string }

function paseoHome(): string {
  return process.env.PASEO_HOME || join(homedir(), '.paseo')
}

function handledPath(): string {
  return join(paseoHome(), 'plugin-data', 'confirmation-center', 'handled.json')
}

async function readHandled(): Promise<Set<string>> {
  try {
    const raw: unknown = JSON.parse(await readFile(handledPath(), 'utf8'))
    if (
      !Array.isArray(raw) ||
      !raw.every((key): key is string => {
        return typeof key === 'string'
      })
    ) {
      return new Set()
    }
    return new Set(raw.slice(-SENT_LIMIT))
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return new Set()
    throw error
  }
}

async function markHandled(key: string): Promise<void> {
  const handled = await readHandled()
  handled.add(key)
  const path = handledPath()
  const directory = join(path, '..')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temporary = `${path}.${process.pid}.tmp`
  await writeFile(temporary, JSON.stringify([...handled].slice(-SENT_LIMIT)), {
    encoding: 'utf8',
    mode: 0o600,
  })
  await rename(temporary, path)
}

function decisionsFromOutput(output: string): { decisions: Decision[]; malformed: boolean } {
  return parseDecisionManifest(output)
}

function hasRunReference(text: string, label: 'schedule' | 'run', value: string): boolean {
  const escapedValue = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(
    `(?:^|[^A-Za-z0-9_-])${label}(?:\\s+|=)${escapedValue}(?![A-Za-z0-9_-])`,
  )
  return pattern.test(text)
}

function recoverFailedReport(
  entries: Array<{ item: { type: string; text?: string } }>,
  scheduleId: string,
  runId: string,
  scheduleRunIds: string[],
): string | null {
  const shortRunId = runId.slice(0, 8)
  const shortRunIdIsUnique =
    scheduleRunIds.filter((candidate) => {
      return candidate.startsWith(shortRunId)
    }).length === 1
  for (const entry of entries) {
    if (entry.item.type !== 'assistant_message' || typeof entry.item.text !== 'string') continue
    if (
      hasRunReference(entry.item.text, 'schedule', scheduleId) &&
      (hasRunReference(entry.item.text, 'run', runId) ||
        (shortRunIdIsUnique && hasRunReference(entry.item.text, 'run', shortRunId)))
    ) {
      return entry.item.text.slice(0, OUTPUT_LIMIT)
    }
  }
  return null
}

async function readSchedules(): Promise<{ schedules: Schedule[]; warnings: string[] }> {
  const directory = join(paseoHome(), 'schedules')
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    },
  )
  const schedules: Schedule[] = []
  const warnings: string[] = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    try {
      const raw: unknown = JSON.parse(await readFile(join(directory, entry.name), 'utf8'))
      const parsed = scheduleSchema.safeParse(raw)
      if (parsed.success) schedules.push(parsed.data)
      else warnings.push(`${entry.name}: スケジュール形式を認識できません`)
    } catch {
      warnings.push(`${entry.name}: 読み取りまたはJSON解析に失敗しました`)
    }
  }
  return { schedules, warnings }
}

async function listInbox(
  { paseo }: PluginHandlerContext,
  readWorkGroups: typeof readWorkGroupDecisionItems = readWorkGroupDecisionItems,
): Promise<{ items: InboxItem[]; warnings: string[] }> {
  const [
    scheduleResult,
    agentPage,
    agentDecisionRequests,
    publishedResultResponse,
    workGroupResult,
  ] = await Promise.all([
    readSchedules(),
    paseo.agents.list({ page: { limit: 200 }, filter: { includeArchived: false } }),
    listAgentDecisionRequests(),
    listPublishedResults()
      .then((records) => {
        return { records }
      })
      .catch(() => {
        return { records: null }
      }),
    readWorkGroups(),
  ])
  const agents = new Map(
    agentPage.entries.map((entry) => {
      return [entry.agent.id, entry.agent]
    }),
  )
  const handled = await readHandled()
  const items: InboxItem[] = []
  const warnings = [...scheduleResult.warnings, ...workGroupResult.warnings]
  items.push(
    ...workGroupResult.items.map((item) => {
      return {
        ...item,
        questions: item.questions.map((question) => {
          return { ...question, choices: [...question.choices] }
        }),
      }
    }),
  )
  if (!publishedResultResponse.records) {
    warnings.push(
      '外部実行結果を読み取れませんでした。確認センターの保存データを確認してください。',
    )
  } else {
    for (const record of publishedResultResponse.records) {
      if (record.dismissedRevision === record.revision) continue
      items.push(toPublishedResultItem(record))
    }
  }
  const historicalAgents = new Map<string, (typeof agentPage.entries)[number]['agent']>()
  const seenCursors = new Set<string>()
  let historicalAgentCursor: string | undefined
  let historicalAgentPagesRead = 0
  let historicalAgentLookupComplete = false
  let historicalAgentLookupFailed = false

  for (const request of agentDecisionRequests) {
    const agent = request.agentId ? agents.get(request.agentId) : undefined
    items.push({
      id: `agent-decision:${request.id}`,
      kind: 'agent-decision',
      agentId: request.agentId,
      agentName: agent?.title ?? request.agentName,
      requestId: request.id,
      title: request.title,
      question: request.question,
      context: request.context,
      choices: request.choices,
      createdAt: request.createdAt,
    })
    // 非ブロック: 依頼は表示したまま、追跡不能な参照のみ警告する。
    const referenceFindings = lintDecisionReferences(request)
    if (referenceFindings.length > 0) {
      warnings.push(
        `${agent?.title ?? request.agentName}の判断依頼「${request.title}」に追跡不能なGitHub参照が含まれています（${describeUntraceableReferences(referenceFindings)}）。参照先を特定できません。`,
      )
    }
  }

  for (const entry of agentPage.entries) {
    const agent = entry.agent
    for (const permission of agent.pendingPermissions ?? []) {
      items.push({
        id: `permission:${agent.id}:${permission.id}`,
        kind: 'permission',
        agentId: agent.id,
        agentName: agent.title ?? agent.id,
        permissionId: permission.id,
        permissionKind: permission.kind,
        title: permission.title ?? permission.name,
        description: permission.description ?? '',
        ...(permission.input ? { input: permission.input } : {}),
        actions: (permission.actions ?? []).map((action) => {
          return { id: action.id, label: action.label, behavior: action.behavior }
        }),
      })
    }
  }

  for (const schedule of scheduleResult.schedules) {
    if (schedule.target.type === 'new-agent') {
      const latestRun = [...schedule.runs]
        .filter((run) => {
          return (
            run.status !== 'running' && (run.status === 'failed' || Boolean(run.output?.trim()))
          )
        })
        .sort((left, right) => {
          return right.startedAt.localeCompare(left.startedAt)
        })[0]
      if (!latestRun || latestRun.status === 'running') continue
      const key = `new-agent-report:${schedule.id}:${latestRun.id}`
      if (handled.has(key)) continue
      items.push({
        id: key,
        kind: 'new-agent-report',
        scheduleId: schedule.id,
        scheduleName: schedule.name ?? schedule.id,
        runId: latestRun.id,
        startedAt: latestRun.startedAt,
        status: latestRun.status,
        output: latestRun.output?.trim() ? latestRun.output.slice(0, OUTPUT_LIMIT) : null,
        error:
          latestRun.status === 'failed'
            ? latestRun.error?.trim().slice(0, OUTPUT_LIMIT) || '実行に失敗しました'
            : null,
      })
      continue
    }
    if (schedule.target.type !== 'agent') continue
    const agentId = schedule.target.agentId
    const agent = agents.get(agentId)
    const latestByDecision = new Map<
      string,
      { run: Schedule['runs'][number]; decision: Decision }
    >()
    const legacyRuns: Schedule['runs'] = []
    const runs = [...schedule.runs].sort((left, right) => {
      return right.startedAt.localeCompare(left.startedAt)
    })
    const failedRuns = runs
      .filter((run) => {
        return run.status === 'failed' && (!run.agentId || run.agentId === agentId)
      })
      .slice(0, 3)
    let timelineEntries: Array<{ item: { type: string; text?: string } }> = []
    const needsTimelineRecovery = failedRuns.some((run) => {
      return !handled.has(`failed:${schedule.id}:${run.id}`) && !run.output?.trim()
    })
    if (needsTimelineRecovery) {
      try {
        const timeline = await paseo.agents
          .ref(agentId)
          .timeline.refetch({ direction: 'tail', limit: 1, wholeTurns: true })
        timelineEntries = timeline.entries
      } catch {
        // Failed-run status remains visible even if timeline recovery is unavailable.
      }
    }
    for (const run of runs) {
      if (run.status !== 'succeeded' || !run.output || run.agentId !== agentId) continue
      const output = run.output.slice(0, OUTPUT_LIMIT)
      const parsed = decisionsFromOutput(output)
      if (parsed.malformed)
        warnings.push(
          `${schedule.name ?? schedule.id} / ${run.id.slice(0, 8)}: 判断データが不正です。回答は表示していません`,
        )
      for (const decision of parsed.decisions) {
        if (!latestByDecision.has(decision.id)) latestByDecision.set(decision.id, { run, decision })
      }
      if (parsed.decisions.length === 0 && !parsed.malformed) legacyRuns.push(run)
    }
    for (const run of failedRuns) {
      const key = `failed:${schedule.id}:${run.id}`
      if (handled.has(key)) continue
      items.push({
        id: key,
        kind: 'failed-report',
        scheduleId: schedule.id,
        scheduleName: schedule.name ?? schedule.id,
        runId: run.id,
        agentId,
        agentName: agent?.title ?? agentId,
        error: run.error ?? '実行に失敗しました',
        output: run.output?.trim()
          ? run.output.slice(0, OUTPUT_LIMIT)
          : recoverFailedReport(
              timelineEntries,
              schedule.id,
              run.id,
              runs.map((candidate) => {
                return candidate.id
              }),
            ),
      })
    }
    if (!agent) {
      const hasUnhandledDecision = [...latestByDecision.keys()].some((decisionId) => {
        return !handled.has(`decision:${schedule.id}:${decisionId}`)
      })
      if (hasUnhandledDecision) {
        if (
          !historicalAgentLookupComplete &&
          !historicalAgentLookupFailed &&
          !historicalAgents.has(agentId)
        ) {
          try {
            while (!historicalAgentLookupComplete && !historicalAgents.has(agentId)) {
              if (historicalAgentPagesRead >= MAX_HISTORICAL_AGENT_PAGES) {
                throw new Error('Paseo returned too many historical agent pages')
              }
              const allAgentPage = await paseo.agents.list({
                page: {
                  limit: 200,
                  ...(historicalAgentCursor ? { cursor: historicalAgentCursor } : {}),
                },
                filter: { includeArchived: true },
              })
              historicalAgentPagesRead += 1
              const pageInfo: unknown = allAgentPage.pageInfo
              if (!isRecord(pageInfo)) {
                throw new Error('Paseo returned invalid agent pagination state')
              }
              const hasMore = pageInfo.hasMore
              if (typeof hasMore !== 'boolean') {
                throw new Error('Paseo returned invalid agent pagination state')
              }
              if (hasMore) {
                const nextCursor = pageInfo.nextCursor
                if (
                  typeof nextCursor !== 'string' ||
                  nextCursor.length === 0 ||
                  seenCursors.has(nextCursor)
                ) {
                  throw new Error('Paseo returned invalid agent pagination state')
                }
                seenCursors.add(nextCursor)
                historicalAgentCursor = nextCursor
              } else {
                historicalAgentLookupComplete = true
              }
              for (const entry of allAgentPage.entries) {
                historicalAgents.set(entry.agent.id, entry.agent)
              }
              if (!hasMore) {
                break
              }
            }
          } catch {
            historicalAgentLookupFailed = true
          }
        }
        const historicalAgent = historicalAgents.get(agentId)
        let unavailableReason: string
        if (historicalAgentLookupFailed && !historicalAgent) {
          unavailableReason = '対象エージェントの状態を確認できないため'
        } else if (
          historicalAgent?.status === 'closed' ||
          (historicalAgent?.archivedAt !== null && historicalAgent?.archivedAt !== undefined)
        ) {
          unavailableReason = '対象エージェントは終了済みまたはアーカイブ済みのため'
        } else if (historicalAgent) {
          unavailableReason = '対象エージェントは通常一覧で利用できないため'
        } else {
          unavailableReason = '対象エージェントが見つからないため'
        }
        warnings.push(
          `${schedule.name ?? schedule.id}: ${unavailableReason}、判断への回答はできません`,
        )
      }
      continue
    }
    for (const [decisionId, record] of latestByDecision) {
      const key = `decision:${schedule.id}:${decisionId}`
      if (handled.has(key)) continue
      items.push({
        id: key,
        kind: 'decision',
        scheduleId: schedule.id,
        scheduleName: schedule.name ?? schedule.id,
        runId: record.run.id,
        agentId,
        agentName: agent.title ?? agent.id,
        decisionId,
        title: record.decision.title,
        question: record.decision.question,
        context: record.decision.context,
        choices: record.decision.choices,
        allowFreeform: record.decision.allowFreeform,
      })
      // 非ブロック: 判断カードは作成したまま、追跡不能な参照のみ警告する。
      const referenceFindings = lintDecisionReferences(record.decision)
      if (referenceFindings.length > 0) {
        warnings.push(
          `${schedule.name ?? schedule.id}: 判断「${record.decision.title}」に追跡不能なGitHub参照が含まれています（${describeUntraceableReferences(referenceFindings)}）。参照先を特定できません。`,
        )
      }
    }
    for (const run of legacyRuns.slice(0, 3)) {
      const key = `legacy:${schedule.id}:${run.id}`
      if (handled.has(key)) continue
      items.push({
        id: key,
        kind: 'legacy-report',
        scheduleId: schedule.id,
        scheduleName: schedule.name ?? schedule.id,
        runId: run.id,
        agentId,
        agentName: agent.title ?? agent.id,
        output: run.output?.slice(0, OUTPUT_LIMIT) ?? '',
      })
    }
  }
  items.sort((left, right) => {
    return left.kind === 'permission' ? -1 : right.kind === 'permission' ? 1 : 0
  })
  return { items, warnings }
}

async function sendToAgent(
  paseo: PluginHandlerContext['paseo'],
  agentId: string,
  body: string,
): Promise<void> {
  const agents = await paseo.agents.list({
    page: { limit: 200 },
    filter: { includeArchived: false },
  })
  const target = agents.entries
    .map((entry) => {
      return entry.agent
    })
    .find((agent) => {
      return agent.id === agentId
    })
  if (!target || target.status === 'closed')
    throw new Error('対象エージェントが現在の一覧にありません。回答は送信していません。')
  await paseo.agents.ref(agentId).send(body)
}

async function findRun(
  scheduleId: string,
  runId: string,
  agentId: string,
): Promise<{ schedule: Schedule; output: string }> {
  const { schedules } = await readSchedules()
  const schedule = schedules.find((item) => {
    return item.id === scheduleId
  })
  if (!schedule || schedule.target.type !== 'agent' || schedule.target.agentId !== agentId)
    throw new Error('対象スケジュールが一致しません。回答は送信していません。')
  const run = schedule.runs.find((item) => {
    return item.id === runId && item.agentId === agentId && item.status === 'succeeded'
  })
  if (!run?.output) throw new Error('対象runの報告が見つからないため、回答は送信していません。')
  return { schedule, output: run.output.slice(0, OUTPUT_LIMIT) }
}

async function answerDecision(
  input: AnswerInput,
  context: PluginHandlerContext,
): Promise<{ sent: true }> {
  const key = `decision:${input.scheduleId}:${input.decisionId}`
  if ((await readHandled()).has(key)) throw new Error('この判断にはすでに回答済みです。')
  const { schedule, output } = await findRun(input.scheduleId, input.runId, input.agentId)
  const { decisions } = decisionsFromOutput(output)
  const decision = decisions.find((item) => {
    return item.id === input.decisionId
  })
  if (!decision) throw new Error('判断データが報告に見つかりません。回答は送信していません。')
  const answer = input.answer.trim()
  if (!answer || answer.length > 4000) throw new Error('回答は1〜4000文字で入力してください。')
  const referenceFindings = lintDecisionReferences(decision)
  const message = [
    `ユーザー回答: ${decision.title}`,
    `schedule=${schedule.name ?? schedule.id} (${schedule.id}) / run=${input.runId}`,
    `decisionId=${decision.id}`,
    decision.question,
    ...(referenceFindings.length > 0
      ? [
          `注: 前回の報告には追跡不能なGitHub参照が含まれていました（${describeUntraceableReferences(referenceFindings)}）。${FULL_URL_REFERENCE_GUIDANCE}`,
        ]
      : []),
    answer,
    'このrunは完了済みです。前回の作業状態を確認し、回答の範囲だけを同じ会話で続行してください。過去run全体を再実行せず、明示されていないmerge・deploy・不可逆操作は行わないでください。',
  ].join('\n\n')
  await sendToAgent(context.paseo, input.agentId, message)
  await markHandled(key)
  return { sent: true }
}

async function answerAgentDecision(input: {
  requestId: string
  answer: string
}): Promise<{ answered: true }> {
  const answer = input.answer.trim()
  if (!answer || answer.length > 4000) throw new Error('回答は1〜4000文字で入力してください。')
  if (!(await readAgentDecisionRequest(input.requestId)))
    throw new Error('判断依頼が見つかりません。')
  await answerAgentDecisionRequest(input.requestId, answer)
  return { answered: true }
}

async function answerWorkGroup(input: {
  workGroupId: string
  expectedRevision: number
  answerRequestId: string
  answers: { questionId: string; choiceId: string | null; text: string | null }[]
}): Promise<{ answered: true; answerSetId: string; created: boolean }> {
  return await answerWorkGroupDecision(input)
}

async function answerLegacy(
  input: LegacyAnswerInput,
  context: PluginHandlerContext,
): Promise<{ sent: true }> {
  const key = `legacy:${input.scheduleId}:${input.runId}`
  if ((await readHandled()).has(key)) throw new Error('この報告にはすでに回答済みです。')
  const { schedule } = await findRun(input.scheduleId, input.runId, input.agentId)
  const answer = input.answer.trim()
  if (!answer || answer.length > 4000) throw new Error('回答は1〜4000文字で入力してください。')
  const message = [
    `巡回報告へのユーザー回答: ${schedule.name ?? schedule.id}`,
    `schedule=${schedule.id} / run=${input.runId}`,
    answer,
    'このrunは完了済みです。これはrunの再開ではなく、回答を新しい指示として受け取る操作です。現在の状態を確認して続行してください。過去run全体を再実行せず、明示されていないmerge・deploy・不可逆操作は行わないでください。',
  ].join('\n\n')
  await sendToAgent(context.paseo, input.agentId, message)
  await markHandled(key)
  return { sent: true }
}

/**
 * SDKクライアントのagents.createはconfig.providerが"provider/model"形式を要求する
 * （parseProviderModelがdaemonへのリクエスト前にthrowする）が、scheduleのnew-agent
 * targetはprovider名-onlyしか持たない。daemonのschedule実行経路は内部で既定モデルを
 * 解決できるがpluginからはその経路を使えないため、作成前にprovider snapshotから
 * モデルを解決する: isDefaultを優先し、なければ最初のselectable（legacy以外）モデルを
 * 使う。解決できない場合はfail-closed（エージェントもhandled記録も作らず、再試行可能に
 * 保つ）する。
 */
async function resolveProviderModel(
  context: PluginHandlerContext,
  provider: string,
  cwd: string,
): Promise<string> {
  const trimmed = provider.trim()
  if (trimmed.includes('/')) return trimmed
  const { models, error } = await context.paseo.providers.listModels(trimmed, { cwd })
  if (error)
    throw new Error(
      `プロバイダー ${trimmed} のモデル一覧を取得できなかったため、指示は送信していません: ${error}`,
    )
  const selectable = (models ?? []).filter((model) => {
    return model.isSelectable !== false && model.legacy !== true
  })
  const chosen =
    selectable.find((model) => {
      return model.isDefault === true
    }) ?? selectable[0]
  if (!chosen)
    throw new Error(
      `プロバイダー ${trimmed} で利用可能なモデルが見つからないため、指示は送信していません。`,
    )
  return `${trimmed}/${chosen.id}`
}

async function answerNewAgentReport(
  input: { scheduleId: string; runId: string; answer: string },
  context: PluginHandlerContext,
): Promise<{ sent: true; agentId: string }> {
  const key = `new-agent-report:${input.scheduleId}:${input.runId}`
  if ((await readHandled()).has(key)) throw new Error('この報告にはすでに指示を送付済みです。')
  const { schedules } = await readSchedules()
  const schedule = schedules.find((item) => {
    return item.id === input.scheduleId
  })
  if (!schedule || schedule.target.type !== 'new-agent')
    throw new Error('対象のnew-agentスケジュールが見つからないため、指示は送信していません。')
  const run = schedule.runs.find((item) => {
    return item.id === input.runId && item.status !== 'running'
  })
  if (!run) throw new Error('対象runの報告が見つからないため、指示は送信していません。')
  const answer = input.answer.trim()
  if (!answer || answer.length > 4000) throw new Error('指示は1〜4000文字で入力してください。')
  const report = (run.output?.trim() || run.error?.trim() || '報告本文はありません。').slice(
    0,
    OUTPUT_LIMIT,
  )
  const message = [
    `新規agentスケジュール報告への追加指示: ${schedule.name ?? schedule.id}`,
    `schedule=${schedule.id} / run=${input.runId} / status=${run.status}`,
    '---',
    `報告内容:\n${report}`,
    '---',
    answer,
    'このrunは完了済みで、報告を受けて新しい指示を実行する操作です。runの再開やスケジュール自体の再実行・変更はせず、指示の範囲だけを実施し、最終回答に結果をまとめてください。',
  ].join('\n\n')
  const providerModel = await resolveProviderModel(
    context,
    schedule.target.config.provider,
    schedule.target.config.cwd,
  )
  const handle = await context.paseo.agents.create({
    config: { provider: providerModel },
    cwd: schedule.target.config.cwd,
    title: `報告への指示: ${schedule.name ?? schedule.id}`,
    prompt: message,
    idempotencyKey: `confirmation-center-new-agent-answer:${schedule.id}:${input.runId}`,
  })
  await markHandled(key)
  return { sent: true, agentId: handle.id }
}

async function dismissInboxItem(
  input: { id: string; revision?: number },
  context: PluginHandlerContext,
): Promise<{ dismissed: true }> {
  const { items } = await listInbox(context)
  const item = items.find((candidate) => {
    return candidate.id === input.id
  })
  if (!item) throw new Error('対象項目がすでに削除済み、または一覧にありません。')
  if (item.kind === 'permission')
    throw new Error('Paseoの承認待ちは削除できません。許可または拒否で応答してください。')
  if (item.kind === 'published-result') {
    if (input.revision !== item.revision) {
      throw new Error('外部結果が更新されています。最新の内容を確認してから操作してください。')
    }
    await dismissPublishedResult(item.id, input.revision)
  } else {
    await markHandled(item.id)
  }
  return { dismissed: true }
}

async function respondPermission(
  input: {
    agentId: string
    permissionId: string
    behavior: 'allow' | 'deny'
    selectedActionId?: string
    updatedInput?: Record<string, unknown>
  },
  context: PluginHandlerContext,
): Promise<{ resolved: true }> {
  const agents = await context.paseo.agents.list({
    page: { limit: 200 },
    filter: { includeArchived: false },
  })
  const target = agents.entries
    .map((entry) => {
      return entry.agent
    })
    .find((agent) => {
      return agent.id === input.agentId
    })
  const permission = target?.pendingPermissions?.find((request) => {
    return request.id === input.permissionId
  })
  if (!target || !permission) throw new Error('承認待ちが更新済み、または存在しません。')
  const action = input.selectedActionId
    ? permission.actions?.find((item) => {
        return item.id === input.selectedActionId
      })
    : undefined
  if (input.selectedActionId && (!action || action.behavior !== input.behavior))
    throw new Error('選択した操作が承認待ちの内容と一致しません。')
  if (input.updatedInput && input.behavior !== 'allow')
    throw new Error('質問への回答は許可応答にのみ添付できます。')
  await context.paseo.agents.ref(input.agentId).respondToPermission({
    requestId: input.permissionId,
    response: {
      behavior: input.behavior,
      ...(input.selectedActionId ? { selectedActionId: input.selectedActionId } : {}),
      ...(input.updatedInput ? { updatedInput: input.updatedInput } : {}),
    },
  })
  return { resolved: true }
}

export function registerInboxHandlers(
  server: PluginServerContext,
  dependencies: { readWorkGroupDecisionItems?: typeof readWorkGroupDecisionItems } = {},
): void {
  const readWorkGroups = dependencies.readWorkGroupDecisionItems ?? readWorkGroupDecisionItems
  server.handle(listInboxRpc, (_input, context) => {
    return listInbox(context, readWorkGroups)
  })
  server.handle(answerDecisionRpc, (input, context) => {
    return answerDecision(input, context)
  })
  server.handle(answerAgentDecisionRpc, (input) => {
    return answerAgentDecision(input)
  })
  server.handle(answerWorkGroupDecisionRpc, (input) => {
    return answerWorkGroup(input)
  })
  server.handle(answerLegacyReportRpc, (input, context) => {
    return answerLegacy(input, context)
  })
  server.handle(answerNewAgentReportRpc, (input, context) => {
    return answerNewAgentReport(input, context)
  })
  server.handle(dismissInboxItemRpc, (input, context) => {
    return dismissInboxItem(input, context)
  })
  server.handle(respondPermissionRpc, (input, context) => {
    return respondPermission(input, context)
  })
}
