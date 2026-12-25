import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'

import {
  createFallbackEvidence,
  type ProviderFailureClassification,
  type ProviderFailureKind,
} from './fallback-evidence.ts'

test('HTTP の status と構造化 error code だけで fallback を判断する', async () => {
  const evidence = createFallbackEvidence(async () => {
    return new Response(
      JSON.stringify({ error: { code: 'model_not_found', message: 'ignored' } }),
      {
        status: 404,
        headers: { 'content-type': 'application/json' },
      },
    )
  })
  const response = await evidence.fetch('https://example.invalid')
  assert.equal(response.status, 404)
  assert.equal(evidence.shouldFallback(), true)
  assert.equal((await response.json()).error.code, 'model_not_found')
})

test('400 の本文や通信例外の message は判断に使わない', async () => {
  const evidence = createFallbackEvidence(async () => {
    return new Response(
      JSON.stringify({ error: { code: 'invalid_request_error', message: 'rate limit 429' } }),
      { status: 400, headers: { 'content-type': 'application/json' } },
    )
  })
  await evidence.fetch('https://example.invalid')
  assert.equal(evidence.shouldFallback(), false)
  const unknown = createFallbackEvidence(async () => {
    throw new Error('HTTP 429 rate limit')
  })
  await assert.rejects(unknown.fetch('https://example.invalid'))
  assert.equal(unknown.shouldFallback(), false)
})

test('classify は 429 を quota とし Retry-After（秒）を取り出す', async () => {
  const evidence = createFallbackEvidence(async () => {
    return new Response('', { status: 429, headers: { 'retry-after': '30' } })
  })
  await evidence.fetch('https://example.invalid')
  assert.deepEqual(evidence.classify(), { kind: 'quota', status: 429, retryAfterMs: 30_000 })
})

test('classify は Retry-After の HTTP 日付と不正値を扱う', async () => {
  const future = new Date(Date.now() + 10_000).toUTCString()
  const dated = createFallbackEvidence(async () => {
    return new Response('', { status: 503, headers: { 'retry-after': future } })
  })
  await dated.fetch('https://example.invalid')
  const classified: ProviderFailureClassification = dated.classify()
  const kind: ProviderFailureKind = classified.kind
  assert.equal(kind, 'transient')
  assert.ok(
    classified.retryAfterMs !== undefined &&
      classified.retryAfterMs > 5_000 &&
      classified.retryAfterMs <= 10_000,
  )
  const invalid = createFallbackEvidence(async () => {
    return new Response('', { status: 503, headers: { 'retry-after': 'soon' } })
  })
  await invalid.fetch('https://example.invalid')
  assert.equal(invalid.classify().retryAfterMs, undefined)
})

test('classify は認証失敗を unusable、model 不在を unfit、AbortError を aborted とする', async () => {
  const unauthorized = createFallbackEvidence(async () => {
    return new Response('', { status: 401 })
  })
  await unauthorized.fetch('https://example.invalid')
  assert.deepEqual(unauthorized.classify(), { kind: 'unusable', status: 401 })
  // shouldFallback の既存判定は変えない（第1段階は分類の追加のみ）
  assert.equal(unauthorized.shouldFallback(), true)
  const unfit = createFallbackEvidence(async () => {
    return new Response(JSON.stringify({ error: { code: 'model_not_found' } }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    })
  })
  await unfit.fetch('https://example.invalid')
  assert.deepEqual(unfit.classify(), { kind: 'unfit', status: 404, code: 'model_not_found' })
  const abort = createFallbackEvidence(async () => {
    const error = new Error('aborted')
    error.name = 'AbortError'
    throw error
  })
  await assert.rejects(abort.fetch('https://example.invalid'))
  assert.deepEqual(abort.classify(), { kind: 'aborted' })
})

test('classify は 400 を failed、観測なしを unknown とする', async () => {
  const badRequest = createFallbackEvidence(async () => {
    return new Response('', { status: 400 })
  })
  await badRequest.fetch('https://example.invalid')
  assert.deepEqual(badRequest.classify(), { kind: 'failed', status: 400 })
  assert.deepEqual(
    createFallbackEvidence(async () => {
      return new Response('')
    }).classify(),
    {
      kind: 'unknown',
    },
  )
})

test('ネットワークの構造化 code と HTTP 429 を判断に使う', async () => {
  const network = createFallbackEvidence(async () => {
    throw Object.assign(new Error('x'), { cause: { code: 'ECONNREFUSED' } })
  })
  await assert.rejects(network.fetch('https://example.invalid'))
  assert.equal(network.shouldFallback(), true)
  const rateLimit = createFallbackEvidence(async () => {
    return new Response('', { status: 429 })
  })
  await rateLimit.fetch('https://example.invalid')
  assert.equal(rateLimit.shouldFallback(), true)
})
