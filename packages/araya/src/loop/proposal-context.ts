import { createHash } from 'node:crypto'

import { runBoundedCommand } from '../infrastructure/process.ts'
import {
  isoUtc,
  type LoopProposalContext,
  type LoopProposalContextInput,
  type LoopProposalQuestion,
  type LoopProposalReference,
} from './model.ts'
import { OBSERVATION_TIMEOUT_MS } from './observe.ts'
import type { PluginContext } from './plugin.ts'

const PROJECT_ITEM_LIMIT = 300
const REFERENCE_STDOUT_LIMIT_BYTES = 4 * 1024 * 1024
const REFERENCE_STATUS_CHARS = 160
// gh は秒精度（YYYY-MM-DDTHH:MM:SSZ）で返すため、ミリ秒は省略可能にする
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u

type ProposalContextCommandContext = Pick<
  PluginContext,
  'cwd' | 'env' | 'runCommand' | 'timeoutMs'
> & {
  redact: (text: string) => string
}

type GitHubIssueReference = {
  kind: 'issue' | 'pr'
  owner: string
  repo: string
  number: string
}

type GitHubProjectReference = {
  kind: 'project'
  owner: string
  projectNumber: string
  itemId: string
}

type GitHubReference = GitHubIssueReference | GitHubProjectReference

type ReferenceSnapshot = {
  baselineKey: string
  currentState: string
  resolved: boolean
}

type ReferenceResult = {
  questionIndex: number
  itemIndex: number
  snapshot: ReferenceSnapshot | null
  // GitHub / Project の URL として解釈できるか（false は read-only 取得の対象外）
  supported: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeIsoUtc(value: unknown): string | null {
  if (typeof value !== 'string' || !ISO_UTC_PATTERN.test(value)) {
    return null
  }

  const epochMs = Date.parse(value)

  if (!Number.isFinite(epochMs)) {
    return null
  }

  const normalized = new Date(epochMs).toISOString()
  // 2026-02-31 のような繰り上がる日付を拒否する（秒部分までが元の値と一致すること）
  return normalized.slice(0, 19) === value.slice(0, 19) ? normalized : null
}

function referenceOf(value: string): GitHubReference | null {
  let url: URL

  try {
    url = new URL(value)
  } catch {
    return null
  }

  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.username || url.password) {
    return null
  }

  const issueOrPull =
    /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(issues|pull)\/(\d{1,12})\/?$/u.exec(url.pathname)

  if (
    issueOrPull?.[1] !== undefined &&
    issueOrPull[2] !== undefined &&
    issueOrPull[4] !== undefined
  ) {
    return {
      kind: issueOrPull[3] === 'pull' ? 'pr' : 'issue',
      owner: issueOrPull[1],
      repo: issueOrPull[2],
      number: issueOrPull[4],
    }
  }

  const project =
    /^\/(?:orgs|users)\/([A-Za-z0-9_.-]+)\/projects\/(\d{1,12})(?:\/views\/\d{1,12})?\/?$/u.exec(
      url.pathname,
    )
  const itemId = url.searchParams.get('itemId')

  if (
    project?.[1] !== undefined &&
    project[2] !== undefined &&
    itemId !== null &&
    /^[A-Za-z0-9_-]{1,160}$/u.test(itemId)
  ) {
    return { kind: 'project', owner: project[1], projectNumber: project[2], itemId }
  }

  return null
}

function sameIssueReference(left: GitHubReference | null, right: GitHubIssueReference) {
  return (
    left?.kind === right.kind &&
    left.owner.toLowerCase() === right.owner.toLowerCase() &&
    left.repo.toLowerCase() === right.repo.toLowerCase() &&
    left.number === right.number
  )
}

async function runGhJson(
  args: readonly string[],
  ctx: ProposalContextCommandContext,
): Promise<unknown | null> {
  try {
    const result = await (ctx.runCommand ?? runBoundedCommand)('gh', args, {
      cwd: ctx.cwd,
      env: ctx.env,
      timeoutMs: ctx.timeoutMs ?? OBSERVATION_TIMEOUT_MS,
      stdout: { mode: 'strict', limitBytes: REFERENCE_STDOUT_LIMIT_BYTES },
      stderr: { mode: 'tail', limitBytes: 1024 },
    })

    if (result.exitCode !== 0 || result.terminationReason !== undefined) {
      return null
    }

    const parsed: unknown = JSON.parse(result.stdout)
    return parsed
  } catch {
    return null
  }
}

function keyOfSnapshot(parts: readonly (string | boolean)[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

async function issueSnapshot(
  reference: GitHubIssueReference,
  ctx: ProposalContextCommandContext,
): Promise<ReferenceSnapshot | null> {
  const repository = `${reference.owner}/${reference.repo}`
  const data = await runGhJson(
    [
      reference.kind,
      'view',
      reference.number,
      '--repo',
      repository,
      '--json',
      reference.kind === 'pr'
        ? 'state,updatedAt,mergeStateStatus,mergedAt,isDraft,url'
        : 'state,updatedAt,url',
    ],
    ctx,
  )

  if (
    !isRecord(data) ||
    !sameIssueReference(referenceOf(String(data.url ?? '')), reference) ||
    (data.state !== 'OPEN' && data.state !== 'CLOSED') ||
    typeof data.updatedAt !== 'string'
  ) {
    return null
  }

  const updatedAt = normalizeIsoUtc(data.updatedAt)

  if (updatedAt === null) {
    return null
  }
  const state = data.state

  if (reference.kind === 'issue') {
    return {
      baselineKey: keyOfSnapshot([reference.kind, state, updatedAt]),
      currentState: ctx.redact(`${state}・updatedAt ${updatedAt}`),
      resolved: state === 'CLOSED',
    }
  }

  const mergeStateStatus =
    typeof data.mergeStateStatus === 'string' && /^[A-Z_]+$/u.test(data.mergeStateStatus)
      ? data.mergeStateStatus
      : 'UNKNOWN'
  const isDraft = typeof data.isDraft === 'boolean' ? data.isDraft : false
  const rawMergedAt = data.mergedAt === null || data.mergedAt === undefined ? null : data.mergedAt
  const mergedAt = rawMergedAt === null ? null : normalizeIsoUtc(rawMergedAt)

  if (rawMergedAt !== null && mergedAt === null) {
    return null
  }

  const resolved = state === 'CLOSED' || mergedAt !== null
  const statusText = resolved
    ? mergedAt === null
      ? 'CLOSED'
      : `MERGED・mergedAt ${mergedAt}`
    : `OPEN・mergeStateStatus ${mergeStateStatus}・${isDraft ? 'draft' : 'not draft'}`

  return {
    baselineKey: keyOfSnapshot([
      reference.kind,
      state,
      updatedAt,
      mergeStateStatus,
      isDraft,
      mergedAt ?? '',
    ]),
    currentState: ctx.redact(`${statusText}・updatedAt ${updatedAt}`),
    resolved,
  }
}

function projectItemStatus(data: unknown, reference: GitHubProjectReference): string | null {
  const items = Array.isArray(data) ? data : isRecord(data) ? data.items : null

  if (!Array.isArray(items)) {
    return null
  }

  const item = items.find(
    (entry) =>
      {return isRecord(entry) && (entry.id === reference.itemId || entry.itemId === reference.itemId)},
  )

  if (!isRecord(item) || typeof item.status !== 'string') {
    return null
  }

  const status = [...item.status]
    .map((character) => {
      const codePoint = character.codePointAt(0) ?? 0
      return codePoint <= 0x1f || codePoint === 0x7f ? ' ' : character
    })
    .join('')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, REFERENCE_STATUS_CHARS)

  return status === '' ? null : status
}

async function projectSnapshot(
  reference: GitHubProjectReference,
  ctx: ProposalContextCommandContext,
): Promise<ReferenceSnapshot | null> {
  const data = await runGhJson(
    [
      'project',
      'item-list',
      reference.projectNumber,
      '--owner',
      reference.owner,
      '--limit',
      String(PROJECT_ITEM_LIMIT),
      '--format',
      'json',
    ],
    ctx,
  )
  const status = projectItemStatus(data, reference)

  if (status === null) {
    return null
  }

  const normalizedStatus = status.toLowerCase()
  const safeStatus = ctx.redact(status)
  return {
    baselineKey: keyOfSnapshot([
      'project',
      reference.owner.toLowerCase(),
      reference.projectNumber,
      reference.itemId,
      status,
    ]),
    currentState: ctx.redact(`board status: ${safeStatus}`),
    resolved: ['done', 'closed', 'resolved', 'complete', 'completed', 'merged'].includes(
      normalizedStatus,
    ),
  }
}

async function snapshotOf(
  url: string,
  ctx: ProposalContextCommandContext,
): Promise<ReferenceSnapshot | null> {
  const reference = referenceOf(url)

  if (reference === null) {
    return null
  }

  if (reference.kind === 'project') {
    return await projectSnapshot(reference, ctx)
  }

  return await issueSnapshot(reference, ctx)
}

function questionStatusOf(
  question: LoopProposalQuestion,
  items: readonly LoopProposalReference[],
  initial: boolean,
) {
  if (items.every((item) => {return item.status === 'resolved'})) {
    return { status: 'resolved' as const, reason: 'すべての対象が解決済みです' }
  }

  if ((!initial && question.status === 'stale') || items.some((item) => {return item.status === 'stale'})) {
    return {
      status: 'stale' as const,
      reason: '対象の状態が変化したか、現在状態を再確認できません',
    }
  }

  return { status: 'active' as const, reason: null }
}

async function checkProposalContext(
  context: LoopProposalContext,
  ctx: ProposalContextCommandContext,
  nowMs: number,
  initial: boolean,
): Promise<LoopProposalContext> {
  const checkedAt = isoUtc(nowMs)
  const references = context.questions.flatMap((question, questionIndex) =>
    {return question.items.flatMap((item, itemIndex) =>
      {return item.status === 'resolved' ? [] : [{ questionIndex, itemIndex, url: item.url }]},
    )},
  )
  const results: ReferenceResult[] = await Promise.all(
    references.map(async ({ questionIndex, itemIndex, url }) => {return {
      questionIndex,
      itemIndex,
      snapshot: await snapshotOf(url, ctx),
      supported: referenceOf(url) !== null,
    }}),
  )
  const snapshots = new Map<string, ReferenceSnapshot | null>()
  const unsupported = new Set<string>()

  for (const result of results) {
    snapshots.set(`${result.questionIndex}:${result.itemIndex}`, result.snapshot)

    if (!result.supported) {
      unsupported.add(`${result.questionIndex}:${result.itemIndex}`)
    }
  }

  const questions = context.questions.map((question, questionIndex) => {
    const items = question.items.map((item, itemIndex): LoopProposalReference => {
      if (item.status === 'resolved') {
        return item
      }

      const snapshot = snapshots.get(`${questionIndex}:${itemIndex}`) ?? null

      if (snapshot === null) {
        if (unsupported.has(`${questionIndex}:${itemIndex}`)) {
          return {
            ...item,
            currentState: '参照先の現在状態を再確認できません（read-only 取得失敗または未対応 URL）',
            checkedAt,
            status: 'stale',
          }
        }

        // read-only 取得の失敗は「変化した」証拠ではない。未検証として直前の状態を保ち、質問を無効にしない
        return {
          ...item,
          currentState: '参照先の現在状態を取得できませんでした（未検証。直前の判定を維持）',
          checkedAt,
          status: initial ? 'active' : item.status,
        }
      }

      const status = snapshot.resolved
        ? 'resolved'
        : initial
          ? 'active'
          : item.status === 'stale'
            ? 'stale'
            : item.baselineKey === null || snapshot.baselineKey === item.baselineKey
              ? 'active'
              : 'stale'

      return {
        ...item,
        currentState: snapshot.currentState,
        // 初回の取得に失敗していた item は、最初に取得できた状態を基準にする
        baselineKey: initial || item.baselineKey === null ? snapshot.baselineKey : item.baselineKey,
        checkedAt,
        status,
      }
    })
    const questionStatus = questionStatusOf(question, items, initial)

    return {
      ...question,
      items,
      status: questionStatus.status,
      statusReason: questionStatus.reason,
    }
  })

  return { ...context, checkedAt, questions }
}

export async function captureProposalContext(
  input: LoopProposalContextInput,
  ctx: ProposalContextCommandContext,
  nowMs: number,
): Promise<LoopProposalContext> {
  const now = isoUtc(nowMs)

  const context: LoopProposalContext = {
    observedAt: now,
    checkedAt: now,
    questions: input.questions.map((question) => {return {
      question: ctx.redact(question.question),
      items: question.items.map((item) => {return {
        label: ctx.redact(item.label),
        url: ctx.redact(item.url),
        observedState: ctx.redact(item.currentState),
        currentState: ctx.redact(item.currentState),
        baselineKey: null,
        checkedAt: null,
        status: 'stale',
      }}),
      choices: question.choices.map((choice) => {return {
        id: choice.id,
        meaning: ctx.redact(choice.meaning),
      }}),
      ask: ctx.redact(question.ask),
      recommendation:
        question.recommendation === null
          ? null
          : {
              choiceId: question.recommendation.choiceId,
              reason: ctx.redact(question.recommendation.reason),
            },
      status: 'stale',
      statusReason: '状態の再確認待ち',
    }}),
  }

  return await checkProposalContext(context, ctx, nowMs, true)
}

export async function refreshProposalContext(
  context: LoopProposalContext,
  ctx: ProposalContextCommandContext,
  nowMs: number,
): Promise<LoopProposalContext> {
  return await checkProposalContext(context, ctx, nowMs, false)
}

export type ProposalContextSection = {
  questionNumber: number
  status: 'active' | 'stale'
  lines: string[]
  askLine: string
}

function oneLine(value: string) {
  return value
    .replace(/[\r\n\t]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
}

function questionAsk(value: string) {
  return oneLine(value).replace(/^この判断が欲しい[:：]\s*/u, '')
}

function referenceStatusLabel(status: LoopProposalReference['status']) {
  switch (status) {
    case 'active':
      return '有効'
    case 'stale':
      return 'stale'
    case 'resolved':
      return '解決済み'
  }
}

export function proposalContextSections(context: LoopProposalContext): ProposalContextSection[] {
  return context.questions
    .flatMap((question, index) => {
      if (question.status === 'resolved') {
        return []
      }

      const questionNumber = index + 1
      const status = question.status
      const lines = [
        `質問 Q${questionNumber} [${status === 'active' ? '有効' : 'stale'}]: ${oneLine(question.question)}`,
      ]

      if (question.statusReason !== null) {
        lines.push(`状態の理由: ${oneLine(question.statusReason)}`)
      }

      for (const item of question.items) {
        const urlLabel = new URL(item.url).hostname === 'github.com' ? 'GitHub URL' : '対象 URL'
        lines.push(`対象: ${oneLine(item.label)}`)
        lines.push(`${urlLabel}: ${oneLine(item.url)}`)
        lines.push(`現在の状態: ${oneLine(item.currentState)}`)
        lines.push(
          `対象の状態: ${referenceStatusLabel(item.status)}・確認時刻 ${item.checkedAt ?? '未確認'}`,
        )
      }

      lines.push(status === 'active' ? '選択肢:' : '選択肢（この質問は stale のため無効）:')
      for (const choice of question.choices) {
        lines.push(`(${choice.id}) ${oneLine(choice.meaning)}`)
      }

      if (question.recommendation !== null) {
        lines.push(
          `${status === 'active' ? '推奨' : '以前の推奨（無効）'}: (${question.recommendation.choiceId}) ${oneLine(question.recommendation.reason)}`,
        )
      }

      return [
        {
          questionNumber,
          status,
          lines,
          askLine:
            status === 'active'
              ? `この判断が欲しい: ${questionAsk(question.ask)}`
              : 'この質問は stale で、判断対象ではありません。',
        },
      ]
    })
    .sort((left, right) => {
      if (left.status !== right.status) return left.status === 'stale' ? -1 : 1
      return left.questionNumber - right.questionNumber
    })
}

export function renderProposalContext(context: LoopProposalContext) {
  const sections = proposalContextSections(context)
  const activeSections = sections.filter((section) => {return section.status === 'active'})
  const lines = [`状態の最終確認: ${context.checkedAt}`]

  for (const section of sections) {
    lines.push(...section.lines)
    if (section.status === 'stale') {
      lines.push(section.askLine)
    }
  }

  lines.push(
    activeSections.length > 0
      ? `この判断が欲しい: ${activeSections
          .map((section) => {return `Q${section.questionNumber}: ${questionAsk(section.askLine)}`})
          .join(' / ')}`
      : sections.length === 0
        ? 'この判断が欲しい: ありません（すべて解決済みです）'
        : 'この判断が欲しい: ありません（すべて stale のため古い選択肢は無効です）',
  )

  return lines.join('\n')
}
