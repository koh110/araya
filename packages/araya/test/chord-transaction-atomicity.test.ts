import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import {
  createHost,
  defineDocument,
  defineFacet,
  int,
  local,
  method,
  obj,
  str,
} from '@earendil-works/chord'
import { expect, onTestFinished, test } from 'vite-plus/test'

// #281: Chord の Transaction（self.tx） を 1.10.0・同一プロセスで実測する。
// 2 つの singleton document を 1 トランザクションで書き、例外時は両方とも
// 反映されないこと、成功時は両方まとめて反映されることを固定する。

const Counter = defineDocument('probe.counter', {
  schema: obj({ count: int() }),
  version: 1,
  initial: () => {
    return { count: 0 }
  },
})

const Label = defineDocument('probe.label', {
  schema: obj({ text: str() }),
  version: 1,
  initial: () => {
    return { text: 'unset' }
  },
})

const Probe = local('probe.transaction', {
  version: 1,
  params: {},
  members: {
    commit: method(undefined, str()),
    abort: method(undefined, str()),
    retire: method(undefined, str()),
    read: method(undefined, str()),
  },
})

async function openHost() {
  const host = createHost({ principal: { kind: 'test' }, onError: () => {} })
  onTestFinished(async () => {
    await host.close(BACKGROUND_CONTEXT)
  })
  return host
}

function loadProbe(host: ReturnType<typeof createHost>) {
  return host.load(
    [
      {
        name: 'probe',
        facet: defineFacet((host) => {
          host.serve(Probe, (_params, self) => {
            const counter = self.document(Counter)
            const label = self.document(Label)
            return {
              commit: async (ctx) => {
                await self.tx(async (tx) => {
                  ;(await tx.draft(counter)).count += 1
                  ;(await tx.draft(label)).text = `n=${(await tx.draft(counter)).count}`
                }, ctx)
                return `${counter.value.count}:${label.value.text}`
              },
              abort: async (ctx) => {
                let aborted = false
                try {
                  await self.tx(async (tx) => {
                    ;(await tx.draft(counter)).count += 1
                    ;(await tx.draft(label)).text = 'discarded'
                    throw new Error('abort probe')
                  }, ctx)
                } catch (error) {
                  aborted = error instanceof Error && error.message === 'abort probe'
                }
                if (!aborted) {
                  throw new Error('transaction did not abort as expected')
                }
                return `${counter.value.count}:${label.value.text}`
              },
              retire: async (ctx) => {
                await label.retire(ctx)
                return `${counter.value.count}:${label.value.text}`
              },
              read: async () => {
                return `${counter.value.count}:${label.value.text}`
              },
            }
          })
        }),
      },
    ],
    BACKGROUND_CONTEXT,
  )
}

test('self.tx は 2 document をまとめて反映する', async () => {
  const host = await openHost()
  expect((await loadProbe(host)).failed).toEqual([])

  const ref = await host.get(Probe, {}, BACKGROUND_CONTEXT)
  expect(await ref.read(BACKGROUND_CONTEXT)).toBe('0:unset')
  expect(await ref.commit(BACKGROUND_CONTEXT)).toBe('1:n=1')
  expect(await ref.commit(BACKGROUND_CONTEXT)).toBe('2:n=2')
  expect(await ref.read(BACKGROUND_CONTEXT)).toBe('2:n=2')
})

test('self.tx の例外では draft の変更は一切反映されない', async () => {
  const host = await openHost()
  await loadProbe(host)

  const ref = await host.get(Probe, {}, BACKGROUND_CONTEXT)
  expect(await ref.commit(BACKGROUND_CONTEXT)).toBe('1:n=1')
  expect(await ref.abort(BACKGROUND_CONTEXT)).toBe('1:n=1')
  expect(await ref.read(BACKGROUND_CONTEXT)).toBe('1:n=1')
})

test('retire で document は initial に戻る', async () => {
  const host = await openHost()
  await loadProbe(host)

  const ref = await host.get(Probe, {}, BACKGROUND_CONTEXT)
  expect(await ref.commit(BACKGROUND_CONTEXT)).toBe('1:n=1')
  expect(await ref.retire(BACKGROUND_CONTEXT)).toBe('1:unset')
})
