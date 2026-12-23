import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { createConnection } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import type { LoopRun } from '../loop/model.ts'
import { createFrontendBridge, frontendBridgeSocketPath } from './bridge.ts'

const session = {
  describe: () => {
    return { conversationId: 741 }
  },
}

async function makeDataDir() {
  return await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'araya-frontend-bridge-loop-')))
}

function requestFrame(socketPath: string, frame: string) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath)
    const chunks: Buffer[] = []

    socket.setTimeout(5_000, () => {
      socket.destroy(new Error('frontend bridge response timed out'))
    })
    socket.on('connect', () => {
      socket.write(frame)
    })
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
    })
    socket.once('end', () => {
      try {
        const response: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        resolve(response)
      } catch (error) {
        reject(error)
      }
    })
    socket.once('error', reject)
  })
}

test('frontend bridge: loop history は新しい順でページ分割し公開項目だけ返す', async () => {
  const dataDir = await makeDataDir()
  const socketPath = frontendBridgeSocketPath(dataDir)
  const older: LoopRun = {
    occurrenceKey: 'loop:2026-12-01T00:00:00.000Z',
    source: 'model',
    plannedAt: '2026-12-01T00:00:00.000Z',
    decidedAt: '2026-12-01T00:00:01.000Z',
    decision: 'noop',
    reason: 'older reason',
    summary: 'older summary',
    goalKeys: ['goal-older'],
    missedOccurrences: 0,
    dispatched: false,
    observedRepos: ['PRIVATE_REPO_SENTINEL'],
    observationGaps: [],
    conversationReads: { calls: 0, entries: 0, chars: 0 },
  }
  const newer: LoopRun = {
    ...older,
    occurrenceKey: 'loop:2026-12-02T00:00:00.000Z',
    plannedAt: '2026-12-02T00:00:00.000Z',
    decidedAt: '2026-12-02T00:00:01.000Z',
    decision: 'dispatch',
    reason: 'newer reason',
    summary: 'newer summary',
    goalKeys: ['goal-newer'],
    dispatched: true,
  }
  const bridgeDeps = {
    dataDir,
    session,
    loopHistory: async () => {
      return [older, newer]
    },
  }
  const bridge = createFrontendBridge(bridgeDeps)

  try {
    await bridge.start()
    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({ version: 1, id: 'loop-latest', op: 'loop.history', limit: 1 })}\n`,
      ),
      {
        version: 1,
        id: 'loop-latest',
        ok: true,
        result: {
          runs: [
            {
              occurrenceKey: newer.occurrenceKey,
              plannedAt: newer.plannedAt,
              decidedAt: newer.decidedAt,
              source: newer.source,
              decision: newer.decision,
              reason: newer.reason,
              summary: newer.summary,
              goalKeys: newer.goalKeys,
              missedOccurrences: newer.missedOccurrences,
              dispatched: newer.dispatched,
            },
          ],
          cursor: newer.occurrenceKey,
          hasMore: true,
          cursorReset: false,
        },
      },
    )
    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({
          version: 1,
          id: 'loop-older',
          op: 'loop.history',
          cursor: newer.occurrenceKey,
          limit: 1,
        })}\n`,
      ),
      {
        version: 1,
        id: 'loop-older',
        ok: true,
        result: {
          runs: [
            {
              occurrenceKey: older.occurrenceKey,
              plannedAt: older.plannedAt,
              decidedAt: older.decidedAt,
              source: older.source,
              decision: older.decision,
              reason: older.reason,
              summary: older.summary,
              goalKeys: older.goalKeys,
              missedOccurrences: older.missedOccurrences,
              dispatched: older.dispatched,
            },
          ],
          cursor: older.occurrenceKey,
          hasMore: false,
          cursorReset: false,
        },
      },
    )
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('frontend bridge: loop history は UTF-8 byte 上限内で bounded response を返す', async () => {
  const dataDir = await makeDataDir()
  const socketPath = frontendBridgeSocketPath(dataDir)
  const runs: LoopRun[] = Array.from({ length: 5 }, (_, index) => {
    const day = (index + 1).toString().padStart(2, '0')
    const plannedAt = `2026-12-${day}T00:00:00.000Z`

    return {
      occurrenceKey: `loop:${plannedAt}`,
      source: 'model',
      plannedAt,
      decidedAt: `2026-12-${day}T00:00:01.000Z`,
      decision: 'noop',
      reason: '漢'.repeat(300),
      summary: '漢'.repeat(700),
      goalKeys: Array.from({ length: 20 }, (_, goalIndex) => {
        return `goal-${goalIndex}`
      }),
      missedOccurrences: 0,
      dispatched: false,
      observedRepos: ['PRIVATE_REPO_SENTINEL'],
      observationGaps: [],
      conversationReads: { calls: 0, entries: 0, chars: 0 },
    }
  })
  const bridgeDeps = {
    dataDir,
    session,
    loopHistory: async () => {
      return runs
    },
  }
  const bridge = createFrontendBridge(bridgeDeps)

  try {
    await bridge.start()
    const response = await requestFrame(
      socketPath,
      `${JSON.stringify({ version: 1, id: 'loop-bounded', op: 'loop.history', limit: 5 })}\n`,
    )
    const expectedRuns = runs.map((run) => {
      return {
        occurrenceKey: run.occurrenceKey,
        plannedAt: run.plannedAt,
        decidedAt: run.decidedAt,
        source: run.source,
        decision: run.decision,
        reason: `${'漢'.repeat(99)}…`,
        summary: `${'漢'.repeat(232)}…`,
        goalKeys: run.goalKeys,
        missedOccurrences: run.missedOccurrences,
        dispatched: run.dispatched,
      }
    })

    assert.deepEqual(response, {
      version: 1,
      id: 'loop-bounded',
      ok: true,
      result: {
        runs: expectedRuns,
        cursor: runs[0]?.occurrenceKey,
        hasMore: false,
        cursorReset: false,
      },
    })
    assert.ok(Buffer.byteLength(JSON.stringify(response), 'utf8') <= 16 * 1024)
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
