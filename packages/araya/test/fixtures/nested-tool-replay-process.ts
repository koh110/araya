// 入れ子 tool 呼び出し（executeTool）の途中で process を SIGKILL し、再起動後の再実行範囲を観測する子 process。
// 引数: <dataDir> <start|resume> <innerReplay> <outerReplay> <crashPoint>
// crashPoint は入れ子（inner）の effect 内: before-effect|after-effect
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

const [dir = '', mode, innerReplay, outerReplay, crashPoint] = process.argv.slice(2)

function crashAt(point: string): void {
  if (mode === 'start' && crashPoint === point) {
    process.kill(process.pid, 'SIGKILL')
  }
}

const inner = defineTool({
  name: 'inner-effect',
  description: '入れ子の効果を 1 行追記する',
  parameters: obj({}),
  replay: innerReplay === 'safe' ? 'safe' : 'unsafe',
  async execute(): Promise<ToolExecutionResult> {
    crashAt('before-effect')
    appendFileSync(join(dir, 'effects.log'), 'inner\n')
    crashAt('after-effect')
    return { output: [{ type: 'text', text: 'inner done' }] }
  },
})

const outer = defineTool({
  name: 'outer-wrap',
  replay: outerReplay === 'safe' ? 'safe' : 'unsafe',
  description: '入れ子を呼ぶ',
  parameters: obj({}),
  async execute(_args, api, context): Promise<ToolExecutionResult> {
    const nested = await api.executeTool('inner-effect', {}, context, { key: 'inner' })
    return {
      output: [
        {
          type: 'text',
          text: `outer done isError=${nested.isError} structured=${JSON.stringify(nested.structuredOutput)}`,
        },
      ],
    }
  },
})

const faux = fauxProvider({ models: [{ id: 'faux-1' }] })
faux.setResponses([
  ...(mode === 'start'
    ? [fauxAssistantMessage(fauxToolCall('outer-wrap', {}), { stopReason: 'toolUse' })]
    : []),
  () => {
    return fauxAssistantMessage('finished')
  },
])
const models = createModels()
models.setProvider(faux.provider)
const extension = defineExtension({ name: 'nested-probe', tools: [inner, outer] })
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
    tools: [inner, outer],
    modelTools: [outer],
  },
})
const submission = await conversation.submit(
  { type: 'input', content: 'run', requestId: 'req-1' },
  BACKGROUND_CONTEXT,
)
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
      return { isError: message.isError, text: JSON.stringify(message.content) }
    }),
  }),
)
await harness.close(BACKGROUND_CONTEXT)
