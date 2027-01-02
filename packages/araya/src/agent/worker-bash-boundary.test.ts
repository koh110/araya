import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'

import { boundedWorkerBashInput } from './worker-bash-boundary.ts'

test('Loop作業のbashは未指定でも有限の実行上限を与える', () => {
  assert.deepEqual(boundedWorkerBashInput({ command: 'npm run test' }), {
    command: 'npm run test',
    timeout: 120,
  })
  assert.deepEqual(boundedWorkerBashInput({ command: 'npm run test', timeout: 30 }), {
    command: 'npm run test',
    timeout: 30,
  })
  assert.equal(boundedWorkerBashInput({ command: 'npm run test', timeout: 121 }), null)
  assert.equal(boundedWorkerBashInput({ command: 'npm run test', timeout: 0 }), null)
})

test('無制限の gh api --paginate は一律拒否し、boundedなproject item-listは許す', () => {
  assert.equal(
    boundedWorkerBashInput({
      command: 'gh api graphql -f query=... --paginate',
      timeout: 20,
    }),
    null,
  )
  assert.equal(
    boundedWorkerBashInput({
      command: 'timeout 30s gh api --paginate graphql -f query=...',
      timeout: 30,
    }),
    null,
  )
  assert.deepEqual(
    boundedWorkerBashInput({
      command: 'gh project item-list 1 --owner koh110 --limit 300 --format json',
    }),
    {
      command: 'gh project item-list 1 --owner koh110 --limit 300 --format json',
      timeout: 120,
    },
  )
})
