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
import { createFallbackEvidence } from './fallback-evidence.ts'
import {
  formatModel,
  type ConfigModel,
  type ConfigModelReference,
  type ThinkingLevel,
} from '../config/model.ts'
import { typed } from '../typed.ts'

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
type AgentModel = {
  provider: string
  id: string
  thinkingLevel: PiThinkingLevel
  source: 'araya-config' | 'pi-settings'
}

// Pi の model 一覧から 1 つ引いた model。Model<Api> の Api 束縛を名前で運ぶための別名
type PiModel = NonNullable<ReturnType<ModelLookup['getModel']>>

type UsableModelLookup = { ok: true; model: PiModel } | { ok: false; message: string }

export type AgentModelResolution = { ok: true; model: AgentModel } | { ok: false; message: string }

export type AgentModelChainResolution =
  | { ok: true; model: AgentModel; candidates: readonly ConfigModelReference[] }
  | { ok: false; message: string }

// model 一覧にあって認証も使える model を引く。無ければ利用不可の理由を message で返す
function lookupUsableModel(models: ModelLookup, provider: string, id: string) {
  const found = models.getModel(provider, id)

  if (found === undefined) {
    return {
      ok: false,
      message: `${formatModel({ provider, id })} は Pi の model 一覧にありません`,
    } satisfies UsableModelLookup
  }

  if (!(
    models.hasConfiguredAuth(provider) ||
    models.getAvailableSnapshot().some((candidate) => {
      return candidate.provider === provider && candidate.id === id
    })
  )) {
    return {
      ok: false,
      message: `${formatModel({ provider, id })} の認証がありません。araya pi で /login を実行してください`,
    } satisfies UsableModelLookup
  }

  return { ok: true, model: found } satisfies UsableModelLookup
}

// Pi の agent 設定に 'off' は無い。設定が 'off' のときは最小の thinking に写像する。
// model が対応しない level は clamp してから返す（clamp 後 'off' なら 'minimal'）
function resolveThinkingLevel(model: PiModel, requestedRaw: ThinkingLevel) {
  const clamped = clampThinkingLevel(model, requestedRaw === 'off' ? 'minimal' : requestedRaw)

  return clamped === 'off' ? 'minimal' : clamped
}

// 設定ファイルの model、無ければ Pi の既定 model を使う。使えない model から別の model へは切り替えない
export function resolveAgentModel(
  models: ModelLookup,
  configured: ConfigModel | null,
  piSettings: PiModelSettings,
) {
  const provider = configured === null ? piSettings.getDefaultProvider() : configured.provider
  const id = configured === null ? piSettings.getDefaultModel() : configured.id

  if (provider === undefined || id === undefined) {
    return typed<AgentModelResolution>({
      ok: false,
      message: 'model が設定されていません。araya pi で /login と /model を実行してください',
    })
  }

  const lookup = lookupUsableModel(models, provider, id)

  if (!lookup.ok) {
    return typed<AgentModelResolution>(lookup)
  }

  return typed<AgentModelResolution>({
    ok: true,
    model: {
      provider,
      id,
      thinkingLevel: resolveThinkingLevel(
        lookup.model,
        configured?.thinkingLevel ??
          piSettings.getModelThinkingLevel(provider, id) ??
          piSettings.getDefaultThinkingLevel() ??
          DEFAULT_THINKING_LEVEL,
      ),
      source: configured === null ? 'pi-settings' : 'araya-config',
    },
  })
}

// /araya model など、実行中の session へ切り替える model 選択を解決する。
// model は configured 固定（Pi の既定へは戻さない）。thinking level の fallback だけ
// resolveAgentModel と同じ順（Pi settings の model 別 → 既定 → DEFAULT_THINKING_LEVEL）で補う
export function resolveConfiguredModel(
  models: ModelLookup,
  configured: ConfigModel,
  piSettings?: PiModelSettings,
) {
  const lookup = lookupUsableModel(models, configured.provider, configured.id)

  if (!lookup.ok) {
    return typed<AgentModelResolution>(lookup)
  }

  return typed<AgentModelResolution>({
    ok: true,
    model: {
      provider: configured.provider,
      id: configured.id,
      thinkingLevel: resolveThinkingLevel(
        lookup.model,
        configured.thinkingLevel ??
          piSettings?.getModelThinkingLevel(configured.provider, configured.id) ??
          piSettings?.getDefaultThinkingLevel() ??
          DEFAULT_THINKING_LEVEL,
      ),
      source: 'araya-config',
    },
  })
}

export function resolveAgentModelFallback(
  models: ModelLookup,
  candidate: ConfigModelReference,
  configured: ConfigModel | null,
  piSettings: PiModelSettings,
) {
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
) {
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
            candidate.provider !== primaryReference.provider || candidate.id !== primaryReference.id
          )
        })

  if (primary.ok) {
    return typed<AgentModelChainResolution>({
      ...primary,
      candidates: [
        { provider: primary.model.provider, id: primary.model.id },
        ...remainingFallbacks,
      ],
    })
  }

  let last = primary
  for (let index = 0; index < remainingFallbacks.length; index += 1) {
    const candidate = remainingFallbacks[index]

    if (candidate === undefined) {
      continue
    }

    const attempt = resolveAgentModelFallback(models, candidate, configured, piSettings)

    if (attempt.ok) {
      return typed<AgentModelChainResolution>({
        ...attempt,
        candidates: remainingFallbacks.slice(index),
      })
    }

    last = attempt
  }

  return typed<AgentModelChainResolution>(last)
}

// satisfies では stopReason が literal に絞られて後から書き換えられないため、引数の型で AssistantMessage に揃える
function toAssistantMessage(message: AssistantMessage) {
  return message
}

function createModelFailure(model: Parameters<ModelRuntime['stream']>[0], errorMessage: string) {
  return toAssistantMessage({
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
  })
}

function createTerminalErrorStream(model: Parameters<ModelRuntime['stream']>[0], cause: unknown) {
  const failure = createModelFailure(model, cause instanceof Error ? cause.message : String(cause))
  const output = createAssistantMessageEventStream()
  output.push({ type: 'error', reason: 'error', error: failure })
  output.end(failure)
  return output
}

type StreamStart =
  | { ok: true; response: ReturnType<ModelRuntime['stream']> }
  | { ok: false; cause: unknown }

// stream の開始時の同期例外だけを捕まえる。引数の組み立ては呼び出し側（try の外）で終わらせる
function settleStreamStart(
  startStream: ModelRuntime['stream'],
  ...args: Parameters<ModelRuntime['stream']>
) {
  try {
    return { ok: true, response: startStream(...args) } satisfies StreamStart
  } catch (cause) {
    return { ok: false, cause } satisfies StreamStart
  }
}

// model 切り替え 1 回分の観測記録（#216 段階 1）。挙動は変えず、切り替えた事実だけを残す。
// message・応答本文・secret は含めない。
export type ModelFallbackLogEvent = {
  from: ConfigModelReference
  to: ConfigModelReference
  kind: ReturnType<ReturnType<typeof createFallbackEvidence>['classify']>['kind']
  status?: number
  retryAfterMs?: number
  durationMs: number
}

function defaultModelFallbackLogger(event: ModelFallbackLogEvent) {
  process.stderr.write(`${JSON.stringify({ type: 'araya_model_fallback', ...event })}\n`)
}

// Pi Durable の generation は models.streamSimple() を呼ぶため、response error の前に fallback stream を試す。
// 既存toolResultを含む同じcontextで切り替え、回答内容をすでに出力した後は二重応答を避けて切り替えない。
export function withAgentModelFallbacks(
  models: ModelRuntime,
  candidates: readonly ConfigModelReference[],
  resolveThinkingLevel?: (candidate: ConfigModelReference) => PiThinkingLevel | undefined,
  onFallback: (event: ModelFallbackLogEvent) => void = defaultModelFallbackLogger,
) {
  const chain = candidates.filter((candidate) => {
    return models.getModel(candidate.provider, candidate.id) !== undefined
  })
  const originalStream = models.stream.bind(models)
  const originalStreamSimple = models.streamSimple.bind(models)
  function streamWith(
    model: Parameters<ModelRuntime['stream']>[0],
    context: Parameters<ModelRuntime['stream']>[1],
    options: Parameters<ModelRuntime['stream']>[2],
    startStream: ModelRuntime['stream'] = originalStream,
    applyFallbackReasoning = false,
  ) {
    const firstIndex = chain.findIndex((candidate) => {
      return candidate.provider === model.provider && candidate.id === model.id
    })

    if (firstIndex < 0) {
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
        if (index > firstIndex && options?.signal?.aborted) {
          const aborted = createModelFailure(model, 'Request was aborted')
          aborted.stopReason = 'aborted'
          output.push({ type: 'error', reason: 'aborted', error: aborted })
          output.end(aborted)
          return
        }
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

        const attemptStartedAt = Date.now()
        const fallbackReasoning = resolveThinkingLevel?.(target)
        const targetOptions: Parameters<ModelRuntime['stream']>[2] =
          index === firstIndex || !applyFallbackReasoning || fallbackReasoning === undefined
            ? options
            : { ...options, reasoning: fallbackReasoning }
        const evidence = createFallbackEvidence(targetOptions?.fetch ?? globalThis.fetch)
        const started = settleStreamStart(startStream, targetModel, context, {
          ...targetOptions,
          ...(new Set([
            'openai-completions',
            'openai-responses',
            'openai-codex-responses',
            'azure-openai-responses',
            'anthropic-messages',
            'mistral-conversations',
            'pi-messages',
          ]).has(targetModel.api)
            ? { fetch: evidence.fetch }
            : {}),
          ...(targetModel.api === 'openai-codex-responses' && targetOptions?.transport === undefined
            ? { transport: 'sse' as const }
            : {}),
          onResponse: async (response, model) => {
            evidence.recordStatus(response.status)
            await targetOptions?.onResponse?.(response, model)
          },
        })
        if (!started.ok) {
          const failure = createModelFailure(
            targetModel,
            started.cause instanceof Error ? started.cause.message : String(started.cause),
          )
          evidence.recordFailure(started.cause)
          if (
            index < chain.length - 1 &&
            !targetOptions?.signal?.aborted &&
            evidence.shouldFallback()
          ) {
            const classification = evidence.classify()
            const next = chain[index + 1]
            if (next !== undefined) {
              onFallback({
                from: { provider: targetModel.provider, id: targetModel.id },
                to: next,
                kind: classification.kind,
                ...(classification.status !== undefined ? { status: classification.status } : {}),
                ...(classification.retryAfterMs !== undefined
                  ? { retryAfterMs: classification.retryAfterMs }
                  : {}),
                durationMs: Date.now() - attemptStartedAt,
              })
            }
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

        for await (const event of started.response) {
          if (
            event.type === 'error' &&
            event.reason !== 'aborted' &&
            !targetOptions?.signal?.aborted &&
            !emitted &&
            index < chain.length - 1 &&
            evidence.shouldFallback()
          ) {
            const classification = evidence.classify()
            const next = chain[index + 1]
            if (next !== undefined) {
              onFallback({
                from: { provider: targetModel.provider, id: targetModel.id },
                to: next,
                kind: classification.kind,
                ...(classification.status !== undefined ? { status: classification.status } : {}),
                ...(classification.retryAfterMs !== undefined
                  ? { retryAfterMs: classification.retryAfterMs }
                  : {}),
                durationMs: Date.now() - attemptStartedAt,
              })
            }
            useFallback = true
            break
          }

          if (!emitted) {
            if (
              !(event.type === 'text_delta' ||
              event.type === 'thinking_delta' ||
              event.type === 'toolcall_delta'
                ? event.delta.length > 0
                : event.type === 'toolcall_end' || event.type === 'done' || event.type === 'error')
            ) {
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

        const finalMessage = await started.response.result()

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
            options,
            (simpleModel, simpleContext, simpleOptions) => {
              const toolChoice = simpleOptions?.toolChoice
              return originalStreamSimple(simpleModel, simpleContext, {
                ...simpleOptions,
                toolChoice: toolChoice === 'auto' || toolChoice === 'none' ? toolChoice : undefined,
              })
            },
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
