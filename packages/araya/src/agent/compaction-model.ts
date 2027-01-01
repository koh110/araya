import type { AssistantMessage, Message } from '@earendil-works/pi-ai'
import type { Context } from '@earendil-works/chord/context'
import type { Models } from '@earendil-works/pi-ai'
import { CompactionTask, hook, type ConversationId } from '@earendil-works/pi-durable'

import type { ThinkingLevel } from '../config/model.ts'

const TOOL_RESULT_MAX_CHARS = 2_000
type CompactionThinkingLevel = Exclude<ThinkingLevel, 'off'>

const SUMMARIZATION_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`

const SUMMARIZATION_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work. If the conversation starts with an earlier summary, preserve its information and fold the newer messages into it.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`

type CompactionModelInput = {
  provider: string
  modelId: string
  thinkingLevel: CompactionThinkingLevel
  log?: (entry: Record<string, unknown>) => void
}

type CompactionSummaryInput = CompactionModelInput & {
  messages: readonly Message[]
  models: Pick<Models, 'getModel' | 'completeSimple'>
  context: Context
  recordUsage: (response: AssistantMessage) => Promise<void>
}

function contentText(content: Message['content']) {
  if (typeof content === 'string') {
    return content
  }

  return content
    .flatMap((block) => {
      return block.type === 'text' ? [block.text] : []
    })
    .join('\n')
}

function truncate(text: string, maxChars: number) {
  if (text.length <= maxChars) {
    return text
  }

  return `${text.slice(0, maxChars)}\n\n[... ${text.length - maxChars} more characters truncated]`
}

export function serializeCompactionConversation(messages: readonly Message[]) {
  const parts: string[] = []

  for (const message of messages) {
    if (message.role === 'user') {
      const text = contentText(message.content)

      if (text.length > 0) {
        parts.push(`[User]: ${text}`)
      }
    } else if (message.role === 'assistant') {
      const text = message.content.flatMap((content) => {
        return content.type === 'text' ? [content.text] : []
      })
      const calls = message.content.flatMap((content) => {
        return content.type === 'toolCall'
          ? [
              `${content.name}(${Object.entries(content.arguments)
                .map(([key, value]) => {
                  return `${key}=${JSON.stringify(value)}`
                })
                .join(', ')})`,
            ]
          : []
      })

      if (text.length > 0) {
        parts.push(`[Assistant]: ${text.join('\n')}`)
      }

      if (calls.length > 0) {
        parts.push(`[Assistant tool calls]: ${calls.join('; ')}`)
      }
    } else if (message.role === 'toolResult') {
      const text = contentText(message.content)

      if (text.length > 0) {
        parts.push(`[Tool result]: ${truncate(text, TOOL_RESULT_MAX_CHARS)}`)
      }
    }
  }

  return parts.join('\n\n')
}

function summaryText(message: {
  stopReason: string
  content: readonly { type: string; text?: string }[]
}) {
  if (
    message.stopReason !== 'stop' ||
    message.content.some((content) => {
      return content.type === 'toolCall'
    })
  ) {
    return undefined
  }

  const text = message.content
    .flatMap((content) => {
      return content.type === 'text' && content.text !== undefined ? [content.text] : []
    })
    .join('\n')
    .trim()

  return text.length > 0 ? text : undefined
}

function safeLog(log: CompactionModelInput['log'], entry: Record<string, unknown>) {
  try {
    log?.(entry)
  } catch {
    // 診断ログの失敗で会話処理を止めない
  }
}

function logFallback(input: CompactionModelInput, reason: string) {
  safeLog(input.log, {
    type: 'araya_compaction_model_fallback',
    provider: input.provider,
    modelId: input.modelId,
    reason,
  })
}

export function createCompactionModelHook(
  input: CompactionModelInput & {
    recordUsage: (
      conversationId: ConversationId,
      response: AssistantMessage,
      context: Context,
    ) => Promise<void>
  },
) {
  return hook(CompactionTask, {
    beforeCompact: async ({ messages }, api, context) => {
      const summary = await summarizeWithCompactionModel({
        ...input,
        messages,
        models: api.models,
        context,
        recordUsage: async (response) => {
          await input.recordUsage(api.conversationId, response, context)
        },
      })

      return summary === undefined ? undefined : { kind: 'summary', summary }
    },
  })
}

export async function summarizeWithCompactionModel(input: CompactionSummaryInput) {
  const model = input.models.getModel(input.provider, input.modelId)

  if (model === undefined) {
    logFallback(input, 'model_unavailable')
    return undefined
  }

  // timestamp と prompt の組み立ては、呼び出し失敗の扱い（try）の外で行う
  return requestSummary(
    input,
    model,
    Date.now(),
    `<conversation>\n${serializeCompactionConversation(input.messages)}\n</conversation>\n\n${SUMMARIZATION_PROMPT}`,
  )
}

async function requestSummary(
  input: CompactionSummaryInput,
  model: NonNullable<ReturnType<CompactionSummaryInput['models']['getModel']>>,
  timestamp: number,
  prompt: string,
) {
  try {
    const response = await input.models.completeSimple(
      model,
      {
        messages: [
          { role: 'system', content: SUMMARIZATION_SYSTEM_PROMPT, timestamp },
          { role: 'user', content: prompt, timestamp },
        ],
      },
      {
        // maxTokens は渡さない。組み込みの要約と同じく、モデルの上限と残りの context から provider が決める。
        // reserveTokens から求めると、thinking を含む出力が足りず要約が途中で切れる
        // （https://github.com/earendil-works/pi/issues/13546）
        cacheRetention: 'none',
        reasoning: input.thinkingLevel,
        signal: input.context.abortSignal,
        telemetry: input.context.telemetry,
      },
    )
    // 要約として採用しない応答でも、使用量は発生している
    await input.recordUsage(response)
    input.context.abortSignal?.throwIfAborted()

    const summary = summaryText(response)
    safeLog(input.log, {
      type: 'araya_compaction_model_result',
      provider: response.provider,
      modelId: response.model,
      outcome: summary === undefined ? 'fallback' : 'summary',
      ...(summary === undefined ? { reason: response.stopReason } : {}),
      durationMs: response.durationMs ?? null,
      usage: {
        input: response.usage.input,
        output: response.usage.output,
        total: response.usage.totalTokens,
        cost: response.usage.cost.total,
      },
    })

    return summary
  } catch (error) {
    if (input.context.abortSignal?.aborted) {
      throw error
    }

    logFallback(input, 'request_error')
    return undefined
  }
}
