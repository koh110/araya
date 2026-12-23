import assert from 'node:assert/strict'
import { describe, it } from 'vite-plus/test'

import { authorizeAction, type Principal, type PrincipalKind } from './principal.ts'

const HUMAN_KIND: PrincipalKind = 'human'
const HUMAN: Principal = { id: 'human-1', kind: HUMAN_KIND, scopes: [] }
const HOOT: Principal = { id: 'hoot-1', kind: 'hoot', scopes: ['repo:araya'] }
const SYSTEM: Principal = { id: 'system-1', kind: 'system', scopes: [] }

describe('authorizeAction', () => {
  it('承認と自己改善の適用は人間だけ', () => {
    assert.deepEqual(authorizeAction(HUMAN, 'decision:answer'), { ok: true })
    assert.deepEqual(authorizeAction(HOOT, 'decision:answer'), { ok: false, reason: 'forbidden' })
    assert.deepEqual(authorizeAction(HUMAN, 'self-improvement:apply'), { ok: true })
    assert.deepEqual(authorizeAction(HOOT, 'self-improvement:apply'), { ok: false, reason: 'forbidden' })
  })

  it('hoot の dispatch は委任 scope 内の targetKey のみ', () => {
    assert.deepEqual(authorizeAction(HOOT, 'mission:dispatch', 'repo:araya'), { ok: true })
    assert.deepEqual(authorizeAction(HOOT, 'mission:dispatch', 'repo:other'), { ok: false, reason: 'out_of_scope' })
    assert.deepEqual(authorizeAction(SYSTEM, 'mission:dispatch', 'repo:araya'), { ok: false, reason: 'forbidden' })
    assert.deepEqual(authorizeAction(HUMAN, 'mission:dispatch', 'repo:other'), { ok: true })
  })

  it('cancel は system 以外が可能', () => {
    assert.deepEqual(authorizeAction(HOOT, 'mission:cancel'), { ok: true })
    assert.deepEqual(authorizeAction(SYSTEM, 'mission:cancel'), { ok: false, reason: 'forbidden' })
  })
})
