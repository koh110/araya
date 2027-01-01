import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxThinking,
  fauxToolCall,
  type Message,
} from '@earendil-works/pi-ai'

import { createFauxModels, modelError } from '../../test/support/faux-shiki.ts'
import { removeTempFixture } from '../../test/support/temp-fixture-removal.ts'
import {
  serializeCompactionConversation,
  summarizeWithCompactionModel,
} from './compaction-model.ts'

async function makeFixture() {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-compaction-model-test-')),
  )
  const agentDir = path.join(root, 'pi')
  const dataDir = path.join(root, 'data')

  await fs.mkdir(agentDir, { recursive: true })
  await fs.mkdir(dataDir, { recursive: true })

  return { root, agentDir, dataDir }
}

function fixtureMessages() {
  return [
    { role: 'system', content: 'SYSTEM-PRIVATE-SENTINEL', timestamp: 1 },
    { role: 'user', content: 'USER-PRIVATE-SENTINEL', timestamp: 2 },
    fauxAssistantMessage('Keep this decision.'),
    fauxAssistantMessage(fauxThinking('THINKING-PRIVATE-SENTINEL')),
    fauxAssistantMessage(fauxToolCall('read', { path: 'src/agent/host.ts' }), {
      stopReason: 'toolUse',
    }),
    {
      role: 'toolResult',
      toolCallId: 'call-1',
      toolName: 'read',
      content: [{ type: 'text', text: 'R'.repeat(2_101) }],
      isError: false,
      timestamp: 3,
    },
  ] satisfies Message[]
}

test('compaction model serializer omits system/thinking, keeps tool calls, and bounds tool results', () => {
  const serialized = serializeCompactionConversation(fixtureMessages())

  assert.match(serialized, /\[User\]: USER-PRIVATE-SENTINEL/u)
  assert.match(serialized, /\[Assistant\]: Keep this decision\./u)
  assert.match(serialized, /\[Assistant tool calls\]: read\(path="src\/agent\/host\.ts"\)/u)
  assert.match(serialized, /\[\.\.\. 101 more characters truncated\]/u)
  assert.doesNotMatch(serialized, /SYSTEM-PRIVATE-SENTINEL|THINKING-PRIVATE-SENTINEL/u)
})

test('compaction model helper calls the selected model without its own output cap and logs metadata only', async () => {
  const fixture = await makeFixture()
  const faux = await createFauxModels(fixture)
  const summarizer = fauxProvider({
    provider: 'faux-compaction',
    models: [{ id: 'summary-model', contextWindow: 100_000, maxTokens: 12_000 }],
  })
  faux.runtime.registerNativeProvider(summarizer.provider)
  await faux.runtime.refresh({ allowNetwork: false })

  const logs: Record<string, unknown>[] = []
  let observedOptions: object | undefined
  let observedReasoning: string | undefined
  summarizer.setResponses([
    (_context, options) => {
      observedOptions = options
      observedReasoning = options?.reasoning
      return fauxAssistantMessage('## Goal\nKeep this decision.')
    },
  ])

  try {
    assert.equal(
      await summarizeWithCompactionModel({
        provider: 'faux-compaction',
        modelId: 'summary-model',
        thinkingLevel: 'high',
        messages: fixtureMessages(),
        models: faux.runtime,
        context: BACKGROUND_CONTEXT,
        recordUsage: async () => {},
        log: (entry) => {
          return logs.push(entry)
        },
      }),
      '## Goal\nKeep this decision.',
    )
    assert.equal(summarizer.state.callCount, 1)
    // 出力上限は渡さず、provider にモデルの上限と残りの context から決めさせる（組み込みの要約と同じ）
    assert.ok(observedOptions !== undefined)
    assert.equal(Object.hasOwn(observedOptions, 'maxTokens'), false)
    assert.equal(observedReasoning, 'high')
    assert.equal(logs[0]?.type, 'araya_compaction_model_result')
    assert.equal(logs[0]?.outcome, 'summary')
    assert.doesNotMatch(JSON.stringify(logs), /PRIVATE-SENTINEL|Keep this decision/u)
  } finally {
    await removeTempFixture(fixture)
  }
})

test('compaction model helper falls back on a non-summary response without logging provider text', async () => {
  const fixture = await makeFixture()
  const faux = await createFauxModels(fixture)
  const summarizer = fauxProvider({
    provider: 'faux-compaction',
    models: [{ id: 'summary-model', contextWindow: 100_000, maxTokens: 12_000 }],
  })
  faux.runtime.registerNativeProvider(summarizer.provider)
  await faux.runtime.refresh({ allowNetwork: false })
  summarizer.setResponses([modelError('PRIVATE-PROVIDER-ERROR')])

  const logs: Record<string, unknown>[] = []
  const recorded: string[] = []

  try {
    assert.equal(
      await summarizeWithCompactionModel({
        provider: 'faux-compaction',
        modelId: 'summary-model',
        thinkingLevel: 'high',
        messages: fixtureMessages(),
        models: faux.runtime,
        context: BACKGROUND_CONTEXT,
        recordUsage: async (response) => {
          recorded.push(response.stopReason)
        },
        log: (entry) => {
          return logs.push(entry)
        },
      }),
      undefined,
    )
    // 要約に採用しない応答の使用量も記録する
    assert.deepEqual(recorded, ['error'])
    assert.equal(logs[0]?.outcome, 'fallback')
    assert.equal(logs[0]?.reason, 'error')
    assert.doesNotMatch(JSON.stringify(logs), /PRIVATE-PROVIDER-ERROR|PRIVATE-SENTINEL/u)
  } finally {
    await removeTempFixture(fixture)
  }
})
