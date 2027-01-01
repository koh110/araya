import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'

import { runCli } from './main.ts'

test('araya paseo run starts main in Paseo-only mode', async () => {
  let received: { dataDir: unknown; discord: unknown } | undefined
  assert.equal(
    await runCli(
      ['paseo', 'run'],
      undefined,
      { ARAYA_DATA_DIR: '/tmp/araya-paseo-cli-test' },
      {},
      async (options) => {
        received = { dataDir: options['dataDir'], discord: options['discord'] }
        return 7
      },
    ),
    7,
  )

  assert.equal(received?.dataDir, '/tmp/araya-paseo-cli-test')
  assert.deepEqual(received?.discord, { paseoOnly: true, verifyUnit: false })
})

test('araya pr push は専用 command として公開しない', async () => {
  await assert.rejects(runCli(['pr', 'push']), /不明な command: pr/u)
})
