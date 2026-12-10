import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { createRedactor } from '../infrastructure/redaction.ts'
import type { ArayaAgentSession } from '../agent/host.ts'
import { createHootHost } from './host.ts'
import { defaultState, defaultSettings } from './model.ts'
import { hootStateFilePath, writeHootState } from './store.ts'

function fakeSession(overrides: Partial<ArayaAgentSession> = {}): ArayaAgentSession {
  return {
    submit: async () => '',
    reset: async () => {},
    close: async () => {},
    describe: () => ({ conversationId: null }),
    ...overrides,
  } as ArayaAgentSession
}

function hostDependencies(overrides: Partial<Parameters<typeof createHootHost>[0]> = {}) {
  const logs: Array<Record<string, unknown>> = []

  return {
    logs,
    deps: {
      dataDir: '',
      env: {},
      session: null,
      inject: async () => '',
      pushToViewer: async () => {},
      redactor: createRedactor([]),
      log: (entry: Record<string, unknown>) => {
        logs.push(entry)
      },
      nowMs: () => Date.now(),
      ...overrides,
    } satisfies Parameters<typeof createHootHost>[0],
  }
}

test('hoot host: session が無ければ hoot_disabled で loop を起動しない', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-hoot-host-'))
  const { logs, deps } = hostDependencies({ dataDir })
  const host = createHootHost(deps)

  await host.start()
  await host.stop()

  assert.equal(await host.settle(50), 'settled')
  const stateEntry = logs.find((entry) => {
    return entry.type === 'hoot_state'
  })

  assert.ok(stateEntry)
  assert.equal(stateEntry?.enabled, false)
  assert.equal(stateEntry?.mode, 'dry_run')
  assert.equal(stateEntry?.activeGoals, 0)
  assert.ok(
    logs.some((entry) => {
      return entry.type === 'hoot_disabled' && entry.reason === 'no_agent_session'
    }),
  )
})

test('hoot host: session があれば hoot_disabled を出さず loop を組む', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-hoot-host-'))
  const { logs, deps } = hostDependencies({ dataDir, session: fakeSession() })
  const host = createHootHost(deps)

  await host.start()
  // pollMs を長くとって run を待たせ、settle が timeout を返すことを確認する
  const hostSlow = createHootHost({ ...deps, dataDir, session: fakeSession(), pollMs: 60_000 })

  await hostSlow.start()

  try {
    assert.equal(await hostSlow.settle(20), 'timeout')
  } finally {
    hostSlow.stop()
    await hostSlow.settle(1_000)
  }

  await host.stop()
  assert.equal(await host.settle(1_000), 'settled')
  assert.ok(
    logs.some((entry) => {
      return entry.type === 'hoot_state'
    }),
  )
  assert.ok(
    !logs.some((entry) => {
      return entry.type === 'hoot_disabled'
    }),
  )
})

test('hoot host: state 読み込みが失敗しても throw せず hoot_state_failed を log する', async () => {
  const { logs, deps } = hostDependencies({
    // ディレクトリの代わりにファイルを指すと state 読み込みが失敗する
    dataDir: path.join(os.tmpdir(), 'araya-hoot-host-file.txt'),
    session: fakeSession(),
  })
  await fs.writeFile(deps.dataDir, 'not-a-directory', 'utf8')

  try {
    const host = createHootHost(deps)

    await host.start()
    assert.equal(await host.settle(20), 'settled')
    assert.ok(
      logs.some((entry) => {
        return entry.type === 'hoot_state_failed'
      }),
    )
  } finally {
    await fs.rm(deps.dataDir, { force: true })
  }
})

test('hoot host: enabled state で start すると hoot_state に enabled:true が出る', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-hoot-host-'))
  await writeHootState(dataDir, {
    ...defaultState(),
    settings: { ...defaultSettings(), enabled: true, mode: 'dry_run' },
  })
  // state file が実在することを確認（読み込み経路の担保）
  await fs.access(hootStateFilePath(dataDir))

  const { logs, deps } = hostDependencies({ dataDir, session: fakeSession() })
  const host = createHootHost(deps)

  await host.start()
  await host.stop()
  await host.settle(1_000)

  const stateEntry = logs.find((entry) => {
    return entry.type === 'hoot_state'
  })

  assert.ok(stateEntry)
  assert.equal(stateEntry?.enabled, true)
  assert.ok(
    !logs.some((entry) => {
      return entry.type === 'hoot_disabled'
    }),
  )
})