// 実 read/write/edit tool の実行途中で親 process を SIGKILL し、再起動後の
// 再実行範囲を観測する子 process。
// 引数: <dir> <start|resume> <read|write|edit> <before-effect|after-effect|after-result|during-read>
// write/edit は env の writeFile の前後、read は openBinaryReader の中で SIGKILL する。
// 副作用は対象ファイルの内容そのもの（write: 新規作成、edit: 置換）。
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai'
import { createModels } from '@earendil-works/pi-ai/models'
import { createRegistry, defineExtension, Harness } from '@earendil-works/pi-durable'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { createEditTool, createReadTool, createWriteTool } from '@earendil-works/pi-durable/tools'
import type { JsonObject } from '@earendil-works/pi-ai'
import type { Context } from '@earendil-works/chord/context'
import type { BinaryReader, FileError, Result } from '@earendil-works/pi-durable/env'

const [dir = '', mode, toolName, crashPoint] = process.argv.slice(2)

const TARGET = 'target.txt'

function killSelf(): void {
  process.kill(process.pid, 'SIGKILL')
}

// env 境界で SIGKILL するため writeFile / openBinaryReader を差し替える Proxy。
function createCrashEnv(cwd: string) {
  const base = new NodeExecutionEnv({ cwd })
  return new Proxy(base, {
    get(target, property, receiver) {
      if (property === 'writeFile') {
        return async (
          path: string,
          content: string | Uint8Array,
          context: Context,
        ): Promise<Result<void, FileError>> => {
          if (mode === 'start' && crashPoint === 'before-effect') killSelf()
          const result = await Reflect.apply(target.writeFile, target, [path, content, context])
          if (mode === 'start' && crashPoint === 'after-effect') killSelf()
          return result
        }
      }
      if (property === 'openBinaryReader') {
        return async (
          path: string,
          options: Parameters<NodeExecutionEnv['openBinaryReader']>[1],
          context: Context,
        ): Promise<Result<BinaryReader, FileError>> => {
          if (mode === 'start' && crashPoint === 'during-read') killSelf()
          return Reflect.apply(target.openBinaryReader, target, [path, options, context])
        }
      }
      return Reflect.get(target, property, receiver)
    },
  })
}

if (mode === 'start' && (toolName === 'read' || toolName === 'edit')) {
  writeFileSync(join(dir, TARGET), 'hello\n')
}

const toolCallArgs: Record<string, JsonObject> = {
  read: { path: TARGET },
  write: { path: TARGET, content: 'written\n' },
  edit: { path: TARGET, edits: [{ oldText: 'hello', newText: 'edited' }] },
}
const tools = [createReadTool(), createWriteTool(), createEditTool()]
const selected =
  tools.find((tool) => {
    return tool.name === toolName
  }) ?? createReadTool()
const modelTools = [selected]

const faux = fauxProvider({ models: [{ id: 'faux-1' }] })
faux.setResponses([
  ...(mode === 'start'
    ? [
        fauxAssistantMessage(fauxToolCall(toolName ?? '', toolCallArgs[toolName ?? ''] ?? {}), {
          stopReason: 'toolUse',
        }),
      ]
    : []),
  () => {
    if (mode === 'start' && crashPoint === 'after-result') killSelf()
    return fauxAssistantMessage('finished')
  },
])
const models = createModels()
models.setProvider(faux.provider)
const extension = defineExtension({ name: 'probe', tools })
const registry = createRegistry()
registry.install(extension)
const harness = await Harness.open(
  await openNodeSqliteStorage(join(dir, 'runtime.sqlite')),
  {
    models,
    registry,
    env: ({ cwd }) => {
      return createCrashEnv(cwd ?? dir)
    },
  },
  BACKGROUND_CONTEXT,
)
const conversation = await harness.root(BACKGROUND_CONTEXT, {
  agent: {
    model: { provider: faux.models[0].provider, modelId: 'faux-1' },
    extensions: [extension],
    tools,
    modelTools,
    cwd: dir,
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
    toolResults: toolResults.map((result) => {
      return { isError: result.isError }
    }),
    file: existsSync(join(dir, TARGET)) ? readFileSync(join(dir, TARGET), 'utf8') : null,
  }),
)
