import { expect, test } from 'vite-plus/test'
import { staleDataWarning } from '../client/query-status.ts'

test('warns when a background refresh fails while cached data remains', () => {
  expect(staleDataWarning({ enabled: true }, true)).toBe(
    'Loop の最新状態を取得できませんでした。表示中の情報は前回取得時点です。',
  )
})

test('does not call a first-load failure stale data', () => {
  expect(staleDataWarning(null, true)).toBe(null)
  expect(staleDataWarning(undefined, true)).toBe(null)
})

test('does not warn when the latest refresh succeeded', () => {
  expect(staleDataWarning({ enabled: true }, false)).toBe(null)
})
