import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { loadConfigFile, saveAgentModel } from './file.ts'
import type { ConfigModel } from './model.ts'

async function makeTempDir() {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'araya-config-file-test-')))
}

function escapeRegExp(value: string) {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

test('config file: path に何も無ければ設定なしとして扱う', async () => {
  const root = await makeTempDir()

  try {
    assert.deepEqual(await loadConfigFile(path.join(root, 'config.json')), {
      agentModel: null,
      compaction: null,
    })
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('config file: 空の object と agent の無い設定は設定なしと同じ', async () => {
  const root = await makeTempDir()
  const configPath = path.join(root, 'config.json')

  try {
    await fs.writeFile(configPath, '{}\n', 'utf8')
    assert.deepEqual(await loadConfigFile(configPath), { agentModel: null, compaction: null })
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('config file: agent の model と thinkingLevel を読み、model は最初の / で分ける', async () => {
  const root = await makeTempDir()
  const configPath = path.join(root, 'config.json')

  try {
    await fs.writeFile(
      configPath,
      JSON.stringify({ agent: { model: 'openai/gpt-5.5', thinkingLevel: 'high' } }),
      'utf8',
    )
    assert.deepEqual(await loadConfigFile(configPath), {
      agentModel: { provider: 'openai', id: 'gpt-5.5', thinkingLevel: 'high' },
      compaction: null,
    })

    await fs.writeFile(
      configPath,
      JSON.stringify({ agent: { model: 'openrouter/moonshotai/kimi-k2.6' } }),
      'utf8',
    )
    assert.deepEqual(await loadConfigFile(configPath), {
      agentModel: { provider: 'openrouter', id: 'moonshotai/kimi-k2.6', thinkingLevel: null },
      compaction: null,
    })

    // 200文字ちょうどの model は受け付ける
    const longModel = `p/${'m'.repeat(198)}`
    await fs.writeFile(configPath, JSON.stringify({ agent: { model: longModel } }), 'utf8')
    assert.deepEqual(await loadConfigFile(configPath), {
      agentModel: { provider: 'p', id: 'm'.repeat(198), thinkingLevel: null },
      compaction: null,
    })
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('config file: fallbackModels を指定順で読み、model reference に正規化する', async () => {
  const root = await makeTempDir()
  const configPath = path.join(root, 'config.json')

  try {
    await fs.writeFile(
      configPath,
      JSON.stringify({
        agent: {
          model: 'openai/gpt-5.5',
          fallbackModels: ['local/qwen3', 'openrouter/vendor/model'],
        },
      }),
      'utf8',
    )
    assert.deepEqual(await loadConfigFile(configPath), {
      agentModel: { provider: 'openai', id: 'gpt-5.5', thinkingLevel: null },
      fallbackModels: [
        { provider: 'local', id: 'qwen3', thinkingLevel: null },
        { provider: 'openrouter', id: 'vendor/model', thinkingLevel: null },
      ],
      compaction: null,
    })
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('config file: fallbackModels のみを指定し、Pi の default model を primary として使う', async () => {
  const root = await makeTempDir()
  const configPath = path.join(root, 'config.json')

  try {
    await fs.writeFile(
      configPath,
      JSON.stringify({ agent: { fallbackModels: ['local/qwen3'] } }),
      'utf8',
    )
    assert.deepEqual(await loadConfigFile(configPath), {
      agentModel: null,
      fallbackModels: [{ provider: 'local', id: 'qwen3', thinkingLevel: null }],
      compaction: null,
    })
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('config file: agent.model と fallbackModels の重複を許容する', async () => {
  const root = await makeTempDir()
  const configPath = path.join(root, 'config.json')

  try {
    await fs.writeFile(
      configPath,
      JSON.stringify({
        agent: {
          model: 'openai/gpt-5.5',
          fallbackModels: ['openai/gpt-5.5', 'local/qwen3'],
        },
      }),
      'utf8',
    )
    // parser は重複をそのまま読む。primary と同じ fallback の実行時除外は resolveAgentModelChain が担う
    assert.deepEqual(await loadConfigFile(configPath), {
      agentModel: { provider: 'openai', id: 'gpt-5.5', thinkingLevel: null },
      fallbackModels: [
        { provider: 'openai', id: 'gpt-5.5', thinkingLevel: null },
        { provider: 'local', id: 'qwen3', thinkingLevel: null },
      ],
      compaction: null,
    })
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('config file: 7種類の thinkingLevel をすべて受け付ける', async () => {
  const root = await makeTempDir()
  const configPath = path.join(root, 'config.json')

  try {
    for (const thinkingLevel of ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
      await fs.writeFile(
        configPath,
        JSON.stringify({ agent: { model: 'openai/gpt-5.5', thinkingLevel } }),
        'utf8',
      )
      assert.deepEqual(
        await loadConfigFile(configPath),
        {
          agentModel: { provider: 'openai', id: 'gpt-5.5', thinkingLevel },
          compaction: null,
        },
        thinkingLevel,
      )
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('config file: agent.compaction.thinkingLevel を独立して設定できる', async () => {
  const root = await makeTempDir()
  const configPath = path.join(root, 'config.json')

  try {
    await fs.writeFile(
      configPath,
      JSON.stringify({
        agent: {
          model: 'openai/gpt-5.5',
          compaction: {
            model: 'openrouter/moonshotai/kimi-k2.6',
            thinkingLevel: 'low',
          },
        },
      }),
      'utf8',
    )
    assert.deepEqual(await loadConfigFile(configPath), {
      agentModel: { provider: 'openai', id: 'gpt-5.5', thinkingLevel: null },
      compaction: {
        model: { provider: 'openrouter', id: 'moonshotai/kimi-k2.6', thinkingLevel: 'low' },
      },
    })
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('config file: agent.compaction の policy field を設定できる', async () => {
  const root = await makeTempDir()
  const configPath = path.join(root, 'config.json')

  try {
    await fs.writeFile(
      configPath,
      JSON.stringify({
        agent: {
          model: 'openai/gpt-5.5',
          compaction: {
            model: 'openrouter/moonshotai/kimi-k2.6',
            reserveTokens: 16384,
            keepRecentTokens: 20000,
            backgroundTokens: 0,
          },
        },
      }),
      'utf8',
    )
    assert.deepEqual(await loadConfigFile(configPath), {
      agentModel: { provider: 'openai', id: 'gpt-5.5', thinkingLevel: null },
      compaction: {
        model: { provider: 'openrouter', id: 'moonshotai/kimi-k2.6', thinkingLevel: null },
        policy: { reserveTokens: 16384, keepRecentTokens: 20000, backgroundTokens: 0 },
      },
    })
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('config file: agent.compaction の policy は部分指定でも指定 field だけを持つ', async () => {
  const root = await makeTempDir()
  const configPath = path.join(root, 'config.json')

  try {
    await fs.writeFile(
      configPath,
      JSON.stringify({
        agent: {
          model: 'openai/gpt-5.5',
          compaction: {
            model: 'openrouter/moonshotai/kimi-k2.6',
            backgroundTokens: 0,
          },
        },
      }),
      'utf8',
    )
    assert.deepEqual(await loadConfigFile(configPath), {
      agentModel: { provider: 'openai', id: 'gpt-5.5', thinkingLevel: null },
      compaction: {
        model: { provider: 'openrouter', id: 'moonshotai/kimi-k2.6', thinkingLevel: null },
        policy: { backgroundTokens: 0 },
      },
    })
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('config file: symlink の先が通常の file なら読む', async () => {
  const root = await makeTempDir()
  const target = path.join(root, 'real-config.json')
  const configPath = path.join(root, 'config.json')

  try {
    await fs.writeFile(target, JSON.stringify({ agent: { model: 'openai/gpt-5.5' } }), 'utf8')
    await fs.symlink(target, configPath)
    assert.deepEqual(await loadConfigFile(configPath), {
      agentModel: { provider: 'openai', id: 'gpt-5.5', thinkingLevel: null },
      compaction: null,
    })
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('config file: 不正な内容は path と理由を含む message で拒否する', async () => {
  const root = await makeTempDir()
  const configPath = path.join(root, 'config.json')
  const cases = [
    { name: 'JSON の誤り', content: '{"agent": ', reason: /not valid JSON/u },
    { name: 'array', content: '[]', reason: /top level must be a JSON object/u },
    { name: 'null', content: 'null', reason: /top level must be a JSON object/u },
    { name: 'string', content: '"openai/gpt-5.5"', reason: /top level must be a JSON object/u },
    {
      name: '知らない top level の key',
      content: JSON.stringify({ model: 'openai/gpt-5.5' }),
      reason: /unknown key\(s\): model/u,
    },
    {
      name: 'agent が null',
      content: JSON.stringify({ agent: null }),
      reason: /agent must be an object/u,
    },
    {
      name: 'agent が array',
      content: JSON.stringify({ agent: [] }),
      reason: /agent must be an object/u,
    },
    {
      name: 'model が無い',
      content: JSON.stringify({ agent: { thinkingLevel: 'high' } }),
      reason: /agent\.model is required/u,
    },
    {
      name: 'fallbackModels と thinkingLevel があり model が無い',
      content: JSON.stringify({
        agent: { fallbackModels: ['local/qwen3'], thinkingLevel: 'high' },
      }),
      reason: /agent\.model is required/u,
    },
    {
      name: 'fallbackModels の型が不正',
      content: JSON.stringify({ agent: { model: 'openai/gpt-5.5', fallbackModels: 'local/qwen' } }),
      reason: /agent\.fallbackModels must be an array/u,
    },
    {
      name: 'fallbackModels のmodel参照が不正',
      content: JSON.stringify({ agent: { model: 'openai/gpt-5.5', fallbackModels: ['local'] } }),
      reason: /agent\.fallbackModels\[0\] must be/u,
    },
    {
      name: 'fallbackModels が重複',
      content: JSON.stringify({
        agent: { model: 'openai/gpt-5.5', fallbackModels: ['local/qwen', 'local/qwen'] },
      }),
      reason: /fallbackModels must not contain duplicate/u,
    },
    {
      name: '撤去済みの development key は agent への移行案内を添える',
      content: JSON.stringify({ development: { model: 'openai/gpt-5.5' } }),
      reason:
        /unknown key\(s\): development（`development` は撤去されました.*`agent` に移してください/u,
    },
    {
      name: 'model が null',
      content: JSON.stringify({ agent: { model: null } }),
      reason: /agent\.model must be/u,
    },
    {
      name: 'model が数値',
      content: JSON.stringify({ agent: { model: 5 } }),
      reason: /agent\.model must be/u,
    },
    {
      name: 'model に / が無い',
      content: JSON.stringify({ agent: { model: 'gpt-5.5' } }),
      reason: /agent\.model must be/u,
    },
    {
      name: 'provider が空',
      content: JSON.stringify({ agent: { model: '/gpt-5.5' } }),
      reason: /agent\.model must be/u,
    },
    {
      name: 'model id が空',
      content: JSON.stringify({ agent: { model: 'openai/' } }),
      reason: /agent\.model must be/u,
    },
    {
      name: 'model に空白',
      content: JSON.stringify({ agent: { model: 'openai/gpt 5.5' } }),
      reason: /agent\.model must be/u,
    },
    {
      name: 'model の前後の空白',
      content: JSON.stringify({ agent: { model: ' openai/gpt-5.5' } }),
      reason: /agent\.model must be/u,
    },
    {
      name: 'model に制御文字',
      content: JSON.stringify({ agent: { model: 'openai/gpt-5.5\u0007' } }),
      reason: /agent\.model must be/u,
    },
    {
      name: 'model が200文字超',
      content: JSON.stringify({ agent: { model: `p/${'m'.repeat(199)}` } }),
      reason: /agent\.model must be/u,
    },
    {
      name: 'compaction.model の provider が無い',
      content: JSON.stringify({
        agent: { model: 'openai/gpt-5.5', compaction: { model: 'model-only' } },
      }),
      reason: /agent\.compaction\.model must be/u,
    },
    {
      name: 'compaction.model が必須',
      content: JSON.stringify({
        agent: { model: 'openai/gpt-5.5', compaction: { thinkingLevel: 'low' } },
      }),
      reason: /agent\.compaction\.model is required/u,
    },
    {
      name: 'compaction.thinkingLevel が不正',
      content: JSON.stringify({
        agent: {
          model: 'openai/gpt-5.5',
          compaction: {
            model: 'openrouter/moonshotai/kimi-k2.6',
            thinkingLevel: 'extreme',
          },
        },
      }),
      reason: /agent\.compaction\.thinkingLevel must be one of/u,
    },
    {
      name: 'compaction.thinkingLevel が null',
      content: JSON.stringify({
        agent: {
          model: 'openai/gpt-5.5',
          compaction: {
            model: 'openrouter/moonshotai/kimi-k2.6',
            thinkingLevel: null,
          },
        },
      }),
      reason: /agent\.compaction\.thinkingLevel must be one of/u,
    },
    {
      name: '不正な thinkingLevel',
      content: JSON.stringify({ agent: { model: 'openai/gpt-5.5', thinkingLevel: 'extreme' } }),
      reason: /agent\.thinkingLevel must be one of off, minimal, low, medium, high, xhigh, max/u,
    },
    {
      name: 'thinkingLevel が null',
      content: JSON.stringify({ agent: { model: 'openai/gpt-5.5', thinkingLevel: null } }),
      reason: /agent\.thinkingLevel must be one of/u,
    },
    {
      name: 'compaction.reserveTokens が負',
      content: JSON.stringify({
        agent: {
          model: 'openai/gpt-5.5',
          compaction: { model: 'openai/gpt-6-luna', reserveTokens: -1 },
        },
      }),
      reason: /agent\.compaction\.reserveTokens must be an integer of 0 or more/u,
    },
    {
      name: 'compaction.keepRecentTokens が整数でない',
      content: JSON.stringify({
        agent: {
          model: 'openai/gpt-5.5',
          compaction: { model: 'openai/gpt-6-luna', keepRecentTokens: 1.5 },
        },
      }),
      reason: /agent\.compaction\.keepRecentTokens must be an integer of 0 or more/u,
    },
    {
      name: 'compaction.backgroundTokens が string',
      content: JSON.stringify({
        agent: {
          model: 'openai/gpt-5.5',
          compaction: { model: 'openai/gpt-6-luna', backgroundTokens: '0' },
        },
      }),
      reason: /agent\.compaction\.backgroundTokens must be an integer of 0 or more/u,
    },
  ]

  try {
    for (const sample of cases) {
      await fs.writeFile(configPath, sample.content, 'utf8')
      await assert.rejects(
        loadConfigFile(configPath),
        (error: unknown) => {
          assert.ok(error instanceof Error, sample.name)
          assert.match(
            error.message,
            new RegExp(`^invalid Araya config file ${escapeRegExp(configPath)}: `, 'u'),
            sample.name,
          )
          assert.match(error.message, sample.reason, sample.name)
          return true
        },
        sample.name,
      )
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('config file: 64 KiB を超える file、UTF-8 でない file、directory、壊れた symlink を拒否する', async () => {
  const root = await makeTempDir()
  const configPath = path.join(root, 'config.json')
  const padded = JSON.stringify({ agent: { model: 'openai/gpt-5.5' } })
  const cases = [
    {
      name: '64 KiB 超',
      prepare: async () => {
        await fs.writeFile(
          configPath,
          `${padded}${' '.repeat(64 * 1024 + 1 - padded.length)}`,
          'utf8',
        )
      },
      reason: /exceeds 65536 bytes/u,
    },
    {
      name: 'UTF-8 でない',
      prepare: async () => {
        await fs.writeFile(configPath, Buffer.from([0x7b, 0x7d, 0xff]))
      },
      reason: /not valid UTF-8/u,
    },
    {
      name: 'directory',
      prepare: async () => {
        await fs.mkdir(configPath)
      },
      reason: /not a regular file/u,
    },
    {
      name: '壊れた symlink',
      prepare: async () => {
        await fs.symlink(path.join(root, 'missing.json'), configPath)
      },
      reason: /broken symbolic link/u,
    },
  ]

  try {
    // 64 KiB ちょうどは読める
    await fs.writeFile(configPath, `${padded}${' '.repeat(64 * 1024 - padded.length)}`, 'utf8')
    assert.deepEqual(await loadConfigFile(configPath), {
      agentModel: { provider: 'openai', id: 'gpt-5.5', thinkingLevel: null },
      compaction: null,
    })

    for (const sample of cases) {
      await fs.rm(configPath, { recursive: true, force: true })
      await sample.prepare()
      await assert.rejects(
        loadConfigFile(configPath),
        (error: unknown) => {
          assert.ok(error instanceof Error, sample.name)
          assert.match(
            error.message,
            new RegExp(`^invalid Araya config file ${escapeRegExp(configPath)}: `, 'u'),
            sample.name,
          )
          assert.match(error.message, sample.reason, sample.name)
          return true
        },
        sample.name,
      )
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('saveAgentModel: file の無いところに { agent: { model } } を作って書き戻す', async () => {
  const root = await makeTempDir()
  const configPath = path.join(root, 'config.json')

  try {
    await saveAgentModel(configPath, { provider: 'openai', id: 'gpt-5.5', thinkingLevel: 'high' })

    assert.deepEqual(JSON.parse(await fs.readFile(configPath, 'utf8')), {
      agent: { model: 'openai/gpt-5.5', thinkingLevel: 'high' },
    })
    // 一時 file + rename の書き込みは 0600
    assert.equal((await fs.stat(configPath)).mode & 0o777, 0o600)
    assert.deepEqual(await loadConfigFile(configPath), {
      agentModel: { provider: 'openai', id: 'gpt-5.5', thinkingLevel: 'high' },
      compaction: null,
    })

    // thinkingLevel が null のときは key 自体が消える（Pi の既定へ戻る）
    await saveAgentModel(configPath, { provider: 'openai', id: 'gpt-5.5', thinkingLevel: null })

    assert.deepEqual(JSON.parse(await fs.readFile(configPath, 'utf8')), {
      agent: { model: 'openai/gpt-5.5' },
    })
    assert.deepEqual(await loadConfigFile(configPath), {
      agentModel: { provider: 'openai', id: 'gpt-5.5', thinkingLevel: null },
      compaction: null,
    })
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('saveAgentModel: 既存の key（agent.compaction など）を保ち、model と thinkingLevel だけ差し替える', async () => {
  const root = await makeTempDir()
  const configPath = path.join(root, 'config.json')

  try {
    await fs.writeFile(
      configPath,
      JSON.stringify({
        agent: {
          model: 'openai/gpt-5.5',
          thinkingLevel: 'low',
          compaction: {
            model: 'openrouter/moonshotai/kimi-k2.6',
            thinkingLevel: 'low',
          },
        },
      }),
      'utf8',
    )

    await saveAgentModel(configPath, {
      provider: 'anthropic',
      id: 'claude-sonnet-5',
      thinkingLevel: 'xhigh',
    })

    assert.deepEqual(JSON.parse(await fs.readFile(configPath, 'utf8')), {
      agent: {
        model: 'anthropic/claude-sonnet-5',
        thinkingLevel: 'xhigh',
        compaction: {
          model: 'openrouter/moonshotai/kimi-k2.6',
          thinkingLevel: 'low',
        },
      },
    })
    assert.deepEqual(await loadConfigFile(configPath), {
      agentModel: { provider: 'anthropic', id: 'claude-sonnet-5', thinkingLevel: 'xhigh' },
      compaction: {
        model: { provider: 'openrouter', id: 'moonshotai/kimi-k2.6', thinkingLevel: 'low' },
      },
    })
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('saveAgentModel: symlink のときは link 先へ書き、symlink は symlink のまま保つ', async () => {
  const root = await makeTempDir()
  const target = path.join(root, 'real-config.json')
  const configPath = path.join(root, 'config.json')

  try {
    await fs.writeFile(target, JSON.stringify({ agent: { model: 'openai/gpt-5.5' } }), 'utf8')
    await fs.symlink(target, configPath)

    await saveAgentModel(configPath, {
      provider: 'openai',
      id: 'gpt-6',
      thinkingLevel: 'medium',
    })

    assert.equal((await fs.lstat(configPath)).isSymbolicLink(), true)
    assert.deepEqual(JSON.parse(await fs.readFile(target, 'utf8')), {
      agent: { model: 'openai/gpt-6', thinkingLevel: 'medium' },
    })
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('saveAgentModel: 不正な model・thinkingLevel、壊れた既存 file、64 KiB 超は拒否して既存 file を触らない', async () => {
  const root = await makeTempDir()
  const configPath = path.join(root, 'config.json')
  const original = JSON.stringify({ agent: { model: 'openai/gpt-5.5' } })
  const invalidThinkingLevelModel: ConfigModel = JSON.parse(
    JSON.stringify({ provider: 'openai', id: 'gpt-5.5', thinkingLevel: 'extreme' }),
  )
  const cases = [
    {
      name: 'provider の無い model',
      model: { provider: '', id: 'gpt-5.5', thinkingLevel: null },
      reason: /agent\.model must be/u,
    },
    {
      name: '空白を含む model id',
      model: { provider: 'openai', id: 'gpt 5.5', thinkingLevel: null },
      reason: /agent\.model must be/u,
    },
    {
      name: '不正な thinkingLevel',
      model: invalidThinkingLevelModel,
      reason: /agent\.thinkingLevel must be/u,
    },
  ]

  try {
    for (const sample of cases) {
      await fs.writeFile(configPath, original, 'utf8')
      await assert.rejects(saveAgentModel(configPath, sample.model), sample.reason, sample.name)
      // 拒否のときに既存 file を上書きしない
      assert.equal(await fs.readFile(configPath, 'utf8'), original, sample.name)
    }

    // 壊れた既存 file は拒否し、上書きしない
    await fs.writeFile(configPath, '{"agent": ', 'utf8')
    await assert.rejects(
      saveAgentModel(configPath, { provider: 'openai', id: 'gpt-5.5', thinkingLevel: null }),
      /not valid JSON/u,
    )
    assert.equal(await fs.readFile(configPath, 'utf8'), '{"agent": ')

    // 未知の key を持つ既存 file は拒否し、上書きしない
    await fs.writeFile(configPath, JSON.stringify({ model: 'openai/gpt-5.5' }), 'utf8')
    await assert.rejects(
      saveAgentModel(configPath, { provider: 'openai', id: 'gpt-5.5', thinkingLevel: null }),
      /unknown key\(s\): model/u,
    )
    assert.deepEqual(JSON.parse(await fs.readFile(configPath, 'utf8')), { model: 'openai/gpt-5.5' })

    // 64 KiB を超える file は拒否する
    await fs.writeFile(
      configPath,
      `${original}${' '.repeat(64 * 1024 + 1 - original.length)}`,
      'utf8',
    )
    await assert.rejects(
      saveAgentModel(configPath, { provider: 'openai', id: 'gpt-5.5', thinkingLevel: null }),
      /exceeds 65536 bytes/u,
    )
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('config file: loop.maxConcurrentWorkers を読み、範囲外と未知の key は拒否する', async () => {
  const root = await makeTempDir()
  const configPath = path.join(root, 'config.json')
  const write = async (loop: unknown) => {
    await fs.writeFile(configPath, JSON.stringify({ loop }))
  }

  try {
    await write({ maxConcurrentWorkers: 4 })
    assert.equal((await loadConfigFile(configPath)).maxConcurrentWorkers, 4)
    // /araya model の書き戻しは loop の指定を消さない
    await saveAgentModel(configPath, { provider: 'p', id: 'm', thinkingLevel: null })
    assert.equal((await loadConfigFile(configPath)).maxConcurrentWorkers, 4)

    for (const invalid of [{ maxConcurrentWorkers: 0 }, { maxConcurrentWorkers: 9 }, { x: 1 }]) {
      await write(invalid)
      await assert.rejects(async () => {
        await loadConfigFile(configPath)
      }, /loop/u)
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
