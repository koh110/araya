import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import {
  createHost,
  defineFacet,
  defineTable,
  int,
  local,
  method,
  openStore,
  query,
  sqliteBackend,
  str,
} from '@earendil-works/chord'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test } from 'vite-plus/test'

// #281: Chord の Store table を self.tx の書き込み（put / update / delete）と
// 読み出し（tx.get の overlay・table の rows）で 1.10.0・SQLite file store で実測する。
// tx.check は chord-tx-check.test.ts で実測済み。fence / seal は未実測のまま（matrix に明記する）。

const Items = defineTable('probe.items', {
  version: 1,
  columns: { id: str(), count: int() },
  key: ['id'],
})

const Probe = local('probe.store_table', {
  version: 1,
  params: {},
  members: {
    putTwo: method(undefined, str()),
    updateOne: method(undefined, str()),
    deleteOne: method(undefined, str()),
    abortPut: method(undefined, str()),
    readAll: method(undefined, str()),
  },
})

async function openHost() {
  const dir = await mkdtemp(join(tmpdir(), 'araya-chord-store-'))
  onTestFinished(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  const db = await openNodeSqliteDatabase(join(dir, 'store.sqlite'))
  const store = await openStore(sqliteBackend(db), BACKGROUND_CONTEXT)
  const host = createHost({ principal: { kind: 'test' }, store, onError: () => {} })
  onTestFinished(async () => {
    await host.close(BACKGROUND_CONTEXT)
    await store.close(BACKGROUND_CONTEXT)
    await db.close()
  })
  return { host, store }
}

function loadProbe(host: ReturnType<typeof createHost>) {
  return host.load(
    [
      {
        name: 'probe',
        facet: defineFacet((host) => {
          host.serve(Probe, (_params, self) => {
            const table = self.table(Items)
            function key(id: string) {
              return { id }
            }
            return {
              putTwo: async (ctx) => {
                let overlay = ''
                await self.tx(async (tx) => {
                  tx.put(table, { id: 'a', count: 1 })
                  tx.put(table, { id: 'b', count: 2 })
                  // 自分の書き込みは tx.get で見える（overlay）。
                  overlay = `${(await tx.get(table, key('a')))?.count}:${(await tx.get(table, key('b')))?.count}`
                }, ctx)
                return overlay
              },
              updateOne: async (ctx) => {
                await self.tx(async (tx) => {
                  tx.update(table, key('a'), { count: 10 })
                }, ctx)
                return `${(await table.get(key('a'), ctx))?.count}:${(await table.get(key('b'), ctx))?.count}`
              },
              deleteOne: async (ctx) => {
                await self.tx(async (tx) => {
                  tx.delete(table, key('b'))
                }, ctx)
                return `${(await table.get(key('b'), ctx)) === undefined}:${(await table.get(key('a'), ctx))?.count}`
              },
              abortPut: async (ctx) => {
                try {
                  await self.tx(async (tx) => {
                    tx.put(table, { id: 'c', count: 3 })
                    throw new Error('abort probe')
                  }, ctx)
                } catch (error) {
                  if (!(error instanceof Error && error.message === 'abort probe')) {
                    throw error
                  }
                }
                return `${(await table.get(key('c'), ctx)) === undefined}`
              },
              readAll: async (ctx) => {
                const rows: string[] = []
                for await (const row of table.rows(query(Items), ctx)) {
                  rows.push(`${row.id}=${row.count}`)
                }
                return rows.sort().join(',')
              },
            }
          })
        }),
      },
    ],
    BACKGROUND_CONTEXT,
  )
}

test('tx.put は overlay で見え、commit 後に table から読める', async () => {
  const { host } = await openHost()
  expect((await loadProbe(host)).failed).toEqual([])

  const ref = await host.get(Probe, {}, BACKGROUND_CONTEXT)
  expect(await ref.putTwo(BACKGROUND_CONTEXT)).toBe('1:2')
  expect(await ref.readAll(BACKGROUND_CONTEXT)).toBe('a=1,b=2')
})

test('tx.update / tx.delete は commit 後に反映される', async () => {
  const { host } = await openHost()
  await loadProbe(host)

  const ref = await host.get(Probe, {}, BACKGROUND_CONTEXT)
  await ref.putTwo(BACKGROUND_CONTEXT)
  expect(await ref.updateOne(BACKGROUND_CONTEXT)).toBe('10:2')
  expect(await ref.deleteOne(BACKGROUND_CONTEXT)).toBe('true:10')
  expect(await ref.readAll(BACKGROUND_CONTEXT)).toBe('a=10')
})

test('tx の例外では put は反映されない', async () => {
  const { host } = await openHost()
  await loadProbe(host)

  const ref = await host.get(Probe, {}, BACKGROUND_CONTEXT)
  await ref.putTwo(BACKGROUND_CONTEXT)
  expect(await ref.abortPut(BACKGROUND_CONTEXT)).toBe('true')
  expect(await ref.readAll(BACKGROUND_CONTEXT)).toBe('a=1,b=2')
})
