const RETRYABLE_STATUS = new Set([401, 403, 408, 425, 429, 500, 502, 503, 504])
const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EHOSTUNREACH',
])
const MODEL_CODES = new Set(['model_not_found', 'model_not_loaded', 'model_unavailable'])

/**
 * Provider 失敗の構造化された種別。#216 の第1段階: 観測事実を分類するだけであり、
 * cooldown / failback の policy はここでは決めない。
 */
export type ProviderFailureKind =
  | 'quota'
  | 'transient'
  | 'unusable'
  | 'unfit'
  | 'aborted'
  | 'failed'
  | 'unknown'

export type ProviderFailureClassification = {
  kind: ProviderFailureKind
  /** HTTP ステータスが観測できた場合のみ */
  status?: number
  /** 構造化 error code（本文の message は使わない） */
  code?: string
  /** Retry-After ヘッダから得た待機時間（ミリ秒）。指定が無い・不正な場合は undefined */
  retryAfterMs?: number
}

function parseRetryAfterMs(header: string | null, now: number) {
  if (header === undefined || header === null || header === '') return undefined
  if (/^\d+$/.test(header.trim())) return Number(header.trim()) * 1000
  const date = Date.parse(header)
  if (Number.isNaN(date)) return undefined
  return Math.max(0, date - now)
}

function isAbortError(value: unknown) {
  if (typeof value !== 'object' || value === null) return false
  return Reflect.get(value, 'name') === 'AbortError' || codeOf(value) === 'ABORT_ERR'
}

function codeOf(value: unknown) {
  if (typeof value !== 'object' || value === null) return undefined
  const code: unknown = Reflect.get(value, 'code')
  return typeof code === 'string' ? code : undefined
}

async function readErrorCode(response: Response) {
  if (!response.body || !response.headers.get('content-type')?.includes('json')) return undefined
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let size = 0
  // 応答が終わらない場合に備え、読み取りは時間で打ち切る
  async function readCodeUntil(timer: NodeJS.Timeout) {
    try {
      while (true) {
        const chunk = await reader.read()
        if (chunk.done) break
        size += chunk.value.byteLength
        if (size > 65536) return undefined
        text += decoder.decode(chunk.value, { stream: true })
      }
      const payload: unknown = JSON.parse(text + decoder.decode())
      if (typeof payload !== 'object' || payload === null) return undefined
      return codeOf(Reflect.get(payload, 'error'))
    } catch {
      return undefined
    } finally {
      clearTimeout(timer)
      void reader.cancel().catch(() => {})
    }
  }
  return readCodeUntil(
    setTimeout(() => {
      void reader.cancel().catch(() => {})
    }, 500),
  )
}

export function createFallbackEvidence(originalFetch: typeof fetch) {
  let status: number | undefined
  let code: string | undefined
  let networkCode: string | undefined
  let retryAfterMs: number | undefined
  let aborted = false
  async function observedFetch(...[input, init]: Parameters<typeof fetch>) {
    status = undefined
    code = undefined
    networkCode = undefined
    retryAfterMs = undefined
    aborted = false
    try {
      const response = await originalFetch(input, init)
      status = response.status
      retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'), Date.now())
      if (status === 404) code = await readErrorCode(response.clone())
      return response
    } catch (error) {
      const cause =
        typeof error === 'object' && error !== null ? Reflect.get(error, 'cause') : undefined
      networkCode = codeOf(error) ?? codeOf(cause)
      aborted = isAbortError(error) || isAbortError(cause)
      throw error
    }
  }
  return {
    fetch: observedFetch satisfies typeof fetch,
    recordStatus(value: number) {
      status = value
    },
    recordFailure(value: unknown) {
      if (typeof value !== 'object' || value === null) return
      const candidate: unknown = Reflect.get(value, 'status') ?? Reflect.get(value, 'statusCode')
      if (typeof candidate === 'number') status = candidate
      code = codeOf(value)
      const cause: unknown = Reflect.get(value, 'cause')
      networkCode = codeOf(cause) ?? code
      aborted = isAbortError(value) || isAbortError(cause)
    },
    /**
     * 観測した失敗を種別へ分類する。`shouldFallback` の判定は変えず、
     * route health / failback の policy が後段で参照できる観測事実だけを返す。
     */
    classify() {
      const base: Omit<ProviderFailureClassification, 'kind'> = {
        ...(status !== undefined ? { status } : {}),
        ...(code !== undefined ? { code } : {}),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      }
      function classified(kind: ProviderFailureKind) {
        return { ...base, kind }
      }
      if (aborted) return classified('aborted')
      if (status === 429) return classified('quota')
      if (status === 401 || status === 403) return classified('unusable')
      if (status === 404 && code !== undefined && MODEL_CODES.has(code)) return classified('unfit')
      if (
        (status !== undefined && RETRYABLE_STATUS.has(status)) ||
        (status === undefined && networkCode !== undefined && NETWORK_CODES.has(networkCode))
      )
        return classified('transient')
      if (status !== undefined || networkCode !== undefined) return classified('failed')
      return classified('unknown')
    },
    shouldFallback() {
      return (
        (status !== undefined && RETRYABLE_STATUS.has(status)) ||
        (status === 404 && code !== undefined && MODEL_CODES.has(code)) ||
        (status === undefined && networkCode !== undefined && NETWORK_CODES.has(networkCode))
      )
    },
  }
}
