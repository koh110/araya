import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { archiveDecisionInboxItem } from '../decision-inbox.ts'
import { defaultState, type LoopProposal } from '../loop/model.ts'
import { writeLoopState } from '../loop/store.ts'
import { runDecisionInboxCommand } from './decision-inbox.ts'

async function makeDataDir() {
  return await fs.mkdtemp(path.join(os.tmpdir(), 'araya-decisions-cli-'))
}

test('decisions CLI prints a verified zero and supports JSON output', async () => {
  const dataDir = await makeDataDir()
  const output: string[] = []
  await runDecisionInboxCommand(['list', '--json'], {
    dataDir,
    nowMs: () => {
      return Date.parse('2026-12-13T00:00:00.000Z')
    },
    stdout: (text) => {
      return output.push(text)
    },
  })
  const snapshot: {
    totalUnresolved: number
    complete: boolean
  } = JSON.parse(output[0] ?? 'null')
  assert.equal(snapshot.totalUnresolved, 0)
  assert.equal(snapshot.complete, true)
  await fs.rm(dataDir, { recursive: true, force: true })
})

test('decisions CLI excludes archived stale items from the active inbox', async () => {
  const dataDir = await makeDataDir()
  const nowMs = Date.parse('2026-12-13T00:00:00.000Z')
  const legacyPaseoHome = path.join(dataDir, 'no-legacy-paseo')
  await writeLoopState(dataDir, {
    ...defaultState(),
    proposals: [
      {
        key: 'expired',
        decision: 'request_human',
        goalKeys: [],
        reason: '期限切れの確認です',
        createdAt: '2026-12-11T00:00:00.000Z',
        updatedAt: '2026-12-12T00:00:00.000Z',
        lastReminderAt: null,
        reminders: 0,
        expiresAt: '2026-12-12T00:00:00.000Z',
        status: 'open',
        evidenceOccurrenceKeys: [],
        context: {
          observedAt: '2026-12-12T00:00:00.000Z',
          checkedAt: '2026-12-12T00:00:00.000Z',
          questions: [
            {
              question: '期限切れ proposal の確認',
              items: [
                {
                  label: 'Issue #206',
                  url: 'https://github.com/koh110/araya/issues/206',
                  observedState: 'OPEN',
                  currentState: 'OPEN',
                  baselineKey: 'issue-206',
                  checkedAt: '2026-12-12T00:00:00.000Z',
                  status: 'active',
                  verification: {
                    status: 'verified',
                    lastAttemptAt: '2026-12-12T00:00:00.000Z',
                    lastVerifiedAt: '2026-12-12T00:00:00.000Z',
                    failureCode: null,
                  },
                },
              ],
              choices: [
                { id: 'a', meaning: '対応を続ける' },
                { id: 'b', meaning: '対応を止める' },
              ],
              ask: 'この判断が欲しい: 対応を続けるか。',
              recommendation: null,
              status: 'active',
              statusReason: null,
              statusReasonCode: null,
              manuallyReviewedAt: null,
            },
          ],
        },
      } satisfies LoopProposal,
    ],
  })
  await archiveDecisionInboxItem(
    dataDir,
    'loop-proposal:expired:2026-12-11T00:00:00.000Z',
    nowMs,
    legacyPaseoHome,
  )
  const output: string[] = []
  await runDecisionInboxCommand(['list', '--json'], {
    dataDir,
    nowMs: () => {
      return nowMs
    },
    stdout: (text) => {
      return output.push(text)
    },
    legacyPaseoHome,
  })
  const snapshot: {
    totalUnresolved: number
    items: unknown[]
  } = JSON.parse(output[0] ?? 'null')
  assert.equal(snapshot.totalUnresolved, 0)
  assert.deepEqual(snapshot.items, [])
  await fs.rm(dataDir, { recursive: true, force: true })
})

test('decisions CLI exits unsuccessfully while preserving known items from an incomplete source', async () => {
  const dataDir = await makeDataDir()
  await fs.mkdir(path.join(dataDir, 'loop'), { recursive: true })
  await fs.writeFile(path.join(dataDir, 'loop', 'state.json'), '{invalid')
  const output: string[] = []
  await assert.rejects(
    runDecisionInboxCommand(['list'], {
      dataDir,
      nowMs: () => {
        return Date.parse('2026-12-13T00:00:00.000Z')
      },
      stdout: (text) => {
        return output.push(text)
      },
    }),
    /decision_inbox_incomplete/u,
  )
  assert.match(output[0] ?? '', /一覧不完全/u)
  assert.match(output[0] ?? '', /loop/u)
  await fs.rm(dataDir, { recursive: true, force: true })
})

test('decisions CLI rejects unsupported arguments and limits', async () => {
  const deps = {
    dataDir: await makeDataDir(),
    nowMs: () => {
      return 0
    },
    stdout: () => {},
  }
  await assert.rejects(runDecisionInboxCommand(['help'], deps), /araya decisions list/u)
  await assert.rejects(runDecisionInboxCommand(['list', '--limit', '101'], deps), /1〜100/u)
  await fs.rm(deps.dataDir, { recursive: true, force: true })
})
