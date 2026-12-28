import { createHash } from 'node:crypto'

import { runBoundedCommand } from '../infrastructure/process.ts'
import {
  isoUtc,
  type LoopProposalContext,
  type LoopProposalContextInput,
  type LoopProposalQuestion,
  type LoopProposalReference,
  type LoopProposalVerificationFailureCode,
  type LoopProposalVerificationStatus,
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

export type GitHubIssueReference = {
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

type SnapshotResult =
  | { status: 'verified'; snapshot: ReferenceSnapshot }
  | {
      status: 'unavailable' | 'unsupported'
      failureCode: LoopProposalVerificationFailureCode
    }

type ReferenceResult = {
  questionIndex: number
  itemIndex: number
  result: SnapshotResult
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

// GitHub の PR・Issue を指す URL だけを読む。Project などほかの URL は null
export function githubIssueReferenceOf(value: string) {
  const reference = referenceOf(value)

  if (reference === null || reference.kind === 'project') {
    return null
  }

  // 先頭の 0 を除く。GraphQL は 007 を整数として読めず、同じ query のほかの PR・Issue まで読めなくなる
  return { ...reference, number: String(Number(reference.number)) }
}

// PR・Issue の URL を、comment の位置などを除いた形にそろえる。ほかの URL は null
export function githubItemUrlOf(value: string) {
  const reference = githubIssueReferenceOf(value)

  if (reference === null) {
    return null
  }

  const section = reference.kind === 'pr' ? 'pull' : 'issues'

  return `https://github.com/${reference.owner}/${reference.repo}/${section}/${reference.number}`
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
): Promise<
  { ok: true; data: unknown } | { ok: false; failureCode: LoopProposalVerificationFailureCode }
> {
  try {
    const result = await (ctx.runCommand ?? runBoundedCommand)('gh', args, {
      cwd: ctx.cwd,
      env: ctx.env,
      timeoutMs: ctx.timeoutMs ?? OBSERVATION_TIMEOUT_MS,
      stdout: { mode: 'strict', limitBytes: REFERENCE_STDOUT_LIMIT_BYTES },
      stderr: { mode: 'tail', limitBytes: 1024 },
    })

    if (result.terminationReason === 'timeout') {
      return { ok: false, failureCode: 'timeout' }
    }

    if (result.terminationReason !== undefined) {
      return {
        ok: false,
        failureCode:
          result.terminationReason === 'aborted' ? 'transport_error' : 'invalid_response',
      }
    }

    if (result.exitCode !== 0) {
      return { ok: false, failureCode: 'command_failed' }
    }

    const parsed: unknown = JSON.parse(result.stdout)
    return { ok: true, data: parsed }
  } catch {
    return { ok: false, failureCode: 'transport_error' }
  }
}

function keyOfSnapshot(parts: readonly (string | boolean)[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

async function issueSnapshot(
  reference: GitHubIssueReference,
  ctx: ProposalContextCommandContext,
): Promise<SnapshotResult> {
  const repository = `${reference.owner}/${reference.repo}`
  const result = await runGhJson(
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

  if (!result.ok) {
    return { status: 'unavailable', failureCode: result.failureCode }
  }

  const data = result.data
  if (
    !isRecord(data) ||
    !sameIssueReference(referenceOf(String(data.url ?? '')), reference) ||
    (data.state !== 'OPEN' &&
      data.state !== 'CLOSED' &&
      // gh は merge 済みの PR に CLOSED ではなく MERGED を返す。Issue には無い状態なので受け付けない
      (data.state !== 'MERGED' || reference.kind !== 'pr')) ||
    typeof data.updatedAt !== 'string'
  ) {
    return { status: 'unavailable', failureCode: 'invalid_response' }
  }

  const updatedAt = normalizeIsoUtc(data.updatedAt)

  if (updatedAt === null) {
    return { status: 'unavailable', failureCode: 'invalid_response' }
  }
  const state = data.state

  if (reference.kind === 'issue') {
    return {
      status: 'verified',
      snapshot: {
        baselineKey: keyOfSnapshot([reference.kind, state, updatedAt]),
        currentState: ctx.redact(`${state}・updatedAt ${updatedAt}`),
        resolved: state === 'CLOSED',
      },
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
    return { status: 'unavailable', failureCode: 'invalid_response' }
  }

  const resolved = state !== 'OPEN' || mergedAt !== null
  const statusText = resolved
    ? mergedAt === null
      ? state
      : `MERGED・mergedAt ${mergedAt}`
    : `OPEN・mergeStateStatus ${mergeStateStatus}・${isDraft ? 'draft' : 'not draft'}`

  return {
    status: 'verified',
    snapshot: {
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
    },
  }
}

function projectItemStatus(data: unknown, reference: GitHubProjectReference): string | null {
  const items = Array.isArray(data) ? data : isRecord(data) ? data.items : null

  if (!Array.isArray(items)) {
    return null
  }

  const item = items.find((entry) => {
    return isRecord(entry) && (entry.id === reference.itemId || entry.itemId === reference.itemId)
  })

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
): Promise<SnapshotResult> {
  const result = await runGhJson(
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
  if (!result.ok) {
    return { status: 'unavailable', failureCode: result.failureCode }
  }

  const status = projectItemStatus(result.data, reference)

  if (status === null) {
    return { status: 'unavailable', failureCode: 'invalid_response' }
  }

  const normalizedStatus = status.toLowerCase()
  const safeStatus = ctx.redact(status)
  return {
    status: 'verified',
    snapshot: {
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
    },
  }
}

async function snapshotOf(
  url: string,
  ctx: ProposalContextCommandContext,
): Promise<SnapshotResult> {
  const reference = referenceOf(url)

  if (reference === null) {
    return { status: 'unsupported', failureCode: 'unsupported_reference' }
  }

  if (reference.kind === 'project') {
    return await projectSnapshot(reference, ctx)
  }

  return await issueSnapshot(reference, ctx)
}

function questionStatusOf(question: LoopProposalQuestion, items: readonly LoopProposalReference[]) {
  if (
    items.every((item) => {
      return item.status === 'resolved'
    })
  ) {
    return {
      status: 'resolved' as const,
      reason: 'すべての対象が解決済みです',
      reasonCode: 'reference-resolved' as const,
    }
  }

  if (
    question.status === 'stale' ||
    items.some((item) => {
      return item.status === 'stale'
    })
  ) {
    const reasonCode =
      question.statusReasonCode ??
      (items.some((item) => {
        return item.verification.status === 'review_required'
      })
        ? 'manual-review'
        : 'decision-relevant-change')
    return {
      status: 'stale' as const,
      reason:
        reasonCode === 'manual-review'
          ? '過去の確認結果を自動判定できないため、人間の確認が必要です'
          : '参照先の判断に関係する状態変化が確認されました',
      reasonCode,
    }
  }

  return { status: 'active' as const, reason: null, reasonCode: null }
}

async function checkProposalContext(
  context: LoopProposalContext,
  ctx: ProposalContextCommandContext,
  nowMs: number,
  initial: boolean,
  acknowledgeUnverified = false,
): Promise<LoopProposalContext> {
  const checkedAt = isoUtc(nowMs)
  const references = context.questions.flatMap((question, questionIndex) => {
    return question.items.flatMap((item, itemIndex) => {
      return item.status === 'resolved' ? [] : [{ questionIndex, itemIndex, url: item.url }]
    })
  })
  const results: ReferenceResult[] = await Promise.all(
    references.map(async ({ questionIndex, itemIndex, url }) => {
      return {
        questionIndex,
        itemIndex,
        result: await snapshotOf(url, ctx),
      }
    }),
  )
  const snapshots = new Map<string, SnapshotResult>()

  for (const result of results) {
    snapshots.set(`${result.questionIndex}:${result.itemIndex}`, result.result)
  }

  const questions = context.questions.map((question, questionIndex) => {
    const items = question.items.map((item, itemIndex): LoopProposalReference => {
      if (item.status === 'resolved') {
        return item
      }

      const result = snapshots.get(`${questionIndex}:${itemIndex}`)
      if (result === undefined) return item

      const verificationStatus: LoopProposalVerificationStatus =
        result.status === 'verified' ? 'verified' : result.status

      if (result.status !== 'verified') {
        return {
          ...item,
          currentState: initial
            ? result.status === 'unsupported'
              ? '参照先の形式が未対応のため現在状態を確認できません（未検証）'
              : '参照先の現在状態を取得できませんでした（未検証。直前の判定を維持）'
            : item.currentState,
          verification: {
            ...item.verification,
            status: verificationStatus,
            lastAttemptAt: checkedAt,
            failureCode: result.failureCode,
          },
        }
      }

      const snapshot = result.snapshot
      const hasBaseline = item.baselineKey !== null
      const baselineMatches = hasBaseline && snapshot.baselineKey === item.baselineKey
      const captureAcknowledgedBaseline =
        !initial &&
        acknowledgeUnverified &&
        (item.verification.status === 'review_required' || !hasBaseline)
      const requiresReview =
        !captureAcknowledgedBaseline &&
        (item.verification.status === 'review_required' || (!initial && !hasBaseline))
      const status = snapshot.resolved
        ? 'resolved'
        : item.status === 'stale'
          ? 'stale'
          : requiresReview
            ? item.status
            : initial || baselineMatches || captureAcknowledgedBaseline
              ? 'active'
              : 'stale'
      const verification = requiresReview
        ? {
            status: 'review_required' as const,
            lastAttemptAt: checkedAt,
            lastVerifiedAt: item.verification.lastVerifiedAt,
            failureCode: null,
          }
        : {
            status: 'verified' as const,
            lastAttemptAt: checkedAt,
            lastVerifiedAt: checkedAt,
            failureCode: null,
          }

      return {
        ...item,
        currentState: snapshot.currentState,
        baselineKey:
          initial || captureAcknowledgedBaseline ? snapshot.baselineKey : item.baselineKey,
        checkedAt,
        status,
        verification,
      }
    })
    const questionStatus = questionStatusOf(question, items)

    return {
      ...question,
      items,
      status: questionStatus.status,
      statusReason: questionStatus.reason,
      statusReasonCode: questionStatus.reasonCode,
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
    questions: input.questions.map((question) => {
      return {
        question: ctx.redact(question.question),
        items: question.items.map((item) => {
          return {
            label: ctx.redact(item.label),
            url: ctx.redact(item.url),
            observedState: ctx.redact(item.currentState),
            currentState: ctx.redact(item.currentState),
            baselineKey: null,
            checkedAt: null,
            status: 'active',
            verification: {
              status: 'unavailable',
              lastAttemptAt: null,
              lastVerifiedAt: null,
              failureCode: null,
            },
          }
        }),
        choices: question.choices.map((choice) => {
          return {
            id: choice.id,
            meaning: ctx.redact(choice.meaning),
          }
        }),
        ask: ctx.redact(question.ask),
        recommendation:
          question.recommendation === null
            ? null
            : {
                choiceId: question.recommendation.choiceId,
                reason: ctx.redact(question.recommendation.reason),
              },
        status: 'active',
        statusReason: null,
        statusReasonCode: null,
        manuallyReviewedAt: null,
      }
    }),
  }

  return await checkProposalContext(context, ctx, nowMs, true)
}

export async function refreshProposalContext(
  context: LoopProposalContext,
  ctx: ProposalContextCommandContext,
  nowMs: number,
  options: { acknowledgeUnverified?: boolean } = {},
): Promise<LoopProposalContext> {
  return await checkProposalContext(
    context,
    ctx,
    nowMs,
    false,
    options.acknowledgeUnverified === true,
  )
}

export function markProposalContextUnavailable(
  context: LoopProposalContext,
  nowMs: number,
): LoopProposalContext {
  const attemptedAt = isoUtc(nowMs)
  return {
    ...context,
    checkedAt: attemptedAt,
    questions: context.questions.map((question) => {
      return {
        ...question,
        items: question.items.map((item) => {
          if (item.status === 'resolved') return item
          return {
            ...item,
            verification: {
              ...item.verification,
              status: 'unavailable',
              lastAttemptAt: attemptedAt,
              failureCode: 'command_failed',
            },
          }
        }),
      }
    }),
  }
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
  const activeSections = sections.filter((section) => {
    return section.status === 'active'
  })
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
          .map((section) => {
            return `Q${section.questionNumber}: ${questionAsk(section.askLine)}`
          })
          .join(' / ')}`
      : sections.length === 0
        ? 'この判断が欲しい: ありません（すべて解決済みです）'
        : 'この判断が欲しい: ありません（すべて stale のため古い選択肢は無効です）',
  )

  return lines.join('\n')
}
