#!/usr/bin/env node
// version 9/10/11 の Loop state を version 12 へ一度だけ移行する deploy 専用 script。
// 期限・回答・request ID・認可・attemptsは保ち、曖昧な stale は要確認のまま移す。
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

const PREVIOUS_STATE_VERSIONS = [9, 10]
const properLockfile = createRequire(import.meta.url)('proper-lockfile')

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isEnoent(error) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

function migrateReference(reference) {
  if (!isRecord(reference)) return reference
  if (isRecord(reference.verification)) return reference

  const requiresReview = reference.status === 'stale' || reference.baselineKey === null
  return {
    ...reference,
    verification: {
      status: requiresReview ? 'review_required' : 'verified',
      // v10 checkedAt は失敗時にも更新されたため lastVerifiedAt に転記しない。
      lastAttemptAt: typeof reference.checkedAt === 'string' ? reference.checkedAt : null,
      lastVerifiedAt: null,
      failureCode: null,
    },
  }
}

function migrateQuestion(question) {
  if (!isRecord(question)) return question
  if (Array.isArray(question.items)) {
    question.items = question.items.map(migrateReference)
  }
  if (question.status === 'stale') {
    question.statusReasonCode = 'manual-review'
    question.manuallyReviewedAt = null
  } else {
    question.statusReasonCode = null
    question.manuallyReviewedAt = null
  }
  return question
}

function proposalNeedsVerification(proposal) {
  if (
    !isRecord(proposal) ||
    !isRecord(proposal.context) ||
    !Array.isArray(proposal.context.questions)
  ) {
    return true
  }
  return proposal.context.questions.some((question) => {
    if (!isRecord(question)) return true
    if (question.status === 'stale') return true
    return (
      Array.isArray(question.items) &&
      question.items.some((reference) => {
        return (
          isRecord(reference) &&
          (reference.status === 'stale' ||
            reference.baselineKey === null ||
            (isRecord(reference.verification) &&
              reference.verification.status === 'review_required'))
        )
      })
    )
  })
}

function migrateWorkEvidence(request) {
  if (!isRecord(request) || !isRecord(request.workEvidence)) return request

  const evidence = request.workEvidence
  return {
    ...request,
    workEvidence: {
      ...evidence,
      target: Object.hasOwn(evidence, 'target')
        ? evidence.target
        : {
            kind: 'unknown',
            reason: 'version 12 より前の state に対象 revision / fingerprint がありません',
          },
      verification: Object.hasOwn(evidence, 'verification')
        ? evidence.verification
        : {
            status: 'unknown',
            reason: 'version 12 より前の state に検証結果がありません',
          },
      reportRef: Object.hasOwn(evidence, 'reportRef') ? evidence.reportRef : null,
    },
  }
}

function migratePreviousState(value, filePath) {
  if (
    LOOP_STATE_VERSION !== 12 ||
    !isRecord(value) ||
    !PREVIOUS_STATE_VERSIONS.includes(value.version) ||
    !Array.isArray(value.proposals) ||
    !Array.isArray(value.injectRequests)
  ) {
    throw loopError(
      'loop_state_invalid',
      `${filePath} は version 9 / 10 の Loop state ではありません`,
    )
  }

  const proposals = value.proposals.map((proposal) => {
    if (!isRecord(proposal)) return proposal
    const migrated = { ...proposal }
    if (migrated.status === 'expired') migrated.status = 'open'
    if (isRecord(migrated.context) && Array.isArray(migrated.context.questions)) {
      migrated.context = {
        ...migrated.context,
        questions: migrated.context.questions.map(migrateQuestion),
      }
    }
    return migrated
  })
  const proposalByKey = new Map(
    proposals.filter(isRecord).map((proposal) => {
      return [proposal.key, proposal]
    }),
  )
  const injectRequests = value.injectRequests.map((request) => {
    if (!isRecord(request)) return request
    const proposal = proposalByKey.get(request.proposalKey)
    const awaitingVerification = request.status === 'pending' && proposalNeedsVerification(proposal)
    return migrateWorkEvidence({
      ...request,
      status: awaitingVerification ? 'awaiting_verification' : request.status,
      verificationAcknowledgedAt: null,
    })
  })
  const migrated = {
    ...value,
    version: LOOP_STATE_VERSION,
    proposals,
    injectRequests,
  }

  if (!isLoopStateShape(migrated)) {
    throw loopError(
      'loop_state_invalid',
      `${filePath} は version 9 / 10 の Loop state として不正です`,
    )
  }
  return migrated
}

function migrateV11State(value, filePath) {
  if (
    LOOP_STATE_VERSION !== 12 ||
    !isRecord(value) ||
    value.version !== 11 ||
    !Array.isArray(value.injectRequests)
  ) {
    throw loopError('loop_state_invalid', `${filePath} は version 11 の Loop state ではありません`)
  }

  const migrated = {
    ...value,
    version: LOOP_STATE_VERSION,
    injectRequests: value.injectRequests.map(migrateWorkEvidence),
  }
  if (!isLoopStateShape(migrated)) {
    throw loopError('loop_state_invalid', `${filePath} は version 11 の Loop state として不正です`)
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
    const migrated =
      isRecord(value) && value.version === 11
        ? migrateV11State(value, filePath)
        : migratePreviousState(value, filePath)
    await writeLoopState(dataDir, migrated)
  } finally {
    await release()
  }
}

const dataDir = process.argv[2]
if (process.argv.length !== 3 || dataDir === undefined || dataDir.length === 0) {
  console.error('usage: migrate-loop-state-v12.mjs <data-dir>')
  process.exitCode = 2
} else {
  try {
    await migrateLoopState(dataDir)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
