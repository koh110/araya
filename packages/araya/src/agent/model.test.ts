import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { resolveConfiguredModel, type ModelLookup, type PiModelSettings } from './model.ts'
import type { ThinkingLevel } from '../config/model.ts'
import { createFauxModels } from '../../test/support/faux-shiki.ts'

// /araya model の解決（resolveConfiguredModel）の test。
// faux provider の model（faux-1: reasoning なし、faux-reasoning-1: reasoning あり）を使う

async function makeTempDir() {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'araya-agent-model-test-')))
}

function piSettings(input: {
  defaultProvider?: string
  defaultModel?: string
  defaultThinkingLevel?: ThinkingLevel
  modelThinkingLevel?: (provider: string, id: string) => ThinkingLevel | undefined
} = {}): PiModelSettings {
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
    getModelThinkingLevel: input.modelThinkingLevel ?? (() => undefined),
  }
}

test('resolveConfiguredModel: 設定された model をそのまま返し、thinking level は model の対応 capability に clamp する', async () => {
  const root = await makeTempDir()

  try {
    const models = await createFauxModels({
      agentDir: path.join(root, 'pi'),
      dataDir: path.join(root, 'data'),
    })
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
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('resolveConfiguredModel: reasoning model の thinking level は保たれ、null のとき Pi settings → 既定 → DEFAULT の順で補う', async () => {
  const root = await makeTempDir()

  try {
    const models = await createFauxModels(
      { agentDir: path.join(root, 'pi'), dataDir: path.join(root, 'data') },
      { reasoning: true },
    )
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
        modelThinkingLevel: () => 'low',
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
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('resolveConfiguredModel: model 一覧に無い model は Pi の既定へ戻さず失敗を返す', async () => {
  const root = await makeTempDir()

  try {
    const models = await createFauxModels({
      agentDir: path.join(root, 'pi'),
      dataDir: path.join(root, 'data'),
    })
    const settings = piSettings({ defaultProvider: 'openai', defaultModel: 'gpt-5.5' })
    const resolution = resolveConfiguredModel(
      models.runtime,
      { provider: 'faux', id: 'no-such-model', thinkingLevel: null },
      settings,
    )

    assert.equal(resolution.ok, false)

    if (resolution.ok) {
      throw new Error('resolveConfiguredModel が成功してしまいました')
    }

    assert.equal(resolution.message, 'faux/no-such-model は Pi の model 一覧にありません')
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('resolveConfiguredModel: 認証の無い model は失敗を返す', async () => {
  const root = await makeTempDir()

  try {
    const models = await createFauxModels({
      agentDir: path.join(root, 'pi'),
      dataDir: path.join(root, 'data'),
    })
    // model 一覧にはあるが、認証も available snapshot にも無い runtime を模す
    const noAuth: ModelLookup = {
      getModel: (provider, id) => {
        return models.runtime.getModel(provider, id)
      },
      hasConfiguredAuth: () => false,
      getAvailableSnapshot: () => [],
    }
    const resolution = resolveConfiguredModel(
      noAuth,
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
    await fs.rm(root, { recursive: true, force: true })
  }
})