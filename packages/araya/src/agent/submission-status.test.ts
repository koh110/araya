import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'

import { openArayaAgentHost } from './host.ts'
import { createRedactor } from '../infrastructure/redaction.ts'
import { answer, createFauxModels } from '../../test/support/faux-shiki.ts'
import { removeTempFixture } from '../../test/support/temp-fixture-removal.ts'

async function makeAgentFixture() {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-submission-status-test-')),
  )
  const dataDir = path.join(root, 'data')
  const devRoot = path.join(root, 'dev')
  const agentDir = path.join(root, 'pi')

  for (const directory of [dataDir, devRoot, agentDir]) {
    await fs.mkdir(directory, { recursive: true })
  }

  return { root, dataDir, devRoot, agentDir }
}

test('agent host: submission status can be recovered from durable storage after reopen', async () => {
  const fixture = await makeAgentFixture()
  const models = await createFauxModels(fixture)
  const requestId = 'paseo-recovered-status-1'
  let receipt: unknown
  let projection: unknown

  async function openHost() {
    return await openArayaAgentHost({
      dataDir: fixture.dataDir,
      devRoot: fixture.devRoot,
      models: models.runtime,
      model: { provider: models.model.provider, modelId: models.model.id, thinkingLevel: 'medium' },
      redactor: createRedactor(['secret-value']),
      deliverReport: async () => {},
      context: BACKGROUND_CONTEXT,
    })
  }

  try {
    models.script(() => {
      return answer('Araya answer secret-value')
    })

    const first = await openHost()

    try {
      assert.equal(
        await first.submit(
          'Paseo input secret-value',
          requestId,
          (value) => {
            receipt = value
          },
          (value) => {
            projection = value
          },
        ),
        'Araya answer [REDACTED]',
      )
    } finally {
      await first.close()
    }

    const reopened = await openHost()

    try {
      assert.ok(reopened.submissionStatus)
      assert.equal(typeof reopened.submissionStatus, 'function')
      const status = await reopened.submissionStatus(requestId)

      assert.deepEqual(status, {
        status: 'done',
        receipt,
        projection,
        result: 'Araya answer [REDACTED]',
      })
      assert.equal(JSON.stringify(status).includes('secret-value'), false)
    } finally {
      await reopened.close()
    }
  } finally {
    await removeTempFixture(fixture)
  }
}, 15_000)
