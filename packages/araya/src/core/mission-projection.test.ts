import { expect, test } from 'vite-plus/test'

import type { Mission } from './mission.ts'
import {
  projectMission,
  projectMissionList,
  type MissionFreshness,
  type MissionManagement,
  type ProjectMissionInput,
} from './mission-projection.ts'
import type { Observation } from './runtime-port.ts'

const NOW = '2026-12-22T12:00:00.000Z'
const SOON = '2026-12-22T12:00:30.000Z'
const MUCH_LATER = '2026-12-22T13:00:00.000Z'

const INPUT: ProjectMissionInput = { observedAt: NOW, staleAfterMs: 60_000 }

function makeMission(overrides: Partial<Mission> = {}): Mission {
  return {
    id: 'mission-1',
    goalId: 'goal-1',
    objective: 'P1 縦切りを実装する',
    state: 'queued',
    revision: 1,
    targetKey: 'repo:araya#282',
    leaseExpiresAt: null,
    receipt: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  }
}

function makeObservation(overrides: Partial<Observation> = {}): Observation {
  return { accepted: true, settledAt: null, entryCount: 3, cursor: 'cursor-1', ...overrides }
}

test('receipt を持つ Mission は managed、無い Mission は observed_only', () => {
  const managed: MissionManagement = projectMission(
    makeMission({ receipt: { requestId: 'req-1', runtimeRef: 'ref-1', acceptedAt: NOW } }),
    makeObservation(),
    INPUT,
  ).managed
  expect(managed).toBe('managed')
  const observedOnly: MissionManagement = projectMission(
    makeMission(),
    makeObservation(),
    INPUT,
  ).managed
  expect(observedOnly).toBe('observed_only')
})

test('freshness の型は fresh/stale/unknown のみ', () => {
  const freshness: MissionFreshness = projectMission(
    makeMission(),
    makeObservation(),
    INPUT,
  ).freshness
  expect(['fresh', 'stale', 'unknown']).toContain(freshness)
})

test('観測が無ければ freshness は unknown、entryCount/cursor は null', () => {
  const projection = projectMission(makeMission(), undefined, INPUT)
  expect(projection.freshness).toBe('unknown')
  expect(projection.entryCount).toBeNull()
  expect(projection.cursor).toBeNull()
})

test('受付を確認できなければ freshness は unknown になり unknown フラグが立つ', () => {
  const projection = projectMission(makeMission(), makeObservation({ accepted: false }), INPUT)
  expect(projection.freshness).toBe('unknown')
  expect(projection.unknown).toBe(true)
})

test('updatedAt から staleAfterMs を超えた観測は stale', () => {
  const projection = projectMission(makeMission(), makeObservation(), {
    observedAt: MUCH_LATER,
    staleAfterMs: 60_000,
  })
  expect(projection.freshness).toBe('stale')
})

test('閾値内の観測は fresh', () => {
  const projection = projectMission(makeMission(), makeObservation(), {
    observedAt: SOON,
    staleAfterMs: 60_000,
  })
  expect(projection.freshness).toBe('fresh')
})

test('state が unknown の Mission は unknown フラグが立つ', () => {
  const projection = projectMission(makeMission({ state: 'unknown' }), makeObservation(), INPUT)
  expect(projection.unknown).toBe(true)
  expect(projection.state).toBe('unknown')
})

test('cursor は不透明なまま素通しし、entryCount を投影する', () => {
  const projection = projectMission(
    makeMission(),
    makeObservation({ entryCount: 42, cursor: 'opaque-cursor-xyz' }),
    INPUT,
  )
  expect(projection.cursor).toBe('opaque-cursor-xyz')
  expect(projection.entryCount).toBe(42)
})

test('投影は transcript・content・tool 引数/結果を含まない（metadata allowlist）', () => {
  const projection = projectMission(makeMission(), makeObservation(), INPUT)
  expect(Object.keys(projection).sort()).toEqual(
    [
      'cursor',
      'entryCount',
      'freshness',
      'goalId',
      'id',
      'leaseExpiresAt',
      'managed',
      'objective',
      'receipt',
      'revision',
      'state',
      'targetKey',
      'unknown',
      'updatedAt',
    ].sort(),
  )
})

test('純粋関数: 同じ入力で同じ出力、入力を変異させない', () => {
  const mission = makeMission()
  const observation = makeObservation()
  const first = projectMission(mission, observation, INPUT)
  const second = projectMission(mission, observation, INPUT)
  expect(first).toEqual(second)
  expect(mission).toEqual(makeMission())
  expect(observation).toEqual(makeObservation())
})

test('一覧投影は limit で切り捨て、truncated を示す', () => {
  const missions = [
    makeMission({ id: 'm-1' }),
    makeMission({ id: 'm-2' }),
    makeMission({ id: 'm-3' }),
  ]
  const observations = new Map<string, Observation>([['m-2', makeObservation()]])
  const list = projectMissionList(missions, observations, INPUT, 2)
  expect(list.total).toBe(3)
  expect(list.truncated).toBe(true)
  expect(
    list.items.map((item) => {
      return item.id
    }),
  ).toEqual(['m-1', 'm-2'])
  expect(list.items[1]?.entryCount).toBe(3)
  expect(list.items[0]?.entryCount).toBeNull()
})

test('一覧投影は limit 以内なら truncated は false', () => {
  const list = projectMissionList([makeMission()], new Map(), INPUT, 10)
  expect(list.total).toBe(1)
  expect(list.truncated).toBe(false)
  expect(list.items).toHaveLength(1)
})

test('adversarial: 入力に混入した transcript・tool 引数・reasoning・secret は投影に漏れない', () => {
  const secret = 'LEAK-MARKER-SECRET'
  const transcript = 'LEAK-MARKER-TRANSCRIPT'
  const mission = Object.assign(makeMission(), {
    receipt: Object.assign(
      { requestId: 'req-1', runtimeRef: 'ref-1', acceptedAt: NOW },
      { transcript, secret },
    ),
    transcript,
    toolArgs: { command: 'LEAK-MARKER-TOOLARGS' },
    reasoning: 'LEAK-MARKER-REASONING',
    systemPrompt: 'LEAK-MARKER-SYSTEM',
    secret,
  })
  const observation = Object.assign(makeObservation(), {
    transcript,
    toolResult: 'LEAK-MARKER-TOOLRESULT',
    secret,
  })
  const serialized = JSON.stringify(projectMission(mission, observation, INPUT))
  expect(serialized).not.toContain(secret)
  expect(serialized).not.toContain(transcript)
  expect(serialized).not.toContain('LEAK-MARKER-TOOLARGS')
  expect(serialized).not.toContain('LEAK-MARKER-REASONING')
  expect(serialized).not.toContain('LEAK-MARKER-SYSTEM')
  expect(serialized).not.toContain('LEAK-MARKER-TOOLRESULT')
})

test('receipt は allowlist の 3 フィールドだけをコピーする', () => {
  const projection = projectMission(
    makeMission({
      receipt: Object.assign(
        { requestId: 'req-1', runtimeRef: 'ref-1', acceptedAt: NOW },
        { extra: 'LEAK-MARKER-EXTRA' },
      ),
    }),
    makeObservation(),
    INPUT,
  )
  expect(Object.keys(projection.receipt ?? {}).sort()).toEqual([
    'acceptedAt',
    'requestId',
    'runtimeRef',
  ])
  expect(JSON.stringify(projection)).not.toContain('LEAK-MARKER-EXTRA')
})

test('一覧投影は重複 id を最初の出現だけに dedupe し、入力順を保つ', () => {
  const missions = [
    makeMission({ id: 'm-1', revision: 1 }),
    makeMission({ id: 'm-2' }),
    makeMission({ id: 'm-1', revision: 99 }),
  ]
  const list = projectMissionList(missions, new Map(), INPUT, 10)
  expect(list.total).toBe(2)
  expect(
    list.items.map((item) => {
      return item.id
    }),
  ).toEqual(['m-1', 'm-2'])
  expect(list.items[0]?.revision).toBe(1)
})
