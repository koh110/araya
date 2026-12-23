import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'vite-plus/test'
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai'

import { createMissionRuntimeOpener } from './mission-runtime-opener.ts'

const NOW = '2026-12-22T12:00:00.000Z'

function makeModels() {
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] })
  faux.setResponses(
    Array.from({ length: 10 }, () => {
      return fauxAssistantMessage('P1 answer')
    }),
  )
  const models = createModels()
  models.setProvider(faux.provider)
  return { models, provider: faux.models[0].provider }
}

describe('createMissionRuntimeOpener', () => {
  it('faux model で runtime を開き、session を作って resolve できる', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'araya-mission-opener-'))
    const opener = createMissionRuntimeOpener({
      env: {},
      resolveModel: async () => {
        const { models, provider } = makeModels()
        return { models, model: { provider, modelId: 'faux-1' } }
      },
    })
    const opened = await opener({
      dataDir: dir,
      nowMs: () => {
        return Date.parse(NOW)
      },
    })
    assert.notEqual(opened, null)
    try {
      const ref = await opened?.port.createSession('mission-1')
      assert.equal(typeof ref, 'string')
      assert.equal(await opened?.port.resolveSession('mission-1'), ref)
    } finally {
      await opened?.close()
    }
  })

  it('model が解決できなければ null を返す', async () => {
    const opener = createMissionRuntimeOpener({
      env: {},
      resolveModel: async () => {
        return null
      },
    })
    assert.equal(
      await opener({
        dataDir: await mkdtemp(join(tmpdir(), 'araya-mission-opener-')),
        nowMs: () => {
          return Date.parse(NOW)
        },
      }),
      null,
    )
  })
})
