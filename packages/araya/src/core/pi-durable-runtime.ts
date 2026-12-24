// Pi Durable を直接利用する RuntimePort adapter。Main の session は使わず、
// Mission ごとに ownerless な独立 conversation を作る。SDK の具体型はこのファイルに閉じ込める。
// runtimeRef は conversation の不透明な ID 文字列。Mission との対応は session index に
// 永続化し、再起動後は harness.conversation(id) で同じ session を解決する。
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import {
  Harness,
  createRegistry,
  type Conversation,
  type ConversationId,
  type HarnessOptions,
  type Extension,
  type Storage,
  type Submission,
} from '@earendil-works/pi-durable'
import type { JsonValue } from '@earendil-works/chord/json'
import type { Models } from '@earendil-works/pi-ai/models'

import type { Observation, RuntimePort, RuntimeRef, SubmitOutcome } from './runtime-port.ts'
import { createMemorySessionIndex, type RuntimeSessionIndex } from './session-index.ts'

// index に保存した不透明な ID 文字列を SDK の branded ID へ戻す
// branded ID は実行時に number であり、JSON.parse の any 経由で型を付ける
function toConversationId(value: string): ConversationId {
  const id: ConversationId = JSON.parse(value)
  return id
}

export type PiDurableRuntimeOptions = {
  storage: Storage
  models: Models
  model: { provider: string; modelId: string }
  // 省略時は in-memory。永続化する場合は ChordSessionIndex を渡す
  sessionIndex?: RuntimeSessionIndex
  // 省略時は tool 無し。指定すると Mission の session がこの tool と指示文で動く
  agent?: {
    extension: Extension
    instructions: string
    cwd: string
    env: NonNullable<HarnessOptions['env']>
  }
}

export async function openPiDurableRuntime(
  options: PiDurableRuntimeOptions,
): Promise<{ port: RuntimePort; close: () => Promise<void> }> {
  const registry = createRegistry()
  const agent = options.agent
  if (agent !== undefined) {
    registry.install(agent.extension)
  }
  const tools = [...(agent?.extension.tools ?? [])]
  const harness = await Harness.open(
    options.storage,
    {
      models: options.models,
      registry,
      ...(agent === undefined ? {} : { env: agent.env }),
    },
    BACKGROUND_CONTEXT,
  )
  const index = options.sessionIndex ?? createMemorySessionIndex()
  const conversations = new Map<RuntimeRef, Conversation>()

  async function conversationOf(runtimeRef: RuntimeRef): Promise<Conversation> {
    const cached = conversations.get(runtimeRef)
    if (cached !== undefined) {
      return cached
    }
    const conversation = await harness.conversation(
      toConversationId(runtimeRef),
      BACKGROUND_CONTEXT,
    )
    if (conversation === undefined) {
      throw new Error(`unknown runtime ref: ${runtimeRef}`)
    }
    conversations.set(runtimeRef, conversation)
    return conversation
  }

  const resuming = new Set<string>()

  function resume(requestId: string, submission: Submission): void {
    if (resuming.has(requestId)) {
      return
    }
    resuming.add(requestId)
    // 失敗（close や中断）は次回の reconcile が status から判定するので、ここでは再開対象に戻すだけ
    void submission
      .wait(BACKGROUND_CONTEXT)
      .catch(() => {})
      .finally(() => {
        resuming.delete(requestId)
      })
  }

  // admission の request ID dedupe から受付を引く
  async function findSubmission(
    runtimeRef: RuntimeRef,
    requestId: string,
  ): Promise<Submission | undefined> {
    const conversation = await conversationOf(runtimeRef)
    const record = await conversation.commit((tx) => {
      return tx.submissionByRequest(conversation.id, requestId)
    }, BACKGROUND_CONTEXT)
    return record === undefined ? undefined : harness.submission(record.id, BACKGROUND_CONTEXT)
  }

  const port: RuntimePort = {
    async createSession(missionId) {
      const existingId = await index.getConversationId(missionId)
      if (existingId !== undefined) {
        // 再起動後でも既存 session を作り直さない
        await conversationOf(existingId)
        return existingId
      }
      const conversation = await harness.createConversation(
        {
          ownership: { kind: 'ownerless' },
          agent: {
            model: options.model,
            ...(agent === undefined
              ? {}
              : {
                  extensions: [agent.extension],
                  tools,
                  modelTools: tools,
                  instructions: agent.instructions,
                  cwd: agent.cwd,
                }),
          },
        },
        BACKGROUND_CONTEXT,
      )
      const ref = String(conversation.id)
      conversations.set(ref, conversation)
      await index.setConversationId(missionId, ref)
      return ref
    },

    async resolveSession(missionId) {
      const existingId = await index.getConversationId(missionId)
      if (existingId === undefined) {
        return undefined
      }
      const conversation = await harness.conversation(
        toConversationId(existingId),
        BACKGROUND_CONTEXT,
      )
      if (conversation === undefined) {
        return undefined
      }
      conversations.set(existingId, conversation)
      return existingId
    },

    async submit(input): Promise<SubmitOutcome> {
      let conversation: Conversation
      try {
        conversation = await conversationOf(input.runtimeRef)
      } catch (error) {
        return { kind: 'rejected', reason: error instanceof Error ? error.message : String(error) }
      }
      try {
        await conversation.submit(
          { type: 'input', content: input.content, requestId: input.requestId },
          BACKGROUND_CONTEXT,
        )
        return { kind: 'accepted', runtimeRef: input.runtimeRef }
      } catch (error) {
        // 例外は未受付を意味しない。受付を照合できた場合は accepted、照合もできなければ unknown
        try {
          if ((await findSubmission(input.runtimeRef, input.requestId)) !== undefined) {
            return { kind: 'accepted', runtimeRef: input.runtimeRef }
          }
        } catch {
          return { kind: 'unknown' }
        }
        return { kind: 'rejected', reason: error instanceof Error ? error.message : String(error) }
      }
    },

    async reconcile(input) {
      const submission = await findSubmission(input.runtimeRef, input.requestId)
      if (submission === undefined) {
        return { kind: 'unknown' }
      }
      const record = await submission.status(BACKGROUND_CONTEXT)
      if (record.status === 'done') {
        return { kind: 'settled', settledAt: new Date().toISOString() }
      }
      // unanswered は回答が得られない終端。成功扱いにしない
      if (record.status === 'unanswered') {
        return { kind: 'rejected', reason: record.reason }
      }
      // status は読み取り専用で、再起動後の未完了 submission は wait() で再開させる。
      // 完了は待たない（1 件の長い実行で他の Mission の照合を止めない）
      resume(input.requestId, submission)
      return { kind: 'accepted' }
    },

    async answer(input) {
      const submission = await findSubmission(input.runtimeRef, input.requestId)
      const record = await submission?.status(BACKGROUND_CONTEXT)
      if (record?.type !== 'input' || record.status !== 'done') {
        return undefined
      }
      const conversation = await conversationOf(input.runtimeRef)
      const { messages } = await conversation.context(BACKGROUND_CONTEXT, { at: record.answer })
      const last = messages.findLast((message) => {
        return message.role === 'assistant'
      })
      if (last?.role !== 'assistant') {
        return undefined
      }
      return last.content
        .flatMap((block) => {
          return block.type === 'text' ? [block.text] : []
        })
        .join('')
    },

    async stop(input) {
      try {
        const conversation = await conversationOf(input.runtimeRef)
        await conversation.abort(BACKGROUND_CONTEXT)
        return 'stopped'
      } catch {
        return 'unknown'
      }
    },

    async observe(input): Promise<Observation> {
      const conversation = await conversationOf(input.runtimeRef)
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
