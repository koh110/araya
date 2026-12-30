import { mkdir, mkdtemp, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { client } from '@agentclientprotocol/sdk'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { expect, onTestFinished, test, vi } from 'vite-plus/test'

import { openArayaAgentHost, type ArayaAgentSession } from '../src/agent/host.ts'
import { createAcpAgent } from '../src/cli/acp.ts'
import { createFrontendBridge, frontendBridgeSocketPath } from '../src/frontend/bridge.ts'
import { main } from '../src/main.ts'
import { registerMainConversationHandlers } from '../../paseo-session-monitor/server/core/main-conversation.ts'
import {
  mainConversationHistoryRpc,
  mainConversationSubmitRpc,
  mainConversationWatchRpc,
  type TailEntryType,
} from '../../paseo-session-monitor/shared/monitor.ts'
import { answer, createFauxModels, toolCall, type FauxStep } from './support/faux-shiki.ts'
import { removeTempFixture } from './support/temp-fixture-removal.ts'

// Paseo の画面と CLI（ACP）の 2 系統が、同じ main 会話を同じ順・同じ entryId で見せることを、
// 実物の host・DB・CLI・plugin handler をつないで確認する。

type Shown = { entryId: number; role: 'user' | 'assistant'; text: string; tools: string[] }

function squash(text: string) {
  return text.replace(/\s+/gu, ' ').trim()
}

async function makeAraya(step: FauxStep) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'araya-same-')))
  const fixture = {
    root,
    dataDir: join(root, 'data'),
    devRoot: join(root, 'dev'),
    agentDir: join(root, 'pi'),
  }
  for (const dir of [fixture.dataDir, fixture.devRoot, fixture.agentDir])
    await mkdir(dir, { recursive: true })
  const models = await createFauxModels(fixture)
  models.script(step)
  const stops: (() => Promise<void>)[] = []
  onTestFinished(async () => {
    for (const stop of stops) await stop()
    await removeTempFixture(fixture)
  })

  return {
    socketPath: frontendBridgeSocketPath(fixture.dataDir),
    dbPath: join(fixture.dataDir, 'agent', 'agent.sqlite'),
    async start(beforeBridge: (session: ArayaAgentSession) => Promise<void> = async () => {}) {
      const controller = new AbortController()
      const opened = Promise.withResolvers<ArayaAgentSession>()
      const ready = Promise.withResolvers<void>()
      const log: Record<string, unknown>[] = []
      const running = main({
        dataDir: fixture.dataDir,
        env: {},
        stopSignal: controller.signal,
        discord: {
          paseoOnly: true,
          verifyUnit: false,
          fetch: async () => {
            return new Response(null, { status: 200 })
          },
          frontendBridgeFactory: (dependencies) => {
            const bridge = createFrontendBridge(dependencies)
            return {
              ...bridge,
              async start(signal) {
                await beforeBridge(await opened.promise)
                await bridge.start(signal)
                ready.resolve()
              },
            }
          },
          createGateway: async () => {
            throw new Error('no gateway')
          },
        },
        log: (entry) => {
          log.push(entry)
        },
        createChatSession: async (input) => {
          const session = await openArayaAgentHost({
            dataDir: fixture.dataDir,
            devRoot: fixture.devRoot,
            models: models.runtime,
            model: {
              provider: models.model.provider,
              modelId: models.model.id,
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
      let stopped: Promise<unknown> | undefined
      async function stop() {
        controller.abort('test')
        stopped ??= running
        await stopped
      }
      stops.push(stop)
      await ready.promise
      return { session: await opened.promise, stop, log }
    },
  }
}

async function openAcp(socketPath: string, options: Parameters<typeof createAcpAgent>[1]) {
  const shown = new Map<string, Shown>()
  function item(id: string, role: Shown['role']) {
    const key = id.split(':').slice(0, 2).join(':')
    const found = shown.get(key) ?? { entryId: Number(id.split(':')[0]), role, text: '', tools: [] }
    shown.set(key, found)
    return found
  }
  const connection = client()
    .onNotification('session/update', ({ params }) => {
      const update = params.update
      if (
        update.sessionUpdate === 'user_message_chunk' ||
        update.sessionUpdate === 'agent_message_chunk'
      ) {
        if (update.content.type === 'text') {
          item(
            update.messageId ?? 'none',
            update.sessionUpdate === 'user_message_chunk' ? 'user' : 'assistant',
          ).text += update.content.text
        }
      }
      if (update.sessionUpdate === 'tool_call')
        item(update.toolCallId, 'assistant').tools.push(update.title)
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
      return [...shown.values()].map((entry) => {
        return { ...entry, text: squash(entry.text) }
      })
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

async function openScreen(socketPath: string, dbPath: string) {
  const handlers = new Map<string, Handler>()
  Reflect.apply(registerMainConversationHandlers, undefined, [
    {
      handle(contract: { name: string }, handler: unknown) {
        if (typeof handler !== 'function') throw new TypeError(contract.name)
        handlers.set(contract.name, (input, context) => {
          return Reflect.apply(handler, undefined, [input, context])
        })
      },
    },
    socketPath,
    dbPath,
    { watchReconnectDelayMs: 50 },
  ])
  async function call(name: string, input: unknown, context?: unknown) {
    const handler = handlers.get(name)
    if (handler === undefined) throw new Error(name)
    return await handler(input, context)
  }
  const page = mainConversationHistoryRpc.output.parse(
    await call(mainConversationHistoryRpc.name, {}),
  )
  const entries: TailEntryType[] = [...page.entries]
  const pushed: number[] = []
  const controller = new AbortController()
  const ended = call(
    mainConversationWatchRpc.name,
    {
      conversationId: page.conversationId,
      instanceId: page.instanceId,
      sinceEntryId: entries.at(-1)?.entryId ?? 0,
    },
    {
      signal: controller.signal,
      push: async (event: unknown) => {
        const { entries: added } = mainConversationWatchRpc.event.parse(event)
        pushed.push(
          ...added.map((entry) => {
            return entry.entryId
          }),
        )
        entries.push(...added)
      },
    },
  ).then(
    () => {
      return 'ended'
    },
    (error: unknown) => {
      return `failed: ${String(error)}`
    },
  )
  onTestFinished(async () => {
    controller.abort()
    await ended
  })
  return {
    entries,
    pushed,
    ended,
    shown: () => {
      return entries.flatMap((entry) => {
        if (entry.kind !== 'user' && entry.kind !== 'assistant') return []
        return [
          {
            entryId: entry.entryId,
            role: entry.kind,
            text: entry.summary.replace(/(?:^| · )⚙ .*$/u, ''),
            tools: entry.toolName === null ? [] : [entry.toolName],
          },
        ]
      })
    },
    async submit(text: string, requestId: string) {
      return await call(mainConversationSubmitRpc.name, {
        conversationId: page.conversationId,
        instanceId: page.instanceId,
        requestId,
        content: text,
      })
    },
  }
}

async function settle(ms: number) {
  await new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

test('画面と端末は同じ main 会話を同じ順で見せる', { timeout: 60_000 }, async () => {
  const gate = Promise.withResolvers<void>()
  const araya = await makeAraya(async (view) => {
    if (view.latestPrompt.includes('tool を使う') && view.toolResults.length === 0) {
      return toolCall('bash', { command: 'echo from-tool' })
    }
    if (view.latestPrompt.includes('待つ')) await gate.promise
    return answer(`回答: ${view.latestPrompt.replace('Paseo user said:\n', '')}`)
  })
  const first = await araya.start()
  // bridge の起動前に session が開いていることを確認する。
  expect(first.session).toBeDefined()
  const terminal = await openAcp(araya.socketPath, { history: 'recent' })
  const chat = await openAcp(araya.socketPath, { deferModelOptions: true })
  const screen = await openScreen(araya.socketPath, araya.dbPath)

  expect(await terminal.submit('端末からの依頼')).toEqual({ stopReason: 'end_turn' })
  expect(await screen.submit('画面からの依頼', 'screen-1')).toEqual({ accepted: true })
  await vi.waitFor(
    () => {
      expect(terminal.shown()).toEqual(chat.shown())
      expect(terminal.shown()).toEqual(screen.shown())
      expect(terminal.shown()).toHaveLength(4)
    },
    { timeout: 10_000, interval: 50 },
  )

  expect(await terminal.submit('tool を使う依頼')).toEqual({ stopReason: 'end_turn' })
  await vi.waitFor(
    () => {
      expect(terminal.shown()).toEqual(screen.shown())
      expect(
        terminal.shown().some((entry) => {
          return entry.tools.includes('bash')
        }),
      ).toBe(true)
    },
    { timeout: 10_000, interval: 50 },
  )

  // 同時に 3 系統から送っても、gate を開いた後に 1 つの順序へ収束し、3 系統で一致する。
  const both = [
    terminal.submit('同時 A 待つ'),
    chat.submit('同時 B 待つ'),
    screen.submit('同時 C 待つ', 'screen-2'),
  ]
  await settle(500)
  // gate が閉まっている間は、3 系統の依頼がすべて未完了のまま待つ。
  await expect(
    Promise.race([
      Promise.all(both).then(() => {
        return 'done' as const
      }),
      settle(50).then(() => {
        return 'pending' as const
      }),
    ]),
  ).resolves.toBe('pending')
  gate.resolve()
  await expect(Promise.all(both)).resolves.toEqual([
    { stopReason: 'end_turn' },
    { stopReason: 'end_turn' },
    { accepted: true },
  ])
  await vi.waitFor(
    () => {
      expect(terminal.shown()).toEqual(chat.shown())
      expect(terminal.shown()).toEqual(screen.shown())
      const userTexts = terminal
        .shown()
        .filter((entry) => {
          return entry.role === 'user'
        })
        .map((entry) => {
          return entry.text
        })
      for (const text of ['同時 A 待つ', '同時 B 待つ', '同時 C 待つ']) {
        expect(
          userTexts.filter((value) => {
            return value.includes(text)
          }),
        ).toHaveLength(1)
      }
    },
    { timeout: 10_000, interval: 50 },
  )

  // 再起動直後の bridge 起動前でも、session へ直接届いた依頼が 3 系統に現れる。
  await first.stop()
  await araya.start(async (session) => {
    await session.submit('切断中の依頼', 'direct-1')
  })
  await vi.waitFor(
    () => {
      expect(terminal.shown()).toEqual(chat.shown())
      expect(terminal.shown()).toEqual(screen.shown())
      expect(
        terminal.shown().some((entry) => {
          return entry.text.includes('切断中の依頼')
        }),
      ).toBe(true)
    },
    { timeout: 10_000, interval: 50 },
  )

  // reset の通知は端末だけの合成 entry で、DB 由来の entry は画面と一致する。
  expect(await terminal.submit('/araya reset')).toEqual({ stopReason: 'end_turn' })
  expect(await terminal.submit('reset の後の依頼')).toEqual({ stopReason: 'end_turn' })
  await vi.waitFor(
    () => {
      const persisted = terminal.shown().filter((entry) => {
        return !Number.isNaN(entry.entryId)
      })
      expect(persisted).toEqual(screen.shown())
      expect(
        persisted.some((entry) => {
          return entry.text.includes('reset の後の依頼')
        }),
      ).toBe(true)
    },
    { timeout: 10_000, interval: 50 },
  )

  // 後から開く端末は、recent では末尾だけ、全件指定と画面では全件が一致する。
  const lateTerminal = await openAcp(araya.socketPath, { history: 'recent' })
  const lateChat = await openAcp(araya.socketPath, {})
  const lateScreen = await openScreen(araya.socketPath, araya.dbPath)
  await vi.waitFor(
    () => {
      expect(lateChat.shown()).toEqual(lateScreen.shown())
      expect(lateTerminal.shown()).toEqual(lateScreen.shown().slice(-lateTerminal.shown().length))
      expect(lateTerminal.shown().length).toBeLessThan(lateScreen.shown().length)
    },
    { timeout: 10_000, interval: 50 },
  )
  // 画面の watch は最後まで終わらず、再接続して継続している。
  await expect(
    Promise.race([
      screen.ended,
      settle(100).then(() => {
        return 'watching'
      }),
    ]),
  ).resolves.toBe('watching')
})
