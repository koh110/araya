// #83 / #281: 実 worker プロセスの起動・RPC・停止を Chord 1.10.0 の createWorkers / workerMain で実測する。
// in-process link ではなく、別 process を fork して IPC link 経由で contract を呼ぶ。
import { expect, onTestFinished, test } from 'vite-plus/test'
import { fileURLToPath } from 'node:url'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createHost, hostKind } from '@earendil-works/chord'
import { createPlugins } from '@earendil-works/chord/plugins'
import { createWorkers } from '@earendil-works/chord/workers'
import { Echo, WorkerKind } from './chord-worker-contract.ts'

const entry = fileURLToPath(new URL('./chord-worker-entry.ts', import.meta.url))

function pidOf(
  state: { readonly status: string; readonly pid?: number } | undefined,
): number | undefined {
  return state?.status === 'running' ? state.pid : undefined
}

async function waitFor(condition: () => boolean, timeoutMs = 15_000): Promise<void> {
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

test('実 worker プロセス（createWorkers / workerMain）: worker を fork し、RPC でき、stop 後に再起動する', async () => {
  const errors: unknown[] = []
  const onError = (error: unknown) => {
    errors.push(error)
  }
  const server = createHost({
    address: hostKind('chord-worker-probe-server')(),
    principal: { kind: 'server' },
    onError,
  })
  const plugins = createPlugins(
    {
      roots: [],
      kinds: {
        worker: { platform: 'node', hostPackages: ['@earendil-works/chord'] },
      },
      onError,
    },
    BACKGROUND_CONTEXT,
  )
  const workers = await createWorkers(
    server,
    WorkerKind,
    {
      kind: 'worker',
      entry,
      plugins,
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
        return `araya-chord-worker-test:${address.key}`
      },
      idleMs: () => {
        return 60_000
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

  const address = WorkerKind({ id: 'one' })
  const first = await server.get(Echo, { id: 'one' }, BACKGROUND_CONTEXT, {
    readyTimeout: 15_000,
  })
  await expect(first.echo('hi', BACKGROUND_CONTEXT)).resolves.toBe('worker:hi')
  await waitFor(() => {
    return workers.state.value[address.key]?.status === 'running'
  })
  const firstPid = pidOf(workers.state.value[address.key])
  first.release()

  await workers.stop(address, BACKGROUND_CONTEXT)
  await waitFor(() => {
    return workers.state.value[address.key] === undefined
  })

  // stop した address への hold は新しい worker を on-demand で起動する
  const second = await server.get(Echo, { id: 'one' }, BACKGROUND_CONTEXT, {
    readyTimeout: 15_000,
  })
  await expect(second.echo('again', BACKGROUND_CONTEXT)).resolves.toBe('worker:again')
  await waitFor(() => {
    return workers.state.value[address.key]?.status === 'running'
  })
  expect(pidOf(workers.state.value[address.key])).not.toBe(firstPid)
  second.release()
  expect(errors).toEqual([])
})
