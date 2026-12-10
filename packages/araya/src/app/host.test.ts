import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { createRedactor } from '../infrastructure/redaction.ts'
import type { ArayaAgentSession } from '../agent/host.ts'
import { createAppHost } from './host.ts'

function fakeSession(overrides: Partial<ArayaAgentSession> = {}): ArayaAgentSession {
  return {
    submit: async () => '',
    reset: async () => {},
    close: async () => {},
    describe: () => ({ conversationId: null }),
    ...overrides,
  } as ArayaAgentSession
}

function appHostDependencies(overrides: Record<string, unknown> = {}) {
  const logs: Array<Record<string, unknown>> = []

  return {
    logs,
    deps: {
      dataDir: '',
      env: {},
      redactor: createRedactor([]),
      log: (event: Record<string, unknown>) => {
        logs.push(event)
      },
      nowMs: () => 0,
      transport: {
        deliverReport: async () => {},
        deliverProgress: async () => {},
      },
      hoot: {
        inject: async () => {
          throw new Error('inject unused in this test')
        },
        pushToViewer: async () => {},
      },
      ...overrides,
    },
  }
}

test('start は session を生成して transport port を agent host へ配線する', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-app-host-start-'))

  try {
    let captured: Record<string, unknown> | undefined
    const session = fakeSession()
    const { deps } = appHostDependencies({
      createSession: async (options: Record<string, unknown>) => {
        captured = options

        return session
      },
    })
    const host = createAppHost({ ...deps, dataDir })

    const result = await host.start()

    assert.equal(result.ok, true)
    assert.equal(host.session(), session)
    assert.equal(captured?.dataDir, dataDir)
    // transport の report / progress 配送は core が session factory へそのまま渡す
    assert.equal(captured?.deliverReport, deps.transport.deliverReport)
    assert.equal(captured?.deliverProgress, deps.transport.deliverProgress)
    // redactor も本体側の組み立て（transport が触らない境界）
    assert.equal(captured?.redactor, deps.redactor)
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('session 生成の失敗は start の結果として返し、throw しない', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-app-host-fail-'))

  try {
    const failure = new Error('session unavailable')
    const { deps } = appHostDependencies({
      createSession: async () => {
        throw failure
      },
    })
    const host = createAppHost({ ...deps, dataDir })

    const result = await host.start()

    assert.equal(result.ok, false)
    assert.equal(result.error, failure)
    assert.equal(host.session(), null)
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('session  absent の startHoot は HOOT host を起動して無効を log する', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-app-host-no-session-'))

  try {
    const { deps, logs } = appHostDependencies({
      createSession: async () => null,
    })
    const host = createAppHost({ ...deps, dataDir })

    await host.start()
    await host.startHoot()

    const disabled = logs.find((event) => {
      return event.type === 'hoot_disabled'
    })

    assert.ok(disabled !== undefined)
    assert.equal(disabled.reason, 'no_agent_session')
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('shutdown は startHoot 無しでも hoot not_started を返し session を閉じる', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-app-host-no-hoot-'))

  try {
    let closed = false
    const { deps } = appHostDependencies({
      createSession: async () => {
        return fakeSession({
          close: async () => {
            closed = true
          },
        })
      },
    })
    const host = createAppHost({ ...deps, dataDir })

    await host.start()
    const outcome = await host.shutdown({ hootBudgetMs: 1_000, sessionBudgetMs: 1_000 })

    assert.equal(outcome.hoot, 'not_started')
    assert.equal(outcome.session, 'closed')
    assert.equal(outcome.sessionError, null)
    assert.equal(closed, true)
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('session が無い shutdown は閉じる対象なしとして closed を返す', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-app-host-null-session-'))

  try {
    const { deps } = appHostDependencies({
      createSession: async () => null,
    })
    const host = createAppHost({ ...deps, dataDir })

    await host.start()
    const outcome = await host.shutdown({ hootBudgetMs: 1_000, sessionBudgetMs: 1_000 })

    assert.equal(outcome.session, 'closed')
    assert.equal(outcome.sessionError, null)
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('close が throw しても shutdown は error を返して投げない', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-app-host-close-fail-'))

  try {
    const failure = new Error('close failed')
    const { deps } = appHostDependencies({
      createSession: async () => {
        return fakeSession({
          close: async () => {
            throw failure
          },
        })
      },
    })
    const host = createAppHost({ ...deps, dataDir })

    await host.start()
    const outcome = await host.shutdown({ hootBudgetMs: 1_000, sessionBudgetMs: 1_000 })

    assert.equal(outcome.session, 'closed')
    assert.equal(outcome.sessionError, failure)
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('close が budget を超えると shutdown は timeout を返す', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-app-host-close-slow-'))

  try {
    const { deps } = appHostDependencies({
      createSession: async () => {
        return fakeSession({
          close: async () => {
            await new Promise((resolve) => {
              setTimeout(resolve, 5_000)
            })
          },
        })
      },
    })
    const host = createAppHost({ ...deps, dataDir })

    await host.start()
    const outcome = await host.shutdown({ hootBudgetMs: 1_000, sessionBudgetMs: 20 })

    assert.equal(outcome.session, 'timeout')
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('HOOT loop 実行後の shutdown は stop して settled を返す', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-app-host-hoot-'))

  try {
    const { deps } = appHostDependencies({
      createSession: async () => fakeSession(),
    })
    const host = createAppHost({
      ...deps,
      dataDir,
      // pollMs を長くとって run を待たせ、settle が timeout を返すことを確認する
      hoot: { ...deps.hoot, pollMs: 60_000 },
    })

    await host.start()
    await host.startHoot()

    // shutdown は stop → settle の順。stop で run を止めるので settle は完走する
    const outcome = await host.shutdown({ hootBudgetMs: 1_000, sessionBudgetMs: 1_000 })

    assert.equal(outcome.hoot, 'settled')
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('onQuiesce は hoot settle と session close の間に呼ばれる', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-app-host-order-'))

  try {
    const events: string[] = []
    const { deps } = appHostDependencies({
      createSession: async () => {
        return fakeSession({
          close: async () => {
            events.push('close')
          },
        })
      },
    })
    const host = createAppHost({ ...deps, dataDir })

    await host.start()

    const outcome = await host.shutdown({
      hootBudgetMs: 1_000,
      sessionBudgetMs: 1_000,
      onQuiesce: async () => {
        events.push('quiesce')
      },
    })

    assert.equal(outcome.session, 'closed')
    // HOOT 未起動でも quiesce → session close の順を守る（viewer を先に止める契約）
    assert.deepEqual(events, ['quiesce', 'close'])
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})