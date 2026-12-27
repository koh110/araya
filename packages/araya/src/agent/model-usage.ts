import type { AssistantMessage } from '@earendil-works/pi-ai'
import { UsageDoc, type ConversationId, type Tx, type UsageState } from '@earendil-works/pi-durable'

import type { LoopModelUsage } from '../loop/model.ts'

const TOKEN_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'] as const
// provider が返したときだけある内訳
const TOKEN_DETAIL_FIELDS = ['cacheWrite1h', 'reasoning', 'imageOutput'] as const
const COST_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite', 'total'] as const

type TokenField = (typeof TOKEN_FIELDS)[number]

function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

type ModelCounters = UsageState['models'][string]

function tokenDelta(before: ModelCounters | undefined, after: ModelCounters | undefined) {
  // UsageDoc は保存済みの JSON。型どおりでない値は推測せず未知にする
  if (typeof after !== 'object' || after === null) return null

  const delta: Record<TokenField, number> = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
  }

  for (const field of TOKEN_FIELDS) {
    const current: unknown = after[field]
    const prior: unknown = before === undefined ? 0 : before[field]
    if (!isTokenCount(current) || !isTokenCount(prior) || current < prior) return null
    delta[field] = current - prior
  }

  return delta
}

// pi-durable を通さずに送った request の使用量を、その会話の UsageDoc に加える。
// pi-durable 1.11.0 以降は、公開 API の recordUsage で置き換えられる
export async function recordModelUsage(
  tx: Tx,
  conversationId: ConversationId,
  response: Pick<AssistantMessage, 'provider' | 'model' | 'usage'>,
) {
  const { usage } = response
  const { models } = await tx.doc(UsageDoc, conversationId)
  const key = `${response.provider}/${response.model}`
  models[key] ??= {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
  const total = models[key]

  for (const field of TOKEN_FIELDS) {
    total[field] += usage[field]
  }
  for (const field of TOKEN_DETAIL_FIELDS) {
    const added = usage[field]
    if (added !== undefined) total[field] = (total[field] ?? 0) + added
  }
  for (const field of COST_FIELDS) {
    total.cost[field] += usage.cost[field]
  }
}

// UsageDoc は worker の child conversation ごとの累積値。submission 直前の baseline を引き、
// 再接続で重複せず、それ以前の usage をこの作業に帰属させない。求められない場合は null（不明）
export function modelUsageSince(before: UsageState, after: UsageState) {
  if (typeof before.models !== 'object' || before.models === null) return null
  if (typeof after.models !== 'object' || after.models === null) return null
  if (
    Object.keys(before.models).some((modelId) => {
      return !Object.hasOwn(after.models, modelId)
    })
  ) {
    return null
  }

  const models: string[] = []
  const totals: Record<TokenField, number> = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
  }

  for (const modelId of Object.keys(after.models).sort()) {
    const delta = tokenDelta(before.models[modelId], after.models[modelId])
    if (delta === null) return null

    if (
      TOKEN_FIELDS.every((field) => {
        return delta[field] === 0
      })
    )
      continue
    if (delta.totalTokens === 0) return null

    for (const field of TOKEN_FIELDS) {
      const next = totals[field] + delta[field]
      if (!Number.isSafeInteger(next)) return null
      totals[field] = next
    }
    models.push(modelId)
  }

  if (models.length === 0 || totals.totalTokens === 0) return null

  return {
    models,
    inputTokens: totals.input,
    outputTokens: totals.output,
    cacheReadTokens: totals.cacheRead,
    cacheWriteTokens: totals.cacheWrite,
    totalTokens: totals.totalTokens,
  } satisfies LoopModelUsage
}
