import { expect, test } from 'vite-plus/test'
import { openStore, sqliteBackend } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'

import {
  createChordMainIdentityStore,
  type ChordMainIdentityStore,
  type MainIdentity,
} from './identity.ts'

const IDENTITY: MainIdentity = {
  id: 'main-1',
  displayName: 'Main',
  createdAt: '2026-12-22T12:00:00.000Z',
}

async function openIdentityStore(): Promise<ChordMainIdentityStore> {
  const db = await openNodeSqliteDatabase(':memory:')
  const store = await openStore(sqliteBackend(db), BACKGROUND_CONTEXT)
  return createChordMainIdentityStore(store)
}

test('ChordMainIdentityStore: 未登録なら undefined、登録後は取得できる', async () => {
  const identities = await openIdentityStore()
  expect(await identities.get()).toBe(undefined)
  await identities.register(IDENTITY)
  expect(await identities.get()).toEqual(IDENTITY)
})

test('ChordMainIdentityStore: 再登録しても既存 Identity を作り直さない', async () => {
  const identities = await openIdentityStore()
  await identities.register(IDENTITY)
  const again = await identities.register({ ...IDENTITY, id: 'main-2', displayName: 'Other' })
  expect(again).toEqual(IDENTITY)
  expect(await identities.get()).toEqual(IDENTITY)
})
