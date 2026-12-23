import { assertTruthy } from './assert-truthy.ts'
import { readFileSync } from 'node:fs'
import { expect, test } from 'vite-plus/test'
import { fileURLToPath } from 'node:url'
import { dailyModelRunLimitLabel } from '../shared/core/loop-run-limit-display.ts'

test('Loop model run 上限は0を制限なし、有限値を回数、不明値を不明と表示する', () => {
  expect(dailyModelRunLimitLabel(0)).toBe('制限なし')
  expect(dailyModelRunLimitLabel(1)).toBe('1回')
  expect(dailyModelRunLimitLabel(12)).toBe('12回')
  expect(dailyModelRunLimitLabel(null)).toBe('不明')
})

test('Paseo Loop overviewが共有の上限表示を使う', () => {
  const clientPath = fileURLToPath(new URL('../client/araya-home.tsx', import.meta.url))
  const source = readFileSync(clientPath, 'utf8')

  assertTruthy(
    source.includes(
      '1日あたり上限 {dailyModelRunLimitLabel(overview.settings.maxRunsPerDay)} · 観測',
    ),
  )
})
