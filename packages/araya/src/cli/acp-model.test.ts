import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { test } from 'vite-plus/test'

import { client, ndJsonStream } from '@agentclientprotocol/sdk'
import { ARAYA_SESSION_ID, createAcpAgent } from './acp.ts'
import { createFrontendBridge } from '../frontend/bridge.ts'

type Model = { provider: string; id: string }

function fauxModel(index: number) {
  return { provider: 'faux', id: `model-${String(index).padStart(2, '0')}` }
}

function labelOf(model: Model) {
  return `${model.provider}/${model.id}`
}

// /araya model の一覧が絞る件数より多くして、選択肢には全件が渡ることも確かめる
const MODELS = Array.from({ length: 60 }, (_, index) => {
  return fauxModel(index)
})

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function selectedModel(configOptions: unknown) {
  return Array.isArray(configOptions) && isRecord(configOptions[0])
    ? configOptions[0].currentValue
    : undefined
}

async function waitUntil(condition: () => boolean, message: string) {
  const deadline = Date.now() + 3_000
  while (!condition()) {
    if (Date.now() >= deadline) assert.fail(message)
    await new Promise((resolve) => {
      return setTimeout(resolve, 5)
    })
  }
}

// 本物の Bridge に偽の会話をつなぎ、ACP client から操作する
async function openFixture(input: {
  current: Model
  deferModelOptions?: boolean
  modelSupported?: boolean
}) {
  const dataDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'araya-acp-model-')))
  const listeners = new Set<() => void>()
  const controls: { subcommand: unknown; options: unknown }[] = []
  const updates: Record<string, unknown>[] = []
  let current = input.current

  function commit() {
    for (const listener of listeners) listener()
  }

  const bridge = createFrontendBridge({
    dataDir,
    session: {
      describe: () => {
        return { conversationId: 741 }
      },
      history: async () => {
        return { items: [], cursor: '0:-1', hasMore: false }
      },
      subscribeHistory: async (listener: () => void) => {
        listeners.add(listener)
        return () => {
          return listeners.delete(listener)
        }
      },
      ...(input.modelSupported === false
        ? {}
        : {
            currentModel: async () => {
              return current
            },
            listModels: async () => {
              return MODELS
            },
          }),
    },
    control: async ({ subcommand, options }) => {
      controls.push({ subcommand, options })
      const next = MODELS.find((model) => {
        return labelOf(model) === options.model
      })
      if (next === undefined) return { text: `切り替えられませんでした: ${options.model}` }
      current = next
      commit()
      return { text: `${labelOf(next)} に切り替えました` }
    },
  })
  await bridge.start()
  const connection = client()
    .onNotification('session/update', ({ params }) => {
      if (isRecord(params) && isRecord(params.update)) updates.push(params.update)
    })
    .connect(createAcpAgent(bridge.socketPath, { deferModelOptions: input.deferModelOptions }))
  await connection.agent.request('initialize', { protocolVersion: 1, clientCapabilities: {} })

  return {
    dataDir,
    controls,
    updates,
    commit,
    newSession: () => {
      return connection.agent.request('session/new', { cwd: dataDir, mcpServers: [] })
    },
    loadSession: () => {
      return connection.agent.request('session/load', {
        sessionId: ARAYA_SESSION_ID,
        cwd: dataDir,
        mcpServers: [],
      })
    },
    setConfigOption: (configId: string, value: string, sessionId = ARAYA_SESSION_ID) => {
      return connection.agent.request('session/set_config_option', { sessionId, configId, value })
    },
    prompt: (text: string) => {
      return connection.agent.request('session/prompt', {
        sessionId: ARAYA_SESSION_ID,
        prompt: [{ type: 'text', text }],
      })
    },
    isWatching: () => {
      return listeners.size > 0
    },
    replaceModel: (model: Model) => {
      current = model
    },
    // 選択欄の更新として届いた model
    announced: () => {
      return updates.flatMap((update) => {
        return update.sessionUpdate === 'config_option_update'
          ? [selectedModel(update.configOptions)]
          : []
      })
    },
    // 会話に出た文
    texts: () => {
      return updates.flatMap((update) => {
        return update.sessionUpdate === 'agent_message_chunk' && isRecord(update.content)
          ? [update.content.text]
          : []
      })
    },
    close: async () => {
      connection.close()
      await bridge.close()
      await fs.rm(dataDir, { recursive: true, force: true })
    },
  }
}

test('ACP model: session/new は使用中の model と選べる model の全件を返す', async () => {
  // 認証が切れるなどして、使用中の model が一覧から外れている
  const fixture = await openFixture({ current: { provider: 'faux', id: 'retired' } })

  try {
    assert.deepEqual((await fixture.newSession()).configOptions, [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'faux/retired',
        options: [...MODELS.map(labelOf), 'faux/retired'].map((label) => {
          return { value: label, name: label }
        }),
      },
    ])
  } finally {
    await fixture.close()
  }
})

test('ACP model: deferModelOptions なら session/new の応答に載せず、replay の後に知らせる', async () => {
  const fixture = await openFixture({ current: fauxModel(3), deferModelOptions: true })

  try {
    assert.deepEqual(await fixture.newSession(), { sessionId: ARAYA_SESSION_ID })
    await waitUntil(() => {
      return fixture.announced().length > 0
    }, 'model を知らせる')
    assert.deepEqual(
      fixture.updates.map((update) => {
        return update.sessionUpdate
      }),
      ['available_commands_update', 'config_option_update'],
    )
    assert.deepEqual(fixture.announced(), ['faux/model-03'])
  } finally {
    await fixture.close()
  }
})

test('araya acp: Paseo の chat として起動されたときだけ、session/new の応答から model を外す', async () => {
  const fixture = await openFixture({ current: fauxModel(3) })
  async function openSession(env: Record<string, string>) {
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL('../../bin/cli.ts', import.meta.url)), 'acp'],
      {
        // test 自体が Paseo の chat から実行されることもあるので、環境変数は引き継がない
        env: { HOME: fixture.dataDir, ARAYA_DATA_DIR: fixture.dataDir, ...env },
        stdio: ['pipe', 'pipe', 'inherit'],
      },
    )

    try {
      const { agent } = client().connect(
        ndJsonStream(
          Writable.toWeb(child.stdin),
          new ReadableStream<Uint8Array>({
            start: (controller) => {
              child.stdout.on('data', (chunk: Buffer) => {
                controller.enqueue(chunk)
              })
              child.stdout.once('end', () => {
                controller.close()
              })
            },
          }),
        ),
      )
      await agent.request('initialize', { protocolVersion: 1, clientCapabilities: {} })
      return await agent.request('session/new', { cwd: fixture.dataDir, mcpServers: [] })
    } finally {
      child.kill()
      if (child.exitCode === null && child.signalCode === null) await once(child, 'exit')
    }
  }

  try {
    const [catalog, chat] = await Promise.all([
      openSession({}),
      openSession({ PASEO_AGENT_ID: 'chat-1' }),
    ])
    assert.equal(selectedModel(catalog.configOptions), 'faux/model-03')
    assert.deepEqual(chat, { sessionId: ARAYA_SESSION_ID })
  } finally {
    await fixture.close()
  }
})

test('ACP model: session/load は応答に model を載せず、応答の直後に繰り返し知らせる', async () => {
  const fixture = await openFixture({ current: fauxModel(7), deferModelOptions: true })

  try {
    assert.equal((await fixture.loadSession())?.configOptions, undefined)
    assert.deepEqual(fixture.announced(), [], '応答より前には知らせない')
    await waitUntil(() => {
      return fixture.announced().length >= 3
    }, 'Paseo が先頭の 2 件を落としても届く')
    assert.deepEqual([...new Set(fixture.announced())], ['faux/model-07'])
    assert.deepEqual(fixture.controls, [], '開き直しただけでは model を切り替えない')
  } finally {
    await fixture.close()
  }
})

test('ACP model: 選択欄で選ぶと /araya model と同じ操作で切り替え、結果を会話に出す', async () => {
  const fixture = await openFixture({ current: fauxModel(0) })

  try {
    await fixture.newSession()
    for (const reason of ['切り替える', '使用中の model を選び直しても何もしない']) {
      const { configOptions } = await fixture.setConfigOption('model', 'faux/model-05')
      assert.equal(selectedModel(configOptions), 'faux/model-05', reason)
      assert.deepEqual(
        fixture.controls,
        [{ subcommand: 'model', options: { model: 'faux/model-05' } }],
        reason,
      )
      assert.deepEqual(fixture.texts(), ['faux/model-05 に切り替えました'], reason)
    }
  } finally {
    await fixture.close()
  }
})

test('ACP model: 切り替えられなければ理由を添えて失敗し、model 以外の設定は受け付けない', async () => {
  const fixture = await openFixture({ current: fauxModel(0) })

  try {
    await fixture.newSession()
    await assert.rejects(
      fixture.setConfigOption('model', 'faux/unknown'),
      /切り替えられませんでした: faux\/unknown/u,
    )
    assert.equal(fixture.controls.length, 1)
    assert.deepEqual(fixture.texts(), [])

    await assert.rejects(
      fixture.setConfigOption('mode', 'faux/model-05'),
      /unsupported config option: mode/u,
    )
    await assert.rejects(fixture.setConfigOption('model', 'faux/model-05', 'other-session'))
    assert.equal(fixture.controls.length, 1)
  } finally {
    await fixture.close()
  }
})

test('ACP model: 別の画面で model が変わったときだけ、選択欄の更新を知らせる', async () => {
  const fixture = await openFixture({ current: fauxModel(0) })

  try {
    await fixture.newSession()
    await waitUntil(fixture.isWatching, '会話の変化を購読する')
    fixture.commit()
    fixture.replaceModel(fauxModel(9))
    fixture.commit()
    await waitUntil(() => {
      return fixture.announced().length > 0
    }, '新しい model を知らせる')
    fixture.commit()
    await new Promise((resolve) => {
      return setTimeout(resolve, 100)
    })
    assert.deepEqual(fixture.announced(), ['faux/model-09'])
  } finally {
    await fixture.close()
  }
})

test('ACP model: Bridge が model を扱えなければ、選択欄なしで session を使える', async () => {
  const fixture = await openFixture({ current: fauxModel(0), modelSupported: false })

  try {
    assert.deepEqual(await fixture.newSession(), { sessionId: ARAYA_SESSION_ID })
    await fixture.loadSession()
    await waitUntil(fixture.isWatching, '会話の変化を購読する')
    assert.equal((await fixture.prompt('/araya status')).stopReason, 'end_turn')
    assert.deepEqual(fixture.announced(), [])
  } finally {
    await fixture.close()
  }
})

test('ACP model: /araya model は画面の案内どおり、model を位置引数でも受ける', async () => {
  const fixture = await openFixture({ current: fauxModel(0) })

  try {
    await fixture.newSession()
    for (const [text, options] of [
      ['/araya model', {}],
      ['/araya model faux/model-01', { model: 'faux/model-01' }],
      ['/araya model faux/model-01 --thinking high', { model: 'faux/model-01', thinking: 'high' }],
      ['/araya model --thinking high faux/model-01', { model: 'faux/model-01', thinking: 'high' }],
      ['/araya model --model faux/model-01', { model: 'faux/model-01' }],
    ] as const) {
      assert.equal((await fixture.prompt(text)).stopReason, 'end_turn', text)
      assert.deepEqual(fixture.controls.at(-1), { subcommand: 'model', options }, text)
    }

    for (const text of [
      '/araya model faux/model-01 faux/model-02',
      '/araya model faux/model-01 --model faux/model-02',
      '/araya model faux/model-01 --thinking',
    ]) {
      await assert.rejects(fixture.prompt(text), text)
    }
    assert.equal(fixture.controls.length, 5)
  } finally {
    await fixture.close()
  }
})
