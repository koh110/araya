import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { withAgentModelFallbacks } from './model.ts'
import { answer, createFauxModels, modelError } from '../../test/support/faux-shiki.ts'
import { removeTempFixture } from '../../test/support/temp-fixture-removal.ts'

test('agent model: request error の前に応答がなければ fallback model で回答する', async () => {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-model-fallback-test-')),
  )
  const fixture = {
    root,
    dataDir: path.join(root, 'data'),
    agentDir: path.join(root, 'pi'),
    devRoot: path.join(root, 'dev'),
  }
  await Promise.all(
    [fixture.dataDir, fixture.agentDir, fixture.devRoot].map((dir) => {
      return fs.mkdir(dir, { recursive: true })
    }),
  )
  const models = await createFauxModels(fixture, { modelIds: ['faux-primary', 'faux-fallback'] })

  try {
    const runtime = withAgentModelFallbacks(models.runtime, [
      models.model,
      { provider: models.model.provider, id: 'faux-fallback' },
    ])
    const primary = runtime.getModel(models.model.provider, models.model.id)
    assert.ok(primary)

    for (const error of ['HTTP 429 rate limit', 'connect ECONNREFUSED 127.0.0.1:11434']) {
      models.faux.setResponses([modelError(error), answer('fallback response')])
      const result = await runtime
        .streamSimple(primary, {
          messages: [{ role: 'user', content: 'hello', timestamp: Date.now() }],
        })
        .result()

      assert.equal(result.model, 'faux-fallback', error)
      assert.equal(result.content[0]?.type, 'text', error)
      assert.equal(
        result.content[0]?.type === 'text' ? result.content[0].text : '',
        'fallback response',
        error,
      )
    }
    assert.equal(models.faux.state.callCount, 4)
  } finally {
    await removeTempFixture(fixture)
  }
})
