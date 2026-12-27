import path from 'node:path'

import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type AssistantMessage,
  type Message,
} from '@earendil-works/pi-ai'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'

import type { ConfigModel } from '../../src/config/model.ts'

// faux provider の model と応答。応答は、会話の中の課題の識別子と tool の結果だけで決め、process の memory に状態を持たない
// （process をまたぐ test でも同じ応答の関数を使えるように）

const MAX_RESPONSES = 5000

type FauxToolResult = {
  toolName: string
  isError: boolean
  text: string
}

type FauxView = {
  taskKey: string
  // system message の指示（compaction の後も残る側）
  system: string
  // 最初の user message（課題の prompt）の text
  prompt: string
  // 最後の user message。task report など後続入力の判定に使う
  latestPrompt: string
  toolResults: FauxToolResult[]
}

export type FauxStep = (view: FauxView) => AssistantMessage | Promise<AssistantMessage>

function textOf(content: Message['content']) {
  if (typeof content === 'string') {
    return content
  }

  return content
    .map((block) => {
      return block.type === 'text' ? block.text : ''
    })
    .join('')
}

function viewOf(messages: readonly Message[]) {
  const prompt = messages.find((message) => {
    return message.role === 'user'
  })
  const promptText = prompt === undefined ? '' : textOf(prompt.content)
  const latestPromptMessage = messages.findLast((message) => {
    return message.role === 'user'
  })
  const latestPrompt = latestPromptMessage === undefined ? '' : textOf(latestPromptMessage.content)
  const taskKey = /^課題の識別子: (\S+)$/mu.exec(promptText)?.[1] ?? ''
  const toolResults = messages.flatMap((message) => {
    return message.role === 'toolResult'
      ? [{ toolName: message.toolName, isError: message.isError, text: textOf(message.content) }]
      : []
  })
  const system = messages
    .flatMap((message) => {
      return message.role === 'system'
        ? [textOf(message.content), ...Object.values(message.sections ?? {})]
        : []
    })
    .join('\n')
  const view: FauxView = { taskKey, system, prompt: promptText, latestPrompt, toolResults }

  return view
}

export function toolCall(name: string, args: Parameters<typeof fauxToolCall>[1]) {
  return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' })
}

export function answer(text: string) {
  return fauxAssistantMessage(text)
}

// 出力の途中で打ち切られた応答。tool call を含まないので、pi-durable は最終回答として扱う
export function truncatedAnswer(text: string) {
  return fauxAssistantMessage(text, { stopReason: 'length' })
}

// faux の model と、それを登録した ModelRuntime（host と同じ options。実際の Pi の auth は読まない）。
// reasoning を true にすると、thinking level に対応する model（faux-reasoning-1）にする
// model が失敗して run が terminal になる応答（pi-durable の model_error 経路）。
// retry 対象にしないため、本文は一時的障害を示す語（rate limit / 500 など）を避ける
export function modelError(text: string) {
  return fauxAssistantMessage('', { stopReason: 'error', errorMessage: text })
}

export async function createFauxModels(
  input: { agentDir: string; dataDir: string },
  options: { reasoning?: boolean; modelIds?: string[] } = {},
) {
  const modelDefinitions = options.modelIds?.map((id) => {
    return { id }
  })
  const faux = fauxProvider(
    options.reasoning === true
      ? { models: [{ id: 'faux-reasoning-1', reasoning: true }] }
      : modelDefinitions === undefined
        ? {}
        : { models: modelDefinitions },
  )
  const runtime = await ModelRuntime.create({
    authPath: path.join(input.agentDir, 'auth.json'),
    modelsPath: path.join(input.agentDir, 'models.json'),
    modelsStorePath: path.join(input.dataDir, 'agent', 'models-store.json'),
    allowModelNetwork: false,
    refreshOnCreate: false,
  })
  runtime.registerNativeProvider(faux.provider)
  await runtime.refresh({ allowNetwork: false })
  const model: ConfigModel = {
    provider: faux.models[0].provider,
    id: faux.models[0].id,
    thinkingLevel: null,
  }

  function script(step: FauxStep) {
    faux.setResponses(
      Array.from({ length: MAX_RESPONSES }, () => {
        return (context: { messages: Message[] }) => {
          return step(viewOf(context.messages))
        }
      }),
    )
  }

  return { faux, runtime, model, script }
}
