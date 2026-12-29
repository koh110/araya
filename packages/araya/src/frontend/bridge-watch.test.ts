import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import { createConnection } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'vite-plus/test'

import { classifyBridgeClient, createFrontendBridge, frontendBridgeSocketPath } from './bridge.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseRecord(serialized: string) {
  const parsed: unknown = JSON.parse(serialized)
  assert.ok(isRecord(parsed))
  return parsed
}

function nextFrame(
  socket: ReturnType<typeof createConnection>,
  lines: ReturnType<typeof createInterface>,
) {
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      return finish(new Error('watch frame timed out'))
    }, 5_000)
    function onLine(line: string) {
      return finish(undefined, line)
    }
    function onError(error: Error) {
      return finish(error)
    }
    function onClose() {
      return finish(new Error('watch socket closed'))
    }

    function finish(error?: Error, line?: string) {
      clearTimeout(timer)
      lines.removeListener('line', onLine)
      socket.removeListener('error', onError)
      socket.removeListener('close', onClose)
      if (error !== undefined) reject(error)
      else resolve(line ?? '')
    }

    lines.once('line', onLine)
    socket.once('error', onError)
    socket.once('close', onClose)
  })
}

// frame の受信待ちを張ってから send を実行し、その応答を返す
async function frameAfter(frame: Promise<string>, send: () => unknown) {
  await send()
  return await frame
}

test('frontend bridge: conversation watch streams change frames until the client disconnects', async () => {
  const dataDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'araya-bridge-watch-')))
  let notify: (() => void) | undefined
  let unsubscribeCount = 0
  const bridge = createFrontendBridge({
    dataDir,
    session: {
      describe: () => {
        return { conversationId: 741 }
      },
      subscribeHistory: async (listener: () => void) => {
        notify = listener
        return () => {
          unsubscribeCount += 1
        }
      },
    },
  })
  let closeClient: (() => void) | undefined

  try {
    await bridge.start()
    const socket = createConnection(frontendBridgeSocketPath(dataDir))
    const lines = createInterface({ input: socket })
    closeClient = () => {
      socket.destroy()
      lines.close()
    }
    assert.deepEqual(
      JSON.parse(
        await frameAfter(nextFrame(socket, lines), async () => {
          await once(socket, 'connect')
          socket.write(
            `${JSON.stringify({ version: 1, id: 'history-watch-1', op: 'conversation.watch' })}\n`,
          )
        }),
      ),
      {
        version: 1,
        id: 'history-watch-1',
        ok: true,
        result: { ready: true, conversationId: 741 },
      },
    )
    assert.equal(typeof notify, 'function')

    assert.deepEqual(
      JSON.parse(
        await frameAfter(nextFrame(socket, lines), () => {
          return notify?.()
        }),
      ),
      {
        version: 1,
        id: 'history-watch-1',
        ok: true,
        result: { changed: true, conversationId: 741 },
      },
    )

    socket.destroy()
    await once(socket, 'close')
    const cleanupDeadline = Date.now() + 1_000
    while (unsubscribeCount === 0 && Date.now() < cleanupDeadline) {
      await new Promise((resolve) => {
        return setTimeout(resolve, 10)
      })
    }
    assert.equal(unsubscribeCount, 1)
  } finally {
    closeClient?.()
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('frontend bridge: conversation watch terminates when the attached conversation changes', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-bridge-watch-id-')),
  )
  let conversationId = 741
  let notify: (() => void) | undefined
  let unsubscribeCount = 0
  const bridge = createFrontendBridge({
    dataDir,
    session: {
      describe: () => {
        return { conversationId }
      },
      subscribeHistory: async (listener: () => void) => {
        notify = listener
        return () => {
          unsubscribeCount += 1
        }
      },
    },
  })
  let closeClient: (() => void) | undefined

  try {
    await bridge.start()
    const socket = createConnection(frontendBridgeSocketPath(dataDir))
    const lines = createInterface({ input: socket })
    closeClient = () => {
      socket.destroy()
      lines.close()
    }
    assert.deepEqual(
      JSON.parse(
        await frameAfter(nextFrame(socket, lines), async () => {
          await once(socket, 'connect')
          socket.write(
            `${JSON.stringify({ version: 1, id: 'history-watch-identity', op: 'conversation.watch', conversationId: 741 })}\n`,
          )
        }),
      ),
      {
        version: 1,
        id: 'history-watch-identity',
        ok: true,
        result: { ready: true, conversationId: 741 },
      },
    )

    conversationId = 742
    assert.deepEqual(
      JSON.parse(
        await frameAfter(nextFrame(socket, lines), () => {
          return notify?.()
        }),
      ),
      {
        version: 1,
        id: 'history-watch-identity',
        ok: false,
        error: { code: 'conversation_identity_changed' },
      },
    )
    await once(socket, 'close')
    assert.equal(unsubscribeCount, 1)
  } finally {
    closeClient?.()
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('frontend bridge: long-lived history watches leave capacity for ordinary RPC', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-bridge-watch-capacity-')),
  )
  const socketPath = frontendBridgeSocketPath(dataDir)
  const bridge = createFrontendBridge({
    dataDir,
    session: {
      describe: () => {
        return { conversationId: 741 }
      },
      subscribeHistory: async () => {
        return () => {}
      },
    },
  })
  const watchClients: {
    socket: ReturnType<typeof createConnection>
    lines: ReturnType<typeof createInterface>
    response: { ok: boolean }
  }[] = []
  let statusSocket: ReturnType<typeof createConnection> | undefined
  let statusLines: ReturnType<typeof createInterface> | undefined

  try {
    await bridge.start()
    const results = await Promise.all(
      Array.from({ length: 32 }, async (_, index) => {
        const socket = createConnection(socketPath)
        const lines = createInterface({ input: socket })
        const response = parseRecord(
          await frameAfter(nextFrame(socket, lines), async () => {
            await once(socket, 'connect')
            socket.write(
              `${JSON.stringify({ version: 1, id: `watch-capacity-${index}`, op: 'conversation.watch' })}\n`,
            )
          }),
        )
        assert.equal(typeof response.ok, 'boolean')
        return { socket, lines, response: { ok: response.ok === true } }
      }),
    )
    watchClients.push(...results)
    assert.equal(
      results.filter(({ response }) => {
        return response.ok
      }).length,
      8,
      'persistent history watches have a bounded connection budget',
    )
    await Promise.all(
      results
        .filter(({ response }) => {
          return !response.ok
        })
        .map(({ socket }) => {
          return socket.destroyed ? Promise.resolve() : once(socket, 'close').then(() => {})
        }),
    )

    statusSocket = createConnection(socketPath)
    statusLines = createInterface({ input: statusSocket })
    const connected = statusSocket
    const status = parseRecord(
      await frameAfter(nextFrame(connected, statusLines), async () => {
        await once(connected, 'connect')
        connected.write(
          `${JSON.stringify({ version: 1, id: 'status-while-watching', op: 'bridge.status' })}\n`,
        )
      }),
    )
    assert.equal(status.ok, true)
    assert.equal(status.id, 'status-while-watching')
  } finally {
    for (const { socket, lines } of watchClients) {
      socket.destroy()
      lines.close()
    }
    statusSocket?.destroy()
    statusLines?.close()
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('frontend bridge: capacity-rejected clients do not consume another client pool', () => {
  const watches = Array.from({ length: 8 }, () => {
    return {}
  })
  const rejectedWatch = {}
  const nextOrdinary = {}
  const clients = new Set([
    ...Array.from({ length: 31 }, () => {
      return {}
    }),
    ...watches,
    rejectedWatch,
  ])
  const watchClients = new Set(watches)
  const unclassifiedClients = new Set([rejectedWatch])

  assert.equal(
    classifyBridgeClient(
      rejectedWatch,
      'history-watch',
      clients,
      watchClients,
      unclassifiedClients,
    ),
    false,
  )
  assert.equal(unclassifiedClients.has(rejectedWatch), true)

  watchClients.delete(watches[0]!)
  clients.delete(watches[0]!)
  clients.add(nextOrdinary)
  unclassifiedClients.add(nextOrdinary)

  assert.equal(
    classifyBridgeClient(nextOrdinary, 'rpc', clients, watchClients, unclassifiedClients),
    true,
  )
  assert.equal(unclassifiedClients.has(rejectedWatch), true)
  assert.equal(unclassifiedClients.has(nextOrdinary), false)

  const limitedWatches = Array.from({ length: 7 }, () => {
    return {}
  })
  const rejectedRpc = {}
  const nextWatch = {}
  const rpcClients = new Set([
    ...Array.from({ length: 32 }, () => {
      return {}
    }),
    ...limitedWatches,
    rejectedRpc,
  ])
  const rpcWatchClients = new Set(limitedWatches)
  const rpcUnclassifiedClients = new Set([rejectedRpc])

  assert.equal(
    classifyBridgeClient(rejectedRpc, 'rpc', rpcClients, rpcWatchClients, rpcUnclassifiedClients),
    false,
  )
  assert.equal(rpcUnclassifiedClients.has(rejectedRpc), true)

  rpcWatchClients.delete(limitedWatches[0]!)
  rpcClients.delete(limitedWatches[0]!)
  rpcClients.add(nextWatch)
  rpcUnclassifiedClients.add(nextWatch)

  assert.equal(
    classifyBridgeClient(
      nextWatch,
      'history-watch',
      rpcClients,
      rpcWatchClients,
      rpcUnclassifiedClients,
    ),
    true,
  )
  assert.equal(rpcUnclassifiedClients.has(rejectedRpc), true)
  assert.equal(rpcUnclassifiedClients.has(nextWatch), false)
})

test('frontend bridge: unclassified watches do not consume ordinary RPC capacity', async () => {
  const dataDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-bridge-watch-unclassified-')),
  )
  const socketPath = frontendBridgeSocketPath(dataDir)
  let historyCalls = 0
  const { promise: ordinaryClientsReady, resolve: resolveOrdinaryClientsReady } =
    Promise.withResolvers<void>()
  const heldHistory = new Promise<never>(() => {})
  const bridge = createFrontendBridge({
    dataDir,
    session: {
      describe: () => {
        return { conversationId: 741 }
      },
      history: async () => {
        historyCalls += 1
        if (historyCalls === 31) resolveOrdinaryClientsReady()
        if (historyCalls <= 31) return heldHistory
        return { items: [], cursor: '0:-1', hasMore: false }
      },
      subscribeHistory: async () => {
        return () => {}
      },
    },
  })
  const pendingWatches: {
    socket: ReturnType<typeof createConnection>
    lines: ReturnType<typeof createInterface>
  }[] = []
  const pendingOrdinaryClients: ReturnType<typeof createConnection>[] = []
  let finalOrdinarySocket: ReturnType<typeof createConnection> | undefined
  let finalOrdinaryLines: ReturnType<typeof createInterface> | undefined

  try {
    await bridge.start()
    for (let index = 0; index < 31; index += 1) {
      const socket = createConnection(socketPath)
      await once(socket, 'connect')
      socket.write(
        `${JSON.stringify({ version: 1, id: `held-history-${index}`, op: 'conversation.history', cursor: null, limit: 1 })}\n`,
      )
      pendingOrdinaryClients.push(socket)
    }
    await ordinaryClientsReady

    for (let index = 0; index < 8; index += 1) {
      const socket = createConnection(socketPath)
      pendingWatches.push({ socket, lines: createInterface({ input: socket }) })
      await once(socket, 'connect')
    }

    finalOrdinarySocket = createConnection(socketPath)
    finalOrdinaryLines = createInterface({ input: finalOrdinarySocket })
    const connected = finalOrdinarySocket
    const ordinaryResponse = parseRecord(
      await frameAfter(nextFrame(connected, finalOrdinaryLines), async () => {
        await once(connected, 'connect')
        connected.write(
          `${JSON.stringify({ version: 1, id: 'last-in-limit-rpc', op: 'conversation.history', cursor: null, limit: 1 })}\n`,
        )
      }),
    )
    assert.equal(ordinaryResponse.ok, true)
    assert.equal(ordinaryResponse.id, 'last-in-limit-rpc')

    assert.ok(
      (
        await Promise.all(
          pendingWatches.map(({ socket, lines }, index) => {
            return frameAfter(nextFrame(socket, lines), () => {
              return socket.write(
                `${JSON.stringify({ version: 1, id: `classified-watch-${index}`, op: 'conversation.watch' })}\n`,
              )
            })
          }),
        )
      ).every((response) => {
        return parseRecord(response).ok === true
      }),
      'all pending watch connections remain eligible for the bounded watch pool',
    )
  } finally {
    for (const { socket, lines } of pendingWatches) {
      socket.destroy()
      lines.close()
    }
    for (const socket of pendingOrdinaryClients) socket.destroy()
    finalOrdinarySocket?.destroy()
    finalOrdinaryLines?.close()
    await bridge.close()
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})
