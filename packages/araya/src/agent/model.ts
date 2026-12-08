import fs from 'node:fs/promises'
import path from 'node:path'

import {
  clampThinkingLevel,
  createAssistantMessageEventStream,
  type AssistantMessage,
  type ThinkingLevel as PiThinkingLevel,
} from '@earendil-works/pi-ai'
import type { ModelRuntime } from '@earendil-works/pi-coding-agent'

import { loadPiSdk } from '../config/environment.ts'
import {
  formatModel,
  type ConfigModel,
  type ConfigModelReference,
  type ThinkingLevel,
} from '../config/model.ts'

// thinking level が設定ファイルにも Pi の設定にも無いときの値。Pi の既定（core/defaults.js の DEFAULT_THINKING_LEVEL）に合わせる
const DEFAULT_THINKING_LEVEL: ThinkingLevel = 'medium'

export type ModelLookup = Pick<
  ModelRuntime,
  'getModel' | 'hasConfiguredAuth' | 'getAvailableSnapshot'
>

// Pi の設定（SettingsManager）のうち、model の既定を決めるもの
export type PiModelSettings = {
  getDefaultProvider(): string | undefined
  getDefaultModel(): string | undefined
  getDefaultThinkingLevel(): ThinkingLevel | undefined
  getModelThinkingLevel(provider: string, modelId: string): ThinkingLevel | undefined
}

// session が使う model。source は、設定ファイル（config.json）と Pi の既定のどちらから決めたか
// clampThinkingLevel の返り値なので Pi 側の ThinkingLevel（'off' は Pi の値に写像済み）
export type AgentModel = {
  provider: string
  id: string
  thinkingLevel: PiThinkingLevel
  source: 'araya-config' | 'pi-settings'
}

// Pi の model 一覧から 1 つ引いた model。Model<Api> の Api 束縛を名前で運ぶための別名
type PiModel = NonNullable<ReturnType<ModelLookup['getModel']>>

type UsableModelLookup =
  | { ok: true; model: PiModel }
  | { ok: false; message: string }

export type AgentModelResolution =
  | { ok: true; model: AgentModel }
  | { ok: false; message: string }

export type AgentModelChainResolution =
  | { ok: true; model: AgentModel; candidates: readonly ConfigModelReference[] }
  | { ok: false; message: string }

// model 一覧にあって認証も使える model を引く。無ければ利用不可の理由を message で返す
function lookupUsableModel(models: ModelLookup, provider: string, id: string): UsableModelLookup {
  const found = models.getModel(provider, id)

  if (found === undefined) {
    return { ok: false, message: `${formatModel({ provider, id })} は Pi の model 一覧にありません` }
  }

  const usable =
    models.hasConfiguredAuth(provider) ||
    models.getAvailableSnapshot().some((candidate) => {
      return candidate.provider === provider && candidate.id === id
    })

  if (!usable) {
    return { ok: false, message: `${formatModel({ provider, id })} の認証がありません。araya pi で /login を実行してください` }
  }

  return { ok: true, model: found }
}

// Pi の agent 設定に 'off' は無い。設定が 'off' のときは最小の thinking に写像する。
// model が対応しない level は clamp してから返す（clamp 後 'off' なら 'minimal'）
function resolveThinkingLevel(model: PiModel, requestedRaw: ThinkingLevel): PiThinkingLevel {
  const requested = requestedRaw === 'off' ? 'minimal' : requestedRaw
  const clamped = clampThinkingLevel(model, requested)

  return clamped === 'off' ? 'minimal' : clamped
}

// 設定ファイルの model、無ければ Pi の既定 model を使う。使えない model から別の model へは切り替えない
export function resolveAgentModel(
  models: ModelLookup,
  configured: ConfigModel | null,
  piSettings: PiModelSettings,
): AgentModelResolution {
  const provider = configured === null ? piSettings.getDefaultProvider() : configured.provider
  const id = configured === null ? piSettings.getDefaultModel() : configured.id

  if (provider === undefined || id === undefined) {
    return { ok: false, message: 'model が設定されていません。araya pi で /login と /model を実行してください' }
  }

  const lookup = lookupUsableModel(models, provider, id)

  if (!lookup.ok) {
    return lookup
  }

  const thinkingLevel = resolveThinkingLevel(
    lookup.model,
    configured?.thinkingLevel ??
      piSettings.getModelThinkingLevel(provider, id) ??
      piSettings.getDefaultThinkingLevel() ??
      DEFAULT_THINKING_LEVEL,
  )

  return {
    ok: true,
    model: {
      provider,
      id,
      thinkingLevel,
      source: configured === null ? 'pi-settings' : 'araya-config',
    },
  }
}

// /araya model など、実行中の session へ切り替える model 選択を解決する。
// model は configured 固定（Pi の既定へは戻さない）。thinking level の fallback だけ
// resolveAgentModel と同じ順（Pi settings の model 別 → 既定 → DEFAULT_THINKING_LEVEL）で補う
export function resolveConfiguredModel(
  models: ModelLookup,
  configured: ConfigModel,
  piSettings?: PiModelSettings,
): AgentModelResolution {
  const lookup = lookupUsableModel(models, configured.provider, configured.id)

  if (!lookup.ok) {
    return lookup
  }

  const thinkingLevel = resolveThinkingLevel(
    lookup.model,
    configured.thinkingLevel ??
      piSettings?.getModelThinkingLevel(configured.provider, configured.id) ??
      piSettings?.getDefaultThinkingLevel() ??
      DEFAULT_THINKING_LEVEL,
  )

  return {
    ok: true,
    model: {
      provider: configured.provider,
      id: configured.id,
      thinkingLevel,
      source: 'araya-config',
    },
  }
}

export function resolveAgentModelFallback(
  models: ModelLookup,
  candidate: ConfigModelReference,
  configured: ConfigModel | null,
  piSettings: PiModelSettings,
): AgentModelResolution {
  return resolveAgentModel(
    models,
    { ...candidate, thinkingLevel: configured?.thinkingLevel ?? null },
    piSettings,
  )
}

export function resolveAgentModelChain(
  models: ModelLookup,
  configured: ConfigModel | null,
  fallbacks: readonly ConfigModelReference[],
  piSettings: PiModelSettings,
): AgentModelChainResolution {
  const primary = resolveAgentModel(models, configured, piSettings)
  const primaryReference =
    configured ??
    (primary.ok
      ? primary.model
      : {
          provider: piSettings.getDefaultProvider(),
          id: piSettings.getDefaultModel(),
        })
  const remainingFallbacks =
    primaryReference.provider === undefined || primaryReference.id === undefined
      ? fallbacks
      : fallbacks.filter((candidate) => {
          return (
            candidate.provider !== primaryReference.provider ||
            candidate.id !== primaryReference.id
          )
        })

  if (primary.ok) {
    return {
      ...primary,
      candidates: [{ provider: primary.model.provider, id: primary.model.id }, ...remainingFallbacks],
    }
  }

  let last = primary
  for (let index = 0; index < remainingFallbacks.length; index += 1) {
    const candidate = remainingFallbacks[index]

    if (candidate === undefined) {
      continue
    }

    const attempt = resolveAgentModelFallback(models, candidate, configured, piSettings)

    if (attempt.ok) {
      return { ...attempt, candidates: remainingFallbacks.slice(index) }
    }

    last = attempt
  }

  return last
}

function hasExecutedToolSinceLatestUser(messages: Parameters<ModelRuntime['stream']>[1]['messages']) {
  let executed = false

  for (const message of messages) {
    if (message.role === 'user') {
      executed = false
    } else if (message.role === 'toolResult') {
      executed = true
    }
  }

  return executed
}

// ステータスprefixと本文を同じ規則で認識し、statusと本文の判定が食い違わないようにする。
// コロン形式は本文の大文字小文字に依存させず、スペース形式は本文誤検知を避けるため大文字制約を残す。
// コロン形式はcolon後に「数字+コロン」の行:列diagnosticや、セパレータ直後の数字（例: 500:17 の行:列）を
// ステータスとして扱わない。
const STATUS_PATTERNS = [
  /^\s*(?:[\w .-]*\bAPI error:\s*)?HTTP(?:\/\d(?:\.\d)?)?\s*(?:status(?:\s+code)?\s*)?[:=]?\s*(\d{3})\b/iu,
  /^\s*(?:request failed with\s+)?status(?:\s+code)?(?:\s*[:=]\s*|\s+)(\d{3})\b/iu,
  /^\s*(\d{3})\s*[:=](?!\s*\d+\s*[:=])(?!\d)\s*/u,
  /^\s*(\d{3})\s+(?=[A-Z{])/u,
]

function matchStatusPrefix(message: string) {
  for (const [index, pattern] of STATUS_PATTERNS.entries()) {
    const match = pattern.exec(message)
    if (match !== null) {
      return {
        status: Number(match[1]),
        confirmed: index < 2,
        body: message.slice(match[0].length).replace(/^[\s,:;-]+/, ''),
      }
    }
  }
  return undefined
}

function splitStatusPrefix(message: string, cause?: unknown): { status?: number; body: string; confirmed?: boolean } {
  if (typeof cause === 'object' && cause !== null) {
    for (const property of ['status', 'statusCode']) {
      const value = Reflect.get(cause, property)
      if (typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599) {
        // message にステータスprefixが重複していても除去し、本文のJSONを解析できるようにする
        return { status: value, body: matchStatusPrefix(message)?.body ?? message, confirmed: true }
      }
    }
  }

  return matchStatusPrefix(message) ?? { body: message }
}

function getStructuredError(body: string) {
  // 本文先頭の JSON だけを provider error 情報として扱い、検証文に引用された JSON は解析しない
  if (!body.trimStart().startsWith('{')) {
    return undefined
  }
  const start = body.indexOf('{')
  if (start < 0) {
    return undefined
  }
  // 文字列とエスケープを認識する括弧マッチングで最初の完全なJSONオブジェクトの終端を求める。
  // lastIndexOf('}') は後続text（例: request metadata）の閉じ括弧を選んで解析に失敗する。
  let depth = 0
  let inString = false
  let escaped = false
  let end = -1
  for (let index = start; index < body.length; index += 1) {
    const char = body[index]
    if (escaped) {
      escaped = false
      continue
    }
    if (char === '\\' && inString) {
      escaped = true
      continue
    }
    if (char === '"') {
      inString = !inString
      continue
    }
    if (inString) {
      continue
    }
    if (char === '{') {
      depth += 1
    } else if (char === '}') {
      depth -= 1
      if (depth === 0) {
        end = index
        break
      }
    }
  }
  if (end <= start) {
    return undefined
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(body.slice(start, end + 1))
  } catch {
    return undefined
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined
  }

  const error = Reflect.get(parsed, 'error')
  const nested =
    typeof error === 'object' && error !== null && !Array.isArray(error) ? error : undefined
  const nestedCode = nested === undefined ? undefined : Reflect.get(nested, 'code')
  const code = nestedCode ?? Reflect.get(parsed, 'code')
  const nestedMessage = nested === undefined ? undefined : Reflect.get(nested, 'message')
  // 具体的なmodel unavailableなメッセージが汎用messageに隠れないよう、文字列messageをすべて集める
  const messages = [
    nestedMessage,
    Reflect.get(parsed, 'message'),
    typeof error === 'string' ? error : undefined,
  ].filter((value): value is string => {
    return typeof value === 'string' && value.length > 0
  })

  return {
    code: typeof code === 'string' ? code : undefined,
    message: messages[0],
    messages,
    // 解析したJSONの後にあるテキスト（接続errorなどのretry cause）
    rest: body.slice(end + 1),
  }
}

// model unavailableなフレーズをstatus prefixと同じ規則で認識する
const MODEL_UNAVAILABLE_PATTERN = /^\s*(?:(?:(?:API error:\s*)?HTTP(?:\/\d(?:\.\d)?)?\s*(?:status(?:\s+code)?\s*)?[:=]?\s*\d{3}|(?:request failed with\s+)?status(?:\s+code)?\s*[:=]?\s*\d{3}|\d{3})\s*[:,-]?\s*)?(?:the\s+)?(?:no models loaded|model\s+['"]?[^'"\s]+['"]?\s+(?:does not exist|(?:is\s+)?not found|(?:is\s+)?not loaded|(?:is\s+)?not running|(?:is\s+)?unavailable)|model(?:\s+is)?\s+not found|models?\s+(?:not found|not loaded|unavailable))\b/iu

// 明示的なrate limit・overload・quota系のerror codeはHTTP statusがなくてもretry対象にする
const RETRYABLE_ERROR_CODE_PATTERN = /^(?:rate[_\s-]?limit(?:[_\s-]?(?:exceeded|error))?|too[_\s-]?many[_\s-]?requests|(?:usage|quota)[_\s-]?limit(?:[_\s-]?exceeded)?|quota[_\s-]?exceeded|insufficient[_\s-]?quota|(?:provider|server)[_\s-]?overloaded|server[_\s-]?is[_\s-]?overloaded|overloaded[_\s-]?error|service[_\s-]?unavailable)$/iu

// 明示的なclient error code（入力検証等）は再試行しても解決しないためretry対象外。
// heuristicへ通すとvalidation本文の "forbidden" 等が認証errorと誤判定される。
const CLIENT_ERROR_CODE_PATTERN = /^(?:invalid[_\s-]?request(?:[_\s-]?error)?|validation[_\s-]?error|bad[_\s-]?request|invalid[_\s-]?prompt[_\s-]?error)$/iu

// 明示的なvalidation error codeは入力検証の永続的失敗であり、本文冒頭数字から推定された
// retryable status（例: diagnosticの行番号 "500:"）より優先してfalseを返す。これにより
// "500: {...validation_error...}" の行番号がHTTP 500と誤推定されてfallbackするのを防ぐ。
// 汎用client code（invalid_request_error等）はretryable statusを潰さないためここには含めない。
const VALIDATION_ERROR_CODE_PATTERN = /^(?:validation[_\s-]?error|invalid[_\s-]?prompt[_\s-]?error)$/iu

// 引用範囲を左から一度だけ読み、異なる引用符の中にある記号を開始位置と誤認しない。
// 解釈できない未終端の引用はそのまま残す。
function stripQuotedLiterals(body: string) {
  let result = ''
  for (let index = 0; index < body.length; index += 1) {
    const quote = body[index]
    if (quote !== "'" && quote !== '"' && quote !== '`') {
      result += quote
      continue
    }
    const previous = body[index - 1] ?? ''
    if (quote === "'" && /[A-Za-z0-9_]/u.test(previous)) {
      const suffix = body.slice(index + 1)
      const prefixedLiteral = /[bBrRfFuU]/u.test(previous) &&
        (index === 1 || !/[A-Za-z0-9_]/u.test(body[index - 2] ?? '')) &&
        !/^s\b/u.test(suffix)
      if (!prefixedLiteral && (/^(?:s|t|re|ve|ll|d|m)\b/iu.test(suffix) || /^\s/u.test(suffix))) {
        result += quote
        continue
      }
    }
    let end = index + 1
    while (end < body.length) {
      if (body[end] === '\\') {
        end += 2
      } else if (body[end] === quote) {
        break
      } else {
        end += 1
      }
    }
    if (end === body.length || end > body.length) {
      result += quote
    } else {
      index = end
    }
  }
  return result
}

function isRetryableModelFailure(message: string, cause?: unknown) {
  const { status: httpStatus, body, confirmed } = splitStatusPrefix(message, cause)
  const structuredError = getStructuredError(body)
  const errorCode = structuredError?.code
  const modelUnavailableCode =
    errorCode !== undefined &&
    /^(?:model[_\s-]+(?:not[_\s-]+(?:found|loaded)|unavailable))$/iu.test(errorCode)
  const retryableStatus = [401, 403, 408, 425, 429, 500, 502, 503, 504].includes(
    httpStatus ?? 0,
  )

  if (modelUnavailableCode) {
    return true
  }

  // 明示的なmodel unavailableなメッセージは汎用error codeやstatusより優先する
  const modelUnavailableMessage = [...(structuredError?.messages ?? []), body].some((text) => {
    return MODEL_UNAVAILABLE_PATTERN.test(text)
  })

  if (modelUnavailableMessage) {
    return true
  }
  // 実際の例外属性または明示的な HTTP/status 表記を、構造化 code や推定より優先する。
  if (confirmed && httpStatus !== undefined) {
    return retryableStatus
  }
  if (errorCode !== undefined && RETRYABLE_ERROR_CODE_PATTERN.test(errorCode)) {
    return true
  }
  // 明示的なvalidation error code（validation_error等）は永続的な入力検証失敗。本文冒頭数字から
  // 推定されたretryable status（例: diagnosticの行番号 "500:"）より優先し、status short-circuit
  // より前にfalseを返す。これにより "500: {...validation_error...}" がHTTP 500と誤推定されて
  // fallbackするのを防ぐ。汎用client code（invalid_request_error等）はここには該当しない。
  if (errorCode !== undefined && VALIDATION_ERROR_CODE_PATTERN.test(errorCode)) {
    return false
  }
  // 構造化codeだけでretry可否を確定しない: 汎用code（request_failed等）が
  // body/restに残る明示的な接続error（ECONNREFUSED等）を隠さないため。
  // short-circuitの決定打はHTTP statusのみとし、確認済みのretryable HTTP status（429等）は
  // client error codeの早期returnより優先する。
  if (httpStatus !== undefined) {
    return retryableStatus
  }
  // 明示的なclient error code（invalid_request_error等）は再試行しても解決しないため、
  // heuristicへ通さずfalseを返す。validation本文の "forbidden" 等の認証error誤判定を防ぐ。
  // HTTP statusで確定しない場合のみ判定し、429等のretryable statusを潰さない。
  if (errorCode !== undefined && CLIENT_ERROR_CODE_PATTERN.test(errorCode)) {
    return false
  }

  // 構造化errorにmessageがある場合は抽出済み本文とJSON後のテキストだけを使い、JSONの引用表現自体を判定しない
  const structuredMessages = structuredError?.messages ?? []
  const heuristicTexts =
    structuredMessages.length > 0
      ? [
          ...structuredMessages.map((text) => stripQuotedLiterals(text)),
          stripQuotedLiterals(structuredError?.rest ?? ''),
        ]
      : [stripQuotedLiterals(body)]
  return heuristicTexts.some((text) => {
    return (
      /\b(?:rate[\s_-]?limit(?:ed)?|too many requests|usage[\s_-]?limit|quota (?:exceeded|reached)|(?:you\s+)?(?:exceeded|reached)\s+(?:your\s+)?(?:current\s+)?quota|overloaded|service unavailable)\b/iu.test(
        text,
      ) ||
      /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|fetch failed|connection refused)\b/iu.test(
        text,
      ) ||
      /\b(?:no api key found|no credentials(?: found)?|provider is not configured|incorrect api key|invalid api key|unauthorized)\b/iu.test(
        text,
      ) ||
      /^\s*forbidden\b/iu.test(text)
    )
  })
}

function createModelFailure(
  model: Parameters<ModelRuntime['stream']>[0],
  errorMessage: string,
): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'error',
    errorMessage,
    timestamp: Date.now(),
  }
}

function createTerminalErrorStream(model: Parameters<ModelRuntime['stream']>[0], cause: unknown) {
  const message = cause instanceof Error ? cause.message : String(cause)
  const failure = createModelFailure(model, message)
  const output = createAssistantMessageEventStream()
  output.push({ type: 'error', reason: 'error', error: failure })
  output.end(failure)
  return output
}

// Pi Durable の generation は models.streamSimple() を呼ぶため、response error の前に fallback stream を試す。
// 回答内容をすでに出力した後は二重応答を避けて切り替えない。
export function withAgentModelFallbacks(
  models: ModelRuntime,
  candidates: readonly ConfigModelReference[],
  resolveThinkingLevel?: (candidate: ConfigModelReference) => PiThinkingLevel | undefined,
) {
  const chain = candidates.filter((candidate) => {
    return models.getModel(candidate.provider, candidate.id) !== undefined
  })
  const originalStream = models.stream.bind(models)
  const originalStreamSimple = models.streamSimple.bind(models)
  const streamWith = (
    model: Parameters<ModelRuntime['stream']>[0],
    context: Parameters<ModelRuntime['stream']>[1],
    options: Parameters<ModelRuntime['stream']>[2],
    startStream: ModelRuntime['stream'] = originalStream,
    applyFallbackReasoning = false,
  ) => {
    const firstIndex = chain.findIndex((candidate) => {
      return candidate.provider === model.provider && candidate.id === model.id
    })

    if (firstIndex < 0 || hasExecutedToolSinceLatestUser(context.messages)) {
      try {
        return startStream(model, context, options)
      } catch (cause) {
        return createTerminalErrorStream(model, cause)
      }
    }
    if (firstIndex >= chain.length - 1) {
      try {
        return startStream(model, context, options)
      } catch (cause) {
        return createTerminalErrorStream(model, cause)
      }
    }

    const output = createAssistantMessageEventStream()
    void (async () => {
      let lastRetryableFailure: AssistantMessage | undefined

      for (let index = firstIndex; index < chain.length; index += 1) {
        const target = chain[index]
        const targetModel =
          target === undefined ? undefined : models.getModel(target.provider, target.id)

        if (target === undefined || targetModel === undefined) {
          continue
        }

        if (
          index > firstIndex &&
          !models.hasConfiguredAuth(target.provider) &&
          !models.getAvailableSnapshot().some((candidate) => {
            return candidate.provider === target.provider && candidate.id === target.id
          })
        ) {
          continue
        }

        const fallbackReasoning = resolveThinkingLevel?.(target)
        const targetOptions =
          index === firstIndex || !applyFallbackReasoning || fallbackReasoning === undefined
            ? options
            : ({ ...options, reasoning: fallbackReasoning } as Parameters<
                ModelRuntime['stream']
              >[2])
        let response: ReturnType<typeof startStream>
        try {
          response = startStream(targetModel, context, targetOptions)
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : String(cause)
          const failure = createModelFailure(targetModel, message)
          if (index < chain.length - 1 && isRetryableModelFailure(message, cause)) {
            lastRetryableFailure = failure
            continue
          }
          output.push({ type: 'error', reason: 'error', error: failure })
          output.end(failure)
          return
        }
        const pendingEvents: Parameters<typeof output.push>[0][] = []
        let emitted = false
        let useFallback = false

        for await (const event of response) {
          if (
            event.type === 'error' &&
            !emitted &&
            index < chain.length - 1 &&
            isRetryableModelFailure(event.error.errorMessage ?? '')
          ) {
            useFallback = true
            break
          }

          if (!emitted) {
            const hasContent =
              event.type === 'text_delta' ||
              event.type === 'thinking_delta' ||
              event.type === 'toolcall_delta'
                ? event.delta.length > 0
                : event.type === 'toolcall_end' || event.type === 'done' || event.type === 'error'

            if (!hasContent) {
              pendingEvents.push(event)
              continue
            }

            for (const pending of pendingEvents) {
              output.push(pending)
            }
            pendingEvents.length = 0
            emitted = true
          }

          output.push(event)
        }

        const finalMessage = await response.result()

        if (useFallback) {
          lastRetryableFailure = finalMessage
          continue
        }

        if (!emitted) {
          for (const pending of pendingEvents) {
            output.push(pending)
          }
        }
        output.end(finalMessage)
        return
      }

      const error =
        lastRetryableFailure ??
        ({
          role: 'assistant',
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'error',
          errorMessage: 'No usable model remains in the fallback chain',
          timestamp: Date.now(),
        } satisfies AssistantMessage)
      output.push({ type: 'error', reason: 'error', error })
      output.end(error)
    })().catch(() => {
      // Provider stream は通常 error event を返す。予期しない rejection も pending にしない。
      const error: AssistantMessage = {
        role: 'assistant',
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'error',
        errorMessage: 'Araya model fallback stream failed',
        timestamp: Date.now(),
      }
      output.push({ type: 'error', reason: 'error', error })
      output.end(error)
    })

    return output
  }

  return new Proxy(models, {
    get(target, property) {
      if (property === 'stream') {
        return (
          model: Parameters<ModelRuntime['stream']>[0],
          context: Parameters<ModelRuntime['stream']>[1],
          options: Parameters<ModelRuntime['stream']>[2],
        ) => {
          return streamWith(model, context, options, originalStream)
        }
      }
      if (property === 'streamSimple') {
        return (
          model: Parameters<ModelRuntime['streamSimple']>[0],
          context: Parameters<ModelRuntime['streamSimple']>[1],
          options: Parameters<ModelRuntime['streamSimple']>[2],
        ) => {
          return streamWith(
            model,
            context,
            options as Parameters<ModelRuntime['stream']>[2],
            originalStreamSimple as unknown as ModelRuntime['stream'],
            true,
          )
        }
      }

      const value: unknown = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

// Pi の認証（auth.json）と model 一覧（models.json）を読む ModelRuntime。model 一覧の取得で network は使わない
export async function createModelRuntime(input: { agentDir: string; storeDir: string }) {
  const { ModelRuntime } = await loadPiSdk(input.agentDir)
  await fs.mkdir(input.storeDir, { recursive: true, mode: 0o700 })
  const runtime = await ModelRuntime.create({
    authPath: path.join(input.agentDir, 'auth.json'),
    modelsPath: path.join(input.agentDir, 'models.json'),
    modelsStorePath: path.join(input.storeDir, 'models-store.json'),
    allowModelNetwork: false,
    refreshOnCreate: false,
  })
  await runtime.refresh({ allowNetwork: false })

  return runtime
}

// Pi の settings.json（agentDir）を読む。project の設定は使わない
export async function createPiModelSettings(input: { agentDir: string; settingsDir: string }) {
  const { SettingsManager } = await loadPiSdk(input.agentDir)
  await fs.mkdir(input.settingsDir, { recursive: true, mode: 0o700 })

  return SettingsManager.create(input.settingsDir, input.agentDir, { projectTrusted: false })
}
