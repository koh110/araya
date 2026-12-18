#!/usr/bin/env node
// version 9 の Loop state を version 10 へ一度だけ移行する deploy 専用 script。
// 移行が済んだ後は不要になるため、通常 runtime の処理には取り込まない。
import { createRequire } from 'node:module'
import fs from 'node:fs/promises'
import path from 'node:path'

import {
  LOOP_STATE_VERSION,
  isLoopStateShape,
  loopError,
} from '../packages/araya/dist/src/loop/model.js'
import {
  loopDirectory,
  loopStateFilePath,
  writeLoopState,
} from '../packages/araya/dist/src/loop/store.js'
import {
  LOOP_LOCK_STALE_MS,
  MAX_LOOP_STATE_JSON_BYTES,
} from '../packages/araya/dist/src/loop/limits.js'

const PREVIOUS_STATE_VERSION = 9
const properLockfile = createRequire(import.meta.url)('proper-lockfile')

function isEnoent(error) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

function migratePreviousState(value, filePath) {
  if (
    LOOP_STATE_VERSION !== 10 ||
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    value.version !== PREVIOUS_STATE_VERSION ||
    !Array.isArray(value.proposals)
  ) {
    throw loopError('loop_state_invalid', `${filePath} は version 9 の Loop state ではありません`)
  }

  const migrated = {
    ...value,
    version: LOOP_STATE_VERSION,
    proposals: value.proposals.map((proposal) => {
      if (typeof proposal !== 'object' || proposal === null || Array.isArray(proposal)) {
        return proposal
      }
      return proposal.status === 'expired' ? { ...proposal, status: 'open' } : proposal
    }),
  }

  if (!isLoopStateShape(migrated)) {
    throw loopError('loop_state_invalid', `${filePath} は version 9 の Loop state として不正です`)
  }

  return migrated
}

async function migrateLoopState(dataDir) {
  const directory = loopDirectory(dataDir)
  await fs.mkdir(directory, { recursive: true, mode: 0o700 })
  const release = await properLockfile.lock(directory, {
    lockfilePath: path.join(directory, '.state.lock'),
    stale: LOOP_LOCK_STALE_MS,
    retries: { retries: 20, factor: 1.6, minTimeout: 40, maxTimeout: 1000 },
  })

  try {
    const filePath = loopStateFilePath(dataDir)
    let text
    try {
      text = await fs.readFile(filePath, 'utf8')
    } catch (error) {
      if (isEnoent(error)) return
      throw error
    }

    if (Buffer.byteLength(text, 'utf8') > MAX_LOOP_STATE_JSON_BYTES) {
      throw loopError('loop_state_invalid', `${filePath} は5 MiBを超えています`)
    }

    let value
    try {
      value = JSON.parse(text)
    } catch {
      throw loopError('loop_state_invalid', `${filePath} は有効な JSON ではありません`)
    }

    if (isLoopStateShape(value)) return
    await writeLoopState(dataDir, migratePreviousState(value, filePath))
  } finally {
    await release()
  }
}

const dataDir = process.argv[2]
if (process.argv.length !== 3 || dataDir === undefined || dataDir.length === 0) {
  console.error('usage: migrate-loop-state-v10.mjs <data-dir>')
  process.exitCode = 2
} else {
  try {
    await migrateLoopState(dataDir)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
