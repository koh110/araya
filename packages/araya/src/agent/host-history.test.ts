import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { Harness, createRegistry } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'

import { openArayaAgentHost, type ArayaAgentHistory } from './host.ts'
import { createRedactor } from '../infrastructure/redaction.ts'
import { answer, createFauxModels, toolCall } from '../../test/support/faux-shiki.ts'
import { removeTempFixture } from '../../test/support/temp-fixture-removal.ts'

async function makeAgentFixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'araya-history-test-')))
  const dataDir = path.join(root, 'data')
  const devRoot = path.join(root, 'dev')
  const agentDir = path.join(root, 'pi')

  for (const directory of [dataDir, devRoot, agentDir]) {
    await fs.mkdir(directory, { recursive: true })
  }

  return { root, dataDir, devRoot, agentDir }
}

async function appendBoundaryTranscript(
  fixture: Awaited<ReturnType<typeof makeAgentFixture>>,
  models: Awaited<ReturnType<typeof createFauxModels>>,
) {
  const storage = await openNodeSqliteStorage(path.join(fixture.dataDir, 'agent', 'agent.sqlite'))
  const harness = await Harness.open(
    storage,
    { models: models.runtime, registry: createRegistry() },
    BACKGROUND_CONTEXT,
  )

  try {
    const conversation = await harness.root(BACKGROUND_CONTEXT)
    assert.ok(conversation)
    const before = await conversation.entries(
      { order: 'ascending' },
      500,
      undefined,
      BACKGROUND_CONTEXT,
    )
    const noiseCount = 397 - before.items.length
    assert.ok(noiseCount >= 0, `test conversation already has ${before.items.length} entries`)

    let toolCallEntryId = 0
    let staleToolCallEntryId = 0
    const toolCallId = 'history-boundary-tool-result-1'
    await conversation.commit(async (tx) => {
      for (let index = 0; index < noiseCount; index += 1) {
        await tx.appendEntry(conversation.id, { kind: 'test.noise' })
      }

      const staleToolCall = await tx.appendEntry(conversation.id, {
        kind: 'pi.assistant',
        model: [
          {
            role: 'assistant',
            content: [
              {
                type: 'toolCall',
                id: toolCallId,
                name: 'bash',
                arguments: { command: 'echo stale-result' },
              },
            ],
            api: 'openai-codex',
            provider: 'openai-codex',
            model: 'test-model',
            usage: {
              input: 1,
              output: 1,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 2,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: 'toolUse',
            timestamp: 1,
          },
        ],
      })
      staleToolCallEntryId = staleToolCall.id
      await tx.appendEntry(conversation.id, {
        kind: 'pi.user',
        model: [{ role: 'user', content: [{ type: 'text', text: 'boundary call' }], timestamp: 2 }],
      })
      const toolCallEntry = await tx.appendEntry(conversation.id, {
        kind: 'pi.assistant',
        model: [
          {
            role: 'assistant',
            content: [
              {
                type: 'toolCall',
                id: toolCallId,
                name: 'bash',
                arguments: { command: 'echo boundary-result' },
              },
            ],
            api: 'openai-codex',
            provider: 'openai-codex',
            model: 'test-model',
            usage: {
              input: 1,
              output: 1,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 2,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: 'toolUse',
            timestamp: 2,
          },
        ],
      })
      toolCallEntryId = toolCallEntry.id
      for (let index = 0; index < 500; index += 1) {
        await tx.appendEntry(conversation.id, { kind: 'test.noise' })
      }
      await tx.appendEntry(conversation.id, {
        kind: 'pi.toolResult',
        model: [
          {
            role: 'toolResult',
            toolCallId,
            toolName: 'bash',
            content: [{ type: 'text', text: 'boundary-result' }],
            isError: false,
            timestamp: 4,
          },
        ],
      })
      await tx.appendEntry(conversation.id, {
        kind: 'pi.assistant',
        model: [
          {
            role: 'assistant',
            content: [{ type: 'text', text: 'visible answer' }],
            api: 'openai-codex',
            provider: 'openai-codex',
            model: 'test-model',
            usage: {
              input: 1,
              output: 1,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 2,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: 'stop',
            timestamp: 5,
          },
        ],
      })
      for (let index = 0; index < 10; index += 1) {
        await tx.appendEntry(conversation.id, {
          kind: 'pi.assistant',
          model: [
            {
              role: 'assistant',
              content: [
                {
                  type: 'toolCall',
                  id: `latest-blank-${index}`,
                  name: 'bash',
                  arguments: { command: 'true' },
                },
              ],
              api: 'openai-codex',
              provider: 'openai-codex',
              model: 'test-model',
              usage: {
                input: 1,
                output: 1,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 2,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              stopReason: 'toolUse',
              timestamp: 6 + index,
            },
          ],
        })
      }
    }, BACKGROUND_CONTEXT)

    const seeded = await conversation.entries(
      { order: 'ascending' },
      1_000,
      undefined,
      BACKGROUND_CONTEXT,
    )
    assert.equal(seeded.items.length, 912)
    return { staleToolCallEntryId, toolCallEntryId }
  } finally {
    await harness.close(BACKGROUND_CONTEXT)
  }
}

async function appendLargeTranscript(
  fixture: Awaited<ReturnType<typeof makeAgentFixture>>,
  models: Awaited<ReturnType<typeof createFauxModels>>,
  text: string,
) {
  const storage = await openNodeSqliteStorage(path.join(fixture.dataDir, 'agent', 'agent.sqlite'))
  const harness = await Harness.open(
    storage,
    { models: models.runtime, registry: createRegistry() },
    BACKGROUND_CONTEXT,
  )

  try {
    const conversation = await harness.root(BACKGROUND_CONTEXT)
    assert.ok(conversation)
    let entryId = 0
    await conversation.commit(async (tx) => {
      const entry = await tx.appendEntry(conversation.id, {
        kind: 'pi.user',
        model: [{ role: 'user', content: [{ type: 'text', text }], timestamp: 1 }],
      })
      entryId = entry.id
    }, BACKGROUND_CONTEXT)
    return entryId
  } finally {
    await harness.close(BACKGROUND_CONTEXT)
  }
}

async function appendManyToolCallsTranscript(
  fixture: Awaited<ReturnType<typeof makeAgentFixture>>,
  models: Awaited<ReturnType<typeof createFauxModels>>,
  toolCount: number,
) {
  const storage = await openNodeSqliteStorage(path.join(fixture.dataDir, 'agent', 'agent.sqlite'))
  const harness = await Harness.open(
    storage,
    { models: models.runtime, registry: createRegistry() },
    BACKGROUND_CONTEXT,
  )

  try {
    const conversation = await harness.root(BACKGROUND_CONTEXT)
    assert.ok(conversation)
    const toolCalls = Array.from({ length: toolCount }, (_, index) => {
      return {
        type: 'toolCall' as const,
        id: `large-tool-${index}`,
        name: 'bash',
        arguments: { command: `echo ${index}` },
      }
    })
    await conversation.commit(async (tx) => {
      await tx.appendEntry(conversation.id, {
        kind: 'pi.assistant',
        model: [
          {
            role: 'assistant',
            content: toolCalls,
            api: 'openai-codex',
            provider: 'openai-codex',
            model: 'test-model',
            usage: {
              input: 1,
              output: 1,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 2,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: 'toolUse',
            timestamp: 2,
          },
        ],
      })
      for (let index = 0; index < toolCount; index += 1) {
        await tx.appendEntry(conversation.id, {
          kind: 'pi.toolResult',
          model: [
            {
              role: 'toolResult',
              toolCallId: `large-tool-${index}`,
              toolName: 'bash',
              content: [{ type: 'text', text: '\u0001'.repeat(4_000) }],
              isError: false,
              timestamp: index + 3,
            },
          ],
        })
      }
      await tx.appendEntry(conversation.id, {
        kind: 'pi.assistant',
        model: [
          {
            role: 'assistant',
            content: [{ type: 'text', text: '   ' }],
            api: 'openai-codex',
            provider: 'openai-codex',
            model: 'test-model',
            usage: {
              input: 1,
              output: 1,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 2,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: 'stop',
            timestamp: 200,
          },
        ],
      })
    }, BACKGROUND_CONTEXT)
  } finally {
    await harness.close(BACKGROUND_CONTEXT)
  }
}

async function appendCompactedTranscript(
  fixture: Awaited<ReturnType<typeof makeAgentFixture>>,
  models: Awaited<ReturnType<typeof createFauxModels>>,
  summary: string,
) {
  const storage = await openNodeSqliteStorage(path.join(fixture.dataDir, 'agent', 'agent.sqlite'))
  const harness = await Harness.open(
    storage,
    { models: models.runtime, registry: createRegistry() },
    BACKGROUND_CONTEXT,
  )

  try {
    const conversation = await harness.root(BACKGROUND_CONTEXT)
    assert.ok(conversation)
    await conversation.commit(async (tx) => {
      const firstKept = await tx.appendEntry(conversation.id, {
        kind: 'pi.user',
        model: [{ role: 'user', content: 'before compaction', timestamp: 1 }],
      })
      await tx.appendEntry(conversation.id, {
        kind: 'pi.compaction',
        head: firstKept.id,
        model: [{ role: 'user', content: [{ type: 'text', text: summary }], timestamp: 2 }],
      })
      await tx.appendEntry(conversation.id, {
        kind: 'pi.user',
        model: [{ role: 'user', content: 'after compaction', timestamp: 3 }],
      })
      await tx.appendEntry(conversation.id, {
        kind: 'pi.compaction',
        head: firstKept.id,
        model: [{ role: 'user', content: [{ type: 'text', text: summary }], timestamp: 4 }],
      })
    }, BACKGROUND_CONTEXT)
  } finally {
    await harness.close(BACKGROUND_CONTEXT)
  }
}

test('agent host: history leaves compaction summaries out of the conversation', async () => {
  const fixture = await makeAgentFixture()
  const initialModels = await createFauxModels(fixture)
  const summary = 'internal compaction summary'

  try {
    const initialHost = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: initialModels.runtime,
      model: {
        provider: initialModels.model.provider,
        modelId: initialModels.model.id,
        thinkingLevel: 'medium',
      },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })
    await initialHost.close()

    const models = await createFauxModels(fixture)
    await appendCompactedTranscript(fixture, models, summary)
    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })

    try {
      const expected = ['before compaction', 'after compaction']
      const replay = await host.history?.({
        cursor: null,
        limit: 10,
        includeTools: true,
        chunkLargeItems: true,
      })
      const latest = await host.history?.({ cursor: 'latest', limit: 10 })

      assert.deepEqual(
        replay?.items.map((item) => {
          return item.text
        }),
        expected,
      )
      assert.deepEqual(
        latest?.items.map((item) => {
          return item.text
        }),
        expected,
      )

      // 要約を飛ばしても cursor は進み、後ろの発言まで読めて、末尾の要約の後は空になる
      const paged: string[] = []
      let cursor: string | null = null
      for (let pageCount = 0; pageCount < 10; pageCount += 1) {
        const page: ArayaAgentHistory | undefined = await host.history?.({ cursor, limit: 1 })
        assert.ok(page)
        paged.push(
          ...page.items.map((item) => {
            return item.text
          }),
        )
        cursor = page.cursor
        if (!page.hasMore) break
      }
      assert.deepEqual(paged, expected)
      const tail = await host.history?.({ cursor, limit: 10 })
      assert.deepEqual(tail?.items, [])
      assert.equal(tail?.cursor, cursor)
    } finally {
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent host: read_conversation does not report compaction summaries as messages', async () => {
  const fixture = await makeAgentFixture()
  const initialModels = await createFauxModels(fixture)

  try {
    const initialHost = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: initialModels.runtime,
      model: {
        provider: initialModels.model.provider,
        modelId: initialModels.model.id,
        thinkingLevel: 'medium',
      },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })
    await initialHost.close()

    const models = await createFauxModels(fixture)
    await appendCompactedTranscript(fixture, models, 'internal compaction summary')
    let transcript = ''
    models.script((view) => {
      const result = view.toolResults.find((item) => {
        return item.toolName === 'read_conversation'
      })
      if (result === undefined) return toolCall('read_conversation', {})
      transcript = result.text
      return answer('noop')
    })
    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })

    try {
      await host.loopDecide?.({
        prompt: 'decide',
        requestId: 'read-conversation-after-compaction',
        conversationId: null,
        instructions: 'read the main conversation',
        conversationRead: true,
      })

      assert.match(transcript, /user: before compaction/u)
      assert.match(transcript, /user: after compaction/u)
      assert.doesNotMatch(transcript, /internal compaction summary/u)
    } finally {
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent host: history resolves a tool result in the lookahead entry', async () => {
  const fixture = await makeAgentFixture()
  const initialModels = await createFauxModels(fixture)

  try {
    const initialHost = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: initialModels.runtime,
      model: {
        provider: initialModels.model.provider,
        modelId: initialModels.model.id,
        thinkingLevel: 'medium',
      },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })
    await initialHost.close()

    const models = await createFauxModels(fixture)
    const { staleToolCallEntryId, toolCallEntryId } = await appendBoundaryTranscript(
      fixture,
      models,
    )
    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })

    try {
      const history = await host.history?.({ cursor: null, limit: 10, includeTools: true })
      const latestHistory = await host.history?.({ cursor: 'latest', limit: 10 })
      const toolItems =
        history?.items.filter((item) => {
          return item.toolCalls?.length
        }) ?? []
      const staleToolItem = toolItems.find((item) => {
        return item.entryId === staleToolCallEntryId
      })
      const toolItem = toolItems.find((item) => {
        return item.entryId === toolCallEntryId
      })
      const staleTool = staleToolItem?.toolCalls?.[0]
      const tool = toolItem?.toolCalls?.[0]

      assert.ok(toolItem, `tool call should appear in history: ${JSON.stringify(history?.items)}`)
      assert.ok(staleToolItem)
      assert.equal(toolItem.entryId, toolCallEntryId)
      assert.equal(staleTool?.output, null, 'a prior-turn call cannot claim a reused ID result')
      assert.equal(tool?.output, 'boundary-result')
      assert.equal(tool?.isError, false)
      assert.ok(
        latestHistory?.items.some((item) => {
          return item.text === 'visible answer'
        }),
        'empty tool-call messages do not displace recent text-only history',
      )

      const storage = await openNodeSqliteStorage(
        path.join(fixture.dataDir, 'agent', 'agent.sqlite'),
      )
      const harness = await Harness.open(
        storage,
        { models: models.runtime, registry: createRegistry(), readOnly: true },
        BACKGROUND_CONTEXT,
      )
      try {
        const conversation = await harness.root(BACKGROUND_CONTEXT)
        assert.ok(conversation)
        const entries = await conversation.entries(
          { order: 'ascending' },
          1_000,
          undefined,
          BACKGROUND_CONTEXT,
        )
        const callIndex = entries.items.findIndex((entry) => {
          return entry.id === toolCallEntryId
        })

        assert.equal(callIndex, 399, 'tool call occupies raw entry 400')
        assert.equal(entries.items[900]?.model?.[0]?.role, 'toolResult')
      } finally {
        await harness.close(BACKGROUND_CONTEXT)
      }
    } finally {
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent host: history paginates large tool-call arrays without losing results', async () => {
  const fixture = await makeAgentFixture()
  const initialModels = await createFauxModels(fixture)

  try {
    const initialHost = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: initialModels.runtime,
      model: {
        provider: initialModels.model.provider,
        modelId: initialModels.model.id,
        thinkingLevel: 'medium',
      },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })
    await initialHost.close()

    const models = await createFauxModels(fixture)
    const toolCount = 100
    await appendManyToolCallsTranscript(fixture, models, toolCount)
    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })

    try {
      const calls: { id: string; output: string | null }[] = []
      let blankAssistantSeen = false
      let cursor: string | null = null
      let hasMore = true
      const readHistory = host.history
      assert.ok(readHistory)
      for (let pageCount = 0; hasMore && pageCount < 20; pageCount += 1) {
        const page: Awaited<ReturnType<NonNullable<typeof host.history>>> = await readHistory({
          cursor,
          limit: 1,
          includeTools: true,
          chunkLargeItems: true,
        })
        assert.ok(Buffer.byteLength(JSON.stringify(page)) < 2 * 1024 * 1024)
        if (
          page.items.some((item) => {
            return item.role === 'assistant' && item.text === '   '
          })
        ) {
          blankAssistantSeen = true
        }
        calls.push(
          ...page.items.flatMap((item) => {
            return (item.toolCalls ?? []).map((tool) => {
              return { id: tool.id, output: tool.output }
            })
          }),
        )
        cursor = page.cursor
        hasMore = page.hasMore
      }

      assert.equal(hasMore, false)
      assert.equal(blankAssistantSeen, true)
      assert.equal(calls.length, toolCount)
      assert.deepEqual(
        calls.map((tool) => {
          return tool.id
        }),
        Array.from({ length: toolCount }, (_, index) => {
          return `araya-7-0-${index}`
        }),
      )
      assert.ok(
        calls.every((tool) => {
          return tool.output === '\u0001'.repeat(4_000)
        }),
      )
    } finally {
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent host: history chunks a single item larger than the Bridge response limit', async () => {
  const fixture = await makeAgentFixture()
  const initialModels = await createFauxModels(fixture)

  try {
    const initialHost = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: initialModels.runtime,
      model: {
        provider: initialModels.model.provider,
        modelId: initialModels.model.id,
        thinkingLevel: 'medium',
      },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })
    await initialHost.close()

    const models = await createFauxModels(fixture)
    const text = '\u0001'.repeat(400 * 1024)
    const entryId = await appendLargeTranscript(fixture, models, text)
    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })

    try {
      const fragments: string[] = []
      const completionFlags: boolean[] = []
      let cursor: string | null = null
      let hasMore = true
      const readHistory = host.history
      assert.ok(readHistory)
      for (let pageCount = 0; hasMore && pageCount < 100; pageCount += 1) {
        const page = await readHistory({
          cursor,
          limit: 1,
          includeTools: true,
          chunkLargeItems: true,
        })
        for (const item of page.items) {
          if (item.entryId !== entryId) continue
          assert.ok(Buffer.byteLength(JSON.stringify(item.text), 'utf8') <= 512 * 1024 + 2)
          assert.ok(Buffer.byteLength(JSON.stringify(page), 'utf8') <= 2 * 1024 * 1024)
          fragments.push(item.text)
          completionFlags.push(item.textComplete === true)
        }
        cursor = page.cursor
        hasMore = page.hasMore
      }
      assert.equal(hasMore, false)
      assert.equal(fragments.join(''), text)
      assert.deepEqual(completionFlags, [
        ...Array.from({ length: completionFlags.length - 1 }, () => {
          return false
        }),
        true,
      ])
    } finally {
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
})
