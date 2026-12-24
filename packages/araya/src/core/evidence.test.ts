import { expect, test } from 'vite-plus/test'
import { openStore, sqliteBackend } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'

import { assessEvidence, createChordEvidenceStore, type Evidence } from './evidence.ts'

const TARGET = { requirement: 'tests pass', fingerprint: 'sha-2' }

function makeEvidence(overrides: Partial<Evidence> = {}): Evidence {
  return {
    id: 'ev-1',
    missionId: 'mission-1',
    requirement: 'tests pass',
    fingerprint: 'sha-2',
    verifier: 'ci',
    result: 'pass',
    checkedAt: '2026-12-22T12:00:00.000Z',
    artifactRefs: ['run:1'],
    ...overrides,
  }
}

test('assessEvidence: 現在の fingerprint の最新結果を使い、古い pass は stale', () => {
  const latestFail = makeEvidence({
    id: 'ev-2',
    result: 'fail',
    checkedAt: '2026-12-22T13:00:00.000Z',
  })

  expect(assessEvidence([latestFail, makeEvidence()], TARGET)).toBe('fail')
  expect(assessEvidence([makeEvidence({ fingerprint: 'sha-1' })], TARGET)).toBe('stale')
  expect(assessEvidence([makeEvidence({ requirement: 'lint' })], TARGET)).toBe('missing')
})

test('EvidenceStore: 追記専用で、同じ id の再送は最初の記録を残す', async () => {
  const db = await openNodeSqliteDatabase(':memory:')
  const evidence = createChordEvidenceStore(await openStore(sqliteBackend(db), BACKGROUND_CONTEXT))

  await evidence.append(makeEvidence())
  await evidence.append(makeEvidence({ result: 'fail' }))

  expect(await evidence.listByMission('mission-1')).toEqual([makeEvidence()])
})
