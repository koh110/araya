import { expect, test } from 'vite-plus/test'

import { classifyLoopStall, LOOP_STALL_THRESHOLD_MS } from './stall.js'

const NOW = Date.parse('2026-12-26T14:00:00.000Z')

function started(minutesAgo: number) {
  return new Date(NOW - minutesAgo * 60_000).toISOString()
}

test('実行中で閾値未満なら active', () => {
  expect(classifyLoopStall({ status: 'injected', startedAt: started(1) }, NOW)).toEqual({
    kind: 'active',
    elapsedMs: 60_000,
  })
})

test('閾値ちょうどで stalled', () => {
  expect(
    classifyLoopStall(
      { status: 'injected', startedAt: started(LOOP_STALL_THRESHOLD_MS / 60_000) },
      NOW,
    ),
  ).toEqual({ kind: 'stalled', elapsedMs: LOOP_STALL_THRESHOLD_MS })
})

test('awaiting_verification は経過時間に関係なく判断待ち', () => {
  expect(
    classifyLoopStall({ status: 'awaiting_verification', startedAt: started(60) }, NOW),
  ).toEqual({ kind: 'awaiting_decision' })
})

test('blocked は理由を添えて停滞と区別する', () => {
  expect(
    classifyLoopStall(
      { status: 'blocked', startedAt: started(60), lastError: 'provider unavailable' },
      NOW,
    ),
  ).toEqual({ kind: 'blocked', reason: 'provider unavailable' })
})

test('failed は理由を添える', () => {
  expect(classifyLoopStall({ status: 'failed', lastError: 'boom' }, NOW)).toEqual({
    kind: 'failed',
    reason: 'boom',
  })
})

test('開始時刻が無い injected は unknown', () => {
  expect(classifyLoopStall({ status: 'injected' }, NOW)).toEqual({
    kind: 'unknown',
    reason: '開始時刻の記録なし',
  })
})

test('pending は配送待ち（開始していないだけ）', () => {
  expect(classifyLoopStall({ status: 'pending' }, NOW)).toEqual({ kind: 'waiting' })
})

test('未来の開始時刻・parse 不能は unknown', () => {
  expect(classifyLoopStall({ status: 'injected', startedAt: started(-1) }, NOW).kind).toBe(
    'unknown',
  )
  expect(classifyLoopStall({ status: 'injected', startedAt: 'not-a-date' }, NOW).kind).toBe(
    'unknown',
  )
})

test('thresholdMs を上書きできる', () => {
  expect(
    classifyLoopStall({ status: 'injected', startedAt: started(2), thresholdMs: 60_000 }, NOW),
  ).toEqual({ kind: 'stalled', elapsedMs: 120_000 })
})
