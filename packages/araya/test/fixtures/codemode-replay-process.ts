// Code Mode script の途中で親 process を SIGKILL し、再起動後の再開を観測する子 process。
// 引数: <dir> <start|resume> <probeReplay> <crashPoint> [throw|catch]
// script は tools.probe({label:'first'}) → tools.probe({label:'second'}) を順に呼ぶ。
// 最後の引数が catch なら、script は呼び出しごとに error を捕まえて次へ進む（既定は捕まえない）。
// crashPoint は probe の effect 内: before-first|after-first|before-second|after-second
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai'
import { createModels } from '@earendil-works/pi-ai/models'
import { CodemodeSandbox } from '@earendil-works/pi-codemode'
import {
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  type ToolExecutionResult,
} from '@earendil-works/pi-durable'
import { createCodemodeExtension, createCodemodeTool } from '@earendil-works/pi-durable/codemode'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { obj, str } from '@earendil-works/pi-schema'

const [dir = '', mode, probeReplay, crashPoint, onError = 'throw'] = process.argv.slice(2)

function crashAt(point: string) {
  if (mode === 'start' && crashPoint === point) {
    process.kill(process.pid, 'SIGKILL')
  }
}

const probe = defineTool({
  name: 'probe',
  description: 'label を 1 行追記する',
  parameters: obj({ label: str() }),
  replay: probeReplay === 'safe' ? 'safe' : 'unsafe',
  async execute(args) {
    crashAt(`before-${args.label}`)
    appendFileSync(join(dir, 'effects.log'), `${args.label}\n`)
    crashAt(`after-${args.label}`)
    return {
      output: [{ type: 'text', text: `probe:${args.label}` }],
    } satisfies ToolExecutionResult
  },
})

const probeExtension = defineExtension({ name: 'codemode-probe', tools: [probe] })
const codemodeExtension = createCodemodeExtension({ sandbox: new CodemodeSandbox() })
const codemodeTool = createCodemodeTool({ sandbox: new CodemodeSandbox() })

const catchError = onError === 'catch' ? '.catch((error) => `caught(${error.message})`)' : ''
const script =
  `const first = await tools.probe({ label: 'first' })${catchError}\n` +
  `const second = await tools.probe({ label: 'second' })${catchError}\n` +
  'return `done ${first} ${second}`'

const faux = fauxProvider({ models: [{ id: 'faux-1' }] })
faux.setResponses([
  ...(mode === 'start'
    ? [fauxAssistantMessage(fauxToolCall('codemode', { code: script }), { stopReason: 'toolUse' })]
    : []),
  () => {
    return fauxAssistantMessage('finished')
  },
])
const models = createModels()
models.setProvider(faux.provider)
const registry = createRegistry()
registry.install(probeExtension)
registry.install(codemodeExtension)
const harness = await Harness.open(
  await openNodeSqliteStorage(join(dir, 'runtime.sqlite')),
  { models, registry },
  BACKGROUND_CONTEXT,
)
const conversation = await harness.root(BACKGROUND_CONTEXT, {
  agent: {
    model: { provider: faux.models[0].provider, modelId: 'faux-1' },
    extensions: [probeExtension, codemodeExtension],
    tools: [probe, codemodeTool],
    modelTools: [codemodeTool],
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
    toolResults: toolResults.map((message) => {
      return { isError: message.isError, text: JSON.stringify(message.content) }
    }),
    effects: existsSync(join(dir, 'effects.log'))
      ? readFileSync(join(dir, 'effects.log'), 'utf8').trim().split('\n')
      : [],
  }),
)
await harness.close(BACKGROUND_CONTEXT)
