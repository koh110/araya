import { expect, test } from 'vite-plus/test'
import { classifySessionState, DEFAULT_THRESHOLDS } from '../shared/core/classify.ts'

const NOW = 1_000_000_000_000

test('running/pending/completing task があれば running', () => {
  for (const status of ['pending', 'running', 'completing']) {
    expect(classifySessionState({ taskStatuses: [status], lastActivityAt: null, now: NOW })).toBe(
      'running',
    )
  }
})

test('waiting/sleeping task があれば waiting (running task が無く)', () => {
  for (const status of ['waiting', 'sleeping']) {
    expect(classifySessionState({ taskStatuses: [status], lastActivityAt: null, now: NOW })).toBe(
      'waiting',
    )
  }
})

test('running task と waiting task が混在していても running が勝つ', () => {
  expect(
    classifySessionState({ taskStatuses: ['waiting', 'running'], lastActivityAt: null, now: NOW }),
  ).toBe('running')
})

test('task が無くても activeWindow 内の活動なら running', () => {
  expect(
    classifySessionState({
      taskStatuses: [],
      lastActivityAt: NOW - DEFAULT_THRESHOLDS.activeWindowMs + 1_000,
      now: NOW,
    }),
  ).toBe('running')
})

test('task が無く、活動も古いなら idle', () => {
  expect(
    classifySessionState({ taskStatuses: [], lastActivityAt: NOW - 1_000_000, now: NOW }),
  ).toBe('idle')
})

test('全 task が terminal で活動が idleWindow 超なら finished', () => {
  expect(
    classifySessionState({
      taskStatuses: ['terminal', 'terminal'],
      lastActivityAt: NOW - DEFAULT_THRESHOLDS.idleWindowMs,
      now: NOW,
    }),
  ).toBe('finished')
})

test('全 task が terminal でも活動が recent なら idle (ちょうど終わった)', () => {
  expect(
    classifySessionState({ taskStatuses: ['terminal'], lastActivityAt: NOW - 10_000, now: NOW }),
  ).toBe('idle')
})

test('terminal task があり活動時刻不明なら finished', () => {
  expect(classifySessionState({ taskStatuses: ['terminal'], lastActivityAt: null, now: NOW })).toBe(
    'finished',
  )
})

test('境界値: activeWindow きっかり後は running にならない', () => {
  expect(
    classifySessionState({
      taskStatuses: [],
      lastActivityAt: NOW - DEFAULT_THRESHOLDS.activeWindowMs,
      now: NOW,
    }),
  ).toBe('idle')
})
