import {
  createHost,
  defineDocument,
  defineFacet,
  int,
  local,
  method,
  obj,
  openStore,
  sqliteBackend,
  str,
} from '@earendil-works/chord'
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test } from 'vite-plus/test'

// #281: keyed + persisted document の開き直しと、差し替えられた古いコードの書き込み拒否を固定する

const Counter = defineDocument('probe.keyed_counter', {
  schema: obj({ count: int() }),
  version: 1,
  initial: () => {
    return { count: 0 }
  },
  keyed: true,
  persist: true,
  checkpointWhen: () => {
    return false
  },
})

const Probe = local('probe.keyed', {
  version: 1,
  params: {},
  members: {
    bump: method(str(), str()),
    drop: method(str(), str()),
    read: method(undefined, str()),
  },
})

function probeFacet(staleWrites: ((context: Context) => Promise<void>)[]) {
  return defineFacet((facetHost) => {
    facetHost.serve(Probe, (_params, self) => {
      const counters = self.document(Counter)
      staleWrites.push((context) => {
        return counters.change(
          'a',
          (draft) => {
            draft.count += 100
          },
          context,
        )
      })
      return {
        bump: async (key, context) => {
          await counters.change(
            key,
            (draft) => {
              draft.count += 1
            },
            context,
          )
          return `${(await counters.get(key, context))?.count}`
        },
        drop: async (key, context) => {
          await counters.retire(key, context)
          return `${await counters.get(key, context)}`
        },
        read: async (context) => {
          const found: string[] = []
          for await (const key of counters.keys(context)) {
            found.push(`${key}=${(await counters.get(key, context))?.count}`)
          }
          return found.join(',')
        },
      }
    })
  })
}

async function openHost(path: string) {
  const db = await openNodeSqliteDatabase(path)
  const store = await openStore(sqliteBackend(db), BACKGROUND_CONTEXT)
  const host = createHost({ principal: { kind: 'test' }, store, onError: () => {} })
  let closed = false
  async function close() {
    if (closed) return
    closed = true
    await host.close(BACKGROUND_CONTEXT)
    await store.close(BACKGROUND_CONTEXT)
    await db.close()
  }
  onTestFinished(close)
  const staleWrites: ((context: Context) => Promise<void>)[] = []
  expect(
    (await host.load([{ name: 'probe', facet: probeFacet(staleWrites) }], BACKGROUND_CONTEXT))
      .failed,
  ).toEqual([])
  return {
    host,
    close,
    staleWrites,
    ref: await host.get(Probe, {}, BACKGROUND_CONTEXT),
  }
}

async function databasePath() {
  const dir = await mkdtemp(join(tmpdir(), 'araya-chord-keyed-'))
  onTestFinished(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  return join(dir, 'store.sqlite')
}

test('keyed document は key ごとに独立して保存され、開き直しても残る', async () => {
  const path = await databasePath()
  const first = await openHost(path)
  await first.ref.bump('a', BACKGROUND_CONTEXT)
  await first.ref.bump('a', BACKGROUND_CONTEXT)
  await first.ref.bump('b', BACKGROUND_CONTEXT)
  await first.close()

  const second = await openHost(path)
  expect(await second.ref.read(BACKGROUND_CONTEXT)).toBe('a=2,b=1')
  expect(await second.ref.drop('a', BACKGROUND_CONTEXT)).toBe('undefined')
  expect(await second.ref.read(BACKGROUND_CONTEXT)).toBe('b=1')
})

test('reload で取り除いた plugin の古い handle からは書き込めない', async () => {
  const path = await databasePath()
  const first = await openHost(path)
  await first.ref.bump('a', BACKGROUND_CONTEXT)
  await first.host.reload([], BACKGROUND_CONTEXT)

  await expect(first.staleWrites[0]?.(BACKGROUND_CONTEXT)).rejects.toMatchObject({
    code: 'released',
  })
  await first.close()

  expect(await (await openHost(path)).ref.read(BACKGROUND_CONTEXT)).toBe('a=1')
})
