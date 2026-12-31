import { mkdir, mkdtemp, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { client } from '@agentclientprotocol/sdk'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { fauxAssistantMessage, fauxProvider, type Message } from '@earendil-works/pi-ai'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { expect, onTestFinished, test, vi } from 'vite-plus/test'

import {
  mainConversationHistoryRpc,
  mainConversationStopRpc,
  mainConversationSubmitRpc,
  mainConversationWatchRpc,
  tailEntryTextRpc,
} from '../../paseo-session-monitor/shared/monitor.ts'
import { openArayaAgentHost, type ArayaAgentSession } from '../src/agent/host.ts'
import { createAcpAgent } from '../src/cli/acp.ts'
import { createFrontendBridge, frontendBridgeSocketPath } from '../src/frontend/bridge.ts'
import { main } from '../src/main.ts'
import { removeTempFixture } from './support/temp-fixture-removal.ts'

// 分割生成の途中・回答中の再起動・停止中の送信・ページをまたぐ履歴・画面からの停止で、
// 画面と CLI が同じ main 会話の同じ entry を見せることを、実物の host・DB・CLI・plugin で確認する。

function textOf(content: Message['content']) {
  if (typeof content === 'string') return content
  return content
    .map((block) => {
      return block.type === 'text' ? block.text : ''
    })
    .join('')
}

async function makeAraya(reply: (prompt: string) => string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'araya-same-')))
  const fixture = {
    root,
    dataDir: join(root, 'data'),
    devRoot: join(root, 'dev'),
    agentDir: join(root, 'pi'),
  }
  for (const dir of [fixture.dataDir, fixture.devRoot, fixture.agentDir])
    await mkdir(dir, { recursive: true })
  vi.stubEnv('ARAYA_DATA_DIR', fixture.dataDir)
  vi.stubEnv('ARAYA_AGENT_DB', '')
  vi.stubEnv('ARAYA_FRONTEND_BRIDGE_SOCKET', '')
  const stops: (() => Promise<void>)[] = []
  onTestFinished(async () => {
    for (const stop of stops) await stop()
    vi.unstubAllEnvs()
    await removeTempFixture(fixture)
  })

  async function start(
    options: {
      tokensPerSecond?: number
      beforeBridge?: (s: ArayaAgentSession) => Promise<void>
    } = {},
  ) {
    const faux = fauxProvider({ tokensPerSecond: options.tokensPerSecond })
    faux.setResponses(
      Array.from({ length: 500 }, () => {
        return (context: { messages: Message[] }) => {
          const last = context.messages.findLast((message) => {
            return message.role === 'user'
          })
          return fauxAssistantMessage(reply(last === undefined ? '' : textOf(last.content)))
        }
      }),
    )
    const runtime = await ModelRuntime.create({
      authPath: join(fixture.agentDir, 'auth.json'),
      modelsPath: join(fixture.agentDir, 'models.json'),
      modelsStorePath: join(fixture.dataDir, 'agent', 'models-store.json'),
      allowModelNetwork: false,
      refreshOnCreate: false,
    })
    runtime.registerNativeProvider(faux.provider)
    await runtime.refresh({ allowNetwork: false })
    const controller = new AbortController()
    const opened = Promise.withResolvers<ArayaAgentSession>()
    const ready = Promise.withResolvers<void>()
    const running = main({
      dataDir: fixture.dataDir,
      env: {},
      stopSignal: controller.signal,
      discord: {
        paseoOnly: true,
        verifyUnit: false,
        frontendBridgeFactory: (dependencies) => {
          const bridge = createFrontendBridge(dependencies)
          return {
            ...bridge,
            async start(signal) {
              await options.beforeBridge?.(await opened.promise)
              await bridge.start(signal)
              ready.resolve()
            },
          }
        },
      },
      log: () => {},
      createChatSession: async (input) => {
        const session = await openArayaAgentHost({
          dataDir: fixture.dataDir,
          devRoot: fixture.devRoot,
          models: runtime,
          model: {
            provider: faux.models[0].provider,
            modelId: faux.models[0].id,
            thinkingLevel: 'medium',
          },
          redactor: input.redactor,
          deliverReport: async () => {},
          context: BACKGROUND_CONTEXT,
        })
        opened.resolve(session)
        return session
      },
    })
    async function stop() {
      controller.abort('test')
      await running
    }
    stops.push(stop)
    await ready.promise
    return { faux, stop }
  }

  return { socketPath: frontendBridgeSocketPath(fixture.dataDir), start }
}

type Shown = { entryId: number; role: string; text: string }

async function openCli(socketPath: string, options: Parameters<typeof createAcpAgent>[1] = {}) {
  const messages = new Map<string, Shown>()
  const connection = client()
    .onNotification('session/update', ({ params: { update } }) => {
      if (
        update.sessionUpdate !== 'user_message_chunk' &&
        update.sessionUpdate !== 'agent_message_chunk'
      )
        return
      if (update.content.type !== 'text') return
      const id = update.messageId ?? 'none'
      const shown = messages.get(id) ?? {
        entryId: Number(id.split(':')[0]),
        role: update.sessionUpdate === 'user_message_chunk' ? 'user' : 'assistant',
        text: '',
      }
      shown.text += update.content.text
      messages.set(id, shown)
    })
    .connect(createAcpAgent(socketPath, options))
  onTestFinished(() => {
    connection.close()
  })
  await connection.agent.request('initialize', { protocolVersion: 1, clientCapabilities: {} })
  await connection.agent.request('session/load', {
    sessionId: 'araya:main',
    cwd: '/',
    mcpServers: [],
  })
  return {
    shown: () => {
      return [...messages.values()]
    },
    async submit(text: string) {
      return await connection.agent.request('session/prompt', {
        sessionId: 'araya:main',
        prompt: [{ type: 'text', text }],
      })
    },
  }
}

type Handler = (input: unknown, context?: unknown) => unknown

async function openScreen() {
  const handlers = new Map<string, Handler>()
  const module: unknown = await import(
    new URL('../../paseo-session-monitor/server/monitor.ts', import.meta.url).href
  )
  if (typeof module !== 'object' || module === null || !('registerMonitorHandlers' in module))
    throw new Error('module')
  const register = module.registerMonitorHandlers
  if (typeof register !== 'function') throw new Error('register')
  register({
    handle(contract: { name: string }, handler: Handler) {
      handlers.set(contract.name, handler)
    },
  })
  async function call(contract: { name: string }, input: unknown, context?: unknown) {
    const handler = handlers.get(contract.name)
    if (handler === undefined) throw new Error(contract.name)
    return await handler(input, context)
  }
  const page = mainConversationHistoryRpc.output.parse(await call(mainConversationHistoryRpc, {}))
  const identity = { conversationId: page.conversationId, instanceId: page.instanceId }
  let pages = 1
  const entries = [...page.entries]
  let hasMore = page.hasMore
  while (hasMore) {
    const older = mainConversationHistoryRpc.output.parse(
      await call(mainConversationHistoryRpc, { ...identity, beforeEntryId: entries[0]?.entryId }),
    )
    entries.unshift(...older.entries)
    hasMore = older.hasMore
    pages += 1
  }
  const controller = new AbortController()
  const watching = Promise.resolve(
    call(
      mainConversationWatchRpc,
      { ...identity, sinceEntryId: entries.at(-1)?.entryId ?? 0 },
      {
        signal: controller.signal,
        push: async (event: unknown) => {
          const { entries: added } = mainConversationWatchRpc.event.parse(event)
          entries.push(...added)
        },
      },
    ),
  ).then(
    () => {
      return 'ended'
    },
    (error: unknown) => {
      return `failed ${String(error)}`
    },
  )
  onTestFinished(async () => {
    controller.abort()
    await watching
  })
  return {
    entries,
    pages,
    async shown() {
      const result: Shown[] = []
      for (const entry of entries) {
        if (entry.kind !== 'user' && entry.kind !== 'assistant') continue
        result.push({
          entryId: entry.entryId,
          role: entry.kind,
          text:
            tailEntryTextRpc.output.parse(
              await call(tailEntryTextRpc, {
                conversationId: entry.conversationId,
                entryId: entry.entryId,
              }),
            ).text ?? '(なし)',
        })
      }
      return result
    },
    async submit(content: string, requestId: string) {
      return await call(mainConversationSubmitRpc, { ...identity, requestId, content })
    },
    async stop() {
      return await call(mainConversationStopRpc, identity)
    },
  }
}

type Outcome = { ok: unknown } | { error: string; detail: unknown }

async function outcome(promise: Promise<unknown>) {
  return await promise.then(
    (value) => {
      return { ok: value }
    },
    (error: unknown) => {
      let message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      if (error instanceof Error) {
        // SDK の RequestError は code / data を own property に持つ（message には含まれない）。
        try {
          const serialized = JSON.stringify(error)
          if (serialized.length > 2) message += ` ${serialized}`
        } catch {
          // 文字列化できない場合は name と message だけを使う
        }
      }
      return { error: message, detail: error }
    },
  )
}

function expectRejected(result: Outcome, pattern: RegExp) {
  if (!('error' in result)) throw new Error(`期待した拒否が起きなかった: ${JSON.stringify(result)}`)
  expect(result.error).toMatch(pattern)
}

test('分割生成の途中でも画面と端末の表示が一致する', { timeout: 60_000 }, async () => {
  const araya = await makeAraya(() => {
    return '途中'.repeat(200)
  })
  const process = await araya.start({ tokensPerSecond: 200 })
  const cli = await openCli(araya.socketPath)
  const screen = await openScreen()
  const turn = cli.submit('長い答え')
  // 途中で両側に assistant の chunk が届いた状態で、内容が一致することを確認する。
  await vi.waitFor(
    async () => {
      const fromCli = cli.shown()
      expect(fromCli).toEqual(await screen.shown())
      expect(
        fromCli.some((message) => {
          return message.role === 'assistant' && message.text.length > 0
        }),
      ).toBe(true)
    },
    { timeout: 10_000, interval: 50 },
  )
  await expect(turn).resolves.toEqual({ stopReason: 'end_turn' })
  await vi.waitFor(
    async () => {
      expect(await screen.shown()).toEqual(cli.shown())
    },
    { timeout: 10_000, interval: 50 },
  )
  expect(process.faux.state.callCount).toBe(1)
  await process.stop()
})

test(
  '回答中の再起動と停止中の送信の後も、同じ依頼IDの再送は重複しない',
  { timeout: 60_000 },
  async () => {
    const araya = await makeAraya((prompt) => {
      return prompt.includes('ゆっくり')
        ? 'ゆっくり答える。'.repeat(60)
        : `回答: ${prompt.replace('Paseo user said:\n', '')}`
    })
    const first = await araya.start({ tokensPerSecond: 20 })
    const cli = await openCli(araya.socketPath)
    const other = await openCli(araya.socketPath, { history: 'recent' })
    const screen = await openScreen()
    const turn = outcome(cli.submit('ゆっくり答えて'))
    await vi.waitFor(() => {
      expect(first.faux.state.callCount).toBe(1)
    })

    // 回答中に止めると、実行中だった prompt は bridge の切断で終わる。
    await first.stop()
    expectRejected(await turn, /bridge_connection_closed/u)

    // 停止中は両入口とも受け付けない。
    expectRejected(await outcome(cli.submit('停止中に端末から')), /bridge_unavailable/u)
    expectRejected(
      await outcome(screen.submit('停止中に画面から', 'down-1')),
      /接続できませんでした/u,
    )

    // 再起動後はつながり直し、3 系統で同じ履歴になる。
    const second = await araya.start()
    await vi.waitFor(
      async () => {
        expect(await screen.shown()).toEqual(cli.shown())
        expect(cli.shown()).toEqual(other.shown())
        expect(cli.shown().length).toBeGreaterThanOrEqual(2)
      },
      { timeout: 20_000, interval: 50 },
    )

    // 停止中に失敗した画面の依頼を同じ requestId で再送しても 1 件に収まる。
    expect(await screen.submit('停止中に画面から', 'down-1')).toEqual({ accepted: true })
    expect(await screen.submit('停止中に画面から', 'down-1')).toEqual({ accepted: true })
    await vi.waitFor(
      async () => {
        expect(await screen.shown()).toEqual(cli.shown())
        expect(
          (await screen.shown()).filter((message) => {
            return message.role === 'user' && message.text.includes('停止中に画面から')
          }),
        ).toHaveLength(1)
      },
      { timeout: 20_000, interval: 50 },
    )

    expect(await cli.submit('再起動後に端末から')).toEqual({ stopReason: 'end_turn' })
    await vi.waitFor(
      async () => {
        expect(await screen.shown()).toEqual(cli.shown())
        expect(cli.shown()).toEqual(other.shown())
      },
      { timeout: 20_000, interval: 50 },
    )
    // 3 回目の起動後も、同じ requestId の再送は model を呼ばず、履歴も増やさない。
    expect(second.faux.state.callCount).toBeGreaterThanOrEqual(1)
    await second.stop()
    const third = await araya.start()
    expect(await screen.submit('停止中に画面から', 'down-1')).toEqual({ accepted: true })
    await vi.waitFor(
      async () => {
        expect(await screen.shown()).toEqual(cli.shown())
      },
      { timeout: 20_000, interval: 50 },
    )
    expect(third.faux.state.callCount).toBe(0)
    expect(
      (await screen.shown()).filter((message) => {
        return message.role === 'user' && message.text.includes('停止中に画面から')
      }),
    ).toHaveLength(1)
    await third.stop()
  },
)

test('ページをまたぐ履歴でも画面と端末は一致する', { timeout: 60_000 }, async () => {
  const araya = await makeAraya((prompt) => {
    return prompt.includes('長文')
      ? '長い答え。\n'.repeat(1200)
      : `回答: ${prompt.replace('Paseo user said:\n', '')}`
  })
  await araya.start()
  const early = await openCli(araya.socketPath)
  for (let index = 0; index < 25; index += 1)
    await early.submit(index === 12 ? '長文をください' : `依頼 ${index}`)
  const cli = await openCli(araya.socketPath)
  const recent = await openCli(araya.socketPath, { history: 'recent' })
  const screen = await openScreen()
  await vi.waitFor(
    async () => {
      expect(await screen.shown()).toEqual(cli.shown())
      expect(cli.shown()).toEqual(early.shown())
    },
    { timeout: 10_000, interval: 50 },
  )
  const full = await screen.shown()
  expect(screen.pages).toBeGreaterThanOrEqual(2)
  expect(recent.shown()).toEqual(full.slice(-recent.shown().length))
  expect(recent.shown().length).toBeLessThan(full.length)
})

test('画面から止めると端末の prompt も終わり、表示は一致する', { timeout: 60_000 }, async () => {
  const araya = await makeAraya(() => {
    return 'ゆっくり答える。'.repeat(60)
  })
  const process = await araya.start({ tokensPerSecond: 20 })
  const cli = await openCli(araya.socketPath)
  const screen = await openScreen()
  const turn = outcome(cli.submit('ゆっくり答えて'))
  // 停止は assistant の chunk が表示されてから行う（最初の chunk より先に止めない）。
  await vi.waitFor(
    () => {
      expect(process.faux.state.callCount).toBe(1)
      expect(
        cli.shown().some((message) => {
          return message.role === 'assistant'
        }),
      ).toBe(true)
    },
    { timeout: 10_000, interval: 20 },
  )
  expect(await screen.stop()).toEqual({ stopped: true })
  await expect(turn).resolves.toEqual({ ok: { stopReason: 'end_turn' } })
  await vi.waitFor(
    async () => {
      expect(await screen.shown()).toEqual(cli.shown())
      expect(cli.shown()).toHaveLength(2)
    },
    { timeout: 20_000, interval: 50 },
  )
  expect(await cli.submit('次')).toEqual({ stopReason: 'end_turn' })
  await vi.waitFor(
    async () => {
      expect(await screen.shown()).toEqual(cli.shown())
      expect(cli.shown()).toHaveLength(4)
    },
    { timeout: 20_000, interval: 50 },
  )
  await process.stop()
})
