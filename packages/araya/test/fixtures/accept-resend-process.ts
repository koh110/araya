// 受付の直後に SIGKILL し、再起動後の同じ requestId の再送を観測する子 process。
// 引数: <dataDir> <start|resume> <content>
import { writeSync } from 'node:fs'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai'
import { createModels } from '@earendil-works/pi-ai/models'
import { createRegistry, Harness } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'

const [dir = '', mode, content = ''] = process.argv.slice(2)

const faux = fauxProvider({ models: [{ id: 'faux-1' }] })
faux.setResponses([
  async () => {
    // start では応答を返さず、受付だけが保存された状態で落とす
    if (mode === 'start') await new Promise(() => {})
    return fauxAssistantMessage('finished')
  },
])
const models = createModels()
models.setProvider(faux.provider)
const harness = await Harness.open(
  await openNodeSqliteStorage(join(dir, 'runtime.sqlite')),
  { models, registry: createRegistry() },
  BACKGROUND_CONTEXT,
)
const conversation = await harness.root(BACKGROUND_CONTEXT, {
  agent: { model: { provider: faux.models[0].provider, modelId: 'faux-1' } },
})
const submission = await conversation.submit(
  { type: 'input', content, requestId: 'req-1' },
  BACKGROUND_CONTEXT,
)
if (mode === 'start') {
  writeSync(1, String(submission.id))
  process.kill(process.pid, 'SIGKILL')
}
const settled = await submission.wait(BACKGROUND_CONTEXT)
const history = await conversation.entries({}, 50, undefined, BACKGROUND_CONTEXT)
const inputs = history.items.flatMap((entry) => {
  return (entry.model ?? []).flatMap((message) => {
    if (message.role !== 'user') return []
    if (typeof message.content === 'string') return [message.content]
    return message.content.flatMap((part) => {
      return part.type === 'text' ? [part.text] : []
    })
  })
})
process.stdout.write(
  JSON.stringify({ resentId: String(submission.id), status: settled.status, inputs }),
)
await harness.close(BACKGROUND_CONTEXT)
