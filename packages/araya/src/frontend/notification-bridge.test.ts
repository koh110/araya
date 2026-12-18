import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createConnection } from 'node:net'
import { test } from 'vite-plus/test'

import { createHash } from 'node:crypto'

import { createFrontendBridge, frontendBridgeSocketPath } from './bridge.ts'

function requestFrame(socketPath: string, frame: string) {
  return new Promise<unknown>((resolve, reject) => {
    const socket = createConnection(socketPath)
    const chunks: Buffer[] = []
    socket.setTimeout(5_000, () => {
      return socket.destroy(new Error('bridge response timed out'))
    })
    socket.on('connect', () => {
      return socket.write(frame)
    })
    socket.on('data', (chunk: Buffer) => {
      return chunks.push(chunk)
    })
    socket.once('end', () => {
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        resolve(parsed)
      } catch (error) {
        reject(error)
      }
    })
    socket.once('error', reject)
  })
}

test('frontend bridge notifications.history returns the durable cursor page', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-notification-bridge-'))
  const socketPath = frontendBridgeSocketPath(dataDir)
  const bridge = createFrontendBridge({
    dataDir,
    session: {
      describe: () => {
        return { conversationId: 741 }
      },
    },
    notificationHistory: async (cursor, limit) => {
      assert.equal(cursor, 2)
      assert.equal(limit, 10)
      return {
        events: [
          {
            sequence: 3,
            id: 'notice-3',
            kind: 'task-report',
            createdAtMs: 10,
            title: 'task report',
            body: 'finished',
          },
        ],
        nextCursor: 3,
        oldestCursor: 1,
        droppedThrough: 0,
        reset: false,
      }
    },
  })

  try {
    await bridge.start()
    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({
          version: 1,
          id: 'notifications-history',
          op: 'notifications.history',
          cursor: 2,
          limit: 10,
        })}\n`,
      ),
      {
        version: 1,
        id: 'notifications-history',
        ok: true,
        result: {
          events: [
            {
              sequence: 3,
              id: 'notice-3',
              kind: 'task-report',
              createdAtMs: 10,
              title: 'task report',
              body: 'finished',
            },
          ],
          nextCursor: 3,
          oldestCursor: 1,
          droppedThrough: 0,
          reset: false,
          // cursor の基準になる接続先の identity（取り込み側が別の Araya main を取り込まないための照合用）
          conversationId: 741,
          instanceId: createHash('sha256')
            .update(await fs.realpath(dataDir), 'utf8')
            .digest('hex'),
        },
      },
    )

    assert.deepEqual(
      await requestFrame(
        socketPath,
        `${JSON.stringify({
          version: 1,
          id: 'notifications-history-invalid',
          op: 'notifications.history',
          cursor: -1,
        })}\n`,
      ),
      {
        version: 1,
        id: 'notifications-history-invalid',
        ok: false,
        error: { code: 'invalid_request' },
      },
    )
  } finally {
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
