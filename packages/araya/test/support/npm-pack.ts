import assert from 'node:assert/strict'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * `npm pack --json` の出力から、作った package 1 件の記録を取り出す。
 * npm 11 までは配列、npm 12 からは package 名を key にした object で返る。1 件ごとの中身は同じ。
 */
export function parsePackedPackage(stdout: string) {
  const metadata: unknown = JSON.parse(stdout)
  assert.ok(typeof metadata === 'object' && metadata !== null, 'npm pack metadata が不正')
  const packages: unknown[] = Object.values(metadata)
  assert.equal(packages.length, 1, 'npm pack metadata の package が 1 件ではない')
  const packedPackage = packages[0]
  assert.ok(isRecord(packedPackage), 'npm pack metadata が不正')
  const { filename, files } = packedPackage

  if (typeof filename !== 'string') {
    throw new Error('npm pack metadata の filename が不正')
  }

  return { filename, files }
}
