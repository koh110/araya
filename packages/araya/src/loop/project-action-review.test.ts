import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'

import { readProjectActionSource, parseProjectActionReview } from './project-action-review.ts'
import type { BoundedCommandOptions, BoundedProcessResult } from '../infrastructure/process.ts'

const ISSUE_URL = 'https://github.com/example/repo/issues/55'

function ghResult(stdout: string, exitCode: number | null = 0): BoundedProcessResult {
  return {
    exitCode,
    signal: null,
    stdout,
    stderr: '',
    stdoutBytes: Buffer.byteLength(stdout),
    stderrBytes: 0,
    terminationReason: undefined,
    terminationConfirmed: false,
  }
}

const ISSUE = {
  url: ISSUE_URL,
  state: 'OPEN',
  title: '設計を確認する',
  body: '設計済み',
  updatedAt: '2026-12-28T06:48:57Z',
  comments: [
    { id: 'IC_1', body: '矢印の扱いを決める必要がある', createdAt: '2026-12-28T06:48:57Z' },
  ],
}

test('Project 作業のsource取得は対象URLを検証し、時間・出力上限を持つ', async () => {
  let calls = 0
  const result = await readProjectActionSource(ISSUE_URL, {
    cwd: '/tmp',
    runCommand: async (
      command: string,
      args: readonly string[],
      options: BoundedCommandOptions,
    ) => {
      calls += 1
      assert.equal(command, 'gh')
      assert.deepEqual(args.slice(0, 3), ['issue', 'view', ISSUE_URL])
      assert.ok((options.timeoutMs ?? 0) > 0)
      assert.ok((options.stdout?.limitBytes ?? 0) <= 512 * 1024)
      return ghResult(JSON.stringify(ISSUE))
    },
  })
  assert.equal(calls, 1)
  assert.equal(result.kind, 'ready')
  if (result.kind !== 'ready') return
  assert.equal(result.source.url, ISSUE_URL)
  assert.match(result.source.comments[0]?.body ?? '', /矢印/u)
  assert.match(result.source.revision, /^[0-9a-f]{32}$/u)

  assert.deepEqual(
    await readProjectActionSource('https://example.com/other', {
      cwd: '/tmp',
      runCommand: async () => {
        throw new Error('不正URLで外部コマンドを呼ばない')
      },
    }),
    { kind: 'unavailable', code: 'invalid_url' },
  )
})

test('閉じた項目・source取得失敗・不一致は作業を開始させない', async () => {
  const ctx = (response: BoundedProcessResult) => {
    return {
      cwd: '/tmp',
      runCommand: async () => {
        return response
      },
    }
  }
  assert.deepEqual(
    await readProjectActionSource(
      ISSUE_URL,
      ctx(
        ghResult(
          JSON.stringify({
            ...ISSUE,
            state: 'CLOSED',
          }),
        ),
      ),
    ),
    { kind: 'closed' },
  )
  assert.deepEqual(await readProjectActionSource(ISSUE_URL, ctx(ghResult('', 1))), {
    kind: 'unavailable',
    code: 'command_failed',
  })
  assert.deepEqual(
    await readProjectActionSource(
      ISSUE_URL,
      ctx(
        ghResult(
          JSON.stringify({
            ...ISSUE,
            url: 'https://github.com/koh110/other/issues/55',
          }),
        ),
      ),
    ),
    { kind: 'unavailable', code: 'invalid_response' },
  )
})

test('Project の確認結果は構造化された具体的な質問だけを判断として扱う', () => {
  assert.equal(
    parseProjectActionReview(
      JSON.stringify({
        decision: 'ask_human',
        reason: '製品での向きの扱いが未決',
        question: {
          ask: '製品での絞り込み時に矢印を認めますか？',
          context: '表示規則の選択が必要です',
          choices: [
            { id: 'yes', label: '認める', meaning: '矢印の表示を許可する' },
            { id: 'no', label: '認めない', meaning: '矢印の表示を禁止する' },
          ],
        },
      }),
    )?.decision,
    'ask_human',
  )
  assert.equal(parseProjectActionReview('矢印の扱いを聞くべきです'), null)
  assert.equal(
    parseProjectActionReview(
      JSON.stringify({
        decision: 'ask_human',
        reason: '未決',
        question: null,
      }),
    ),
    null,
  )
  assert.equal(
    parseProjectActionReview(
      JSON.stringify({
        decision: 'work',
        reason: '作業可能',
        task: '',
      }),
    ),
    null,
  )
  assert.deepEqual(
    parseProjectActionReview(
      JSON.stringify({
        decision: 'work',
        reason: '残件の確認を進める',
        task: 'Issue の残件を確認する',
      }),
    ),
    { decision: 'work', reason: '残件の確認を進める', task: 'Issue の残件を確認する' },
  )
  assert.deepEqual(
    parseProjectActionReview(
      JSON.stringify({
        decision: 'nothing',
        reason: '進める作業はない',
      }),
    ),
    { decision: 'nothing', reason: '進める作業はない' },
  )
})
