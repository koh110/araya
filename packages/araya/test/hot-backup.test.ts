import { execFile } from 'node:child_process'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type AssistantMessage,
  type Message,
} from '@earendil-works/pi-ai'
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
import { expect, onTestFinished, test } from 'vite-plus/test'

import { takeHotBackup } from './support/hot-backup.ts'
import { removeTempFixture } from './support/temp-fixture-removal.ts'

// #281: 実行を止めずに取った runtime DB の copy から、何が戻り、何が戻らないかを固定する

async function makeFiles() {
  const root = await mkdtemp(join(tmpdir(), 'araya-hot-backup-'))
  onTestFinished(async () => {
    await removeTempFixture({ root })
  })

  return { source: join(root, 'runtime.sqlite'), restored: join(root, 'restored.sqlite') }
}

function pragma(file: string, statement: string) {
  const connection = new DatabaseSync(file)

  try {
    return connection.prepare(`PRAGMA ${statement}`).get()
  } finally {
    connection.close()
  }
}

function lastUserText(messages: readonly Message[]) {
  const content = messages.findLast((message) => {
    return message.role === 'user'
  })?.content

  return typeof content === 'string'
    ? content
    : (content ?? [])
        .map((block) => {
          return block.type === 'text' ? block.text : ''
        })
        .join('')
}

async function openRuntime(input: {
  file: string
  respond: (request: string, messages: readonly Message[]) => Promise<AssistantMessage>
  replay?: 'safe' | 'unsafe'
  effect?: () => Promise<void>
}) {
  const effect = defineTool({
    name: 'effect',
    description: '副作用を 1 回起こす',
    parameters: obj({}),
    replay: input.replay ?? 'unsafe',
    async execute() {
      await input.effect?.()

      return { output: [{ type: 'text', text: 'done' }] } satisfies ToolExecutionResult
    },
  })
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] })
  faux.setResponses(
    Array.from({ length: 10 }, () => {
      return async (context: { messages: Message[] }) => {
        return await input.respond(lastUserText(context.messages), context.messages)
      }
    }),
  )
  const models = createModels()
  models.setProvider(faux.provider)
  const extension = defineExtension({ name: 'probe', tools: [effect] })
  const registry = createRegistry()
  registry.install(extension)
  const harness = await Harness.open(
    await openNodeSqliteStorage(input.file),
    { models, registry },
    BACKGROUND_CONTEXT,
  )
  onTestFinished(async () => {
    await harness.close(BACKGROUND_CONTEXT)
  })
  const conversation = await harness.root(BACKGROUND_CONTEXT, {
    agent: {
      model: { provider: faux.models[0].provider, modelId: 'faux-1' },
      extensions: [extension],
      tools: [effect],
      modelTools: [effect],
    },
  })

  return {
    lookup(requestId: string) {
      return conversation.commit(async (tx) => {
        return await tx.submissionByRequest(conversation.id, requestId)
      }, BACKGROUND_CONTEXT)
    },
    // 内容は依頼 ID と同じにして、どの依頼が実行されたかを model の入力から分かるようにする
    send(requestId: string) {
      return conversation.submit(
        { type: 'input', content: requestId, requestId, whenBusy: 'followUp' },
        BACKGROUND_CONTEXT,
      )
    },
    async toolResults() {
      return (await conversation.entries({}, 50, undefined, BACKGROUND_CONTEXT)).items.flatMap(
        (entry) => {
          return (entry.model ?? []).flatMap((message) => {
            return message.role === 'toolResult' ? [{ isError: message.isError }] : []
          })
        },
      )
    },
  }
}

// 1 件が終わり、1 件が実行中、1 件が待ち行列にある状態で copy を取る。元の実行は止めずに最後まで続ける
async function restoreWhileRunning(
  copy: (source: string, destination: string) => Promise<unknown>,
) {
  const { source, restored } = await makeFiles()
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const original = await openRuntime({
    file: source,
    async respond(request) {
      if (request === 'running') {
        started.resolve()
        await release.promise
      }

      return fauxAssistantMessage(`${request} の回答`)
    },
  })
  const finished = await original.send('finished')
  await finished.wait(BACKGROUND_CONTEXT)
  // 長く動いている DB と同じように、古い書き込みは DB の file、直近の書き込みは -wal だけにある状態にする
  expect(pragma(source, 'wal_checkpoint(TRUNCATE)')).toMatchObject({ busy: 0 })
  const running = await original.send('running')
  const queued = await original.send('queued')
  await started.promise

  await copy(source, restored)

  const later = await original.send('later')
  release.resolve()
  for (const submission of [running, queued, later]) {
    expect(await submission.wait(BACKGROUND_CONTEXT)).toMatchObject({ status: 'done' })
  }

  expect(pragma(restored, 'integrity_check')).toEqual({ integrity_check: 'ok' })
  const executed: string[] = []

  return {
    executed,
    ids: { finished, running, queued },
    runtime: await openRuntime({
      file: restored,
      async respond(request) {
        executed.push(request)

        return fauxAssistantMessage(`${request} の回答`)
      },
    }),
  }
}

test('実行中に取ったバックアップは、取った時点の受付をそのまま戻し、終わった依頼をやり直さない', async () => {
  const { runtime, executed, ids } = await restoreWhileRunning(takeHotBackup)
  expect(await runtime.lookup('finished')).toMatchObject({ id: ids.finished.id, status: 'done' })
  expect(await runtime.lookup('running')).toMatchObject({ id: ids.running.id, status: 'placed' })
  expect(await runtime.lookup('queued')).toMatchObject({ id: ids.queued.id, status: 'queued' })

  // 同じ requestId で繋ぎ直すと、実行中と待ち行列の依頼だけが 1 回ずつ実行される
  for (const requestId of ['finished', 'running', 'queued'] as const) {
    const resent = await runtime.send(requestId)
    expect(resent.id).toBe(ids[requestId].id)
    expect(await resent.wait(BACKGROUND_CONTEXT)).toMatchObject({ status: 'done' })
  }
  expect(executed).toEqual(['running', 'queued'])
})

test('バックアップの後に受け付けた依頼は戻らず、同じ requestId でも新しい依頼として実行される', async () => {
  const { runtime, executed } = await restoreWhileRunning(takeHotBackup)
  expect(await runtime.lookup('later')).toBeUndefined()

  expect(await (await runtime.send('later')).wait(BACKGROUND_CONTEXT)).toMatchObject({
    status: 'done',
  })
  expect(executed).toEqual(['running', 'queued', 'later'])
})

test('DB の file だけを copy すると、壊れて見えないまま直近の受付が失われる', async () => {
  const { runtime } = await restoreWhileRunning(async (source, destination) => {
    await promisify(execFile)('cp', [source, destination])
  })
  expect(await runtime.lookup('finished')).toMatchObject({ status: 'done' })
  expect(await runtime.lookup('running')).toBeUndefined()
  expect(await runtime.lookup('queued')).toBeUndefined()
})

test.each([
  // unsafe（既定）は再実行せず、途中で止まったことを error として model へ返す
  { replay: 'unsafe', effects: 0, isError: true },
  // safe は再実行するので、元の実行と合わせて副作用が 2 回起きる
  { replay: 'safe', effects: 1, isError: false },
] as const)(
  'tool（replay=$replay）の実行中に取ったバックアップを開くと、副作用が $effects 回増える',
  async ({ replay, effects, isError }) => {
    const { source, restored } = await makeFiles()
    async function respond(_request: string, messages: readonly Message[]) {
      return messages.some((message) => {
        return message.role === 'toolResult'
      })
        ? fauxAssistantMessage('finished')
        : fauxAssistantMessage(fauxToolCall('effect', {}), { stopReason: 'toolUse' })
    }
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const original = await openRuntime({
      file: source,
      replay,
      respond,
      async effect() {
        started.resolve()
        await release.promise
      },
    })
    const submission = await original.send('run')
    await started.promise
    await takeHotBackup(source, restored)
    release.resolve()
    expect(await submission.wait(BACKGROUND_CONTEXT)).toMatchObject({ status: 'done' })
    expect(await original.toolResults()).toEqual([{ isError: false }])

    let restoredEffects = 0
    const runtime = await openRuntime({
      file: restored,
      replay,
      respond,
      async effect() {
        restoredEffects += 1
      },
    })
    // 最初からやり直したのではなく、元の受付の続きとして進む
    expect(await runtime.lookup('run')).toMatchObject({ id: submission.id })
    expect(await (await runtime.send('run')).wait(BACKGROUND_CONTEXT)).toMatchObject({
      status: 'done',
    })
    expect(restoredEffects).toBe(effects)
    expect(await runtime.toolResults()).toEqual([{ isError }])
  },
)
