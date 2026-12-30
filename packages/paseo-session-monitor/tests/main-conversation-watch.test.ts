import { assertTruthy } from './assert-truthy.ts'
import { createServer, type Socket } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join } from 'node:path'
import { expect, test } from 'vite-plus/test'
import type { PluginServerContext } from '@getpaseo/plugin/server'
import { registerMainConversationHandlers } from '../server/core/main-conversation.ts'
import { mainConversationWatchRpc } from '../shared/monitor.ts'
import { createFixtureDb, insertConversation, insertUserEntry } from './fixture.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const identity = { conversationId: 7, instanceId: 'instance-main' }

type FakeBridge = {
  readonly socketPath: string
  close(): Promise<void>
  emitChanged(): void
  emitChangedUntilRead(count: number): Promise<void>
  sendRaw(payload: string): void
  dropWatchConnections(): void
  watchConnectionCount(): number
}

type TestServerHandler = (input: unknown, context?: unknown) => unknown

function createTestServerContext(handlers: Map<string, TestServerHandler>) {
  return {
    addHook: () => {
      return () => {}
    },
    on: () => {
      return () => {}
    },
    before: () => {
      return () => {}
    },
    registerSettings: () => {
      throw new Error('Settings are not used by this test harness')
    },
    handle(contract: { name: string }, registeredHandler: unknown) {
      if (typeof registeredHandler !== 'function') {
        throw new TypeError(`Handler for ${contract.name} must be a function`)
      }
      handlers.set(contract.name, (input, context) => {
        return Reflect.apply(
          registeredHandler,
          undefined,
          context === undefined ? [input] : [input, context],
        )
      })
    },
    registerProvider: () => {},
    registerUsageSource: () => {},
    registerWorktreeManager: () => {
      return () => {}
    },
    registerTunnelProvider: () => {
      return () => {}
    },
    notifications: {
      send: async () => {
        throw new Error('Notifications are not used by this test harness')
      },
    },
  } satisfies PluginServerContext
}

/**
 * conversation.attach と長時間接続の conversation.watch を模す fake Bridge。
 * watch は ready フレームを一度書き、以後 emitChanged() で changed フレームを送る。
 */
async function startWatchBridge(options: {
  readonly conversationId: number
  readonly failWatchWith?: string
}) {
  const fixture = createFixtureDb()
  const socketPath = join(dirname(fixture.path), 'bridge.sock')
  const watches = new Map<Socket, string>()
  function changedFrame(id: string) {
    return `${JSON.stringify({
      version: 1,
      id,
      ok: true,
      result: { changed: true, conversationId: options.conversationId },
    })}\n`
  }
  const bridge = createServer((socket) => {
    // 相手が先に切ると書き込みが EPIPE になる。切断は watchConnectionCount() で確かめる
    socket.on('error', () => {})
    let frame = ''
    socket.on('data', (chunk) => {
      frame += chunk.toString('utf8')
      if (!frame.includes('\n')) return
      const request: unknown = JSON.parse(frame)
      if (!isRecord(request) || typeof request.id !== 'string') {
        socket.destroy(new Error('invalid test request'))
        return
      }
      if (request.op === 'conversation.attach') {
        socket.end(
          `${JSON.stringify({
            version: 1,
            id: request.id,
            ok: true,
            result: {
              sessionId: 'araya:main',
              conversationId: options.conversationId,
              instanceId: identity.instanceId,
            },
          })}\n`,
        )
        return
      }
      if (request.op === 'conversation.watch') {
        if (options.failWatchWith !== undefined) {
          socket.end(
            `${JSON.stringify({
              version: 1,
              id: request.id,
              ok: false,
              error: { code: options.failWatchWith },
            })}\n`,
          )
          return
        }
        if (request.conversationId !== options.conversationId) {
          socket.end(
            `${JSON.stringify({
              version: 1,
              id: request.id,
              ok: false,
              error: { code: 'conversation_identity_changed' },
            })}\n`,
          )
          return
        }
        watches.set(socket, String(request.id))
        socket.on('close', () => {
          return watches.delete(socket)
        })
        socket.write(
          `${JSON.stringify({
            version: 1,
            id: request.id,
            ok: true,
            result: { ready: true, conversationId: options.conversationId },
          })}\n`,
        )
        return
      }
      socket.destroy()
    })
  })
  await new Promise<void>((resolve, reject) => {
    bridge.once('error', reject)
    bridge.listen(socketPath, resolve)
  })
  return {
    socketPath,
    async close() {
      for (const socket of watches.keys()) socket.destroy()
      await new Promise<void>((resolve) => {
        return bridge.close(() => {
          return resolve()
        })
      })
      fixture.close()
    },
    emitChanged() {
      for (const [socket, id] of watches) socket.write(changedFrame(id))
    },
    /**
     * changed を count 件送り、相手が読むまで待つ。書き込みは kernel の buffer (約 200 KiB) が
     * 空くまで終わらないので、終わった時点で残りはそれ以下になる。
     */
    async emitChangedUntilRead(count) {
      const batch = 1_000
      for (const [socket, id] of watches) {
        const payload = changedFrame(id).repeat(batch)
        for (let sent = 0; sent < count && !socket.destroyed; sent += batch) {
          await new Promise<void>((resolve) => {
            socket.write(payload, () => {
              return resolve()
            })
          })
        }
      }
    },
    sendRaw(payload) {
      for (const socket of watches.keys()) socket.write(payload)
    },
    dropWatchConnections() {
      for (const socket of watches.keys()) socket.destroy()
    },
    watchConnectionCount() {
      return watches.size
    },
  } satisfies FakeBridge
}

type WatchHarness = {
  readonly events: Array<Record<string, unknown>>
  readonly controller: AbortController
  readonly done: Promise<void>
}

function registeredHandlers(
  socketPath: string,
  dbPath: string,
  options?: { readonly watchReconnectDelayMs?: number },
) {
  const handlers = new Map<string, TestServerHandler>()
  registerMainConversationHandlers(createTestServerContext(handlers), socketPath, dbPath, options)
  return handlers
}

function startWatch(
  handlers: Map<string, TestServerHandler>,
  input: Record<string, unknown>,
  pushGate?: Promise<void>,
) {
  const callback = handlers.get('session-monitor.main-conversation-watch')
  assertTruthy(callback)
  const events: Array<Record<string, unknown>> = []
  const controller = new AbortController()
  return {
    events,
    controller,
    done: Promise.resolve(
      callback(input, {
        push: async (event: Record<string, unknown>) => {
          events.push(event)
          if (pushGate !== undefined) await pushGate
        },
        signal: controller.signal,
      }),
    ).then(() => {
      return undefined
    }),
  } satisfies WatchHarness
}

async function waitFor(condition: () => boolean, message: string, timeoutMs = 5_000) {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`timeout: ${message}`)
    }
    await new Promise((resolve) => {
      return setTimeout(resolve, 10)
    })
  }
}

function seedEntries(db: DatabaseSync, conversationId: number, from: number, to: number) {
  for (let id = from; id <= to; id++) {
    insertUserEntry(db, { id, conversationId, timestamp: id, text: `message-${id}` })
  }
}

test('watch は changed 通知後、cursor より新しい entry を push する', async () => {
  const fixture = createFixtureDb()
  const db = new DatabaseSync(fixture.path)
  try {
    insertConversation(db, identity.conversationId)
    seedEntries(db, identity.conversationId, 1, 3)
  } finally {
    db.close()
  }
  const bridge = await startWatchBridge({ conversationId: identity.conversationId })
  let harness: WatchHarness | null = null
  try {
    harness = startWatch(registeredHandlers(bridge.socketPath, fixture.path), {
      conversationId: identity.conversationId,
      instanceId: identity.instanceId,
      sinceEntryId: 3,
    })
    await waitFor(() => {
      return bridge.watchConnectionCount() === 1
    }, 'watch 接続')
    // ready 時点では cursor 超の entry がない → push しない
    expect(harness.events.length).toBe(0)

    const db2 = new DatabaseSync(fixture.path)
    try {
      seedEntries(db2, identity.conversationId, 4, 5)
    } finally {
      db2.close()
    }
    bridge.emitChanged()
    await waitFor(() => {
      return harness !== null && harness.events.length === 1
    }, 'changed 後の push')
    const event = mainConversationWatchRpc.event.parse(harness.events[0])
    expect(event.conversationId).toBe(identity.conversationId)
    expect(event.instanceId).toBe(identity.instanceId)
    expect(
      event.entries.map((entry) => {
        return entry.entryId
      }),
    ).toEqual([4, 5])
    expect(event.warnings).toEqual([])

    harness.controller.abort()
    await harness.done
    await waitFor(() => {
      return bridge.watchConnectionCount() === 0
    }, 'abort 後の切断')
  } finally {
    harness?.controller.abort()
    await bridge.close()
    fixture.close()
  }
})

test('watch は ready 時点で cursor との差をキャッチアップする', async () => {
  const fixture = createFixtureDb()
  const db = new DatabaseSync(fixture.path)
  try {
    insertConversation(db, identity.conversationId)
    // 履歴取得 (sinceEntryId=3) と購読確定の間に commit された entry を simulate
    seedEntries(db, identity.conversationId, 1, 4)
  } finally {
    db.close()
  }
  const bridge = await startWatchBridge({ conversationId: identity.conversationId })
  let harness: WatchHarness | null = null
  try {
    harness = startWatch(registeredHandlers(bridge.socketPath, fixture.path), {
      conversationId: identity.conversationId,
      instanceId: identity.instanceId,
      sinceEntryId: 3,
    })
    // changed フレームなしでも ready 時の flush で entry 4 が届く
    await waitFor(() => {
      return harness !== null && harness.events.length === 1
    }, 'ready キャッチアップ push')
    expect(
      mainConversationWatchRpc.event.parse(harness.events[0]).entries.map((entry) => {
        return entry.entryId
      }),
    ).toEqual([4])
    harness.controller.abort()
    await harness.done
  } finally {
    harness?.controller.abort()
    await bridge.close()
    fixture.close()
  }
})

test('watch は切断中に commit された entry を再接続後にキャッチアップする', async () => {
  const fixture = createFixtureDb()
  const db = new DatabaseSync(fixture.path)
  try {
    insertConversation(db, identity.conversationId)
    seedEntries(db, identity.conversationId, 1, 3)
  } finally {
    db.close()
  }
  const bridge = await startWatchBridge({ conversationId: identity.conversationId })
  let harness: WatchHarness | null = null
  try {
    harness = startWatch(
      registeredHandlers(bridge.socketPath, fixture.path, {
        watchReconnectDelayMs: 20,
      }),
      {
        conversationId: identity.conversationId,
        instanceId: identity.instanceId,
        sinceEntryId: 3,
      },
    )
    await waitFor(() => {
      return bridge.watchConnectionCount() === 1
    }, '初回 watch 接続')
    bridge.dropWatchConnections()
    await waitFor(() => {
      return bridge.watchConnectionCount() === 0
    }, 'watch 切断')

    const db2 = new DatabaseSync(fixture.path)
    try {
      seedEntries(db2, identity.conversationId, 4, 5)
    } finally {
      db2.close()
    }
    // 再接続後の ready flush で切断中の entry が届く
    await waitFor(
      () => {
        return bridge.watchConnectionCount() === 1
      },
      '再接続',
      5_000,
    )
    await waitFor(() => {
      return harness !== null && harness.events.length === 1
    }, '再接続後キャッチアップ push')
    expect(
      mainConversationWatchRpc.event.parse(harness.events[0]).entries.map((entry) => {
        return entry.entryId
      }),
    ).toEqual([4, 5])
    harness.controller.abort()
    await harness.done
  } finally {
    harness?.controller.abort()
    await bridge.close()
    fixture.close()
  }
})

test('watch は flush 中の changed 通知をまとめて一度だけ再 push する', async () => {
  const fixture = createFixtureDb()
  const db = new DatabaseSync(fixture.path)
  try {
    insertConversation(db, identity.conversationId)
    seedEntries(db, identity.conversationId, 1, 3)
  } finally {
    db.close()
  }
  const bridge = await startWatchBridge({ conversationId: identity.conversationId })
  const db2 = new DatabaseSync(fixture.path)
  let harness: WatchHarness | null = null
  try {
    let releaseGate!: () => void
    harness = startWatch(
      registeredHandlers(bridge.socketPath, fixture.path),
      {
        conversationId: identity.conversationId,
        instanceId: identity.instanceId,
        sinceEntryId: 3,
      },
      new Promise<void>((resolve) => {
        releaseGate = resolve
      }),
    )
    await waitFor(() => {
      return bridge.watchConnectionCount() === 1
    }, 'watch 接続')

    seedEntries(db2, identity.conversationId, 4, 4)
    bridge.emitChanged()
    await waitFor(() => {
      return harness !== null && harness.events.length === 1
    }, '1回目の push (gate 付き)')

    // flush が gate で止まっている間に新たな changed と entry を送る
    bridge.emitChanged()
    seedEntries(db2, identity.conversationId, 5, 5)
    bridge.emitChanged()
    releaseGate()
    // queued flush が一度だけ走って entry 5 を push する
    await waitFor(() => {
      return harness !== null && harness.events.length === 2
    }, '2回目の push (queue 後)')
    expect(
      mainConversationWatchRpc.event.parse(harness.events[1]).entries.map((entry) => {
        return entry.entryId
      }),
    ).toEqual([5])
    harness.controller.abort()
    await harness.done
  } finally {
    harness?.controller.abort()
    db2.close()
    await bridge.close()
    fixture.close()
  }
})

test('watch は受信の合計が 4 MiB を超えても、新しい entry を push し続ける', async () => {
  const fixture = createFixtureDb()
  const db = new DatabaseSync(fixture.path)
  const bridge = await startWatchBridge({ conversationId: identity.conversationId })
  let harness: WatchHarness | null = null
  try {
    insertConversation(db, identity.conversationId)
    seedEntries(db, identity.conversationId, 1, 3)
    let releaseGate!: () => void
    harness = startWatch(
      registeredHandlers(bridge.socketPath, fixture.path),
      {
        conversationId: identity.conversationId,
        instanceId: identity.instanceId,
        sinceEntryId: 3,
      },
      new Promise<void>((resolve) => {
        releaseGate = resolve
      }),
    )
    const outcome = harness.done.then(
      () => {
        return 'aborted'
      },
      (error: unknown) => {
        return String(error)
      },
    )
    await waitFor(() => {
      return bridge.watchConnectionCount() === 1
    }, 'watch 接続')

    // 1 回目の push を止めておくと、その間の通知はまとめられて DB を開かないので速い
    seedEntries(db, identity.conversationId, 4, 4)
    bridge.emitChanged()
    await waitFor(() => {
      return harness !== null && harness.events.length === 1
    }, '1回目の push (gate 付き)')

    // 1 件 113 byte の通知を 60,000 件 (合計約 6.5 MiB)
    await bridge.emitChangedUntilRead(60_000)
    seedEntries(db, identity.conversationId, 5, 5)
    bridge.emitChanged()
    releaseGate()
    await waitFor(() => {
      return harness !== null && harness.events.length === 2
    }, '4 MiB を超えたあとの push')
    expect(
      mainConversationWatchRpc.event.parse(harness.events[1]).entries.map((entry) => {
        return entry.entryId
      }),
    ).toEqual([5])
    expect(await Promise.race([outcome, Promise.resolve('watching')])).toBe('watching')

    harness.controller.abort()
    expect(await outcome).toBe('aborted')
  } finally {
    harness?.controller.abort()
    db.close()
    await bridge.close()
    fixture.close()
  }
})

test('watch は 1 フレームが 4 MiB を超えたら、区切りの有無によらず終了する', async () => {
  for (const terminator of ['', '\n']) {
    const bridge = await startWatchBridge({ conversationId: identity.conversationId })
    try {
      const { done } = startWatch(registeredHandlers(bridge.socketPath, '/unused/agent.sqlite'), {
        conversationId: identity.conversationId,
        instanceId: identity.instanceId,
        sinceEntryId: 0,
      })
      const rejection = expect(done).rejects.toThrow(/応答上限を超えています/u)
      await waitFor(() => {
        return bridge.watchConnectionCount() === 1
      }, 'watch 接続')
      bridge.sendRaw(`${'x'.repeat(4 * 1024 * 1024 + 1)}${terminator}`)
      await rejection
    } finally {
      await bridge.close()
    }
  }
})

test('watch は identity 未確定の input を拒否する', async () => {
  const bridge = await startWatchBridge({ conversationId: identity.conversationId })
  try {
    await expect(
      startWatch(registeredHandlers(bridge.socketPath, '/unused/agent.sqlite'), {}).done,
    ).rejects.toThrow(/identity がまだ確定していません/u)
  } finally {
    await bridge.close()
  }
})

test('watch は Bridge の恒久エラーフレームで終了する', async () => {
  for (const code of ['conversation_identity_changed', 'history_watch_unavailable']) {
    const bridge = await startWatchBridge({
      conversationId: identity.conversationId,
      failWatchWith: code,
    })
    try {
      const harness = startWatch(registeredHandlers(bridge.socketPath, '/unused/agent.sqlite'), {
        conversationId: identity.conversationId,
        instanceId: identity.instanceId,
      })
      if (code === 'conversation_identity_changed') {
        await expect(harness.done).rejects.toThrow(/Araya main conversation が切り替わりました/u)
      } else {
        await expect(harness.done).rejects.toThrow(/history_watch_unavailable/u)
      }
    } finally {
      await bridge.close()
    }
  }
})

test('watch は input の identity が attach 結果と違う場合を拒否する', async () => {
  const bridge = await startWatchBridge({ conversationId: identity.conversationId })
  try {
    await expect(
      startWatch(registeredHandlers(bridge.socketPath, '/unused/agent.sqlite'), {
        conversationId: identity.conversationId + 1,
        instanceId: identity.instanceId,
      }).done,
    ).rejects.toThrow(/Araya main conversation が切り替わりました/u)
    expect(bridge.watchConnectionCount()).toBe(0)
  } finally {
    await bridge.close()
  }
})
