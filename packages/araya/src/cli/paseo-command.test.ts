import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'

import { runCli } from './main.ts'

test('araya paseo run starts main in Paseo-only mode', async () => {
  let received: { dataDir: unknown; discord: unknown } | undefined
  const exitCode = await runCli(
    ['paseo', 'run'],
    undefined,
    { ARAYA_DATA_DIR: '/tmp/araya-paseo-cli-test' },
    {},
    async (options) => {
      received = { dataDir: options['dataDir'], discord: options['discord'] }
      return 7
    },
  )

  assert.equal(exitCode, 7)
  assert.equal(received?.dataDir, '/tmp/araya-paseo-cli-test')
  assert.deepEqual(received?.discord, { paseoOnly: true, verifyUnit: false })
})
