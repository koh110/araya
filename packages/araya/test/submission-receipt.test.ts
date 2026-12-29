import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai'
import { createModels } from '@earendil-works/pi-ai/models'
import { createRegistry, Harness } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { expect, onTestFinished, test } from 'vite-plus/test'

// #83: 受付の状態（未受付 / 受付済み / 確定）と、待ち行列の取り消しを固定する

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'araya-receipt-'))
  const release = Promise.withResolvers<void>()
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] })
  let generations = 0
  faux.setResponses(
    Array.from({ length: 4 }, () => {
      return async () => {
        generations += 1
        await release.promise
        return fauxAssistantMessage('finished')
      }
    }),
  )
  const models = createModels()
  models.setProvider(faux.provider)
  async function open() {
    const harness = await Harness.open(
      await openNodeSqliteStorage(join(dir, 'runtime.sqlite')),
      { models, registry: createRegistry() },
      BACKGROUND_CONTEXT,
    )
    onTestFinished(async () => {
      await harness.close(BACKGROUND_CONTEXT)
    })
    const conversation = await harness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: faux.models[0].provider, modelId: 'faux-1' } },
    })
    function lookup(requestId: string) {
      return conversation.commit(async (tx) => {
        return await tx.submissionByRequest(conversation.id, requestId)
      }, BACKGROUND_CONTEXT)
    }
    function send(requestId: string) {
      return conversation.submit(
        { type: 'input', content: requestId, requestId, whenBusy: 'followUp' },
        BACKGROUND_CONTEXT,
      )
    }
    return { harness, conversation, lookup, send }
  }
  return {
    open,
    release: release.resolve,
    generations: () => {
      return generations
    },
  }
}

test('受付の記録は未受付・実行中・確定を区別し、開き直しても確定のまま再実行しない', async () => {
  const { open, release, generations } = await setup()
  const first = await open()
  expect(await first.lookup('req-1')).toBeUndefined()
  const submission = await first.send('req-1')
  expect(await first.lookup('req-1')).toMatchObject({ id: submission.id, status: 'placed' })
  release()
  await submission.wait(BACKGROUND_CONTEXT)
  await first.harness.close(BACKGROUND_CONTEXT)

  const second = await open()
  expect(await second.lookup('req-1')).toMatchObject({ id: submission.id, status: 'done' })
  const resent = await second.send('req-1')
  expect(resent.id).toBe(submission.id)
  expect(await resent.wait(BACKGROUND_CONTEXT)).toMatchObject({ status: 'done' })
  expect(generations()).toBe(1)
})

test('待ち行列の受付は取り消せて、同じ requestId の再送でも実行されない', async () => {
  const { open, release, generations } = await setup()
  const { lookup, send } = await open()
  const running = await send('req-1')
  const queued = await send('req-2')
  expect(await lookup('req-2')).toMatchObject({ status: 'queued' })
  expect(await queued.abort(BACKGROUND_CONTEXT)).toBe('aborted')

  const resent = await send('req-2')
  expect(resent.id).toBe(queued.id)
  release()
  expect(await running.wait(BACKGROUND_CONTEXT)).toMatchObject({ status: 'done' })
  expect(await resent.wait(BACKGROUND_CONTEXT)).toMatchObject({ status: 'unanswered' })
  expect(await running.abort(BACKGROUND_CONTEXT)).toBe('settled')
  expect(generations()).toBe(1)
})

test('会話の停止は実行中と待ち行列の受付をどちらも未回答で確定する', async () => {
  const { open, generations } = await setup()
  const { conversation, send } = await open()
  const running = await send('req-1')
  const queued = await send('req-2')
  await conversation.abort(BACKGROUND_CONTEXT)
  for (const submission of [running, queued]) {
    expect(await submission.wait(BACKGROUND_CONTEXT)).toMatchObject({ status: 'unanswered' })
  }
  expect(generations()).toBeLessThanOrEqual(1)
})
