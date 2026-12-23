import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { createFrontendBridge } from '../frontend/bridge.ts'
import { main } from '../main.ts'
import { createNotificationFallbackJournal } from './fallback-store.ts'
import { createNotificationStore } from './store.ts'

function paseoOnlyTransport(options: {
  dataDir: string
  secretEnvName: string
  secret: string
  nowMs: number
  controller: AbortController
  entries: Record<string, unknown>[]
}) {
  const { dataDir, secretEnvName, secret, nowMs, controller, entries } = options
  return main({
    dataDir,
    env: {
      HOME: dataDir,
      ARAYA_FRONTEND_BRIDGE_ENABLED: '1',
      [secretEnvName]: secret,
    },
    nowMs: () => {
      return nowMs
    },
    stopSignal: controller.signal,
    log: (entry) => {
      return entries.push(entry)
    },
    createChatSession: async () => {
      return {
        async submit(content, requestId, onAccepted) {
          onAccepted?.({ requestId, submissionId: 1, conversationId: 1 })
          return 'Paseo response'
        },
        describe: () => {
          return { conversationId: 1 }
        },
        async reset() {},
        async close() {},
      }
    },
    discord: {
      paseoOnly: true,
      verifyUnit: false,
      // 起動通知の REST は外部の Discord へ送らない
      fetch: async () => {
        return new Response(null, { status: 200 })
      },
      notificationRetryBackoffMs: 50,
      createGateway: async () => {
        throw new Error('Paseo-only mode must not create a Discord gateway')
      },
      frontendBridgeFactory: (dependencies) => {
        return createFrontendBridge(dependencies)
      },
    },
  })
}

async function waitForQueuedDelivery(dataDir: string, eventId: string, nowMs: number) {
  const store = createNotificationStore(dataDir, {
    nowMs: () => {
      return nowMs
    },
  })
  const deadline = Date.now() + 10_000
  let state = await store.deliveryState(eventId, 'paseo')
  while (state?.status !== 'queued' && Date.now() < deadline) {
    await new Promise((resolve) => {
      return setTimeout(resolve, 20)
    })
    state = await store.deliveryState(eventId, 'paseo')
  }
  return state
}

test('fallback journal replay re-redacts a stored event with the currently configured secret', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-replay-fallback-')),
  )
  const nowMs = Date.now()
  const secret = 'replay-secret-value'
  const secretEnvName = 'ARAYA_REPLAY_SECRET'
  const eventId = 'replay-fallback-event'

  try {
    // 秘密が設定される前に fallback journal へ残った record を再現する。本文にはまだ秘密の値が残る
    await createNotificationFallbackJournal(dataDir).replace([
      {
        event: {
          id: eventId,
          kind: 'task-report',
          createdAtMs: nowMs - 1_000,
          title: `${secret} summary`,
          body: `task result contains ${secret}`,
          sourceItemIds: ['1:1'],
        },
        retainForRetry: false,
        requiredSinks: ['paseo'],
        delivered: [],
        queued: [],
        unitPlanHashes: {},
        completedUnitIndexes: {},
      },
    ])

    const controller = new AbortController()
    const entries: Record<string, unknown>[] = []
    const mainTask = paseoOnlyTransport({
      dataDir,
      secretEnvName,
      secret,
      nowMs,
      controller,
      entries,
    })

    try {
      const state = await waitForQueuedDelivery(dataDir, eventId, nowMs)
      assert.equal(
        state?.status,
        'queued',
        'the retry worker must replay the seeded fallback record',
      )
      controller.abort('test run complete')
      await mainTask
    } finally {
      controller.abort('test cleanup')
      await mainTask
    }

    // durable row を直接読む。replay は設定済みの秘密を store へ書き込んではいけない
    const stored = await createNotificationStore(dataDir, {
      nowMs: () => {
        return nowMs
      },
    }).history(null, 100)
    const event = stored.events.find((candidate) => {
      return candidate.id === eventId
    })
    assert.ok(event, 'the replayed notification must be persisted')
    assert.equal(event.title, '[REDACTED] summary')
    assert.equal(event.body, 'task result contains [REDACTED]')
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('outbox replay re-redacts a pending stored event with the currently configured secret', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-replay-outbox-')),
  )
  const nowMs = Date.now()
  const secret = 'outbox-secret-value'
  const secretEnvName = 'ARAYA_OUTBOX_SECRET'
  const eventId = 'replay-outbox-event'

  try {
    // 秘密が設定される前に pending 配送として残った durable row を再現する。本文にはまだ秘密の値が残る
    await createNotificationStore(dataDir, {
      nowMs: () => {
        return nowMs
      },
    }).append(
      {
        id: eventId,
        kind: 'task-report',
        createdAtMs: nowMs - 1_000,
        title: `${secret} summary`,
        body: `task result contains ${secret}`,
        sourceItemIds: ['1:1'],
      },
      ['paseo'],
    )

    const controller = new AbortController()
    const entries: Record<string, unknown>[] = []
    const mainTask = paseoOnlyTransport({
      dataDir,
      secretEnvName,
      secret,
      nowMs,
      controller,
      entries,
    })

    try {
      const state = await waitForQueuedDelivery(dataDir, eventId, nowMs)
      assert.equal(
        state?.status,
        'queued',
        'the retry worker must drain the pending outbox delivery',
      )
      controller.abort('test run complete')
      await mainTask
    } finally {
      controller.abort('test cleanup')
      await mainTask
    }

    // durable row を直接読む。outbox replay は設定済みの秘密を store へ残してはいけない
    const stored = await createNotificationStore(dataDir, {
      nowMs: () => {
        return nowMs
      },
    }).history(null, 100)
    const event = stored.events.find((candidate) => {
      return candidate.id === eventId
    })
    assert.ok(event, 'the notification must be persisted')
    assert.equal(event.title, '[REDACTED] summary')
    assert.equal(event.body, 'task result contains [REDACTED]')
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
