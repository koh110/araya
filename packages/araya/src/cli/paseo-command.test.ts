import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'

import { runCli } from './main.ts'

test('araya paseo run starts main in Paseo-only mode', async () => {
  let received: Record<string, unknown> | undefined
  const exitCode = await runCli(
    ['paseo', 'run'],
    undefined,
    { ARAYA_DATA_DIR: '/tmp/araya-paseo-cli-test' },
    {},
    async (options) => {
      received = options as unknown as Record<string, unknown>
      return 7
    },
  )

  assert.equal(exitCode, 7)
  assert.equal(received?.dataDir, '/tmp/araya-paseo-cli-test')
  assert.deepEqual(received?.discord, { paseoOnly: true, verifyUnit: false })
})
