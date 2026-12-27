// tool 実行の途中で process を SIGKILL し、再起動後の再実行範囲を観測する子 process。
// 引数: <dataDir> <start|resume> <safe|unsafe> <before-effect|after-effect|after-result|after-stop>
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai'
import { createModels } from '@earendil-works/pi-ai/models'
import {
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  type ToolExecutionResult,
} from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { obj } from '@earendil-works/pi-schema'

const [dir = '', mode, replay, crashPoint] = process.argv.slice(2)

function crashAt(point: string): void {
  if (mode === 'start' && crashPoint === point) {
    process.kill(process.pid, 'SIGKILL')
  }
}

const effectDone = Promise.withResolvers<void>()
const effect = defineTool({
  name: 'effect',
  description: '効果を 1 行追記する',
  parameters: obj({}),
  replay: replay === 'safe' ? 'safe' : 'unsafe',
  async execute(): Promise<ToolExecutionResult> {
    crashAt('before-effect')
    appendFileSync(join(dir, 'effects.log'), 'effect\n')
    crashAt('after-effect')
    if (mode === 'start' && crashPoint === 'after-stop') {
      effectDone.resolve()
      // 停止の通知を無視して動き続ける。停止が保存された時点で process ごと落ちる
      await new Promise(() => {})
    }
    return { output: [{ type: 'text', text: 'done' }] }
  },
})

const faux = fauxProvider({ models: [{ id: 'faux-1' }] })
faux.setResponses([
  ...(mode === 'start'
    ? [fauxAssistantMessage(fauxToolCall('effect', {}), { stopReason: 'toolUse' })]
    : []),
  () => {
    crashAt('after-result')
    return fauxAssistantMessage('finished')
  },
])
const models = createModels()
models.setProvider(faux.provider)
const extension = defineExtension({ name: 'probe', tools: [effect] })
const registry = createRegistry()
registry.install(extension)
const harness = await Harness.open(
  await openNodeSqliteStorage(join(dir, 'runtime.sqlite')),
  { models, registry },
  BACKGROUND_CONTEXT,
)
const conversation = await harness.root(BACKGROUND_CONTEXT, {
  agent: {
    model: { provider: faux.models[0].provider, modelId: 'faux-1' },
    extensions: [extension],
    tools: [effect],
    modelTools: [effect],
  },
})
const submission = await conversation.submit(
  { type: 'input', content: 'run', requestId: 'req-1' },
  BACKGROUND_CONTEXT,
)
if (mode === 'start' && crashPoint === 'after-stop') {
  ;(await harness.watchTaskGraph(BACKGROUND_CONTEXT)).start(async (call) => {
    if (call.kind !== 'value') return
    const stopStored = Object.values(call.value.tasks).some((task) => {
      return task.abortRequested
    })
    if (stopStored) crashAt('after-stop')
  })
  await effectDone.promise
  void conversation.abort(BACKGROUND_CONTEXT)
}
const settled = await submission.wait(BACKGROUND_CONTEXT)
const history = await conversation.entries({}, 50, undefined, BACKGROUND_CONTEXT)
const toolResults = history.items.flatMap((entry) => {
  return (entry.model ?? []).filter((message) => {
    return message.role === 'toolResult'
  })
})
process.stdout.write(
  JSON.stringify({
    status: settled.status,
    reason: settled.reason,
    toolResults: toolResults.map((message) => {
      return { isError: message.isError }
    }),
  }),
)
await harness.close(BACKGROUND_CONTEXT)
