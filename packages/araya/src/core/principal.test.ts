import { expect, test } from 'vite-plus/test'

import { authorizeAction, type Principal, type PrincipalKind } from './principal.ts'

const HUMAN_KIND: PrincipalKind = 'human'
const HUMAN: Principal = { id: 'human-1', kind: HUMAN_KIND, scopes: [] }
const HOOT: Principal = { id: 'hoot-1', kind: 'hoot', scopes: ['repo:araya'] }
const SYSTEM: Principal = { id: 'system-1', kind: 'system', scopes: [] }

test('authorizeAction: 承認と自己改善の適用は人間だけ', () => {
  expect(authorizeAction(HUMAN, 'decision:answer')).toEqual({ ok: true })
  expect(authorizeAction(HOOT, 'decision:answer')).toEqual({ ok: false, reason: 'forbidden' })
  expect(authorizeAction(HUMAN, 'self-improvement:apply')).toEqual({ ok: true })
  expect(authorizeAction(HOOT, 'self-improvement:apply')).toEqual({
    ok: false,
    reason: 'forbidden',
  })
})

test('authorizeAction: hoot の dispatch は委任 scope 内の targetKey のみ', () => {
  expect(authorizeAction(HOOT, 'mission:dispatch', 'repo:araya')).toEqual({ ok: true })
  expect(authorizeAction(HOOT, 'mission:dispatch', 'repo:other')).toEqual({
    ok: false,
    reason: 'out_of_scope',
  })
  expect(authorizeAction(SYSTEM, 'mission:dispatch', 'repo:araya')).toEqual({
    ok: false,
    reason: 'forbidden',
  })
  expect(authorizeAction(HUMAN, 'mission:dispatch', 'repo:other')).toEqual({ ok: true })
})

test('authorizeAction: cancel は system 以外が可能', () => {
  expect(authorizeAction(HOOT, 'mission:cancel')).toEqual({ ok: true })
  expect(authorizeAction(SYSTEM, 'mission:cancel')).toEqual({ ok: false, reason: 'forbidden' })
})
