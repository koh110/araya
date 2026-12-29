import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test, vi } from 'vite-plus/test'

import { Harness } from '@earendil-works/pi-durable'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'

import { openArayaAgentHost } from './host.ts'
import { createRedactor } from '../infrastructure/redaction.ts'
import { answer, createFauxModels } from '../../test/support/faux-shiki.ts'
import { removeTempFixture } from '../../test/support/temp-fixture-removal.ts'

async function makeAgentFixture() {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-agent-host-watch-')),
  )
  const dataDir = path.join(root, 'data')
  const devRoot = path.join(root, 'dev')
  const agentDir = path.join(root, 'pi')
  for (const dir of [dataDir, devRoot, agentDir]) {
    await fs.mkdir(dir, { recursive: true })
  }
  return { root, dataDir, devRoot, agentDir }
}

async function waitUntil(condition: () => boolean, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (condition()) return true
    await new Promise((resolve) => {
      return setTimeout(resolve, 100)
    })
  }
  return condition()
}

test('agent host: Pi Durable の transcript watch は新しい history entry を通知する', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  models.script(() => {
    return answer('watch response')
  })

  try {
    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })
    let notifications = 0
    let unsubscribe: (() => void) | undefined

    try {
      const subscribeHistory = Reflect.get(host, 'subscribeHistory')
      assert.equal(typeof subscribeHistory, 'function')
      if (typeof subscribeHistory !== 'function') assert.fail('subscribeHistory is unavailable')
      unsubscribe = await subscribeHistory.call(host, () => {
        notifications += 1
      })

      await host.submit('watch the transcript', 'history-watch-1')

      assert.ok(
        await waitUntil(() => {
          return notifications > 0
        }, 5_000),
        'Pi Durable のcommitがsubscriberへ通知される',
      )
    } finally {
      unsubscribe?.()
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
})

test('agent host: transcript watch は、entry が増えない model の切り替えも通知する', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture, { modelIds: ['faux-first', 'faux-second'] })
  const provider = models.model.provider

  try {
    const host = await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider, modelId: 'faux-first', thinkingLevel: 'medium' },
      redactor: createRedactor([]),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })
    let notifications = 0

    try {
      const { currentModel, setModel, subscribeHistory } = host
      if (currentModel === undefined || setModel === undefined || subscribeHistory === undefined) {
        assert.fail('model の操作か購読がありません')
      }
      assert.deepEqual(await currentModel(), { provider, id: 'faux-first' })

      await subscribeHistory(() => {
        notifications += 1
      })
      await setModel({ provider, id: 'faux-second', thinkingLevel: null })

      assert.ok(
        await waitUntil(() => {
          return notifications > 0
        }, 5_000),
        'model の切り替えがsubscriberへ通知される',
      )
      assert.deepEqual(await currentModel(), { provider, id: 'faux-second' })
    } finally {
      await host.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
})

// run の成否にかかわらず spy を戻し、fixture を消す
async function restoreAfter(
  spy: { mockRestore: () => void },
  fixture: Parameters<typeof removeTempFixture>[0],
  run: () => Promise<void>,
) {
  try {
    await run()
  } finally {
    spy.mockRestore()
    await removeTempFixture(fixture)
  }
}

async function unsubscribeAfter(unsubscribe: () => void, run: () => Promise<void>) {
  await run()
  unsubscribe()
}

test('agent host: Pi Durable watch の開始失敗後に次の購読で再試行する', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  models.script(() => {
    return answer('watch retry response')
  })
  let watchStarts = 0
  let watchStops = 0
  const originalOpen = Harness.open.bind(Harness)
  await restoreAfter(
    vi.spyOn(Harness, 'open').mockImplementation(async (...args) => {
      const harness = await originalOpen(...args)
      const originalRoot = harness.root.bind(harness)
      harness.root = async (...rootArgs) => {
        const conversation = await originalRoot(...rootArgs)
        const originalWatch = conversation.watch.bind(conversation)
        conversation.watch = async (...watchArgs) => {
          const watch = await originalWatch(...watchArgs)
          const start = watch.start.bind(watch)
          const stop = watch.stop.bind(watch)
          watch.start = (listener) => {
            watchStarts += 1
            if (watchStarts === 2) throw new Error('watch_start_failed')
            return start(listener)
          }
          watch.stop = async () => {
            watchStops += 1
            return await stop()
          }
          return watch
        }
        return conversation
      }
      return harness
    }),
    fixture,
    async () => {
      const host = await openArayaAgentHost({
        dataDir: fixture.dataDir,
        devRoot: fixture.devRoot,
        models: models.runtime,
        model: {
          provider: models.model.provider,
          modelId: models.model.id,
          thinkingLevel: 'medium',
        },
        redactor: createRedactor([]),
        deliverReport: async () => {},
        context: BACKGROUND_CONTEXT,
      })
      let notifications = 0

      try {
        const subscribeHistory = Reflect.get(host, 'subscribeHistory')
        assert.equal(typeof subscribeHistory, 'function')
        if (typeof subscribeHistory !== 'function') assert.fail('subscribeHistory is unavailable')
        await assert.rejects(
          subscribeHistory.call(host, () => {}),
          /watch_start_failed/u,
        )
        assert.equal(watchStarts, 2)

        await unsubscribeAfter(
          await subscribeHistory.call(host, () => {
            notifications += 1
          }),
          async () => {
            assert.equal(watchStarts, 3, '次の購読で新しいwatchを開始する')
            assert.equal(watchStops, 1, '失敗したwatch handleを破棄する')
            await host.submit('watch after retry', 'history-watch-retry-1')
            assert.ok(
              await waitUntil(() => {
                return notifications > 0
              }, 5_000),
              '再試行後のPi Durable commitがsubscriberへ通知される',
            )
          },
        )
      } finally {
        await host.close()
      }
    },
  )
})
