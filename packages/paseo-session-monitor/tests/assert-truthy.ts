import { expect } from 'vite-plus/test'

/**
 * `node:assert/strict` の `assert.ok` 相当の型ガード付きアサーション。
 * `expect(...).toBeTruthy()` と異なり、成功後に値が truthy であることが
 * 型レベルで保証される（`asserts value`）。
 */
export function assertTruthy<T>(value: T): asserts value {
  expect(value).toBeTruthy()
}
