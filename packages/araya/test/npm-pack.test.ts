import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'

import { parsePackedPackage } from './support/npm-pack.ts'

const PACKED = { name: 'araya', filename: 'araya-0.0.1.tgz', files: [{ path: 'package.json' }] }

// CI の npm は 1 つの版だけなので、もう一方の形はここで固定する
test.each([
  { npm: 'npm 11', metadata: [PACKED] },
  { npm: 'npm 12', metadata: { araya: PACKED } },
])('npm pack --json: $npm の出力から tarball の名前と file の一覧を取り出す', ({ metadata }) => {
  assert.deepEqual(parsePackedPackage(JSON.stringify(metadata)), {
    filename: PACKED.filename,
    files: PACKED.files,
  })
})

test.each([
  { name: 'package が無い', metadata: [] },
  { name: 'package が 2 件ある', metadata: { araya: PACKED, '@araya/shared': PACKED } },
  { name: 'error だけの object', metadata: { error: { code: 'E404', summary: 'not found' } } },
  { name: 'null', metadata: null },
])('npm pack --json: $name のときは失敗にする', ({ metadata }) => {
  assert.throws(() => {
    return parsePackedPackage(JSON.stringify(metadata))
  }, /npm pack metadata/u)
})
