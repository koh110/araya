import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'

import type { BoundedCommandOptions, BoundedProcessResult } from '../infrastructure/process.ts'
import type { LoopProposalContextInput } from './model.ts'
import {
  captureProposalContext,
  markProposalContextUnavailable,
  proposalContextSections,
  refreshProposalContext,
} from './proposal-context.ts'

const observedAt = '2026-12-15T09:00:00.000Z'
const updatedAt = '2026-12-14T10:30:00.000Z'
function identityRedact(text: string) {
  return text
}
const contextInput: LoopProposalContextInput = {
  questions: [
    {
      question: 'PR #187 の conflict を解消してよいですか？',
      items: [
        {
          label: 'PR #187',
          url: 'https://github.com/koh110/araya/pull/187',
          currentState: 'open issue list に存在',
        },
      ],
      choices: [
        { id: 'a', meaning: 'この PR を rebase して conflict を解消する' },
        { id: 'b', meaning: '変更せず author の対応を待つ' },
      ],
      ask: 'この判断が欲しい: PR #187 を rebase してよいか。',
      recommendation: null,
    },
  ],
}

test('captureProposalContext: PR の状態を GitHub から読み直し、初期状態として保存する', async () => {
  const commands: string[][] = []
  async function runCommand(
    command: string,
    args: readonly string[],
    _options: BoundedCommandOptions,
  ): Promise<BoundedProcessResult> {
    assert.equal(command, 'gh')
    commands.push([...args])
    return {
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify({
        state: 'OPEN',
        updatedAt,
        mergeStateStatus: 'CONFLICTING',
        mergedAt: null,
        isDraft: false,
        url: 'https://github.com/koh110/araya/pull/187',
      }),
      stderr: '',
      stdoutBytes: 0,
      stderrBytes: 0,
      terminationReason: undefined,
      terminationConfirmed: true,
    }
  }

  const context = await captureProposalContext(
    contextInput,
    { cwd: '/repo', runCommand, redact: identityRedact },
    Date.parse(observedAt),
  )

  assert.equal(commands.length, 1)
  assert.deepEqual(commands[0]?.slice(0, 3), ['pr', 'view', '187'])
  const question = context.questions[0]
  assert.ok(question)
  assert.equal(question.status, 'active')
  assert.equal(question.items[0]?.status, 'active')
  assert.equal(
    question.items[0]?.currentState,
    `OPEN・mergeStateStatus CONFLICTING・not draft・updatedAt ${updatedAt}`,
  )
  assert.equal(question.items[0]?.observedState, 'open issue list に存在')
  assert.notEqual(question.items[0]?.baselineKey, null)
  assert.equal(context.checkedAt, observedAt)
})

test('captureProposalContext: gh の秒精度の時刻でも active として扱いミリ秒へ正規化する', async () => {
  async function runCommand(): Promise<BoundedProcessResult> {
    return {
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify({
        state: 'OPEN',
        updatedAt: '2026-12-14T10:30:00Z',
        mergeStateStatus: 'CLEAN',
        mergedAt: null,
        isDraft: false,
        url: 'https://github.com/koh110/araya/pull/187',
      }),
      stderr: '',
      stdoutBytes: 0,
      stderrBytes: 0,
      terminationReason: undefined,
      terminationConfirmed: true,
    }
  }

  const context = await captureProposalContext(
    contextInput,
    { cwd: '/repo', runCommand, redact: identityRedact },
    Date.parse(observedAt),
  )

  const question = context.questions[0]
  assert.ok(question)
  assert.equal(question.status, 'active')
  assert.equal(
    question.items[0]?.currentState,
    'OPEN・mergeStateStatus CLEAN・not draft・updatedAt 2026-12-14T10:30:00.000Z',
  )
  assert.notEqual(question.items[0]?.baselineKey, null)
})

test('captureProposalContext: model 由来の判断文脈を永続化前に redact する', async () => {
  const marker = ['private', 'marker'].join('-')
  const baseQuestion = contextInput.questions[0]
  assert.ok(baseQuestion)
  const input: LoopProposalContextInput = {
    questions: [
      {
        ...baseQuestion,
        question: `question ${marker}`,
        items: baseQuestion.items.map((item) => {
          return {
            ...item,
            label: `label ${marker}`,
            currentState: `observed ${marker}`,
          }
        }),
        choices: baseQuestion.choices.map((choice) => {
          return {
            ...choice,
            meaning: `choice ${marker}`,
          }
        }),
        ask: `ask ${marker}`,
        recommendation: { choiceId: 'a', reason: `recommendation ${marker}` },
      },
    ],
  }
  const context = await captureProposalContext(
    input,
    {
      cwd: '/repo',
      runCommand: async () => {
        throw new Error('offline')
      },
      redact: (text) => {
        return text.replaceAll(marker, '[REDACTED]')
      },
    },
    Date.parse(observedAt),
  )
  const question = context.questions[0]
  assert.ok(question)
  assert.equal(question.question, 'question [REDACTED]')
  assert.equal(question.items[0]?.label, 'label [REDACTED]')
  assert.equal(question.items[0]?.observedState, 'observed [REDACTED]')
  assert.equal(question.choices[0]?.meaning, 'choice [REDACTED]')
  assert.equal(question.ask, 'ask [REDACTED]')
  assert.equal(question.recommendation?.reason, 'recommendation [REDACTED]')
})

test.each([
  {
    name: 'close 済み',
    finished: { state: 'CLOSED', mergedAt: null },
    expected: /^CLOSED・updatedAt /u,
  },
  {
    // gh は merge 済みの PR に CLOSED ではなく MERGED を返す
    name: 'merge 済み',
    finished: { state: 'MERGED', mergedAt: '2026-12-15T09:30:00Z' },
    expected: /^MERGED・mergedAt 2026-12-15T09:30:00\.000Z・updatedAt /u,
  },
])('refreshProposalContext: $name PR の質問を resolved にする', async ({ finished, expected }) => {
  const results = [
    {
      state: 'OPEN',
      updatedAt,
      mergeStateStatus: 'CONFLICTING',
      mergedAt: null,
      isDraft: false,
      url: 'https://github.com/koh110/araya/pull/187',
    },
    {
      ...finished,
      updatedAt: '2026-12-15T09:30:00.000Z',
      mergeStateStatus: 'UNKNOWN',
      isDraft: false,
      url: 'https://github.com/koh110/araya/pull/187',
    },
  ]
  async function runCommand(
    _command: string,
    _args: readonly string[],
    _options: BoundedCommandOptions,
  ): Promise<BoundedProcessResult> {
    const data = results.shift()
    assert.ok(data)
    const stdout = JSON.stringify(data)
    return {
      exitCode: 0,
      signal: null,
      stdout,
      stderr: '',
      stdoutBytes: Buffer.byteLength(stdout),
      stderrBytes: 0,
      terminationReason: undefined,
      terminationConfirmed: true,
    }
  }
  const commandContext = { cwd: '/repo', runCommand, redact: identityRedact }
  const initial = await captureProposalContext(contextInput, commandContext, Date.parse(observedAt))

  const refreshed = await refreshProposalContext(
    initial,
    commandContext,
    Date.parse('2026-12-15T09:31:00.000Z'),
  )

  assert.equal(refreshed.questions[0]?.status, 'resolved')
  assert.equal(refreshed.questions[0]?.items[0]?.status, 'resolved')
  assert.match(refreshed.questions[0]?.items[0]?.currentState ?? '', expected)
})

test('refreshProposalContext: 参照先を読めないときは有効性と最後に確認した状態を保持する', async () => {
  let attempt = 0
  async function runCommand(): Promise<BoundedProcessResult> {
    attempt += 1
    if (attempt > 1) {
      return {
        exitCode: 1,
        signal: null,
        stdout: '',
        stderr: 'private failure detail',
        stdoutBytes: 0,
        stderrBytes: 0,
        terminationReason: undefined,
        terminationConfirmed: true,
      }
    }
    const stdout = JSON.stringify({
      state: 'OPEN',
      updatedAt,
      mergeStateStatus: 'CONFLICTING',
      mergedAt: null,
      isDraft: false,
      url: 'https://github.com/koh110/araya/pull/187',
    })
    return {
      exitCode: 0,
      signal: null,
      stdout,
      stderr: '',
      stdoutBytes: Buffer.byteLength(stdout),
      stderrBytes: 0,
      terminationReason: undefined,
      terminationConfirmed: true,
    }
  }
  const commandContext = { cwd: '/repo', runCommand, redact: identityRedact }
  const initial = await captureProposalContext(contextInput, commandContext, Date.parse(observedAt))
  const initialItem = initial.questions[0]?.items[0]
  assert.ok(initialItem)

  const refreshed = await refreshProposalContext(
    initial,
    commandContext,
    Date.parse('2026-12-15T09:31:00.000Z'),
  )
  const question = refreshed.questions[0]
  const item = question?.items[0]
  assert.ok(question)
  assert.ok(item)
  assert.equal(question.status, 'active')
  assert.equal(question.statusReason, null)
  assert.equal(item.status, 'active')
  assert.equal(item.baselineKey, initialItem.baselineKey)
  assert.equal(item.currentState, initialItem.currentState)
  assert.equal(item.verification.status, 'unavailable')
  assert.equal(item.verification.failureCode, 'command_failed')
  assert.equal(item.verification.lastVerifiedAt, initialItem.verification.lastVerifiedAt)
})

test('captureProposalContext: GitHub Project item の URL と status を確認する', async () => {
  const baseQuestion = contextInput.questions[0]
  assert.ok(baseQuestion)
  const input: LoopProposalContextInput = {
    questions: [
      {
        ...baseQuestion,
        items: [
          {
            label: 'Project item PVTI_ab12',
            url: 'https://github.com/orgs/koh110/projects/42?itemId=PVTI_ab12',
            currentState: 'Review',
          },
        ],
      },
    ],
  }
  let commandArgs: readonly string[] = []
  const context = await captureProposalContext(
    input,
    {
      cwd: '/repo',
      redact: identityRedact,
      runCommand: async (command, args) => {
        assert.equal(command, 'gh')
        commandArgs = args
        const stdout = JSON.stringify({ items: [{ id: 'PVTI_ab12', status: 'In Progress' }] })
        return {
          exitCode: 0,
          signal: null,
          stdout,
          stderr: '',
          stdoutBytes: Buffer.byteLength(stdout),
          stderrBytes: 0,
          terminationReason: undefined,
          terminationConfirmed: true,
        }
      },
    },
    Date.parse(observedAt),
  )

  assert.deepEqual(commandArgs.slice(0, 5), ['project', 'item-list', '42', '--owner', 'koh110'])
  assert.equal(context.questions[0]?.status, 'active')
  assert.equal(context.questions[0]?.items[0]?.status, 'active')
  assert.equal(context.questions[0]?.items[0]?.currentState, 'board status: In Progress')
})

test('captureProposalContext: 未対応 memo URL は未確認として active のまま保持する', async () => {
  const baseQuestion = contextInput.questions[0]
  assert.ok(baseQuestion)
  const input: LoopProposalContextInput = {
    questions: [
      {
        ...baseQuestion,
        items: [
          {
            label: 'memo 42',
            url: 'https://notes.example.test/memos/42',
            currentState: '未アーカイブ',
          },
        ],
      },
    ],
  }
  let commandCount = 0
  const context = await captureProposalContext(
    input,
    {
      cwd: '/repo',
      redact: identityRedact,
      runCommand: async () => {
        commandCount += 1
        throw new Error('unsupported memo URL must not trigger a command')
      },
    },
    Date.parse(observedAt),
  )

  assert.equal(commandCount, 0)
  assert.equal(context.questions[0]?.status, 'active')
  assert.equal(context.questions[0]?.items[0]?.status, 'active')
  assert.equal(context.questions[0]?.items[0]?.verification.status, 'unsupported')
  assert.equal(context.questions[0]?.items[0]?.verification.failureCode, 'unsupported_reference')
  assert.ok(
    proposalContextSections(context)[0]?.lines.includes(
      '対象 URL: https://notes.example.test/memos/42',
    ),
  )
})

function ghResult(stdout: string, exitCode = 0): BoundedProcessResult {
  return {
    exitCode,
    signal: null,
    stdout,
    stderr: exitCode === 0 ? '' : 'network error',
    stdoutBytes: 0,
    stderrBytes: 0,
    terminationReason: undefined,
    terminationConfirmed: true,
  }
}

const openPr = JSON.stringify({
  state: 'OPEN',
  updatedAt,
  mergeStateStatus: 'CLEAN',
  mergedAt: null,
  isDraft: false,
  url: 'https://github.com/koh110/araya/pull/187',
})

test('gh の取得失敗は stale ではなく未検証として扱い、質問を無効にしない', async () => {
  async function failing() {
    return ghResult('', 1)
  }
  async function working() {
    return ghResult(openPr)
  }
  const initial = await captureProposalContext(
    contextInput,
    { cwd: '/repo', runCommand: failing, redact: identityRedact },
    Date.parse(observedAt),
  )

  assert.equal(initial.questions[0]?.status, 'active')
  assert.equal(initial.questions[0]?.items[0]?.status, 'active')
  assert.equal(initial.questions[0]?.items[0]?.baselineKey, null)
  assert.match(initial.questions[0]?.items[0]?.currentState ?? '', /未検証/u)

  // 基準の無い item は、取得が回復しても人間の確認前に新しい基準を採用しない
  const recovered = await refreshProposalContext(
    initial,
    { cwd: '/repo', runCommand: working, redact: identityRedact },
    Date.parse(observedAt) + 60_000,
  )
  assert.equal(recovered.questions[0]?.status, 'active')
  assert.equal(recovered.questions[0]?.items[0]?.baselineKey, null)
  assert.equal(recovered.questions[0]?.items[0]?.verification.status, 'review_required')

  const acknowledged = await refreshProposalContext(
    recovered,
    { cwd: '/repo', runCommand: working, redact: identityRedact },
    Date.parse(observedAt) + 90_000,
    { acknowledgeUnverified: true },
  )
  assert.notEqual(acknowledged.questions[0]?.items[0]?.baselineKey, null)
  assert.equal(acknowledged.questions[0]?.items[0]?.verification.status, 'verified')

  // 基準を持つ active な item は、後続の取得失敗でも stale にならない
  const refreshedFailing = await refreshProposalContext(
    acknowledged,
    { cwd: '/repo', runCommand: failing, redact: identityRedact },
    Date.parse(observedAt) + 120_000,
  )
  assert.equal(refreshedFailing.questions[0]?.status, 'active')
  assert.equal(
    refreshedFailing.questions[0]?.items[0]?.baselineKey,
    acknowledged.questions[0]?.items[0]?.baselineKey,
  )

  // 取得できて状態が変わっていれば、従来どおり stale になる
  const changed = await refreshProposalContext(
    acknowledged,
    {
      cwd: '/repo',
      runCommand: async () => {
        return ghResult(
          JSON.stringify({ ...JSON.parse(openPr), updatedAt: '2026-12-15T09:30:00.000Z' }),
        )
      },
      redact: identityRedact,
    },
    Date.parse(observedAt) + 180_000,
  )
  assert.equal(changed.questions[0]?.status, 'stale')
})

test('markProposalContextUnavailable: 例外時もstale理由と最後の確認値を保持する', async () => {
  const captured = await captureProposalContext(
    contextInput,
    {
      cwd: '/repo',
      redact: identityRedact,
      runCommand: async () => {
        throw new Error('offline')
      },
    },
    Date.parse(observedAt),
  )
  const priorQuestion = captured.questions[0]
  assert.ok(priorQuestion)
  const priorItem = priorQuestion.items[0]
  assert.ok(priorItem)
  const legacyStale = {
    ...captured,
    questions: [
      {
        ...priorQuestion,
        status: 'stale' as const,
        statusReason: '人間の確認が必要です',
        statusReasonCode: 'manual-review' as const,
        manuallyReviewedAt: null,
        items: [
          {
            ...priorItem,
            baselineKey: null,
            currentState: 'last known state',
            status: 'stale' as const,
            verification: {
              ...priorItem.verification,
              status: 'review_required' as const,
              lastVerifiedAt: null,
            },
          },
        ],
      },
    ],
  }

  const unavailable = markProposalContextUnavailable(
    legacyStale,
    Date.parse('2026-12-15T10:00:00.000Z'),
  )
  const question = unavailable.questions[0]
  const item = question?.items[0]
  assert.ok(question)
  assert.ok(item)
  assert.equal(question.status, 'stale')
  assert.equal(question.statusReasonCode, 'manual-review')
  assert.equal(item.status, 'stale')
  assert.equal(item.currentState, 'last known state')
  assert.equal(item.baselineKey, null)
  assert.equal(item.verification.status, 'unavailable')
  assert.equal(item.verification.lastVerifiedAt, null)
  assert.equal(item.verification.lastAttemptAt, '2026-12-15T10:00:00.000Z')
})
