import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import {
  createHost,
  defineFacet,
  defineTable,
  local,
  method,
  openStore,
  sqliteBackend,
  str,
} from '@earendil-works/chord'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'
import { expect, onTestFinished, test } from 'vite-plus/test'

import { removeTempFixture } from './support/temp-fixture-removal.ts'

// #281: 同じ作業を 2 者が取らないようにする方法（原子 claim）と、その限界を 1.10.0・SQLite file store で固定する

const Claims = defineTable('probe.claims', {
  version: 1,
  columns: { work: str(), owner: str() },
  key: ['work'],
})

const Claim = local('probe.claim', {
  version: 1,
  params: {},
  members: {
    claim: method(str(), str()),
    claimAfterReadingOutside: method(str(), str()),
    owner: method(undefined, str()),
  },
})

async function makeStoreFile() {
  const root = await mkdtemp(join(tmpdir(), 'araya-chord-claim-'))
  onTestFinished(async () => {
    await removeTempFixture({ root })
  })

  return join(root, 'store.sqlite')
}

// afterRead は、claim が「まだ誰も取っていない」と読んでから書くまでの間に呼ぶ
async function openClaims(file: string, afterRead: () => Promise<void> = async () => {}) {
  const db = await openNodeSqliteDatabase(file)
  const store = await openStore(sqliteBackend(db), BACKGROUND_CONTEXT)
  const host = createHost({ principal: { kind: 'test' }, store, onError: () => {} })
  let closing: Promise<void> | undefined

  async function closeAll() {
    await host.close(BACKGROUND_CONTEXT)
    await store.close(BACKGROUND_CONTEXT)
    await db.close()
  }

  async function close() {
    closing ??= closeAll()
    await closing
  }

  onTestFinished(close)
  const { failed } = await host.load(
    [
      {
        name: 'probe',
        facet: defineFacet((scope) => {
          scope.serve(Claim, (_params, self) => {
            const table = self.table(Claims)

            return {
              claim: async (owner, ctx) => {
                return await self.tx(async (tx) => {
                  const current = await tx.get(table, { work: 'work-1' })
                  await afterRead()

                  if (current !== undefined) {
                    return `held by ${current.owner}`
                  }

                  tx.put(table, { work: 'work-1', owner })

                  return `claimed by ${owner}`
                }, ctx)
              },
              claimAfterReadingOutside: async (owner, ctx) => {
                const current = await table.get({ work: 'work-1' }, ctx)

                if (current !== undefined) {
                  return `held by ${current.owner}`
                }

                await self.tx(async (tx) => {
                  tx.put(table, { work: 'work-1', owner })
                }, ctx)

                return `claimed by ${owner}`
              },
              owner: async (ctx) => {
                return (await table.get({ work: 'work-1' }, ctx))?.owner ?? 'nobody'
              },
            }
          })
        }),
      },
    ],
    BACKGROUND_CONTEXT,
  )
  expect(failed).toEqual([])

  return { close, claims: await host.get(Claim, {}, BACKGROUND_CONTEXT) }
}

const WORKERS = Array.from({ length: 20 }, (_, index) => {
  return `worker-${index}`
})

test('同時に取りにきても、transaction の中で読んで書けば 1 者だけが取れ、開き直しても残る', async () => {
  const file = await makeStoreFile()
  const first = await openClaims(file)
  const results = await Promise.all(
    WORKERS.map(async (worker) => {
      return await first.claims.claim(worker, BACKGROUND_CONTEXT)
    }),
  )
  const owner = await first.claims.owner(BACKGROUND_CONTEXT)

  expect(
    results.filter((result) => {
      return result.startsWith('claimed')
    }),
  ).toEqual([`claimed by ${owner}`])
  expect(
    results.filter((result) => {
      return result === `held by ${owner}`
    }),
  ).toHaveLength(WORKERS.length - 1)

  await first.close()
  expect(await (await openClaims(file)).claims.claim('late', BACKGROUND_CONTEXT)).toBe(
    `held by ${owner}`,
  )
})

test('transaction の外で読んでから書くと、同時に来た全員が取れたことになる', async () => {
  const { claims } = await openClaims(await makeStoreFile())

  expect(
    await Promise.all(
      WORKERS.map(async (worker) => {
        return await claims.claimAfterReadingOutside(worker, BACKGROUND_CONTEXT)
      }),
    ),
  ).toEqual(
    WORKERS.map((worker) => {
      return `claimed by ${worker}`
    }),
  )
})

// Chord は「1 つの store を開く host は 1 つ」を前提にし、2 つ目を拒否しない。
// Araya は、同じ dataDir の 2 つ目の起動を process lock で断って、この前提を守る
test('同じ store を 2 つの host で開くと、transaction の中で読んで書いても両方が取れてしまう', async () => {
  const file = await makeStoreFile()
  const read = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const slow = await openClaims(file, async () => {
    read.resolve()
    await resume.promise
  })
  const fast = await openClaims(file)
  const slowResult = slow.claims.claim('slow', BACKGROUND_CONTEXT)
  await read.promise

  expect(await fast.claims.claim('fast', BACKGROUND_CONTEXT)).toBe('claimed by fast')
  resume.resolve()
  expect(await slowResult).toBe('claimed by slow')
  expect(await fast.claims.owner(BACKGROUND_CONTEXT)).toBe('slow')
})
