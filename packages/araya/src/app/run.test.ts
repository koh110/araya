// process entry（app/run.ts）の test。transport port の差し替えだけで assembly 順を確かめる:
// prepare が ok:false のとき app host を作らないこと、ok のとき session 生成 → start の結果を
// runtime として run に渡すこと、run の戻り値-process の終了 code になること
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { createRedactor } from '../infrastructure/redaction.ts'
import type { ArayaAgentSession } from '../agent/host.ts'
import type {
  ArayaCorePorts,
  ArayaPrepared,
  ArayaProcessContext,
  ArayaProcessTransport,
  ArayaTransportRuntime,
} from './run.ts'
import { runArayaProcess } from './run.ts'

function fakeSession(overrides: Partial<ArayaAgentSession> = {}): ArayaAgentSession {
  return {
    submit: async () => '',
    reset: async () => {},
    close: async () => {},
    describe: () => ({ conversationId: null }),
    ...overrides,
  } as ArayaAgentSession
}

type FakeRunCall = { ctx: ArayaProcessContext; runtime: ArayaTransportRuntime }

function fakeTransport(options: {
  prepareResult?: ArayaPrepared
  runCode?: number
  core?: ArayaCorePorts
} = {}): ArayaProcessTransport & {
  calls: { prepare: ArayaProcessContext[]; run: FakeRunCall[] }
} {
  const calls: { prepare: ArayaProcessContext[]; run: FakeRunCall[] } = { prepare: [], run: [] }

  return {
    name: 'fake',
    calls,
    prepare: async (ctx) => {
      calls.prepare.push(ctx)

      if (options.prepareResult !== undefined) {
        return options.prepareResult
      }

      return {
        ok: true,
        redactor: createRedactor([]),
        core: options.core ?? {
          transport: { deliverReport: async () => {}, deliverProgress: async () => {} },
          hoot: { inject: async () => 'ok', pushToViewer: async () => {} },
        },
      } satisfies ArayaPrepared
    },
    run: async (ctx, runtime) => {
      calls.run.push({ ctx, runtime })

      return options.runCode ?? 0
    },
  }
}

test('prepare が ok:false のときは exitCode を返し、app host を作らない', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-run-prepare-fail-'))
  let sessionCreated = 0
  const transport = fakeTransport({ prepareResult: { ok: false, exitCode: 1 } })

  const code = await runArayaProcess({
    dataDir,
    env: {},
    stopSignal: new AbortController().signal,
    log: () => {},
    createChatSession: async () => {
      sessionCreated += 1

      return fakeSession()
    },
    transport,
  })

  assert.equal(code, 1)
  assert.equal(sessionCreated, 0, 'prepare が失敗したのに session が作られている')
  assert.equal(transport.calls.prepare.length, 1)
  assert.equal(transport.calls.run.length, 0, 'prepare 失敗後に run が呼ばれている')
})

test('prepare が ok:true のときは session を組み立てて start した結果を run に渡す', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-run-ok-'))
  let sessionOptions: Record<string, unknown> | undefined
  const session = fakeSession()
  const transport = fakeTransport()

  const code = await runArayaProcess({
    dataDir,
    env: { TEST_ENV: 'value' },
    stopSignal: new AbortController().signal,
    log: () => {},
    nowMs: () => 1_234,
    createChatSession: async (options: Record<string, unknown>) => {
      sessionOptions = options

      return session
    },
    transport,
  })

  assert.equal(code, 0, 'run の戻り値が終了 code になっている')
  assert.ok(sessionOptions !== undefined, 'createAppHost が session を生成していない')
  assert.equal(sessionOptions.dataDir, dataDir)
  assert.deepEqual(sessionOptions.env, { TEST_ENV: 'value' })

  const runtime = transport.calls.run[0]

  assert.ok(runtime)
  assert.equal(runtime.runtime.started.ok, true)
  assert.equal(runtime.runtime.appHost.session(), session)
  assert.equal(runtime.ctx.nowMs(), 1_234)
  assert.equal(typeof runtime.ctx.sleep, 'function')
  assert.equal(transport.calls.prepare.length, 1)
  assert.equal(transport.calls.run.length, 1)
})

test('session 生成が失敗しても started.ok:false を runtime として run に渡す（判定は transport の仕事）', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-run-start-fail-'))
  const transport = fakeTransport({ runCode: 7 })

  const code = await runArayaProcess({
    dataDir,
    env: {},
    stopSignal: new AbortController().signal,
    log: () => {},
    createChatSession: async () => {
      throw new Error('session unavailable')
    },
    transport,
  })

  assert.equal(code, 7)
  const runtime = transport.calls.run[0]

  assert.ok(runtime)
  assert.equal(runtime.runtime.started.ok, false)
  assert.equal(runtime.runtime.started.error?.message, 'session unavailable')
})

test('transportReady を渡すと core が gate 解決後に HOOT を自動起動し、shutdown で片づく', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-run-hoot-'))
  let hootInjected = false
  const transport = fakeTransport({
    core: {
      transport: { deliverReport: async () => {}, deliverProgress: async () => {} },
      hoot: {
        inject: async () => {
          hootInjected = true

          return 'ok'
        },
        pushToViewer: async () => {},
      },
      // gate は open 済みを模す（transport は gatewayReady を解決済みで渡す）
      transportReady: async () => true,
    },
  })

  const code = await runArayaProcess({
    dataDir,
    env: {},
    stopSignal: new AbortController().signal,
    log: () => {},
    createChatSession: async () => fakeSession(),
    transport,
  })

  assert.equal(code, 0)
  const runCall = transport.calls.run[0]

  assert.ok(runCall)
  const { appHost } = runCall.runtime
  const outcome = await appHost.shutdown({
    hootBudgetMs: 1_000,
    sessionBudgetMs: 1_000,
  })

  assert.equal(outcome.session, 'closed')
  // transportReady gate 解決後に core が HOOT を起動している（空 state では inject されない）ので
  // shutdown は start 済みの host を settled で片づける
  assert.equal(outcome.hoot, 'settled')
  assert.equal(hootInjected, false)
})