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

// #281: Chord の `tx.check`（commit 前に cache を同期的に読む拒否条件）を
// 1.10.0・SQLite file store で実測する。fence / seal はこの段階では未実測のまま。

const Items = defineTable('probe.check.items', {
  version: 1,
  columns: { id: str(), count: int() },
  key: ['id'],
})

const Probe = local('probe.tx_check', {
  version: 1,
  params: {},
  members: {
    seed: method(undefined, str()),
    guardedPutOk: method(undefined, str()),
    guardedPutBad: method(undefined, str()),
    readCount: method(undefined, str()),
  },
})

async function openHost() {
  const dir = await mkdtemp(join(tmpdir(), 'araya-chord-tx-check-'))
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
            // cache は self.table が宣言したハンドルを取る（定義そのものではない）。
            const cache = self.cache(table, {})
            function key(id: string) {
              return { id }
            }
            return {
              seed: async (ctx) => {
                await self.tx(async (tx) => {
                  tx.put(table, { id: 'a', count: 1 })
                }, ctx)
                return `${(await table.get(key('a'), ctx))?.count}`
              },
              // check は commit 前に cache（commit 済み状態）を読む。条件を満たせば
              // put が反映され、満たさなければ throw が commit を拒否する。
              guardedPutOk: async (ctx) => {
                await self.tx(async (tx) => {
                  tx.check((read) => {
                    const current = read(cache).get(key('a'))?.count
                    if (current !== 1) {
                      throw new Error(`count is ${current}, not 1`)
                    }
                  })
                  tx.put(table, { id: 'a', count: 2 })
                }, ctx)
                return `${(await table.get(key('a'), ctx))?.count}`
              },
              guardedPutBad: async (ctx) => {
                await self.tx(async (tx) => {
                  tx.check((read) => {
                    const current = read(cache).get(key('a'))?.count
                    if (current !== 99) {
                      throw new Error(`count is ${current}, not 99`)
                    }
                  })
                  tx.put(table, { id: 'a', count: 100 })
                }, ctx)
                return `${(await table.get(key('a'), ctx))?.count}`
              },
              readCount: async (ctx) => {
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

test('tx.check が満たされれば put が commit される', async () => {
  const { host } = await openHost()
  expect((await loadProbe(host)).failed).toEqual([])

  const ref = await host.get(Probe, {}, BACKGROUND_CONTEXT)
  expect(await ref.seed(BACKGROUND_CONTEXT)).toBe('1')
  expect(await ref.guardedPutOk(BACKGROUND_CONTEXT)).toBe('2')
  expect(await ref.readCount(BACKGROUND_CONTEXT)).toBe('a=2')
})

test('tx.check が throw すると commit が拒否され put は反映されない', async () => {
  const { host } = await openHost()
  expect((await loadProbe(host)).failed).toEqual([])

  const ref = await host.get(Probe, {}, BACKGROUND_CONTEXT)
  expect(await ref.seed(BACKGROUND_CONTEXT)).toBe('1')
  await expect(ref.guardedPutBad(BACKGROUND_CONTEXT)).rejects.toThrow('count is 1, not 99')
  // 拒否された commit の put は残らず、オブジェクトは生きている。
  expect(await ref.readCount(BACKGROUND_CONTEXT)).toBe('a=1')
  expect(await ref.guardedPutOk(BACKGROUND_CONTEXT)).toBe('2')
})
