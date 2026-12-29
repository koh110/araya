import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'

import type { BoundedCommandOptions, BoundedProcessResult } from '../infrastructure/process.ts'
import { maskNonexistentReferences, UNVERIFIED_REFERENCE_NOTICE } from './reference-guard.ts'

function result(exitCode: number, stdout: string, stderr = '') {
  return {
    exitCode,
    signal: null,
    stdout,
    stderr,
    stdoutBytes: 0,
    stderrBytes: 0,
    terminationReason: undefined,
    terminationConfirmed: true,
  } satisfies BoundedProcessResult
}

function runnerOf(existing: Record<string, string[]>, failing: readonly string[] = []) {
  const calls: string[] = []

  return {
    calls,
    runCommand: async (
      _command: string,
      args: readonly string[],
      _options: BoundedCommandOptions,
    ) => {
      const path = args[1] ?? ''
      calls.push(path)
      const matched = /^repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/u.exec(path)
      const number = matched?.[2] ?? ''

      if (failing.includes(path)) {
        return result(1, '', 'gh: error connecting to api.github.com')
      }

      return existing[matched?.[1] ?? '']?.includes(number)
        ? result(0, `${number}\n`)
        : result(1, '', 'gh: Not Found (HTTP 404)')
    },
  }
}

const ctx = { cwd: '/repo', timeoutMs: 1000 }

test('reference guard: どの repository にも存在しない番号だけを除外する', async () => {
  const masked = await maskNonexistentReferences(
    '#214 は進行中。#225 は CI 未検証のため対象外。#3 も同様',
    ['koh110/araya', 'koh110/memo'],
    {
      ...ctx,
      runCommand: runnerOf({ 'koh110/araya': ['214'], 'koh110/memo': ['3'] }).runCommand,
    },
  )

  assert.equal(
    masked.text,
    `#214 は進行中。${UNVERIFIED_REFERENCE_NOTICE} は CI 未検証のため対象外。#3 も同様`,
  )
  assert.deepEqual(masked.masked, ['#225'])
})

test('reference guard: 取得失敗は存在しないと断定せず、番号を残す', async () => {
  const masked = await maskNonexistentReferences('#9 を確認', ['koh110/araya'], {
    ...ctx,
    runCommand: runnerOf({}, ['repos/koh110/araya/issues/9']).runCommand,
  })

  assert.equal(masked.text, '#9 を確認')
  assert.deepEqual(masked.masked, [])
})

test('reference guard: repository か番号が無ければ gh を呼ばない', async () => {
  const runner = runnerOf({})

  assert.deepEqual(
    await maskNonexistentReferences('#1', [], { ...ctx, runCommand: runner.runCommand }),
    { text: '#1', masked: [] },
  )
  assert.deepEqual(
    await maskNonexistentReferences('番号なし abc#1 色 #fff', ['koh110/araya'], {
      ...ctx,
      runCommand: runner.runCommand,
    }),
    { text: '番号なし abc#1 色 #fff', masked: [] },
  )
  assert.equal(runner.calls.length, 0)
})
