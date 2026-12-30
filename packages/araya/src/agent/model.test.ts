import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'
import {
  createAssistantMessageEventStream,
  type FauxResponseFactory,
  type Message,
} from '@earendil-works/pi-ai'

import {
  resolveAgentModelChain,
  resolveConfiguredModel,
  withAgentModelFallbacks,
  type ModelFallbackLogEvent,
  type ModelLookup,
  type PiModelSettings,
} from './model.ts'
import type { ThinkingLevel } from '../config/model.ts'
import { answer, createFauxModels, modelError, toolCall } from '../../test/support/faux-shiki.ts'
import { removeTempFixture } from '../../test/support/temp-fixture-removal.ts'

// /araya model の解決（resolveConfiguredModel）の test。
// faux provider の model（faux-1: reasoning なし、faux-reasoning-1: reasoning あり）を使う

function structuredModelError(status: number) {
  return (async (_context, options, _state, model) => {
    await options?.onResponse?.({ status, headers: {} }, model)
    return modelError('provider request failed')
  }) satisfies FauxResponseFactory
}

// faux-primary の stream 開始だけ同期的に例外を投げる runtime
function runtimeThrowingForPrimary<T extends Parameters<typeof withAgentModelFallbacks>[0]>(
  runtime: T,
) {
  return new Proxy(runtime, {
    get(target, property) {
      if (property === 'streamSimple') {
        return (...args: Parameters<typeof target.streamSimple>) => {
          const [model] = args
          if (model.id === 'faux-primary') {
            throw new Error('No API key found for provider')
          }
          return target.streamSimple(...args)
        }
      }

      const value: unknown = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

async function makeTempFixture() {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-agent-model-test-')),
  )
  return { root, agentDir: path.join(root, 'pi'), dataDir: path.join(root, 'data') }
}

function piSettings(
  input: {
    defaultProvider?: string
    defaultModel?: string
    defaultThinkingLevel?: ThinkingLevel
    modelThinkingLevel?: (provider: string, id: string) => ThinkingLevel | undefined
  } = {},
) {
  return {
    getDefaultProvider: () => {
      return input.defaultProvider
    },
    getDefaultModel: () => {
      return input.defaultModel
    },
    getDefaultThinkingLevel: () => {
      return input.defaultThinkingLevel
    },
    getModelThinkingLevel:
      input.modelThinkingLevel ??
      (() => {
        return undefined
      }),
  } satisfies PiModelSettings
}

test('resolveConfiguredModel: 設定された model をそのまま返し、thinking level は model の対応 capability に clamp する', async () => {
  const fixture = await makeTempFixture()

  try {
    const models = await createFauxModels(fixture)
    // Pi の既定が別の model を指していても、設定された model から其他的には切り替えない
    const settings = piSettings({ defaultProvider: 'openai', defaultModel: 'gpt-5.5' })

    // faux-1 は reasoning 対応でなく、対応 level は 'off' のみ → clamp 後 'off' は 'minimal' に写像
    const clamped = resolveConfiguredModel(
      models.runtime,
      { provider: models.model.provider, id: models.model.id, thinkingLevel: 'high' },
      settings,
    )

    assert.equal(clamped.ok, true)

    if (!clamped.ok) {
      throw new Error('resolveConfiguredModel が失敗しました')
    }

    assert.deepEqual(clamped.model, {
      provider: 'faux',
      id: 'faux-1',
      thinkingLevel: 'minimal',
      source: 'araya-config',
    })

    // 'off' も同様に最小の thinking へ写像する
    const off = resolveConfiguredModel(
      models.runtime,
      { provider: models.model.provider, id: models.model.id, thinkingLevel: 'off' },
      settings,
    )

    assert.equal(off.ok, true)

    if (!off.ok) {
      throw new Error('resolveConfiguredModel が失敗しました')
    }

    assert.equal(off.model.thinkingLevel, 'minimal')
  } finally {
    await removeTempFixture(fixture)
  }
})

test('resolveConfiguredModel: reasoning model の thinking level は保たれ、null のとき Pi settings → 既定 → DEFAULT の順で補う', async () => {
  const fixture = await makeTempFixture()

  try {
    const models = await createFauxModels(fixture, { reasoning: true })
    const model = { provider: models.model.provider, id: models.model.id }

    // 指定された level はそのまま（faux-reasoning-1 は off..high に対応）
    const explicit = resolveConfiguredModel(
      models.runtime,
      { ...model, thinkingLevel: 'high' },
      piSettings(),
    )

    assert.equal(explicit.ok, true)

    if (!explicit.ok) {
      throw new Error('resolveConfiguredModel が失敗しました')
    }

    assert.equal(explicit.model.thinkingLevel, 'high')
    assert.equal(explicit.model.source, 'araya-config')

    // thinkingLevel null: Pi settings の model 別が最初
    const perModel = resolveConfiguredModel(
      models.runtime,
      { ...model, thinkingLevel: null },
      piSettings({
        defaultThinkingLevel: 'high',
        modelThinkingLevel: () => {
          return 'low'
        },
      }),
    )

    assert.equal(perModel.ok, true)

    if (!perModel.ok) {
      throw new Error('resolveConfiguredModel が失敗しました')
    }

    assert.equal(perModel.model.thinkingLevel, 'low')

    // model 別がなければ Pi settings の既定
    const piDefault = resolveConfiguredModel(
      models.runtime,
      { ...model, thinkingLevel: null },
      piSettings({ defaultThinkingLevel: 'high' }),
    )

    assert.equal(piDefault.ok, true)

    if (!piDefault.ok) {
      throw new Error('resolveConfiguredModel が失敗しました')
    }

    assert.equal(piDefault.model.thinkingLevel, 'high')

    // どちらも無ければ DEFAULT_THINKING_LEVEL（medium）
    const fallback = resolveConfiguredModel(models.runtime, { ...model, thinkingLevel: null })

    assert.equal(fallback.ok, true)

    if (!fallback.ok) {
      throw new Error('resolveConfiguredModel が失敗しました')
    }

    assert.equal(fallback.model.thinkingLevel, 'medium')
  } finally {
    await removeTempFixture(fixture)
  }
})

test('resolveConfiguredModel: model 一覧に無い model は Pi の既定へ戻さず失敗を返す', async () => {
  const fixture = await makeTempFixture()

  try {
    const resolution = resolveConfiguredModel(
      (await createFauxModels(fixture)).runtime,
      { provider: 'faux', id: 'no-such-model', thinkingLevel: null },
      piSettings({ defaultProvider: 'openai', defaultModel: 'gpt-5.5' }),
    )

    assert.equal(resolution.ok, false)

    if (resolution.ok) {
      throw new Error('resolveConfiguredModel が成功してしまいました')
    }

    assert.equal(resolution.message, 'faux/no-such-model は Pi の model 一覧にありません')
  } finally {
    await removeTempFixture(fixture)
  }
})

test('resolveConfiguredModel: 認証の無い model は失敗を返す', async () => {
  const fixture = await makeTempFixture()

  try {
    const models = await createFauxModels(fixture)
    // model 一覧にはあるが、認証も available snapshot にも無い runtime を模す
    const resolution = resolveConfiguredModel(
      {
        getModel: (provider, id) => {
          return models.runtime.getModel(provider, id)
        },
        hasConfiguredAuth: () => {
          return false
        },
        getAvailableSnapshot: () => {
          return []
        },
      },
      { provider: models.model.provider, id: models.model.id, thinkingLevel: null },
      piSettings(),
    )

    assert.equal(resolution.ok, false)

    if (resolution.ok) {
      throw new Error('resolveConfiguredModel が成功してしまいました')
    }

    assert.equal(
      resolution.message,
      'faux/faux-1 の認証がありません。araya pi で /login を実行してください',
    )
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent model: request error の前に応答がなければ fallback model で回答する', async () => {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-model-fallback-test-')),
  )
  const fixture = {
    root,
    dataDir: path.join(root, 'data'),
    agentDir: path.join(root, 'pi'),
    devRoot: path.join(root, 'dev'),
  }
  await Promise.all(
    [fixture.dataDir, fixture.agentDir, fixture.devRoot].map((dir) => {
      return fs.mkdir(dir, { recursive: true })
    }),
  )
  const models = await createFauxModels(fixture, { modelIds: ['faux-primary', 'faux-fallback'] })

  try {
    const runtime = withAgentModelFallbacks(models.runtime, [
      models.model,
      { provider: models.model.provider, id: 'faux-fallback' },
    ])
    const primary = runtime.getModel(models.model.provider, models.model.id)
    assert.ok(primary)

    for (const status of [401, 403, 408, 425, 429, 500, 502, 503, 504]) {
      const error = String(status)
      models.faux.setResponses([structuredModelError(status), answer('fallback response')])
      const result = await runtime
        .streamSimple(primary, {
          messages: [{ role: 'user', content: 'hello', timestamp: Date.now() }],
        })
        .result()

      assert.equal(result.model, 'faux-fallback', error)
      assert.equal(result.content[0]?.type, 'text', error)
      assert.equal(
        result.content[0]?.type === 'text' ? result.content[0].text : '',
        'fallback response',
        error,
      )
    }
    assert.equal(models.faux.state.callCount, 18)
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent model: fallback 切り替えを 1 回の記録として残す（#216 段階 1）', async () => {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-model-fallback-log-test-')),
  )
  const fixture = {
    root,
    dataDir: path.join(root, 'data'),
    agentDir: path.join(root, 'pi'),
    devRoot: path.join(root, 'dev'),
  }
  await Promise.all(
    [fixture.dataDir, fixture.agentDir, fixture.devRoot].map((dir) => {
      return fs.mkdir(dir, { recursive: true })
    }),
  )
  const models = await createFauxModels(fixture, { modelIds: ['faux-primary', 'faux-fallback'] })
  const events: ModelFallbackLogEvent[] = []

  try {
    const runtime = withAgentModelFallbacks(
      models.runtime,
      [models.model, { provider: models.model.provider, id: 'faux-fallback' }],
      undefined,
      (event) => {
        events.push(event)
      },
    )
    const primary = runtime.getModel(models.model.provider, models.model.id)
    assert.ok(primary)
    models.faux.setResponses([structuredModelError(429), answer('fallback response')])
    const result = await runtime
      .streamSimple(primary, {
        messages: [{ role: 'user', content: 'hello', timestamp: Date.now() }],
      })
      .result()

    assert.equal(result.model, 'faux-fallback')
    assert.equal(
      result.content[0]?.type === 'text' ? result.content[0].text : '',
      'fallback response',
    )
    assert.equal(events.length, 1)
    assert.deepEqual(events[0]?.from, { provider: models.model.provider, id: models.model.id })
    assert.deepEqual(events[0]?.to, { provider: models.model.provider, id: 'faux-fallback' })
    assert.equal(events[0]?.kind, 'quota')
    assert.equal(events[0]?.status, 429)
    assert.equal(typeof events[0]?.durationMs, 'number')
    assert.ok((events[0]?.durationMs ?? -1) >= 0)
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent model: Pi の default model を primary として fallback chain に含める', async () => {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-model-default-fallback-test-')),
  )
  const fixture = {
    root,
    dataDir: path.join(root, 'data'),
    agentDir: path.join(root, 'pi'),
    devRoot: path.join(root, 'dev'),
  }
  await Promise.all(
    [fixture.dataDir, fixture.agentDir, fixture.devRoot].map((dir) => {
      return fs.mkdir(dir, { recursive: true })
    }),
  )
  const models = await createFauxModels(fixture, { modelIds: ['faux-primary', 'faux-fallback'] })

  try {
    const modelLookup: ModelLookup = {
      getModel: models.runtime.getModel.bind(models.runtime),
      hasConfiguredAuth: () => {
        return true
      },
      getAvailableSnapshot: () => {
        return []
      },
    }
    const piSettings: PiModelSettings = {
      getDefaultProvider: () => {
        return models.model.provider
      },
      getDefaultModel: () => {
        return models.model.id
      },
      getDefaultThinkingLevel: () => {
        return 'medium'
      },
      getModelThinkingLevel: () => {
        return undefined
      },
    }
    const fallback = { provider: models.model.provider, id: 'faux-fallback' }
    const withDefault = resolveAgentModelChain(
      modelLookup,
      null,
      [{ provider: models.model.provider, id: models.model.id }, fallback],
      piSettings,
    )

    assert.ok(withDefault.ok)
    assert.equal(withDefault.model.source, 'pi-settings')
    assert.deepEqual(withDefault.candidates, [
      { provider: models.model.provider, id: models.model.id },
      fallback,
    ])

    const unavailableDefault = resolveAgentModelChain(modelLookup, null, [fallback], {
      ...piSettings,
      getDefaultModel: () => {
        return 'missing-primary'
      },
    })

    assert.ok(unavailableDefault.ok)
    assert.equal(unavailableDefault.model.id, 'faux-fallback')
    assert.deepEqual(unavailableDefault.candidates, [fallback])
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent model: 起動時fallbackはprimaryの明示thinkingLevelを引き継ぐ', async () => {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-model-fallback-thinking-test-')),
  )
  const fixture = {
    root,
    dataDir: path.join(root, 'data'),
    agentDir: path.join(root, 'pi'),
    devRoot: path.join(root, 'dev'),
  }
  await Promise.all(
    [fixture.dataDir, fixture.agentDir, fixture.devRoot].map((dir) => {
      return fs.mkdir(dir, { recursive: true })
    }),
  )
  const models = await createFauxModels(fixture, { reasoning: true })

  try {
    const result = resolveAgentModelChain(
      {
        getModel: models.runtime.getModel.bind(models.runtime),
        hasConfiguredAuth: () => {
          return true
        },
        getAvailableSnapshot: () => {
          return []
        },
      },
      { provider: models.model.provider, id: 'missing-primary', thinkingLevel: 'high' },
      [{ provider: models.model.provider, id: models.model.id }],
      {
        getDefaultProvider: () => {
          return undefined
        },
        getDefaultModel: () => {
          return undefined
        },
        getDefaultThinkingLevel: () => {
          return 'medium'
        },
        getModelThinkingLevel: () => {
          return undefined
        },
      },
    )

    assert.ok(result.ok)
    assert.equal(result.model.id, models.model.id)
    assert.equal(result.model.thinkingLevel, 'high')
    assert.deepEqual(result.candidates, [{ provider: models.model.provider, id: models.model.id }])
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent model: request時fallbackはfallback model用のthinkingLevelを使う', async () => {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-model-request-thinking-test-')),
  )
  const fixture = {
    root,
    dataDir: path.join(root, 'data'),
    agentDir: path.join(root, 'pi'),
    devRoot: path.join(root, 'dev'),
  }
  await Promise.all(
    [fixture.dataDir, fixture.agentDir, fixture.devRoot].map((dir) => {
      return fs.mkdir(dir, { recursive: true })
    }),
  )
  const models = await createFauxModels(fixture, { modelIds: ['faux-primary', 'faux-fallback'] })
  const observed: { model: string; reasoning: string | undefined }[] = []
  const originalStreamSimple = models.runtime.streamSimple.bind(models.runtime)
  function instrumentedModels() {
    return new Proxy(models.runtime, {
      get(target, property) {
        if (property === 'streamSimple') {
          return (
            model: Parameters<typeof originalStreamSimple>[0],
            context: Parameters<typeof originalStreamSimple>[1],
            options: Parameters<typeof originalStreamSimple>[2],
          ) => {
            observed.push({ model: model.id, reasoning: options?.reasoning })
            return originalStreamSimple(model, context, options)
          }
        }

        const value: unknown = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }

  try {
    const runtime = withAgentModelFallbacks(
      instrumentedModels(),
      [models.model, { provider: models.model.provider, id: 'faux-fallback' }],
      (candidate) => {
        return candidate.id === 'faux-fallback' ? 'low' : undefined
      },
    )
    const primary = runtime.getModel(models.model.provider, models.model.id)
    assert.ok(primary)
    models.faux.setResponses([structuredModelError(429), answer('fallback response')])

    await runtime
      .streamSimple(
        primary,
        { messages: [{ role: 'user', content: 'hello', timestamp: Date.now() }] },
        { reasoning: 'high' },
      )
      .result()

    assert.deepEqual(observed, [
      { model: 'faux-primary', reasoning: 'high' },
      { model: 'faux-fallback', reasoning: 'low' },
    ])
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent model: tool実行後のgeneration errorでもfallback modelで回答する', async () => {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-model-fallback-after-tool-test-')),
  )
  const fixture = {
    root,
    dataDir: path.join(root, 'data'),
    agentDir: path.join(root, 'pi'),
    devRoot: path.join(root, 'dev'),
  }
  await Promise.all(
    [fixture.dataDir, fixture.agentDir, fixture.devRoot].map((dir) => {
      return fs.mkdir(dir, { recursive: true })
    }),
  )
  const models = await createFauxModels(fixture, { modelIds: ['faux-primary', 'faux-fallback'] })
  const startedModelIds: string[] = []
  function runtimeWithStructured404() {
    return new Proxy(models.runtime, {
      get(target, property) {
        if (property === 'streamSimple') {
          return (...args: Parameters<typeof target.streamSimple>) => {
            const [model] = args
            startedModelIds.push(model.id)
            if (model.id === 'faux-primary') {
              throw Object.assign(new Error('provider request failed'), {
                status: 404,
                code: 'model_not_found',
              })
            }
            return target.streamSimple(...args)
          }
        }

        const value: unknown = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }

  try {
    const runtime = withAgentModelFallbacks(runtimeWithStructured404(), [
      models.model,
      { provider: models.model.provider, id: 'faux-fallback' },
    ])
    const primary = runtime.getModel(models.model.provider, models.model.id)
    assert.ok(primary)
    models.faux.setResponses([answer('fallback response after tool')])

    const result = await runtime
      .streamSimple(primary, {
        messages: [
          { role: 'user', content: 'run this command', timestamp: Date.now() },
          toolCall('bash', { command: 'true' }),
          {
            role: 'toolResult',
            toolCallId: 'tool-1',
            toolName: 'bash',
            content: [{ type: 'text', text: 'done' }],
            isError: false,
            timestamp: Date.now(),
          },
        ],
      })
      .result()

    assert.equal(result.model, 'faux-fallback')
    assert.equal(result.content[0]?.type, 'text')
    assert.equal(
      result.content[0]?.type === 'text' ? result.content[0].text : '',
      'fallback response after tool',
    )
    assert.deepEqual(startedModelIds, ['faux-primary', 'faux-fallback'])
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent model: 入力検証errorの本文にある数字ではfallbackしない', async () => {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-model-fallback-validation-test-')),
  )
  const fixture = {
    root,
    dataDir: path.join(root, 'data'),
    agentDir: path.join(root, 'pi'),
    devRoot: path.join(root, 'dev'),
  }
  await Promise.all(
    [fixture.dataDir, fixture.agentDir, fixture.devRoot].map((dir) => {
      return fs.mkdir(dir, { recursive: true })
    }),
  )
  const models = await createFauxModels(fixture, { modelIds: ['faux-primary', 'faux-fallback'] })

  try {
    const runtime = withAgentModelFallbacks(models.runtime, [
      models.model,
      { provider: models.model.provider, id: 'faux-fallback' },
    ])
    const primary = runtime.getModel(models.model.provider, models.model.id)
    assert.ok(primary)
    for (const error of [
      'HTTP 429 rate limit',
      'connect ECONNREFUSED 127.0.0.1:11434',
      'HTTP 400: this field must be at most 500 characters',
      '400 Invalid status code: 500',
      '500 characters is the maximum allowed for this field',
      'HTTP 400: {"error":{"code":"invalid_request_error","message":"Invalid response_format: model_not_found"}}',
      "HTTP 400: Invalid response_format: unexpected literal 'No models loaded'",
      "Invalid response_format: unexpected literal 'No models loaded'",
      "400 Invalid response_format: unexpected literal 'rate limit'",
      "400 invalid response_format: unexpected literal 'rate limit'",
      '400: 17: invalid response_format schema: expected one of ["ok","rate limit"]',
      '400: 17: invalid response_format schema: expected one of ["ok", "rate limit"]',
      '{"error": {"message": "Invalid response_format: unexpected literal=\'rate limit\'"}}',
      '{"error":{"message":"Invalid response_format: unexpected literal=\'rate limit\'"}}',
      `HTTP 400: Invalid response_format: unexpected literal '{"error":{"code":"model_not_found"}}'`,
      '500:17: invalid response_format schema',
      '500: 17: invalid response_format schema',
      '400: 17: invalid response_format schema: expected {"mode":"rate limit"}',
      '500:17  error  invalid response_format schema',
      '{"error":{"message":"Invalid response_format schema"}}\nexpected one of "ok"|"rate limit"',
      "Invalid response_format: expected one of \"rate limit for 'model b'\" or 'ok'",
      'Invalid response_format: field doesn\'t accept "provider\'s rate limit"',
      // round-13: 語接頭辞付き引用リテラル（b'rate limit'等）はheuristicにhitさせない
      "Invalid response_format: expected a string, got b'rate limit'",
      // round-13: HTTP statusなしのclient error codeは本文の "forbidden" 等で認証errorと誤判定しない
      '{"error":{"message":"Invalid response_format: additional properties are forbidden by the schema"}}',
      '{"error":{"code":"invalid_request_error","message":"Invalid response_format: additional properties are forbidden by the schema"}}',
      // round-16: 語接頭辞付きリテラルでも空白・縮約風大文字列内容では除去が効かずfallbackする回帰
      "Invalid response_format: expected a string, got b' rate limit'",
      "Invalid response_format: expected a string, got b'T RATE LIMIT'",
      // round-16: 本文冒頭数字（行番号）由来の推定statusは構造化validation codeより優先しない
      '500: {"error":{"code":"validation_error","line":500,"column":17,"message":"Invalid response_format schema"}}',
    ]) {
      models.faux.setResponses([modelError(error), answer('must not fallback')])

      const result = await runtime
        .streamSimple(primary, {
          messages: [{ role: 'user', content: 'hello', timestamp: Date.now() }],
        })
        .result()

      assert.equal(result.model, 'faux-primary', error)
      assert.equal(result.stopReason, 'error', error)
    }
    assert.equal(models.faux.state.callCount, 28)
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent model: 認証のないfallback候補を飛ばして次の候補を試す', async () => {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-model-fallback-no-auth-test-')),
  )
  const fixture = {
    root,
    dataDir: path.join(root, 'data'),
    agentDir: path.join(root, 'pi'),
    devRoot: path.join(root, 'dev'),
  }
  await Promise.all(
    [fixture.dataDir, fixture.agentDir, fixture.devRoot].map((dir) => {
      return fs.mkdir(dir, { recursive: true })
    }),
  )
  const models = await createFauxModels(fixture, {
    modelIds: ['faux-primary', 'faux-no-auth', 'faux-fallback'],
  })
  function runtimeWithoutIntermediateAuth() {
    return new Proxy(models.runtime, {
      get(target, property) {
        if (property === 'hasConfiguredAuth') {
          return () => {
            return false
          }
        }
        if (property === 'getAvailableSnapshot') {
          return () => {
            return target.getAvailableSnapshot().filter((candidate) => {
              return candidate.id !== 'faux-no-auth'
            })
          }
        }

        const value: unknown = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }

  try {
    const runtime = withAgentModelFallbacks(runtimeWithoutIntermediateAuth(), [
      models.model,
      { provider: models.model.provider, id: 'faux-no-auth' },
      { provider: models.model.provider, id: 'faux-fallback' },
    ])
    const primary = runtime.getModel(models.model.provider, models.model.id)
    assert.ok(primary)
    models.faux.setResponses([structuredModelError(429), answer('fallback response')])

    const result = await runtime
      .streamSimple(primary, {
        messages: [{ role: 'user', content: 'hello', timestamp: Date.now() }],
      })
      .result()

    assert.equal(result.model, 'faux-fallback')
    assert.equal(result.content[0]?.type, 'text')
    assert.equal(
      result.content[0]?.type === 'text' ? result.content[0].text : '',
      'fallback response',
    )
    assert.equal(models.faux.state.callCount, 2)
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent model: 認証errorのfallback候補から次のmodelへ進む', async () => {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-model-fallback-auth-error-test-')),
  )
  const fixture = {
    root,
    dataDir: path.join(root, 'data'),
    agentDir: path.join(root, 'pi'),
    devRoot: path.join(root, 'dev'),
  }
  await Promise.all(
    [fixture.dataDir, fixture.agentDir, fixture.devRoot].map((dir) => {
      return fs.mkdir(dir, { recursive: true })
    }),
  )
  const models = await createFauxModels(fixture, {
    modelIds: ['faux-primary', 'faux-invalid-auth', 'faux-fallback'],
  })

  try {
    const runtime = withAgentModelFallbacks(models.runtime, [
      models.model,
      { provider: models.model.provider, id: 'faux-invalid-auth' },
      { provider: models.model.provider, id: 'faux-fallback' },
    ])
    const primary = runtime.getModel(models.model.provider, models.model.id)
    assert.ok(primary)
    models.faux.setResponses([
      structuredModelError(429),
      structuredModelError(401),
      answer('last fallback response'),
    ])

    const result = await runtime
      .streamSimple(primary, {
        messages: [{ role: 'user', content: 'hello', timestamp: Date.now() }],
      })
      .result()

    assert.equal(result.model, 'faux-fallback')
    assert.equal(
      result.content[0]?.type === 'text' ? result.content[0].text : '',
      'last fallback response',
    )
    assert.equal(models.faux.state.callCount, 3)
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent model: 応答内容を出力した後はfallbackしない', async () => {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-model-fallback-after-output-test-')),
  )
  const fixture = {
    root,
    dataDir: path.join(root, 'data'),
    agentDir: path.join(root, 'pi'),
    devRoot: path.join(root, 'dev'),
  }
  await Promise.all(
    [fixture.dataDir, fixture.agentDir, fixture.devRoot].map((dir) => {
      return fs.mkdir(dir, { recursive: true })
    }),
  )
  const models = await createFauxModels(fixture, { modelIds: ['faux-primary', 'faux-fallback'] })
  const startedModelIds: string[] = []
  function runtimeWithPartialError() {
    return new Proxy(models.runtime, {
      get(target, property) {
        if (property === 'streamSimple') {
          return (...args: Parameters<typeof target.streamSimple>) => {
            const [model] = args
            startedModelIds.push(model.id)
            if (model.id === 'faux-primary') {
              const failure = modelError('HTTP 429 rate limit')
              const stream = createAssistantMessageEventStream()
              stream.push({
                type: 'text_delta',
                contentIndex: 0,
                delta: 'visible prefix',
                partial: failure,
              })
              stream.push({ type: 'error', reason: 'error', error: failure })
              stream.end(failure)
              return stream
            }
            return target.streamSimple(...args)
          }
        }

        const value: unknown = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }

  try {
    const runtime = withAgentModelFallbacks(runtimeWithPartialError(), [
      models.model,
      { provider: models.model.provider, id: 'faux-fallback' },
    ])
    const primary = runtime.getModel(models.model.provider, models.model.id)
    assert.ok(primary)

    const stream = runtime.streamSimple(primary, {
      messages: [{ role: 'user', content: 'hello', timestamp: Date.now() }],
    })
    const events = []
    for await (const event of stream) {
      events.push(event)
    }

    assert.ok(
      events.some((event) => {
        return event.type === 'text_delta' && event.delta.includes('visible prefix')
      }),
    )
    assert.equal((await stream.result()).stopReason, 'error')
    assert.deepEqual(startedModelIds, ['faux-primary'])
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent model: fallback候補のstream開始が再試行可能なerrorを投げたら次へ進む', async () => {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-model-fallback-start-error-test-')),
  )
  const fixture = {
    root,
    dataDir: path.join(root, 'data'),
    agentDir: path.join(root, 'pi'),
    devRoot: path.join(root, 'dev'),
  }
  await Promise.all(
    [fixture.dataDir, fixture.agentDir, fixture.devRoot].map((dir) => {
      return fs.mkdir(dir, { recursive: true })
    }),
  )
  const models = await createFauxModels(fixture, {
    modelIds: ['faux-primary', 'faux-status-throws', 'faux-throws', 'faux-fallback'],
  })
  function runtimeWithThrowingCandidate() {
    return new Proxy(models.runtime, {
      get(target, property) {
        if (property === 'streamSimple') {
          return (...args: Parameters<typeof target.streamSimple>) => {
            const [model] = args
            if (model.id === 'faux-status-throws') {
              throw Object.assign(
                new Error('{"error":{"code":"validation_error","message":"Rate limit exceeded"}}'),
                { status: 429 },
              )
            }
            if (model.id === 'faux-throws') {
              throw Object.assign(new Error('provider request failed'), { status: 401 })
            }
            return target.streamSimple(...args)
          }
        }

        const value: unknown = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }

  try {
    const runtime = withAgentModelFallbacks(runtimeWithThrowingCandidate(), [
      models.model,
      { provider: models.model.provider, id: 'faux-status-throws' },
      { provider: models.model.provider, id: 'faux-throws' },
      { provider: models.model.provider, id: 'faux-fallback' },
    ])
    const primary = runtime.getModel(models.model.provider, models.model.id)
    assert.ok(primary)
    models.faux.setResponses([structuredModelError(429), answer('last fallback response')])

    const result = await runtime
      .streamSimple(primary, {
        messages: [{ role: 'user', content: 'hello', timestamp: Date.now() }],
      })
      .result()

    assert.equal(result.model, 'faux-fallback')
    assert.equal(
      result.content[0]?.type === 'text' ? result.content[0].text : '',
      'last fallback response',
    )
    assert.equal(models.faux.state.callCount, 2)
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent model: structured model 404の同期例外でも次の候補へ進む', async () => {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-model-fallback-structured-404-throw-test-')),
  )
  const fixture = {
    root,
    dataDir: path.join(root, 'data'),
    agentDir: path.join(root, 'pi'),
    devRoot: path.join(root, 'dev'),
  }
  await Promise.all(
    [fixture.dataDir, fixture.agentDir, fixture.devRoot].map((dir) => {
      return fs.mkdir(dir, { recursive: true })
    }),
  )
  const models = await createFauxModels(fixture, {
    modelIds: ['faux-primary', 'faux-fallback'],
  })
  function runtimeWithStructuredThrow() {
    return new Proxy(models.runtime, {
      get(target, property) {
        if (property === 'streamSimple') {
          return (...args: Parameters<typeof target.streamSimple>) => {
            const [model] = args
            if (model.id === 'faux-primary') {
              throw Object.assign(new Error('provider request failed'), {
                status: 404,
                code: 'model_not_found',
              })
            }
            return target.streamSimple(...args)
          }
        }

        const value: unknown = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }

  try {
    const runtime = withAgentModelFallbacks(runtimeWithStructuredThrow(), [
      models.model,
      { provider: models.model.provider, id: 'faux-fallback' },
    ])
    const primary = runtime.getModel(models.model.provider, models.model.id)
    assert.ok(primary)
    models.faux.setResponses([
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'structured fallback response' }],
        api: 'openai-responses',
        provider: models.model.provider,
        model: 'faux-fallback',
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'stop',
        timestamp: Date.now(),
      },
    ])

    const stream = runtime.streamSimple(primary, {
      messages: [{ role: 'user', content: 'hello', timestamp: Date.now() }],
    })
    const events = []
    for await (const event of stream) {
      events.push(event)
    }
    const result = await stream.result()

    assert.ok(
      events.every((event) => {
        return event.type !== 'error'
      }),
    )
    assert.equal(result.model, 'faux-fallback')
    assert.equal(
      result.content[0]?.type === 'text' ? result.content[0].text : '',
      'structured fallback response',
    )
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent model: fallback候補がすべて使えない場合も最後のerrorでstreamを閉じる', async () => {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-model-fallback-exhausted-test-')),
  )
  const fixture = {
    root,
    dataDir: path.join(root, 'data'),
    agentDir: path.join(root, 'pi'),
    devRoot: path.join(root, 'dev'),
  }
  await Promise.all(
    [fixture.dataDir, fixture.agentDir, fixture.devRoot].map((dir) => {
      return fs.mkdir(dir, { recursive: true })
    }),
  )
  const models = await createFauxModels(fixture, {
    modelIds: ['faux-primary', 'faux-no-auth'],
  })
  function runtimeWithoutFallbackAuth() {
    return new Proxy(models.runtime, {
      get(target, property) {
        if (property === 'hasConfiguredAuth') {
          return () => {
            return false
          }
        }
        if (property === 'getAvailableSnapshot') {
          return () => {
            return target.getAvailableSnapshot().filter((candidate) => {
              return candidate.id !== 'faux-no-auth'
            })
          }
        }

        const value: unknown = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }

  try {
    const runtime = withAgentModelFallbacks(runtimeWithoutFallbackAuth(), [
      models.model,
      { provider: models.model.provider, id: 'faux-no-auth' },
    ])
    const primary = runtime.getModel(models.model.provider, models.model.id)
    assert.ok(primary)
    models.faux.setResponses([modelError('HTTP 429 rate limit')])

    const stream = runtime.streamSimple(primary, {
      messages: [{ role: 'user', content: 'hello', timestamp: Date.now() }],
    })
    const events = []
    for await (const event of stream) {
      events.push(event)
    }
    const result = await stream.result()

    assert.ok(
      events.some((event) => {
        return event.type === 'error'
      }),
    )
    assert.equal(result.stopReason, 'error')
    assert.equal(result.errorMessage, 'HTTP 429 rate limit')
    assert.equal(models.faux.state.callCount, 1)

    const runtimeWithUnregisteredFallback = withAgentModelFallbacks(
      runtimeThrowingForPrimary(models.runtime),
      [models.model, { provider: models.model.provider, id: 'not-registered' }],
    )
    const onlyPrimary = runtimeWithUnregisteredFallback.getModel(
      models.model.provider,
      models.model.id,
    )
    assert.ok(onlyPrimary)
    let syncFailureStream:
      | ReturnType<typeof runtimeWithUnregisteredFallback.streamSimple>
      | undefined
    assert.doesNotThrow(() => {
      syncFailureStream = runtimeWithUnregisteredFallback.streamSimple(onlyPrimary, {
        messages: [{ role: 'user', content: 'hello', timestamp: Date.now() }],
      })
    })
    assert.ok(syncFailureStream)
    const syncFailureEvents = []
    for await (const event of syncFailureStream) {
      syncFailureEvents.push(event)
    }
    const syncFailureResult = await syncFailureStream.result()
    assert.ok(
      syncFailureEvents.some((event) => {
        return event.type === 'error'
      }),
    )
    assert.equal(syncFailureResult.stopReason, 'error')
    assert.equal(syncFailureResult.errorMessage, 'No API key found for provider')
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent model: tool結果のあるターンで候補が同期的に例外を投げてもerror streamとして終端する', async () => {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-model-fallback-tool-result-throw-test-')),
  )
  const fixture = {
    root,
    dataDir: path.join(root, 'data'),
    agentDir: path.join(root, 'pi'),
    devRoot: path.join(root, 'dev'),
  }
  await Promise.all(
    [fixture.dataDir, fixture.agentDir, fixture.devRoot].map((dir) => {
      return fs.mkdir(dir, { recursive: true })
    }),
  )
  const models = await createFauxModels(fixture, {
    modelIds: ['faux-primary', 'faux-fallback'],
  })

  try {
    const runtime = withAgentModelFallbacks(runtimeThrowingForPrimary(models.runtime), [
      models.model,
      { provider: models.model.provider, id: 'faux-fallback' },
    ])
    const primary = runtime.getModel(models.model.provider, models.model.id)
    assert.ok(primary)
    const messages: Message[] = [
      { role: 'user', content: 'run this command', timestamp: Date.now() },
      toolCall('bash', { command: 'true' }),
      {
        role: 'toolResult',
        toolCallId: 'tool-1',
        toolName: 'bash',
        content: [{ type: 'text', text: 'done' }],
        isError: false,
        timestamp: Date.now(),
      },
    ]

    let failureStream: ReturnType<typeof runtime.streamSimple> | undefined
    assert.doesNotThrow(() => {
      failureStream = runtime.streamSimple(primary, { messages })
    })
    assert.ok(failureStream)
    const events = []
    for await (const event of failureStream) {
      events.push(event)
    }
    const result = await failureStream.result()

    assert.ok(
      events.some((event) => {
        return event.type === 'error'
      }),
    )
    assert.equal(result.stopReason, 'error')
    assert.equal(result.errorMessage, 'No API key found for provider')
    assert.equal(result.model, 'faux-primary')
    assert.equal(models.faux.state.callCount, 0)
  } finally {
    await removeTempFixture(fixture)
  }
})
