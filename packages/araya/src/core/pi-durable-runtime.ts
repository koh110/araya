// Pi Durable を直接利用する RuntimePort adapter。Main の session は使わず、
// Mission ごとに ownerless な独立 conversation を作る。SDK の具体型はこのファイルに閉じ込める。
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { Harness, createRegistry, type Conversation, type Storage, type Submission } from '@earendil-works/pi-durable'
import type { JsonValue } from '@earendil-works/chord/json'
import type { Models } from '@earendil-works/pi-ai/models'

import type { Observation, RuntimePort, RuntimeRef, SubmitOutcome } from './runtime-port.ts'

export type PiDurableRuntimeOptions = {
  storage: Storage
  models: Models
  model: { provider: string; modelId: string }
}

export async function openPiDurableRuntime(
  options: PiDurableRuntimeOptions,
): Promise<{ port: RuntimePort; close: () => Promise<void> }> {
  const harness = await Harness.open(
    options.storage,
    { models: options.models, registry: createRegistry() },
    BACKGROUND_CONTEXT,
  )
  const conversations = new Map<string, Conversation>()
  const submissions = new Map<string, Submission>()

  const conversationOf = (runtimeRef: RuntimeRef): Conversation => {
    const conversation = conversations.get(runtimeRef)
    if (conversation === undefined) {
      throw new Error(`unknown runtime ref: ${runtimeRef}`)
    }
    return conversation
  }

  const port: RuntimePort = {
    async createSession(missionId) {
      const existing = conversations.get(missionId)
      if (existing !== undefined) {
        return missionId
      }
      const conversation = await harness.createConversation(
        { ownership: { kind: 'ownerless' }, agent: { model: options.model } },
        BACKGROUND_CONTEXT,
      )
      conversations.set(missionId, conversation)
      return missionId
    },

    async resolveSession(missionId) {
      return conversations.has(missionId) ? missionId : undefined
    },

    async submit(input): Promise<SubmitOutcome> {
      try {
        const conversation = conversationOf(input.runtimeRef)
        const submission = await conversation.submit(
          { type: 'input', content: input.content, requestId: input.requestId },
          BACKGROUND_CONTEXT,
        )
        submissions.set(input.requestId, submission)
        return { kind: 'accepted', runtimeRef: input.runtimeRef }
      } catch (error) {
        return { kind: 'rejected', reason: error instanceof Error ? error.message : String(error) }
      }
    },

    async reconcile(input) {
      const submission = submissions.get(input.requestId)
      if (submission === undefined) {
        return { kind: 'unknown' }
      }
      const record = await submission.status(BACKGROUND_CONTEXT)
      if (record.status === 'done' || record.status === 'unanswered') {
        return { kind: 'settled', settledAt: new Date().toISOString() }
      }
      return { kind: 'accepted' }
    },

    async observe(input): Promise<Observation> {
      const conversation = conversationOf(input.runtimeRef)
      const cursor: Record<string, JsonValue> | undefined =
        input.cursor === undefined ? undefined : JSON.parse(input.cursor)
      const page = await conversation.entries({}, 50, cursor, BACKGROUND_CONTEXT)
      return {
        accepted: page.items.length > 0,
        settledAt: null,
        entryCount: page.items.length,
        cursor: page.next === undefined ? null : JSON.stringify(page.next),
      }
    },
  }

  return {
    port,
    close: async () => {
      await harness.close(BACKGROUND_CONTEXT)
    },
  }
}
