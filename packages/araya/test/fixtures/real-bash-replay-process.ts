// 実 bash tool の実行途中で親 process を SIGKILL し、再起動後の再実行範囲を観測する子 process。
// 引数: <dir> <start|resume> <before-effect|after-effect|after-result|after-output|orphaned-command>
// bash tool は sh 経由で走るため、$PPID（この process）を kill -9 することで
// tool 実行中にこの process を強制終了させる。副作用は effects.log への 1 行追記。
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai'
import { createModels } from '@earendil-works/pi-ai/models'
import { createRegistry, defineExtension, Harness, LiveDoc } from '@earendil-works/pi-durable'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { createBashTool } from '@earendil-works/pi-durable/tools'

const [dir = '', mode, crashPoint] = process.argv.slice(2)

const commands: Record<string, string> = {
  // 副作用の前に親を殺す: effects.log は作られない
  'before-effect': 'kill -9 $PPID',
  // 副作用の後に親を殺す: effects.log へ 1 行だけ残る
  'after-effect': "printf 'effect\\n' >> effects.log; kill -9 $PPID",
  // tool 自体は正常に終わり、結果記録後の model 応答で親を殺す（既存 fixture と同じ観測点）
  'after-result': "printf 'effect\\n' >> effects.log",
  // 途中出力を出して動き続ける。親は、その出力が保存された後に自分を殺す（下の watch）
  'after-output': "printf 'partial output\\n'; sleep 5",
  // 親を殺した後も動き続け、release ができたら副作用を起こす（最長 10 秒で諦める）
  'orphaned-command':
    "kill -9 $PPID; for i in $(seq 200); do if [ -e release ]; then printf 'effect\\n' >> effects.log; break; fi; sleep 0.05; done",
}

function crashAt(point: string) {
  if (mode === 'start' && crashPoint === point) {
    process.kill(process.pid, 'SIGKILL')
  }
}

const bashTool = createBashTool()
const faux = fauxProvider({ models: [{ id: 'faux-1' }] })
faux.setResponses([
  ...(mode === 'start'
    ? [
        fauxAssistantMessage(fauxToolCall('bash', { command: commands[crashPoint ?? ''] ?? '' }), {
          stopReason: 'toolUse',
        }),
      ]
    : []),
  () => {
    crashAt('after-result')
    return fauxAssistantMessage('finished')
  },
])
const models = createModels()
models.setProvider(faux.provider)
const extension = defineExtension({ name: 'probe', tools: [bashTool] })
const registry = createRegistry()
registry.install(extension)
const harness = await Harness.open(
  await openNodeSqliteStorage(join(dir, 'runtime.sqlite')),
  {
    models,
    registry,
    env: ({ cwd }) => {
      return new NodeExecutionEnv({ cwd: cwd ?? dir })
    },
  },
  BACKGROUND_CONTEXT,
)
const conversation = await harness.root(BACKGROUND_CONTEXT, {
  agent: {
    model: { provider: faux.models[0].provider, modelId: 'faux-1' },
    extensions: [extension],
    tools: [bashTool],
    modelTools: [bashTool],
    cwd: dir,
  },
})
if (mode === 'start' && crashPoint === 'after-output') {
  ;(await conversation.watch(BACKGROUND_CONTEXT)).start(async (call) => {
    if (call.kind !== 'value') return
    if (
      !JSON.stringify(call.value.docs[LiveDoc.definition.kind]?.tools ?? []).includes(
        'partial output',
      )
    )
      return
    // 出力は watch へ先に届き、保存は最大 1 秒（pi-durable の既定）遅れる。保存された後に自分を殺す
    setTimeout(() => {
      process.kill(process.pid, 'SIGKILL')
    }, 2_000)
  })
}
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
    toolResults: toolResults.map((result) => {
      return {
        isError: result.isError,
        text: result.content
          .map((part) => {
            return part.type === 'text' ? part.text : ''
          })
          .join(''),
      }
    }),
    effects: existsSync(join(dir, 'effects.log'))
      ? readFileSync(join(dir, 'effects.log'), 'utf8').trim().split('\n').length
      : 0,
  }),
)
