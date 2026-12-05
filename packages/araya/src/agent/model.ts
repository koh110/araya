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

export type AgentModelResolution = { ok: true; model: AgentModel } | { ok: false; message: string }

// 設定ファイルの model、無ければ Pi の既定 model を使う。使えない model から別の model へは切り替えない
export function resolveAgentModel(
  models: ModelLookup,
  configured: ConfigModel | null,
  piSettings: PiModelSettings,
): AgentModelResolution {
  const provider = configured === null ? piSettings.getDefaultProvider() : configured.provider
  const id = configured === null ? piSettings.getDefaultModel() : configured.id

  if (provider === undefined || id === undefined) {
    return {
      ok: false,
      message: 'model が設定されていません。araya pi で /login と /model を実行してください',
    }
  }

  const found = models.getModel(provider, id)

  if (found === undefined) {
    return {
      ok: false,
      message: `${formatModel({ provider, id })} は Pi の model 一覧にありません`,
    }
  }

  const usable =
    models.hasConfiguredAuth(provider) ||
    models.getAvailableSnapshot().some((candidate) => {
      return candidate.provider === provider && candidate.id === id
    })

  if (!usable) {
    return {
      ok: false,
      message: `${formatModel({ provider, id })} の認証がありません。araya pi で /login を実行してください`,
    }
  }

  // Pi の agent 設定に 'off' は無い。設定が 'off' のときは最小の thinking に写像する
  const requestedRaw =
    configured?.thinkingLevel ??
    piSettings.getModelThinkingLevel(provider, id) ??
    piSettings.getDefaultThinkingLevel() ??
    DEFAULT_THINKING_LEVEL
  const requested = requestedRaw === 'off' ? 'minimal' : requestedRaw
  const clamped = clampThinkingLevel(found, requested)

  return {
    ok: true,
    model: {
      provider,
      id,
      thinkingLevel: clamped === 'off' ? 'minimal' : clamped,
      source: configured === null ? 'pi-settings' : 'araya-config',
    },
  }
}

// Pi Durable の generation は models.streamSimple() を呼ぶため、response error の前に fallback stream を試す。
// 回答内容をすでに出力した後は二重応答を避けて切り替えない。
export function withAgentModelFallbacks(
  models: ModelRuntime,
  candidates: readonly ConfigModelReference[],
) {
  const chain = candidates.filter((candidate) => {
    return models.getModel(candidate.provider, candidate.id) !== undefined
  })
  const retryableFailure =
    /(?:\b429\b|rate.?limit|usage.?limit|too many requests|quota|overload|unavailable|(?:ECONN|ETIMEDOUT|ENOTFOUND)|connection refused|fetch failed|\b(?:500|502|503|504)\b|unauthori[sz]ed|forbidden|provider is not configured|no credentials|model.*not found)/iu
  const originalStream = models.stream.bind(models)
  const originalStreamSimple = models.streamSimple.bind(models)
  const streamWith = (
    model: Parameters<ModelRuntime['stream']>[0],
    context: Parameters<ModelRuntime['stream']>[1],
    options: Parameters<ModelRuntime['stream']>[2],
    startStream: ModelRuntime['stream'] = originalStream,
  ) => {
    const firstIndex = chain.findIndex((candidate) => {
      return candidate.provider === model.provider && candidate.id === model.id
    })

    if (firstIndex < 0 || firstIndex >= chain.length - 1) {
      return startStream(model, context, options)
    }

    const output = createAssistantMessageEventStream()
    void (async () => {
      for (let index = firstIndex; index < chain.length; index += 1) {
        const target = chain[index]
        const targetModel =
          target === undefined ? undefined : models.getModel(target.provider, target.id)

        if (targetModel === undefined) {
          continue
        }

        const response = startStream(targetModel, context, options)
        const pendingEvents: Parameters<typeof output.push>[0][] = []
        let emitted = false
        let useFallback = false

        for await (const event of response) {
          if (
            event.type === 'error' &&
            !emitted &&
            index < chain.length - 1 &&
            retryableFailure.test(event.error.errorMessage ?? '')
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
