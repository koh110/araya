// #83: 実 worker プロセスのクラッシュ復旧・idle 停止・worker 不在時の挙動を
// Chord 1.10.0 の createWorkers / workerMain で実測する（#410 の続き）。
// production code は変更せず、観測を固定するテストのみ。
import { expect, onTestFinished, test } from 'vite-plus/test'
import { fileURLToPath } from 'node:url'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createHost, hostKind } from '@earendil-works/chord'
import { createPlugins } from '@earendil-works/chord/plugins'
import { createWorkers } from '@earendil-works/chord/workers'
import { Echo, WorkerKind } from './chord-worker-contract.ts'

const entry = fileURLToPath(new URL('./chord-worker-entry.ts', import.meta.url))

type WorkerState = { readonly status: string; readonly pid?: number } | undefined

function pidOf(state: WorkerState) {
  return state?.status === 'running' ? state.pid : undefined
}

async function waitFor(condition: () => boolean, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error('waitFor timeout')
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 50)
    })
  }
}

async function makeWorkers(idleMs: number) {
  const errors: unknown[] = []
  function onError(error: unknown) {
    errors.push(error)
  }
  const server = createHost({
    address: hostKind('chord-worker-recovery-server')(),
    principal: { kind: 'server' },
    onError,
  })
  const workers = await createWorkers(
    server,
    WorkerKind,
    {
      kind: 'worker',
      entry,
      plugins: createPlugins(
        {
          roots: [],
          kinds: {
            worker: { platform: 'node', hostPackages: ['@earendil-works/chord'] },
          },
          onError,
        },
        BACKGROUND_CONTEXT,
      ),
      authorize: () => {
        return true
      },
      principal: (address) => {
        return { kind: 'worker', id: address.params.id }
      },
      start: (address) => {
        return { id: address.params.id }
      },
      lock: (address) => {
        return `araya-chord-worker-recovery-test:${address.key}`
      },
      idleMs: () => {
        return idleMs
      },
      store: undefined,
      onError,
    },
    BACKGROUND_CONTEXT,
  )
  await workers.build()
  await server.load([], BACKGROUND_CONTEXT)
  onTestFinished(async () => {
    await workers.close(BACKGROUND_CONTEXT)
    await server.close(BACKGROUND_CONTEXT)
  })
  return { errors, server, workers }
}

test('実 worker プロセス: SIGKILL した worker は次回 hold で新しい process として復旧する', async () => {
  const { errors, server, workers } = await makeWorkers(60_000)
  const address = WorkerKind({ id: 'crash' })

  const first = await server.get(Echo, { id: 'crash' }, BACKGROUND_CONTEXT, {
    readyTimeout: 15_000,
  })
  await expect(first.echo('before', BACKGROUND_CONTEXT)).resolves.toBe('worker:before')
  await waitFor(() => {
    return workers.state.value[address.key]?.status === 'running'
  })
  const firstPid = pidOf(workers.state.value[address.key])
  expect(firstPid).toBeTypeOf('number')
  first.release()

  // worker process を強制終了する。自動復旧はなく、state は 'failed' に留まる
  if (firstPid !== undefined) {
    process.kill(firstPid, 'SIGKILL')
  }
  await waitFor(() => {
    return workers.state.value[address.key]?.status === 'failed'
  })
  // 'failed' のままでは hold は reject するため、明示的な retry が復旧の条件
  await workers.retry(address, BACKGROUND_CONTEXT)

  // entry 消失後の hold で新しい process が起動し、RPC が成功する
  const second = await server.get(Echo, { id: 'crash' }, BACKGROUND_CONTEXT, {
    readyTimeout: 15_000,
  })
  await expect(second.echo('after', BACKGROUND_CONTEXT)).resolves.toBe('worker:after')
  await waitFor(() => {
    return workers.state.value[address.key]?.status === 'running'
  })
  expect(pidOf(workers.state.value[address.key])).not.toBe(firstPid)
  second.release()
  // クラッシュは onError に worker_exited と worker_failed の 2 件として記録される
  expect(
    errors.map((error) => {
      return typeof error === 'object' && error !== null && 'kind' in error ? error.kind : undefined
    }),
  ).toEqual(['worker_exited', 'worker_failed'])
})

test('実 worker プロセス: idleMs 経過で hold を離した worker が停止し、次回 hold で再起動する', async () => {
  const { errors, server, workers } = await makeWorkers(300)
  const address = WorkerKind({ id: 'idle' })

  const first = await server.get(Echo, { id: 'idle' }, BACKGROUND_CONTEXT, {
    readyTimeout: 15_000,
  })
  await expect(first.echo('hi', BACKGROUND_CONTEXT)).resolves.toBe('worker:hi')
  await waitFor(() => {
    return workers.state.value[address.key]?.status === 'running'
  })
  const pids = [pidOf(workers.state.value[address.key])]
  first.release()

  // hold を離したまま idleMs を過ぎると、worker の状態が消える
  await waitFor(() => {
    return workers.state.value[address.key] === undefined
  })

  const second = await server.get(Echo, { id: 'idle' }, BACKGROUND_CONTEXT, {
    readyTimeout: 15_000,
  })
  await expect(second.echo('again', BACKGROUND_CONTEXT)).resolves.toBe('worker:again')
  await waitFor(() => {
    return workers.state.value[address.key]?.status === 'running'
  })
  pids.push(pidOf(workers.state.value[address.key]))
  expect(pids[1]).not.toBe(pids[0])
  second.release()
  expect(errors).toEqual([])
})

test('実 worker プロセス: worker 不在（stop 直後）の状態は state から消え、hold で on-demand 起動する', async () => {
  const { errors, server, workers } = await makeWorkers(60_000)
  const address = WorkerKind({ id: 'absent' })

  const first = await server.get(Echo, { id: 'absent' }, BACKGROUND_CONTEXT, {
    readyTimeout: 15_000,
  })
  await expect(first.echo('hi', BACKGROUND_CONTEXT)).resolves.toBe('worker:hi')
  const pids = [pidOf(workers.state.value[address.key])]
  first.release()

  await workers.stop(address, BACKGROUND_CONTEXT)
  await waitFor(() => {
    return workers.state.value[address.key] === undefined
  })
  // 不在の間は pid も残らない
  expect(pidOf(workers.state.value[address.key])).toBeUndefined()

  const second = await server.get(Echo, { id: 'absent' }, BACKGROUND_CONTEXT, {
    readyTimeout: 15_000,
  })
  await expect(second.echo('back', BACKGROUND_CONTEXT)).resolves.toBe('worker:back')
  await waitFor(() => {
    return workers.state.value[address.key]?.status === 'running'
  })
  pids.push(pidOf(workers.state.value[address.key]))
  expect(pids[1]).not.toBe(pids[0])
  second.release()
  expect(errors).toEqual([])
})
