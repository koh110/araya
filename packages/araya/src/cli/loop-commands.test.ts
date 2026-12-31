import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { loopSubcommandHelp, parseLoopArguments, runLoopCommand } from './loop-commands.ts'
import { readLoopState, upsertProposal, writeLoopState } from '../loop/store.ts'
import {
  DEFAULT_NOTIFY_DECISIONS,
  defaultState,
  proposalKeyOf,
  type LoopGoal,
  type LoopInjectRequest,
  type LoopProposal,
  type LoopProposalContext,
  type LoopRun,
  type LoopState,
} from '../loop/model.ts'
import { createLoop } from '../loop/tick.ts'
import { collectSecretValues, createRedactor } from '../infrastructure/redaction.ts'

const LOOP_NOW_ISO = '2026-11-19T09:00:00.000Z'
const PROPOSAL_REFERENCE_UPDATED_AT = '2026-11-19T08:30:00.000Z'
const PROPOSAL_REFERENCE_BASELINE_KEY = createHash('sha256')
  .update(JSON.stringify(['pr', 'OPEN', PROPOSAL_REFERENCE_UPDATED_AT, 'CONFLICTING', false, '']))
  .digest('hex')

function verifiedProposalCommandResult() {
  const stdout = JSON.stringify({
    state: 'OPEN',
    updatedAt: PROPOSAL_REFERENCE_UPDATED_AT,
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

async function makeLoopCliFixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'araya-loop-cli-test-')))
  const dataDir = path.join(root, 'data')
  const lines: string[] = []

  async function run(args: string[]) {
    lines.length = 0

    try {
      await runLoopCommand(args, {
        dataDir,
        stdout: (text) => {
          lines.push(text)
        },
        nowMs: () => {
          return Date.parse(LOOP_NOW_ISO)
        },
      })

      return { ok: true, output: lines.join('\n'), message: '' }
    } catch (error) {
      return {
        ok: false,
        output: lines.join('\n'),
        message: error instanceof Error ? error.message : String(error),
      }
    }
  }

  return { root, dataDir, run }
}

async function assertStateUnchangedAfter<T>(
  before: T,
  read: () => Promise<T>,
  action: () => Promise<void>,
) {
  await action()
  assert.deepEqual(await read(), before)
}

function proposalFixture(key: string, overrides: Partial<LoopProposal> = {}) {
  return {
    key,
    decision: 'request_human',
    goalKeys: ['araya-quality'],
    reason: '優先順位を決めてください',
    createdAt: '2026-11-19T08:00:00.000Z',
    updatedAt: '2026-11-19T08:00:00.000Z',
    lastReminderAt: null,
    reminders: 1,
    expiresAt: '2026-11-22T08:00:00.000Z',
    status: 'open',
    evidenceOccurrenceKeys: ['loop:2026-11-19T08:00:00.000Z'],
    context: proposalContextFixture(),
    ...overrides,
  } satisfies LoopProposal
}

function proposalContextFixture() {
  return {
    observedAt: '2026-11-19T08:30:00.000Z',
    checkedAt: '2026-11-19T08:30:00.000Z',
    questions: [
      {
        question: 'PR #187 の conflict をどう扱いますか？',
        items: [
          {
            label: 'PR #187',
            url: 'https://github.com/koh110/araya/pull/187',
            observedState: 'OPEN・mergeStateStatus CONFLICTING',
            currentState: 'OPEN・mergeStateStatus CONFLICTING',
            baselineKey: PROPOSAL_REFERENCE_BASELINE_KEY,
            checkedAt: '2026-11-19T08:30:00.000Z',
            status: 'active',
            verification: {
              status: 'verified',
              lastAttemptAt: '2026-11-19T08:30:00.000Z',
              lastVerifiedAt: '2026-11-19T08:30:00.000Z',
              failureCode: null,
            },
          },
        ],
        choices: [
          { id: 'a', meaning: 'PR #187 を rebase して conflict を解消する' },
          { id: 'b', meaning: '変更せず author の対応を待つ' },
        ],
        ask: 'この判断が欲しい: PR #187 を rebase してよいか。',
        recommendation: { choiceId: 'a', reason: '変更範囲が PR #187 に限定されるため' },
        status: 'active',
        statusReason: null,
        statusReasonCode: null,
        manuallyReviewedAt: null,
      },
    ],
  } satisfies LoopProposalContext
}

function runFixture(occurrenceKey: string, overrides: Partial<LoopRun> = {}) {
  const plannedAt = occurrenceKey.replace('loop:', '')

  return {
    occurrenceKey,
    plannedAt,
    decidedAt: plannedAt.replace('T00:00:00', 'T00:00:01'),
    source: 'model',
    decision: 'noop',
    reason: '変化なし',
    summary: '',
    goalKeys: ['araya-quality'],
    missedOccurrences: 0,
    dispatched: false,
    observedRepos: ['koh110/araya'],
    observationGaps: [],
    conversationReads: { calls: 0, entries: 0, chars: 0 },
    ...overrides,
  } satisfies LoopRun
}

test('loop cli: 引数の解析（positional と --key value、新しい flag）', () => {
  const parsed = parseLoopArguments([
    'goal',
    'add',
    '--key',
    'araya-quality',
    '--objective',
    'a b c',
    '--scope',
    'github:a/b',
  ])
  assert.deepEqual(parsed.positionals, ['goal', 'add'])
  assert.deepEqual(parsed.options, {
    key: 'araya-quality',
    objective: 'a b c',
    scope: 'github:a/b',
  })

  const reviewAt = parseLoopArguments([
    'goal',
    'update',
    '--key',
    'araya-quality',
    '--objective',
    'o',
    '--review-at',
    'none',
  ])
  assert.deepEqual(reviewAt.positionals, ['goal', 'update'])
  assert.deepEqual(reviewAt.options, { key: 'araya-quality', objective: 'o', 'review-at': 'none' })

  const settingsFlags = parseLoopArguments([
    'settings',
    'set',
    '--notify-decisions',
    'noop,wait',
    '--precheck',
    'false',
    '--watchdog-hours',
    '12',
    '--digest-hour-utc',
    'none',
    '--reset-conversation-after-runs',
    '5',
    '--goal-review-days',
    '14',
    '--proposal-ttl-hours',
    '24',
    '--max-proposal-reminders',
    '1',
    '--auto-dispatch',
    'true',
    '--max-injects-per-day',
    '3',
    '--inject-cooldown-minutes',
    '15',
  ])
  assert.deepEqual(settingsFlags.positionals, ['settings', 'set'])
  assert.deepEqual(settingsFlags.options, {
    'notify-decisions': 'noop,wait',
    precheck: 'false',
    'watchdog-hours': '12',
    'digest-hour-utc': 'none',
    'reset-conversation-after-runs': '5',
    'goal-review-days': '14',
    'proposal-ttl-hours': '24',
    'max-proposal-reminders': '1',
    'auto-dispatch': 'true',
    'max-injects-per-day': '3',
    'inject-cooldown-minutes': '15',
  })

  assert.throws(() => {
    return parseLoopArguments(['settings', 'set', '--enabled'])
  }, /loop_invalid_argument/)

  assert.throws(() => {
    return parseLoopArguments(['goal', 'add', '--objective', '--key', 'araya-quality'])
  }, /loop_invalid_argument/)
})

test('loop cli: goal update は JSON 配列で comma・引用符・改行を含む constraint を保持する', async () => {
  const fixture = await makeLoopCliFixture()
  const scope = ['github:koh110/araya']
  const constraints = ['comma, separator', '引用符 " と backslash \\ と改行\nも保持']

  try {
    const added = await fixture.run([
      'goal',
      'add',
      '--key',
      'araya-quality',
      '--objective',
      '長文 objective',
      '--scope',
      JSON.stringify(scope),
      '--constraint',
      JSON.stringify(constraints),
      '--review-at',
      'none',
    ])

    assert.equal(added.ok, true, added.message)
    const state = await readLoopState(fixture.dataDir)
    assert.deepEqual(state.goals[0]?.scope, scope)
    assert.deepEqual(state.goals[0]?.constraints, constraints)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli: goal update は部分更新を保ち、JSON 配列を trim せず検証する', async () => {
  const fixture = await makeLoopCliFixture()
  const originalConstraints = ['original constraint']
  const scope = ['comma, inside', '  edge whitespace  ', 'line one\nline two']
  const constraints = ['leading\nand trailing\n']

  try {
    const added = await fixture.run([
      'goal',
      'add',
      '--key',
      'partial-update',
      '--objective',
      'original objective',
      '--scope',
      JSON.stringify(['original scope']),
      '--constraint',
      JSON.stringify(originalConstraints),
      '--review-at',
      '2026-12-31',
    ])
    assert.equal(added.ok, true, added.message)

    const scopeUpdate = await fixture.run([
      'goal',
      'update',
      '--key',
      'partial-update',
      '--scope',
      ` [ ${JSON.stringify(scope[0])}, ${JSON.stringify(scope[1])}, ${JSON.stringify(scope[2])} ] `,
    ])
    assert.equal(scopeUpdate.ok, true, scopeUpdate.message)
    let state = await readLoopState(fixture.dataDir)
    assert.equal(state.goals[0]?.objective, 'original objective')
    assert.deepEqual(state.goals[0]?.scope, scope)
    assert.deepEqual(state.goals[0]?.constraints, originalConstraints)
    assert.equal(state.goals[0]?.reviewAt, '2026-12-31T00:00:00.000Z')

    const constraintUpdate = await fixture.run([
      'goal',
      'update',
      '--key',
      'partial-update',
      '--constraint',
      JSON.stringify(constraints),
    ])
    assert.equal(constraintUpdate.ok, true, constraintUpdate.message)
    state = await readLoopState(fixture.dataDir)
    assert.deepEqual(state.goals[0]?.constraints, constraints)

    const objectiveUpdate = await fixture.run([
      'goal',
      'update',
      '--key',
      'partial-update',
      '--objective',
      'updated objective',
    ])
    assert.equal(objectiveUpdate.ok, true, objectiveUpdate.message)
    state = await readLoopState(fixture.dataDir)
    assert.equal(state.goals[0]?.objective, 'updated objective')
    assert.deepEqual(state.goals[0]?.scope, scope)
    assert.deepEqual(state.goals[0]?.constraints, constraints)

    assert.equal(
      (await fixture.run(['goal', 'update', '--key', 'partial-update', '--scope', '[1]'])).ok,
      false,
    )
    assert.equal(
      (await fixture.run(['goal', 'update', '--key', 'partial-update', '--scope', '[not-json]']))
        .ok,
      false,
    )
    assert.equal(
      (await fixture.run(['goal', 'update', '--key', 'partial-update', '--constraint', '["\\n"]']))
        .ok,
      false,
    )
    state = await readLoopState(fixture.dataDir)
    assert.deepEqual(state.goals[0]?.scope, scope)
    assert.deepEqual(state.goals[0]?.constraints, constraints)

    const clearScope = await fixture.run([
      'goal',
      'update',
      '--key',
      'partial-update',
      '--scope',
      '[ ]',
    ])
    assert.equal(clearScope.ok, true, clearScope.message)
    assert.deepEqual((await readLoopState(fixture.dataDir)).goals[0]?.scope, [])
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli: 同時の部分更新はstore lock内で最新Goalへmergeする', async () => {
  const fixture = await makeLoopCliFixture()
  const properLockfile: {
    lock: (target: string, options: Record<string, unknown>) => Promise<() => Promise<void>>
  } = createRequire(import.meta.url)('proper-lockfile')
  const originalLock = properLockfile.lock

  try {
    const added = await fixture.run([
      'goal',
      'add',
      '--key',
      'concurrent-update',
      '--objective',
      'original objective',
      '--scope',
      JSON.stringify(['original scope']),
      '--constraint',
      JSON.stringify(['original constraint']),
    ])
    assert.equal(added.ok, true, added.message)

    let arrivals = 0
    let releaseBarrier: (() => void) | undefined
    const bothAtLock = new Promise<void>((resolve) => {
      releaseBarrier = resolve
    })
    const barrierTimeout = setTimeout(() => {
      return releaseBarrier?.()
    }, 1_000)
    properLockfile.lock = async (target, options) => {
      arrivals += 1
      if (arrivals === 2) {
        clearTimeout(barrierTimeout)
        releaseBarrier?.()
      }
      await bothAtLock
      return await originalLock.call(properLockfile, target, options)
    }

    try {
      function runUpdate(args: string[]) {
        return runLoopCommand(args, {
          dataDir: fixture.dataDir,
          stdout: () => {
            return undefined
          },
          nowMs: () => {
            return Date.parse(LOOP_NOW_ISO)
          },
        })
      }

      await Promise.all([
        runUpdate([
          'goal',
          'update',
          '--key',
          'concurrent-update',
          '--objective',
          'updated objective',
        ]),
        runUpdate([
          'goal',
          'update',
          '--key',
          'concurrent-update',
          '--constraint',
          JSON.stringify(['concurrent constraint']),
        ]),
      ])
    } finally {
      clearTimeout(barrierTimeout)
      properLockfile.lock = originalLock
    }

    assert.equal(arrivals, 2)
    const state = await readLoopState(fixture.dataDir)
    assert.equal(state.goals[0]?.objective, 'updated objective')
    assert.deepEqual(state.goals[0]?.scope, ['original scope'])
    assert.deepEqual(state.goals[0]?.constraints, ['concurrent constraint'])
  } finally {
    properLockfile.lock = originalLock
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli: 16 KiBを超えるserialized optionは永続化前に拒否する', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    const added = await fixture.run([
      'goal',
      'add',
      '--key',
      'oversized-option',
      '--objective',
      'original objective',
    ])
    assert.equal(added.ok, true, added.message)

    const oversizedConstraints = JSON.stringify(
      Array.from({ length: 12 }, () => {
        return '\u0001'.repeat(300)
      }),
    )
    assert.ok(Buffer.byteLength(oversizedConstraints, 'utf8') > 16 * 1024)

    const rejected = await fixture.run([
      'goal',
      'update',
      '--key',
      'oversized-option',
      '--constraint',
      oversizedConstraints,
    ])
    assert.equal(rejected.ok, false)
    assert.match(rejected.message, /16 KiB/u)
    assert.deepEqual((await readLoopState(fixture.dataDir)).goals[0]?.constraints, [])
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli: aggregate Bridge frameが32 KiBを超えるGoal updateを拒否する', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    const added = await fixture.run([
      'goal',
      'add',
      '--key',
      'oversized-frame',
      '--objective',
      'original objective',
    ])
    assert.equal(added.ok, true, added.message)

    const serializedScope = JSON.stringify(
      Array.from({ length: 12 }, () => {
        return '\u0001'.repeat(200)
      }),
    )
    const serializedConstraints = JSON.stringify(
      Array.from({ length: 8 }, () => {
        return '\u0001'.repeat(300)
      }),
    )
    assert.ok(Buffer.byteLength(serializedScope, 'utf8') < 16 * 1024)
    assert.ok(Buffer.byteLength(serializedConstraints, 'utf8') < 16 * 1024)
    assert.ok(
      Buffer.byteLength(
        `${JSON.stringify({
          version: 1,
          id: '00000000-0000-0000-0000-000000000000',
          op: 'control.execute',
          requestId: '00000000-0000-0000-0000-000000000000',
          commandName: 'loop',
          subcommandGroup: 'goal',
          subcommand: 'update',
          options: {
            key: 'oversized-frame',
            scope: serializedScope,
            constraint: serializedConstraints,
          },
        })}\n`,
        'utf8',
      ) >
        32 * 1024,
    )

    const rejected = await fixture.run([
      'goal',
      'update',
      '--key',
      'oversized-frame',
      '--scope',
      serializedScope,
      '--constraint',
      serializedConstraints,
    ])
    assert.equal(rejected.ok, false)
    assert.match(rejected.message, /32 KiB/u)
    const state = await readLoopState(fixture.dataDir)
    assert.deepEqual(state.goals[0]?.scope, [])
    assert.deepEqual(state.goals[0]?.constraints, [])
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli: reviewAt rejects nonexistent calendar dates without changing the Goal', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    const added = await fixture.run([
      'goal',
      'add',
      '--key',
      'invalid-review-date',
      '--objective',
      'original objective',
    ])
    assert.equal(added.ok, true, added.message)
    const originalReviewAt = (await readLoopState(fixture.dataDir)).goals[0]?.reviewAt

    for (const reviewAt of ['2026-02-30', '2026-02-30T00:00:00Z']) {
      const rejected = await fixture.run([
        'goal',
        'update',
        '--key',
        'invalid-review-date',
        '--review-at',
        reviewAt,
      ])
      assert.equal(rejected.ok, false)
      assert.match(rejected.message, /loop_goal_invalid/u)
      assert.equal((await readLoopState(fixture.dataDir)).goals[0]?.reviewAt, originalReviewAt)
    }
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli: review-at raw UTF-8 length is limited before add or update', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    const added = await fixture.run([
      'goal',
      'add',
      '--key',
      'review-at-limit',
      '--objective',
      'original objective',
    ])
    assert.equal(added.ok, true, added.message)
    const before = await readLoopState(fixture.dataDir)
    const overlong = `${' '.repeat(65)}2026-12-31`

    const rejectedUpdate = await fixture.run([
      'goal',
      'update',
      '--key',
      'review-at-limit',
      '--review-at',
      overlong,
    ])
    assert.equal(rejectedUpdate.ok, false)
    assert.match(rejectedUpdate.message, /64 byte/u)
    assert.deepEqual((await readLoopState(fixture.dataDir)).goals, before.goals)

    const rejectedAdd = await fixture.run([
      'goal',
      'add',
      '--key',
      'overlong-review-at-add',
      '--objective',
      'new objective',
      '--review-at',
      overlong,
    ])
    assert.equal(rejectedAdd.ok, false)
    assert.match(rejectedAdd.message, /64 byte/u)
    assert.deepEqual((await readLoopState(fixture.dataDir)).goals, before.goals)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli: paused goal を編集しても status を維持する', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    assert.equal(
      (await fixture.run(['goal', 'add', '--key', 'araya-quality', '--objective', '元の goal'])).ok,
      true,
    )
    assert.equal((await fixture.run(['goal', 'pause', '--key', 'araya-quality'])).ok, true)
    assert.equal(
      (
        await fixture.run([
          'goal',
          'update',
          '--key',
          'araya-quality',
          '--objective',
          '編集後の goal',
        ])
      ).ok,
      true,
    )

    const state = await readLoopState(fixture.dataDir)
    assert.equal(state.goals[0]?.objective, '編集後の goal')
    assert.equal(state.goals[0]?.status, 'paused')
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli: status / goal add / update / pause / settings set / runs が state file に効く', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    const status = await fixture.run(['status'])
    assert.equal(status.ok, true)
    assert.match(status.output, /enabled: false/u)
    assert.match(status.output, /mode: active/u)
    assert.match(status.output, /active goals: 0\/0/u)
    assert.match(
      status.output,
      /loop conversationId: （まだ作っていません） \/ conversationRuns: 0/u,
    )
    assert.match(
      status.output,
      /notifyDecisions: request_human, invalid \/ precheck: true \/ watchdogHours: 24/u,
    )
    assert.match(
      status.output,
      /digestHourUtc: 21 \/ resetConversationAfterRuns: 24 \/ goalReviewDays: 0/u,
    )
    assert.match(status.output, /lastModelRunAt: （なし） \/ lastDigestAt: （なし）/u)

    const added = await fixture.run([
      'goal',
      'add',
      '--key',
      'araya-quality',
      '--objective',
      'open issue と draft PR を拾って次作業の提案を作る',
      '--scope',
      'github:koh110/araya',
      '--constraint',
      'merge は人間の承認後だけ,secret を commit しない',
      '--review-at',
      '2026-12-01',
    ])
    assert.equal(added.ok, true)
    assert.match(added.output, /araya-quality \[active\]/u)
    assert.match(added.output, /constraints: merge は人間の承認後だけ \/ secret を commit しない/u)
    assert.match(added.output, /reviewAt: 2026\/12\/01 09:00:00（過ぎていれば自動 paused）/u)

    const duplicate = await fixture.run([
      'goal',
      'add',
      '--key',
      'araya-quality',
      '--objective',
      'duplicate',
    ])
    assert.equal(duplicate.ok, false)
    assert.match(duplicate.message, /loop_goal_exists/u)

    const updated = await fixture.run([
      'goal',
      'update',
      '--key',
      'araya-quality',
      '--objective',
      '更新後の objective',
    ])
    assert.equal(updated.ok, true)
    assert.match(updated.output, /更新後の objective/u)
    // --review-at を渡さない更新は前の期限を保つ
    assert.match(updated.output, /reviewAt: 2026\/12\/01 09:00:00/u)

    const missingUpdate = await fixture.run(['goal', 'update', '--key', 'nope', '--objective', 'x'])
    assert.equal(missingUpdate.ok, false)
    assert.match(missingUpdate.message, /loop_goal_not_found/u)

    const paused = await fixture.run(['goal', 'pause', '--key', 'araya-quality'])
    assert.equal(paused.ok, true)
    assert.match(paused.output, /status を paused/u)

    const settings = await fixture.run([
      'settings',
      'set',
      '--enabled',
      'true',
      '--tick-minutes',
      '10',
      '--max-runs-per-day',
      '4',
      '--notify-decisions',
      'noop,wait,request_human',
      '--precheck',
      'false',
      '--watchdog-hours',
      '12',
      '--digest-hour-utc',
      '7',
      '--reset-conversation-after-runs',
      '5',
      '--goal-review-days',
      '14',
      '--proposal-ttl-hours',
      '24',
      '--max-proposal-reminders',
      '1',
    ])
    assert.equal(settings.ok, true)
    assert.match(settings.output, /enabled: true/u)
    assert.match(settings.output, /tickMinutes: 10/u)

    // Issue #31: mode=active は「承認された dispatch を main 会話へ inject してよい」 gate。autoDispatch の既定は true
    const modeActive = await fixture.run([
      'settings',
      'set',
      '--mode',
      'active',
      '--max-injects-per-day',
      '1',
    ])
    assert.equal(modeActive.ok, true)
    assert.match(modeActive.output, /mode: active/u)
    assert.match(modeActive.output, /autoDispatch: true/u)
    assert.match(modeActive.output, /maxInjectsPerDay: 1/u)
    assert.match(modeActive.output, /injectCooldownMinutes: 0/u)

    const badInjectSetting = await fixture.run(['settings', 'set', '--max-injects-per-day', '11'])
    assert.equal(badInjectSetting.ok, false)
    assert.match(badInjectSetting.message, /loop_settings_invalid/u)

    const state = await readLoopState(fixture.dataDir)
    assert.equal(state.settings.enabled, true)
    assert.equal(state.settings.tickMinutes, 10)
    assert.equal(state.settings.maxRunsPerDay, 4)
    assert.deepEqual(state.settings.notifyDecisions, ['noop', 'wait', 'request_human'])
    assert.equal(state.settings.precheckObservation, false)
    assert.equal(state.settings.watchdogHours, 12)
    assert.equal(state.settings.digestHourUtc, 7)
    assert.equal(state.settings.resetConversationAfterRuns, 5)
    assert.equal(state.settings.goalReviewDays, 14)
    assert.equal(state.settings.proposalTtlHours, 24)
    assert.equal(state.settings.maxProposalReminders, 1)
    assert.equal(state.settings.mode, 'active')
    assert.equal(state.settings.autoDispatch, true)
    assert.equal(state.settings.maxInjectsPerDay, 1)
    assert.equal(state.settings.injectCooldownMinutes, 0)
    assert.deepEqual(state.injectRequests, [])
    assert.equal('notifyNoop' in state.settings, false)
    assert.equal(state.goals[0]?.status, 'paused')
    assert.equal(state.goals[0]?.reviewAt, '2026-12-01T00:00:00.000Z')

    const runs = await fixture.run(['runs'])
    assert.equal(runs.ok, true)
    assert.match(runs.output, /判断 run の記録はありません/u)

    const statusAfter = await fixture.run(['status'])
    assert.match(statusAfter.output, /enabled: true/u)
    assert.match(statusAfter.output, /active goals: 0\/1/u)
    assert.match(statusAfter.output, /araya-quality \[paused\]/u)
    assert.match(statusAfter.output, /reviewAt: 2026\/12\/01 09:00:00/u)
    assert.match(
      statusAfter.output,
      /notifyDecisions: noop, wait, request_human \/ precheck: false \/ watchdogHours: 12/u,
    )
    assert.match(
      statusAfter.output,
      /digestHourUtc: 7 \/ resetConversationAfterRuns: 5 \/ goalReviewDays: 14/u,
    )

    const unknown = await fixture.run(['nope'])
    assert.equal(unknown.ok, false)
    assert.match(unknown.message, /loop_invalid_argument/u)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli: goal の review 期限（--review-at の YYYY-MM-DD / ISO / none と list・status 表示）', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    const dated = await fixture.run([
      'goal',
      'add',
      '--key',
      'review-date',
      '--objective',
      '期限つき goal',
      '--review-at',
      '2026-12-01',
    ])
    assert.equal(dated.ok, true)
    assert.match(dated.output, /reviewAt: 2026\/12\/01 09:00:00/u)

    const iso = await fixture.run([
      'goal',
      'add',
      '--key',
      'review-iso',
      '--objective',
      'ISO 期限の goal',
      '--review-at',
      '2026-12-02T09:30:00.000Z',
    ])
    assert.equal(iso.ok, true)
    assert.match(iso.output, /reviewAt: 2026\/12\/02 18:30:00/u)

    // --review-at を明示した form だけここで確認する（既定の review 期限は別の test で pin する）
    const none = await fixture.run([
      'goal',
      'update',
      '--key',
      'review-iso',
      '--objective',
      '無期限に戻す',
      '--review-at',
      'none',
    ])
    assert.equal(none.ok, true)
    assert.match(none.output, /reviewAt: none（過ぎていれば自動 paused）/u)

    const invalid = await fixture.run([
      'goal',
      'add',
      '--key',
      'review-bad',
      '--objective',
      'o',
      '--review-at',
      'not-a-date',
    ])
    assert.equal(invalid.ok, false)
    assert.match(invalid.message, /loop_goal_invalid/u)
    assert.match(invalid.message, /YYYY-MM-DD/u)

    const listed = await fixture.run(['goal', 'list'])
    assert.equal(listed.ok, true)
    assert.match(listed.output, /review-date \[active\]/u)
    assert.match(listed.output, /reviewAt: 2026\/12\/01 09:00:00（過ぎていれば自動 paused）/u)
    assert.match(listed.output, /review-iso \[active\]/u)
    assert.match(listed.output, /reviewAt: none（過ぎていれば自動 paused）/u)

    const status = await fixture.run(['status'])
    assert.match(status.output, /review-date \[active\]/u)
    assert.match(status.output, /reviewAt: 2026\/12\/01 09:00:00/u)

    const state = await readLoopState(fixture.dataDir)
    assert.equal(
      state.goals.find((goal) => {
        return goal.key === 'review-date'
      })?.reviewAt,
      '2026-12-01T00:00:00.000Z',
    )
    assert.equal(
      state.goals.some((goal) => {
        return goal.key === 'review-bad'
      }),
      false,
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli: goal add は --review-at を省くと settings.goalReviewDays の期限が入る（0 で無期限）', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    assert.equal((await fixture.run(['settings', 'set', '--goal-review-days', '14'])).ok, true)
    const added = await fixture.run([
      'goal',
      'add',
      '--key',
      'review-default',
      '--objective',
      '既定期限の goal',
    ])
    assert.equal(added.ok, true)
    assert.match(added.output, /reviewAt: 2\d{3}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}/u)

    const reviewAt = (await readLoopState(fixture.dataDir)).goals.find((goal) => {
      return goal.key === 'review-default'
    })?.reviewAt
    assert.notEqual(reviewAt, null)

    // store が now 起点で settings.goalReviewDays 日先を入れる（CLI fixture の now とは独立なので秒程度の揺れを見る）
    const daysFromNow = (Date.parse(String(reviewAt)) - Date.now()) / (24 * 60 * 60 * 1000)
    assert.ok(
      daysFromNow > 13.99 && daysFromNow < 14.01,
      `reviewAt=${String(reviewAt)} / days=${String(daysFromNow)}`,
    )

    // 同じ settings で追加した別の goal も同じ日数
    const second = await fixture.run([
      'goal',
      'add',
      '--key',
      'review-default-2',
      '--objective',
      '二つ目の goal',
    ])
    assert.equal(second.ok, true)
    assert.match(second.output, /reviewAt: 2\d{3}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}/u)

    // goalReviewDays: 0 は無期限（reviewAt none）。既存 goal の更新で 0 が足し直されないことも確認する
    assert.equal((await fixture.run(['settings', 'set', '--goal-review-days', '0'])).ok, true)
    const unlimited = await fixture.run([
      'goal',
      'add',
      '--key',
      'review-unlimited',
      '--objective',
      '無期限の goal',
    ])
    assert.equal(unlimited.ok, true)
    assert.match(unlimited.output, /reviewAt: none（過ぎていれば自動 paused）/u)

    const keptUnlimited = await fixture.run([
      'goal',
      'update',
      '--key',
      'review-unlimited',
      '--objective',
      '更新',
    ])
    assert.equal(keptUnlimited.ok, true)
    assert.match(keptUnlimited.output, /reviewAt: none（過ぎていれば自動 paused）/u)

    assert.equal(
      (await readLoopState(fixture.dataDir)).goals.find((goal) => {
        return goal.key === 'review-unlimited'
      })?.reviewAt,
      null,
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli: settings show / set の新しい flag（notifyDecisions・precheck・watchdog・digest・conversation reset・review days・proposal）', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    const shown = await fixture.run(['settings'])
    assert.equal(shown.ok, true)
    assert.match(
      shown.output,
      /notifyDecisions: request_human, invalid（即時 Discord に送る decision。他は digest）/u,
    )
    assert.match(
      shown.output,
      /precheckObservation: true（観測 fingerprint が同じなら model を呼ばない）/u,
    )
    assert.match(
      shown.output,
      /watchdogHours: 24（precheck で飛ばしていてもこの時間以内に 1 回は model で見る）/u,
    )
    assert.match(shown.output, /digestHourUtc: 21（UTC 1 日 1 回の digest。none で無効）/u)
    assert.match(
      shown.output,
      /resetConversationAfterRuns: 24（この model run 数で loop 会話を新しくする）/u,
    )
    assert.match(shown.output, /goalReviewDays: 0（新しい goal の review 期限。0 で無期限）/u)
    assert.match(shown.output, /proposalTtlHours: 72 \/ maxProposalReminders: 3/u)
    assert.match(shown.output, /1日あたりの model run 上限: 制限なし（既定 制限なし）/u)
    // 旧 notifyNoop は settings show に出ない
    assert.equal(shown.output.includes('notifyNoop'), false)

    const set = await fixture.run([
      'settings',
      'set',
      '--notify-decisions',
      'wait,investigate',
      '--precheck',
      'false',
      '--watchdog-hours',
      '48',
      '--digest-hour-utc',
      '23',
      '--reset-conversation-after-runs',
      '0',
      '--goal-review-days',
      '90',
      '--proposal-ttl-hours',
      '120',
      '--max-proposal-reminders',
      '0',
    ])
    assert.equal(set.ok, true)
    assert.match(set.output, /notifyDecisions: wait, investigate/u)
    assert.match(set.output, /precheckObservation: false/u)
    assert.match(set.output, /watchdogHours: 48/u)
    assert.match(set.output, /digestHourUtc: 23/u)
    assert.match(set.output, /resetConversationAfterRuns: 0/u)
    assert.match(set.output, /goalReviewDays: 90/u)
    assert.match(set.output, /proposalTtlHours: 120 \/ maxProposalReminders: 0/u)

    const digestOff = await fixture.run(['settings', 'set', '--digest-hour-utc', 'none'])
    assert.equal(digestOff.ok, true)
    assert.match(digestOff.output, /digestHourUtc: none（UTC 1 日 1 回の digest。none で無効）/u)

    const settingsState = await readLoopState(fixture.dataDir)
    assert.equal(settingsState.settings.digestHourUtc, null)
    assert.equal(settingsState.settings.goalReviewDays, 90)

    // 範囲外の integer は store 側の loop_settings_invalid で拒否（CLI は値を作らない）
    const badWatchdog = await fixture.run(['settings', 'set', '--watchdog-hours', '0'])
    assert.equal(badWatchdog.ok, false)
    assert.match(badWatchdog.message, /loop_settings_invalid/u)
    assert.match(badWatchdog.message, /1〜168/u)

    const badDigest = await fixture.run(['settings', 'set', '--digest-hour-utc', '24'])
    assert.equal(badDigest.ok, false)
    assert.match(badDigest.message, /loop_settings_invalid/u)

    const badReminders = await fixture.run(['settings', 'set', '--max-proposal-reminders', '11'])
    assert.equal(badReminders.ok, false)
    assert.match(badReminders.message, /loop_settings_invalid/u)

    // 未知の notify-decisions は CLI 側で loop_invalid_argument（state は変わらない）
    const badDecisions = await fixture.run(['settings', 'set', '--notify-decisions', 'noop,bogus'])
    assert.equal(badDecisions.ok, false)
    assert.match(badDecisions.message, /loop_invalid_argument/u)
    assert.match(badDecisions.message, /--notify-decisions/u)
    assert.deepEqual((await readLoopState(fixture.dataDir)).settings.notifyDecisions, [
      'wait',
      'investigate',
    ])

    const badSubcommand = await fixture.run(['settings', 'nope'])
    assert.equal(badSubcommand.ok, false)
    assert.match(badSubcommand.message, /loop_invalid_argument/u)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli: --notify-noop はもう効かない（notifyDecisions を変えない）', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    assert.deepEqual((await readLoopState(fixture.dataDir)).settings.notifyDecisions, [
      ...DEFAULT_NOTIFY_DECISIONS,
    ])

    const result = await fixture.run([
      'settings',
      'set',
      '--notify-noop',
      'true',
      '--tick-minutes',
      '15',
    ])
    // 撤去された flag は不明な option として拒否し、他の項目も適用しない
    assert.equal(result.ok, false)
    assert.match(result.message, /不明な option --notify-noop/u)

    const state = await readLoopState(fixture.dataDir)
    assert.deepEqual(state.settings.notifyDecisions, [...DEFAULT_NOTIFY_DECISIONS])
    assert.notEqual(state.settings.tickMinutes, 15)
    assert.equal('notifyNoop' in state.settings, false)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli: key は --key でだけ受け取る（subcommand 名を key に取り違えず usage を書いた loop_invalid_argument）', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    assert.equal(
      (await fixture.run(['goal', 'add', '--key', 'keep-key', '--objective', 'objective'])).ok,
      true,
    )

    for (const subcommand of ['pause', 'resume', 'retire']) {
      const missing = await fixture.run(['goal', subcommand])
      assert.equal(missing.ok, false)
      assert.match(
        missing.message,
        new RegExp(
          `loop_invalid_argument: --key が必要です（araya loop goal ${subcommand} --key <key>）`,
          'u',
        ),
      )
    }

    // positional で goal key を渡しても key として扱わない（黙って goal を変更しない）
    const positionalKey = await fixture.run(['goal', 'pause', 'keep-key'])
    assert.equal(positionalKey.ok, false)
    assert.match(
      positionalKey.message,
      /loop_invalid_argument: --key が必要です（araya loop goal pause --key <key>）/u,
    )
    assert.equal((await readLoopState(fixture.dataDir)).goals[0]?.status, 'active')

    const addWithoutKey = await fixture.run(['goal', 'add', 'positional-objective'])
    assert.equal(addWithoutKey.ok, false)
    assert.match(addWithoutKey.message, /loop_invalid_argument: --key が必要です/u)
    assert.equal((await readLoopState(fixture.dataDir)).goals.length, 1)

    const updateWithoutKey = await fixture.run(['goal', 'update', '--objective', 'objective'])
    assert.equal(updateWithoutKey.ok, false)
    assert.match(updateWithoutKey.message, /loop_invalid_argument: --key が必要です/u)

    const resolveWithoutKey = await fixture.run(['proposal', 'resolve'])
    assert.equal(resolveWithoutKey.ok, false)
    assert.match(
      resolveWithoutKey.message,
      /loop_invalid_argument: araya loop proposal resolve --key <key>/u,
    )

    // --key 自体に値が無い場合は parser 側で弾く
    const resolveEmptyFlag = await fixture.run(['proposal', 'resolve', '--key'])
    assert.equal(resolveEmptyFlag.ok, false)
    assert.match(resolveEmptyFlag.message, /loop_invalid_argument: --key は値が必要です/u)

    const listTakesNoKey = await fixture.run(['goal', 'list'])
    assert.equal(listTakesNoKey.ok, true)
    assert.match(listTakesNoKey.output, /keep-key \[active\]/u)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli: --data-dir を渡したときだけ別の state file を指す（既定は deps.dataDir で bot と同じ file）', async () => {
  const fixture = await makeLoopCliFixture()
  const otherDir = path.join(fixture.root, 'other-data')

  try {
    assert.equal(
      (
        await fixture.run([
          'goal',
          'add',
          '--key',
          'external',
          '--objective',
          '外部 file の goal',
          '--data-dir',
          otherDir,
        ])
      ).ok,
      true,
    )

    assert.equal((await readLoopState(otherDir)).goals[0]?.key, 'external')

    assert.equal((await readLoopState(fixture.dataDir)).goals.length, 0)

    const statusOther = await fixture.run(['status', '--data-dir', otherDir])
    assert.match(statusOther.output, /external \[active\]/u)
    assert.match(
      statusOther.output,
      new RegExp(`state file: ${path.join(otherDir, 'loop', 'state.json')}`, 'u'),
    )

    const statusDefault = await fixture.run(['status'])
    assert.match(statusDefault.output, /active goals: 0\/0/u)
    assert.equal(statusDefault.output.includes('external'), false)

    // settings も --data-dir 側の file だけ変わる
    assert.equal(
      (await fixture.run(['settings', 'set', '--tick-minutes', '15', '--data-dir', otherDir])).ok,
      true,
    )
    assert.equal((await readLoopState(otherDir)).settings.tickMinutes, 15)
    assert.equal((await readLoopState(fixture.dataDir)).settings.tickMinutes, 60)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli: proposal review は曖昧な stale を人間確認し、期限とverification記録を保つ', async () => {
  const fixture = await makeLoopCliFixture()
  try {
    const proposal = proposalFixture('legacy-review', {
      context: {
        ...proposalContextFixture(),
        questions: proposalContextFixture().questions.map((question) => {
          return {
            ...question,
            items: question.items.map((item) => {
              return {
                ...item,
                baselineKey: null,
                status: 'stale' as const,
                verification: {
                  status: 'review_required' as const,
                  lastAttemptAt: item.verification.lastAttemptAt,
                  lastVerifiedAt: null,
                  failureCode: null,
                },
              }
            }),
            status: 'stale' as const,
            statusReason: '参照先を読み取れず、根拠の変化を確認できませんでした',
            statusReasonCode: 'manual-review' as const,
          }
        }),
      },
    })
    await writeLoopState(fixture.dataDir, {
      ...defaultState(),
      proposals: [proposal],
    })

    const result = await fixture.run(['proposal', 'review', '--key', proposal.key])
    assert.equal(result.ok, true, result.message)
    assert.match(result.output, /人間確認済み/u)
    const reviewed = (await readLoopState(fixture.dataDir)).proposals[0]
    const question = reviewed?.context.questions[0]
    const reference = question?.items[0]
    assert.equal(reviewed?.expiresAt, proposal.expiresAt)
    assert.equal(reviewed?.reminders, proposal.reminders)
    assert.equal(question?.status, 'active')
    assert.ok(question?.manuallyReviewedAt !== null)
    assert.equal(reference?.status, 'active')
    assert.equal(reference?.baselineKey, null)
    assert.equal(reference?.verification.status, 'review_required')
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli: proposal list / proposal resolve --key（open と closed を分け、resolve は state に効く）', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    const empty = await fixture.run(['proposal'])
    assert.equal(empty.ok, true)
    assert.match(empty.output, /proposal の記録はありません/u)

    const openKey = proposalKeyOf({ goalKeys: ['araya-quality'], decision: 'request_human' })
    await upsertProposal(fixture.dataDir, {
      key: openKey,
      decision: 'request_human',
      goalKeys: ['araya-quality'],
      reason: '優先順位を決めてください',
      occurrenceKey: 'loop:2026-11-19T09:00:00.000Z',
      nowMs: Date.parse('2026-11-19T09:00:00.000Z'),
      context: proposalContextFixture(),
    })
    await upsertProposal(fixture.dataDir, {
      key: 'other-proposal',
      decision: 'dispatch',
      goalKeys: ['araya-quality'],
      reason: 'draft PR を見る',
      occurrenceKey: 'loop:2026-11-19T08:00:00.000Z',
      nowMs: Date.parse('2026-11-19T08:00:00.000Z'),
      context: proposalContextFixture(),
    })

    const listed = await fixture.run(['proposal', 'list'])
    assert.equal(listed.ok, true)
    assert.match(listed.output, /open 2 \/ closed 0/u)
    assert.match(
      listed.output,
      new RegExp(`${openKey} \\[open\\] request_human goals=araya-quality`, 'u'),
    )
    assert.match(listed.output, /reason: 優先順位を決めてください/u)
    assert.match(listed.output, /expires: 2026\/11\/22 18:00:00 \/ reminders: 0/u)

    const resolveWithoutValue = await fixture.run(['proposal', 'resolve', '--key'])
    assert.equal(resolveWithoutValue.ok, false)
    assert.match(resolveWithoutValue.message, /loop_invalid_argument/u)

    const resolveMissingKey = await fixture.run(['proposal', 'resolve', '--key', 'no-such-key'])
    assert.equal(resolveMissingKey.ok, false)
    assert.match(resolveMissingKey.message, /loop_proposal_not_found/u)

    const resolved = await fixture.run(['proposal', 'resolve', '--key', openKey])
    assert.equal(resolved.ok, true, resolved.message)
    assert.match(resolved.output, /resolved/u)
    assert.match(
      resolved.output,
      new RegExp(`proposal ${openKey} を resolved にしました（\\[request_human\\]）`, 'u'),
    )
    assert.match(resolved.output, /https:\/\/github\.com\/koh110\/araya\/pull\/187/u)
    assert.match(resolved.output, /OPEN・mergeStateStatus CONFLICTING/u)
    assert.match(resolved.output, /\(a\) PR #187 を rebase して conflict を解消する/u)
    assert.match(resolved.output, /推奨: \(a\).*変更範囲が PR #187 に限定されるため/u)
    assert.match(resolved.output, /この判断が欲しい: Q1: PR #187 を rebase してよいか/u)

    assert.equal(
      (await readLoopState(fixture.dataDir)).proposals.find((proposal) => {
        return proposal.key === openKey
      })?.status,
      'resolved',
    )

    // resolved をもう resolve できない（open だけが高い対象）
    const resolveResolved = await fixture.run(['proposal', 'resolve', '--key', openKey])
    assert.equal(resolveResolved.ok, false)
    assert.match(resolveResolved.message, /loop_proposal_not_found/u)

    const listedAfter = await fixture.run(['proposal', 'list'])
    assert.match(listedAfter.output, /open 1 \/ closed 1/u)
    // closed の中身は list に出さない（1 件ずつは proposal history。総数はここに出る）
    assert.equal(listedAfter.output.includes(`${openKey} [resolved]`), false)
    assert.match(
      listedAfter.output,
      /araya loop proposal history \/ Discord は \/loop proposal history/u,
    )

    const unknownSubcommand = await fixture.run(['proposal', 'nope'])
    assert.equal(unknownSubcommand.ok, false)
    assert.match(unknownSubcommand.message, /proposal の subcommand は list \/ history \/ resolve/u)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli proposal history: closed の総数と updatedAt の新しい順の直近 5 件を出す（read-only。state を書き換えない）', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    await writeLoopState(fixture.dataDir, {
      ...defaultState(),
      // 挿入順を updatedAt の順とわざとずらす（history の並びは state の保持順ではない）
      proposals: [
        proposalFixture('loop-prop-open'),
        proposalFixture('loop-prop-closed-old', {
          updatedAt: '2026-11-18T01:00:00.000Z',
          expiresAt: '2026-11-19T08:59:00.000Z',
        }),
        proposalFixture('loop-prop-closed-2', {
          status: 'resolved',
          updatedAt: '2026-11-18T05:00:00.000Z',
        }),
        proposalFixture('loop-prop-closed-4', {
          updatedAt: '2026-11-19T02:00:00.000Z',
          expiresAt: '2026-11-19T08:59:00.000Z',
        }),
        proposalFixture('loop-prop-closed-6', {
          status: 'resolved',
          updatedAt: '2026-11-19T07:00:00.000Z',
        }),
        proposalFixture('loop-prop-closed-3', {
          status: 'resolved',
          updatedAt: '2026-11-18T23:00:00.000Z',
        }),
        proposalFixture('loop-prop-closed-5', {
          updatedAt: '2026-11-19T04:00:00.000Z',
          expiresAt: '2026-11-19T08:59:00.000Z',
        }),
      ],
    })
    // 読むだけ（並べ替えを state に書き戻さない）
    await assertStateUnchangedAfter(
      await readLoopState(fixture.dataDir),
      () => {
        return readLoopState(fixture.dataDir)
      },
      async () => {
        const history = await fixture.run(['proposal', 'history'])
        assert.equal(history.ok, true, history.message)
        // 総数は総数で出し、1 件ずつは updatedAt の新しい順に直近 5 件
        assert.match(history.output, /closed 6（updatedAt の新しい順に直近 5 件）/u)

        let previous = -1
        for (const key of [
          'loop-prop-closed-6',
          'loop-prop-closed-5',
          'loop-prop-closed-4',
          'loop-prop-closed-3',
          'loop-prop-closed-2',
        ]) {
          const at = history.output.indexOf(`- ${key} [`)
          assert.ok(
            at > previous,
            `${key} が updatedAt の新しい順に並んでいません: ${JSON.stringify(history.output)}`,
          )
          previous = at
        }

        // 6 件中最も古い 1 件と open は出さない（history は closed だけ）
        assert.equal(history.output.includes('loop-prop-closed-old'), false)
        assert.equal(history.output.includes('loop-prop-open'), false)
        // 1 件は key・status・decision・goals・reason・created / confirmed / expires / reminders（confirmed は閉じた時刻）
        assert.match(history.output, /\[expired\] request_human/u)
        assert.match(history.output, /confirmed: 2026\/11\/19 16:00:00/u)
      },
    )
    assert.match((await fixture.run(['status'])).output, /open proposals: 1/u)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli proposal history: closed 履歴には再提醒の抑止を出さない（open 側だけ。inject 対応行は両方に出す）', async () => {
  const fixture = await makeLoopCliFixture()
  const openKey = 'loop-prop-open-pending'
  const closedKey = 'loop-prop-closed-pending'

  try {
    await writeLoopState(fixture.dataDir, {
      ...defaultState(),
      proposals: [
        proposalFixture(openKey, { decision: 'dispatch', status: 'open' }),
        proposalFixture(closedKey, {
          decision: 'dispatch',
          status: 'resolved',
          updatedAt: '2026-11-19T08:30:00.000Z',
        }),
      ],
      injectRequests: [
        cliInjectFixture({
          key: `loop-inject:${openKey}:1`,
          requestId: `loop-inject:${openKey}:1`,
          proposalKey: openKey,
          status: 'pending',
          injectedAt: null,
          deliveredEvidenceKey: null,
        }),
        cliInjectFixture({
          key: `loop-inject:${closedKey}:1`,
          requestId: `loop-inject:${closedKey}:1`,
          proposalKey: closedKey,
          status: 'pending',
          injectedAt: null,
          deliveredEvidenceKey: null,
        }),
      ],
    })

    const list = await fixture.run(['proposal', 'list'])
    assert.equal(list.ok, true, list.message)
    assert.match(list.output, new RegExp(`${openKey} \\[open\\]`, 'u'))
    assert.match(list.output, /pending inject）に入っている間は再提醒を抑止中/u)

    const history = await fixture.run(['proposal', 'history'])
    assert.equal(history.ok, true, history.message)
    assert.match(history.output, new RegExp(`${closedKey} \\[resolved\\]`, 'u'))
    assert.match(history.output, /inject: 1 件/u)
    // closed 側に抑止の案内を重ねても人間が打つ列は無い（open 側だけに出す）
    assert.equal(history.output.includes('再提醒を抑止中'), false)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli proposal list: closed の中身は出さず総数と案内だけ（closed が無ければ案内も出さない）', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    await writeLoopState(fixture.dataDir, {
      ...defaultState(),
      proposals: [proposalFixture('loop-prop-open-only')],
    })

    const listOpen = await fixture.run(['proposal', 'list'])
    assert.equal(listOpen.ok, true, listOpen.message)
    assert.match(listOpen.output, /open 1 \/ closed 0/u)
    assert.equal(listOpen.output.includes('proposal history'), false)

    const historyOpen = await fixture.run(['proposal', 'history'])
    assert.equal(historyOpen.ok, true, historyOpen.message)
    assert.match(historyOpen.output, /closed 0/u)
    assert.match(
      historyOpen.output,
      /closed proposal はありません（proposal list は open だけを出します）/u,
    )

    // open が 0 件で closed があるときは open 側が空だと書いてから履歴の案内を出す
    await writeLoopState(fixture.dataDir, {
      ...defaultState(),
      proposals: [
        proposalFixture('loop-prop-closed-only', {
          status: 'open',
          expiresAt: '2026-11-19T08:59:00.000Z',
          updatedAt: '2026-11-19T06:00:00.000Z',
        }),
      ],
    })

    const listClosedOnly = await fixture.run(['proposal', 'list'])
    assert.equal(listClosedOnly.ok, true, listClosedOnly.message)
    assert.match(listClosedOnly.output, /open 0 \/ closed 1/u)
    assert.match(listClosedOnly.output, /open proposal はありません/u)
    assert.match(
      listClosedOnly.output,
      /araya loop proposal history \/ Discord は \/loop proposal history/u,
    )
    assert.equal(listClosedOnly.output.includes('loop-prop-closed-only'), false)

    const historyClosedOnly = await fixture.run(['proposal', 'history'])
    assert.equal(historyClosedOnly.ok, true, historyClosedOnly.message)
    assert.match(historyClosedOnly.output, /loop-prop-closed-only \[expired\]/u)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli: status に open proposals・conversationRuns・lastModelRunAt・lastDigestAt・goal の reviewAt が出る', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    await writeLoopState(fixture.dataDir, {
      ...defaultState(),
      settings: { ...defaultState().settings, enabled: true },
      goals: [
        {
          key: 'araya-quality',
          objective: 'open issue と draft PR を拾う',
          scope: ['github:koh110/araya'],
          constraints: [],
          status: 'active',
          createdAt: '2026-11-01T00:00:00.000Z',
          updatedAt: '2026-11-19T08:00:00.000Z',
          reviewAt: '2026-12-19T00:00:00.000Z',
          lastPatrolAt: null,
        },
      ],
      loop: {
        ...defaultState().loop,
        lastOccurrenceAt: '2026-11-19T08:00:00.000Z',
        lastRunAt: '2026-11-19T08:00:02.000Z',
        lastModelRunAt: '2026-11-19T08:00:02.000Z',
        lastDigestAt: '2026-11-18T21:00:00.000Z',
        conversationRuns: 3,
        goalFingerprints: { 'araya-quality': 'abcd0123abcd0123' },
        conversationId: 21,
      },
      runs: [
        runFixture('loop:2026-11-19T08:00:00.000Z', {
          decidedAt: '2026-11-19T08:00:02.000Z',
          decision: 'request_human',
          reason: '優先順位を決めてください',
          observationGaps: ['koh110/araya: gh が見つかりません'],
        }),
        runFixture('loop:2026-11-19T09:00:00.000Z', {
          decidedAt: '2026-11-19T09:00:01.000Z',
          source: 'precheck',
          reason: '観測 fingerprint が前回と同じため model を呼ばない',
        }),
      ],
      proposals: [
        proposalFixture('open-proposal'),
        proposalFixture('open-proposal-2', {
          decision: 'dispatch',
          goalKeys: ['araya-quality'],
          reminders: 0,
        }),
        proposalFixture('closed-proposal', { status: 'resolved', reason: 'すでに回答済み' }),
      ],
    } satisfies LoopState)

    const status = await fixture.run(['status'])
    assert.equal(status.ok, true)
    assert.match(status.output, /conversationRuns: 3/u)
    assert.match(
      status.output,
      /lastModelRunAt: 2026\/11\/19 17:00:02 \/ lastDigestAt: 2026\/11\/19 06:00:00/u,
    )
    assert.match(status.output, /open proposals: 2/u)
    assert.match(status.output, /open-proposal \[open\] request_human goals=araya-quality/u)
    assert.match(status.output, /open-proposal-2 \[open\] dispatch goals=araya-quality/u)
    // closed proposal は status に出さない（proposal list で見る）
    assert.equal(status.output.includes('closed-proposal'), false)
    assert.match(status.output, /reviewAt: 2026\/12\/19 09:00:00/u)
    assert.match(status.output, /next occurrence: 2026\/11\/19 18:00:00/u)
    assert.match(
      status.output,
      /last run: 2026\/11\/19 18:00:01 noop — 観測 fingerprint が前回と同じため model を呼ばない/u,
    )

    const runs = await fixture.run(['runs', '--limit', '1'])
    assert.equal(runs.ok, true)
    assert.match(runs.output, /2026\/11\/19 18:00:01 noop \[loop:2026-11-19T09:00:00\.000Z\]/u)
    assert.equal(runs.output.includes('2026/11/19 17:00:02'), false)

    const runsAll = await fixture.run(['runs'])
    assert.match(runsAll.output, /loop:2026-11-19T08:00:00\.000Z/u)
    assert.match(runsAll.output, /gaps: koh110\/araya: gh が見つかりません/u)

    assert.match((await fixture.run(['proposal', 'list'])).output, /open 2 \/ closed 1/u)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli: maxRunsPerDay=0 は settings と status で「制限なし」と表示する', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    assert.match(
      (await fixture.run(['status'])).output,
      /tickMinutes: 60 \/ 1日あたりの model run 上限: 制限なし/u,
    )
    assert.equal((await fixture.run(['settings', 'set', '--max-runs-per-day', '8'])).ok, true)
    assert.match((await fixture.run(['status'])).output, /1日あたりの model run 上限: 8回/u)

    assert.equal((await fixture.run(['settings', 'set', '--max-runs-per-day', '0'])).ok, true)

    const settings = await fixture.run(['settings'])
    assert.match(settings.output, /1日あたりの model run 上限: 制限なし（既定 制限なし）/u)
    assert.doesNotMatch(settings.output, /1日あたりの model run 上限:\s*0/u)

    const status = await fixture.run(['status'])
    assert.match(status.output, /tickMinutes: 60 \/ 1日あたりの model run 上限: 制限なし/u)
    assert.doesNotMatch(status.output, /1日あたりの model run 上限:\s*0/u)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli: bot loop と同じ state file を使う（CLI で有効化すると tick が走り、記録は CLI に見える）', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    await writeLoopState(fixture.dataDir, defaultState())
    assert.equal(
      (
        await fixture.run([
          'goal',
          'add',
          '--key',
          'github-scan',
          '--objective',
          'open issue を数える',
          '--scope',
          'github:koh110/araya',
          '--review-at',
          '2026-12-01',
        ])
      ).ok,
      true,
    )
    assert.equal((await fixture.run(['settings', 'set', '--enabled', 'true'])).ok, true)

    assert.equal(
      (
        await createLoop({
          dataDir: fixture.dataDir,
          devRoot: fixture.root,
          redactor: createRedactor(collectSecretValues({})),
          decide: async () => {
            return { text: 'DECISION: noop\nREASON: 変化なし', conversationId: 21 }
          },
          log: () => {},
          nowMs: () => {
            return Date.parse(LOOP_NOW_ISO)
          },
          env: {},
          runCommand: async () => {
            return {
              exitCode: 0,
              signal: null,
              stdout: '[]',
              stderr: '',
              stdoutBytes: 2,
              stderrBytes: 0,
              terminationReason: undefined,
              terminationConfirmed: true,
            }
          },
        }).tickOnce()
      ).kind,
      'ran',
    )

    const runs = await fixture.run(['runs'])
    assert.match(runs.output, /loop:2026-11-19T09:00:00\.000Z/u)
    assert.match(runs.output, /noop/u)

    const state = await readLoopState(fixture.dataDir)
    assert.equal(state.runs[0]?.source, 'model')
    assert.equal(state.loop.lastModelRunAt, '2026-11-19T09:00:00.000Z')
    assert.equal(state.loop.conversationRuns, 1)

    const status = await fixture.run(['status'])
    assert.match(status.output, /loop conversationId: 21 \/ conversationRuns: 1/u)
    assert.match(status.output, /next occurrence: 2026\/11\/19 19:00:00/u)
    assert.match(status.output, /reviewAt: 2026\/12\/01 09:00:00/u)

    assert.equal((await fixture.run(['reset-schedule'])).ok, true)
    assert.equal((await readLoopState(fixture.dataDir)).loop.lastOccurrenceAt, null)
    // schedule reset は run 記録・settings・goal の review 期限を保つ
    const afterReset = await readLoopState(fixture.dataDir)
    assert.equal(afterReset.runs.length, 1)
    assert.equal(afterReset.settings.enabled, true)
    assert.equal(afterReset.goals[0]?.reviewAt, '2026-12-01T00:00:00.000Z')
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli: 壊れた state file に対して restore の手順を誤りに書く（黙って初期化しない）', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    assert.equal(
      (await fixture.run(['goal', 'add', '--key', 'keep-me', '--objective', 'objective'])).ok,
      true,
    )
    await fs.writeFile(path.join(fixture.dataDir, 'loop', 'state.json'), '{ broken', 'utf8')

    const failed = await fixture.run(['status'])
    assert.equal(failed.ok, false)
    assert.match(failed.message, /loop_state_invalid/u)
    assert.match(failed.message, /loop\/state\.json/u)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli: dispatch --key は investigate proposal も inject できる（main 会話で調査から実行）', async () => {
  const fixture = await makeLoopCliFixture()
  const investigateKey = proposalKeyOf({ goalKeys: ['araya-quality'], decision: 'investigate' })

  try {
    assert.equal(
      (
        await fixture.run([
          'goal',
          'add',
          '--key',
          'araya-quality',
          '--objective',
          'open issue の再現条件と影響範囲を特定する',
        ])
      ).ok,
      true,
    )
    await writeLoopState(fixture.dataDir, {
      ...defaultState(),
      goals: (await readLoopState(fixture.dataDir)).goals,
      proposals: [
        proposalFixture(investigateKey, {
          decision: 'investigate',
          reason: 'open issue の再現条件が観測から確定しない',
        }),
      ],
    })

    await fixture.run(['settings', 'set', '--mode', 'dry_run', '--auto-dispatch', 'false'])
    const dryRun = await fixture.run(['dispatch', '--key', investigateKey])
    assert.equal(dryRun.ok, false)
    assert.match(dryRun.message, /loop_mode_dry_run/u)

    assert.equal(
      (await fixture.run(['settings', 'set', '--enabled', 'true', '--mode', 'active'])).ok,
      true,
    )

    const queued = await fixture.run(['dispatch', '--key', investigateKey])
    assert.equal(queued.ok, true)
    assert.match(queued.output, /inject request を作りました/u)
    assert.match(queued.output, new RegExp(`proposal: ${investigateKey} \\[investigate\\]`, 'u'))

    let state = await readLoopState(fixture.dataDir)
    assert.equal(state.injectRequests.length, 1)
    assert.equal(state.injectRequests[0]?.proposalKey, investigateKey)
    assert.equal(state.injectRequests[0]?.status, 'pending')
    assert.equal(state.injectRequests[0]?.authorizedBy, 'human')

    // bot loop が main 会話へ渡す文面に調査に続く実行の旨が出る（実行するのは main 会話）
    const injectInputs: { content: string; notice: string }[] = []
    assert.equal(
      (
        await createLoop({
          dataDir: fixture.dataDir,
          devRoot: fixture.root,
          redactor: createRedactor(collectSecretValues({})),
          decide: async () => {
            return { text: 'DECISION: noop\nREASON: inject だけ', conversationId: 5 }
          },
          deliver: async () => {},
          dispatchInject: async (input) => {
            injectInputs.push({ content: input.content, notice: input.notice })
          },
          log: () => {},
          nowMs: () => {
            return Date.parse(LOOP_NOW_ISO)
          },
          env: {},
          runCommand: async () => {
            return verifiedProposalCommandResult()
          },
        }).injectOnce()
      ).kind,
      'injected',
    )
    assert.equal(injectInputs.length, 1)
    assert.match(injectInputs[0]?.content ?? '', /必要な修正・検証まで進めてください/u)
    assert.doesNotMatch(
      injectInputs[0]?.content ?? '',
      /file の変更・commit・deploy・merge を実行しません/u,
    )
    assert.match(injectInputs[0]?.content ?? '', /適用ごとに人間承認を得ます/u)
    assert.match(injectInputs[0]?.notice ?? '', /人間の承認/u)

    state = await readLoopState(fixture.dataDir)
    assert.equal(state.injectRequests[0]?.status, 'injected')
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli: dispatch --key は inject request を作り、inject list / status に出す（dry_run では拒否）', async () => {
  const fixture = await makeLoopCliFixture()
  const dispatchKey = proposalKeyOf({ goalKeys: ['araya-quality'], decision: 'dispatch' })
  const requestHumanKey = proposalKeyOf({ goalKeys: ['araya-quality'], decision: 'request_human' })

  try {
    assert.equal(
      (
        await fixture.run([
          'goal',
          'add',
          '--key',
          'araya-quality',
          '--objective',
          'open issue と draft PR を拾う',
        ])
      ).ok,
      true,
    )

    await writeLoopState(fixture.dataDir, {
      ...defaultState(),
      goals: (await readLoopState(fixture.dataDir)).goals,
      proposals: [
        proposalFixture(dispatchKey, {
          decision: 'dispatch',
          reason: 'draft PR 1 件を続行すべきか判断したい',
        }),
        proposalFixture(proposalKeyOf({ goalKeys: ['araya-quality'], decision: 'investigate' }), {
          decision: 'investigate',
          reason: 'test workflow の実行を確認する',
        }),
        proposalFixture(requestHumanKey, {
          decision: 'request_human',
          reason: 'mode を active にしてよいか確認したい',
        }),
      ],
    })

    // dry_run（既定）では request さえ作らない
    await fixture.run(['settings', 'set', '--mode', 'dry_run', '--auto-dispatch', 'false'])
    const dryRun = await fixture.run(['dispatch', '--key', dispatchKey])
    assert.equal(dryRun.ok, false)
    assert.match(dryRun.message, /loop_mode_dry_run/u)

    assert.equal(
      (await fixture.run(['settings', 'set', '--enabled', 'true', '--mode', 'active'])).ok,
      true,
    )

    const noKey = await fixture.run(['dispatch'])
    assert.equal(noKey.ok, false)
    assert.match(noKey.message, /--key/u)

    const missing = await fixture.run(['dispatch', '--key', 'loop-prop-missing'])
    assert.equal(missing.ok, false)
    assert.match(missing.message, /loop_proposal_not_found/u)

    // inject してよい decision は dispatch / investigate。request_human は人間への依頼なので inject しない
    const notInjectable = await fixture.run(['dispatch', '--key', requestHumanKey])
    assert.equal(notInjectable.ok, false)
    assert.match(notInjectable.message, /loop_inject_not_injectable/u)
    assert.match(notInjectable.message, /investigate/u)

    const queued = await fixture.run(['dispatch', '--key', dispatchKey])
    assert.equal(queued.ok, true)
    assert.match(queued.output, /inject request を作りました/u)
    assert.match(queued.output, new RegExp(`proposal: ${dispatchKey} \\[dispatch\\]`, 'u'))

    // 同じ proposal に pending の間は重ねない
    const again = await fixture.run(['dispatch', '--key', dispatchKey])
    assert.equal(again.ok, true)
    assert.match(again.output, /inject request を作りませんでした（already_pending）/u)

    const list = await fixture.run(['inject', 'list'])
    assert.equal(list.ok, true)
    assert.match(list.output, /loop-inject:/u)
    assert.match(list.output, /\[pending\]/u)
    assert.match(list.output, /authorized: human/u)

    const badInjectSubcommand = await fixture.run(['inject', 'drop'])
    assert.equal(badInjectSubcommand.ok, false)
    assert.match(badInjectSubcommand.message, /inject の subcommand は list/u)

    const status = await fixture.run(['status'])
    assert.equal(status.ok, true)
    assert.match(status.output, /inject requests: pending 1 \/ injected 0 \/ failed 0/u)
    assert.match(status.output, /araya loop dispatch --key <proposal key>/u)
    assert.match(status.output, new RegExp(`proposal=${dispatchKey}`, 'u'))
    // pending inject が入っている open は「再提醒を抑止中」と出す（delivery まで人間に重ねて押さない）
    assert.match(
      status.output,
      new RegExp(`inject: 1 件（latest loop-inject:${dispatchKey}:\\d+ \\[pending\\]）`, 'u'),
    )
    assert.match(status.output, /pending inject）に入っている間は再提醒を抑止中/u)

    let state = await readLoopState(fixture.dataDir)
    assert.equal(state.injectRequests.length, 1)
    assert.equal(state.injectRequests[0]?.authorizedBy, 'human')
    assert.equal(state.injectRequests[0]?.status, 'pending')

    // CLI で作った承認を bot loop が main 会話へ渡す（CLI -> loop のつながり）
    const injectInputs: { content: string; notice: string; requestId: string }[] = []
    assert.equal(
      (
        await createLoop({
          dataDir: fixture.dataDir,
          devRoot: fixture.root,
          redactor: createRedactor(collectSecretValues({})),
          decide: async () => {
            return { text: 'DECISION: noop\nREASON: inject だけ', conversationId: 5 }
          },
          deliver: async () => {},
          dispatchInject: async (input) => {
            injectInputs.push({
              content: input.content,
              notice: input.notice,
              requestId: input.requestId,
            })
          },
          log: () => {},
          nowMs: () => {
            return Date.parse(LOOP_NOW_ISO)
          },
          env: {},
          runCommand: async () => {
            return verifiedProposalCommandResult()
          },
        }).injectOnce()
      ).kind,
      'injected',
    )
    assert.equal(injectInputs.length, 1)
    assert.match(injectInputs[0]?.content ?? '', /open issue と draft PR を拾う/u)
    assert.match(
      injectInputs[0]?.content ?? '',
      new RegExp(`araya loop dispatch --key ${dispatchKey}`, 'u'),
    )
    assert.match(injectInputs[0]?.notice ?? '', /人間の承認/u)

    state = await readLoopState(fixture.dataDir)
    assert.equal(state.injectRequests[0]?.status, 'injected')

    assert.match((await fixture.run(['inject', 'list'])).output, /\[injected\]/u)

    // delivery した proposal は resolved（open の pending として残らない）。対応は closed 側＝proposal history に出る
    state = await readLoopState(fixture.dataDir)
    assert.equal(
      state.proposals.find((proposal) => {
        return proposal.key === dispatchKey
      })?.status,
      'resolved',
    )

    const afterStatus = await fixture.run(['status'])
    assert.equal(afterStatus.ok, true)
    assert.doesNotMatch(afterStatus.output, new RegExp(`- ${dispatchKey} \\[open\\]`, 'u'))

    const afterProposalList = await fixture.run(['proposal', 'list'])
    assert.equal(afterProposalList.ok, true)
    assert.match(afterProposalList.output, /open 2 \/ closed 1/u)
    // closed の中身は list に出さない。1 件ずつは history で読む
    assert.doesNotMatch(
      afterProposalList.output,
      new RegExp(`- ${dispatchKey} \\[resolved\\]`, 'u'),
    )

    const afterProposalHistory = await fixture.run(['proposal', 'history'])
    assert.equal(afterProposalHistory.ok, true)
    assert.match(
      afterProposalHistory.output,
      new RegExp(
        `inject: 1 件（latest loop-inject:${dispatchKey}:\\d+ \\[injected\\] @ 2026/11/19 18:00:00）`,
        'u',
      ),
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli: settings set --conversation-read で tool の on/off を表示し、runs は read 実績を出す', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    assert.deepEqual(
      parseLoopArguments(['settings', 'set', '--conversation-read', 'true']).options,
      { 'conversation-read': 'true' },
    )

    assert.match((await fixture.run(['status'])).output, /conversationRead: false/u)

    const enabled = await fixture.run(['settings', 'set', '--conversation-read', 'true'])
    assert.equal(enabled.ok, true)
    assert.match(enabled.output, /conversationRead: true/u)
    assert.equal((await readLoopState(fixture.dataDir)).settings.conversationRead, true)

    const invalid = await fixture.run(['settings', 'set', '--conversation-read', 'yes'])
    assert.equal(invalid.ok, false)
    assert.match(invalid.message, /--conversation-read は true か false/u)

    // read を使った run と使っていない run を並べて表示する
    await writeLoopState(fixture.dataDir, {
      ...(await readLoopState(fixture.dataDir)),
      runs: [
        runFixture('loop:2026-11-19T08:00:00.000Z', {
          conversationReads: { calls: 2, entries: 9, chars: 2_400 },
          decision: 'wait',
          reason: 'main 会話で人間の変更を取り消すと確認した',
        }),
        runFixture('loop:2026-11-19T08:05:00.000Z', { decision: 'noop', reason: '変化なし' }),
      ],
    })

    const runs = await fixture.run(['runs'])
    assert.match(runs.output, /reads: 2 calls \/ 9 entries \/ 2400 chars/u)
    assert.equal(runs.output.match(/reads: /gu)?.length ?? 0, 1)

    const status = await fixture.run(['status'])
    assert.match(status.output, /conversationRead: true/u)
    // status の last run は read を使っていない run（0 件）
    assert.match(status.output, /conversation reads: 0 calls \/ 0 entries \/ 0 chars/u)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

// ---- araya loop evidence（delivery 後の effect evidence。read-only）----

const EVIDENCE_GOAL: LoopGoal = {
  key: 'araya-quality',
  objective: 'open issue と draft PR を拾って次作業の提案を作る',
  scope: ['github:koh110/araya'],
  constraints: [],
  status: 'active',
  createdAt: '2026-11-19T00:00:00.000Z',
  updatedAt: '2026-11-19T00:00:00.000Z',
  reviewAt: null,
  lastPatrolAt: null,
}

function cliSnapshotFixture(
  at: string,
  overrides: { issueNumbers?: string[]; prNumbers?: string[] } = {},
) {
  return {
    occurrenceKey: `loop:${at}`,
    observedAt: at,
    repos: [
      {
        repo: 'koh110/araya',
        openIssues: overrides.issueNumbers?.length ?? 0,
        openPrs: overrides.prNumbers?.length ?? 0,
        draftPrs: 0,
        issueNumbers: overrides.issueNumbers ?? [],
        prNumbers: overrides.prNumbers ?? [],
        fingerprint: '0123456789abcdef',
      },
    ],
  }
}

function cliInjectFixture(overrides: Partial<LoopInjectRequest> = {}) {
  const key = 'loop-inject:cli-proposal:1'

  return {
    key,
    requestId: key,
    proposalKey: 'cli-proposal',
    decision: 'dispatch',
    goalKeys: ['araya-quality'],
    authorizedBy: 'human',
    authorizedAt: '2026-11-19T08:40:00.000Z',
    status: 'injected',
    attempts: 1,
    createdAt: '2026-11-19T08:40:00.000Z',
    updatedAt: '2026-11-19T08:55:00.000Z',
    injectedAt: '2026-11-19T08:55:00.000Z',
    lastError: null,
    deliveredEvidenceKey: 'loop:2026-11-19T08:00:00.000Z',
    patrolGoalKey: null,
    ...overrides,
    verificationAcknowledgedAt: overrides.verificationAcknowledgedAt ?? null,
  } satisfies LoopInjectRequest
}

async function writeCliEvidenceState(
  dataDir: string,
  input: {
    goals?: LoopGoal[]
    observations?: ReturnType<typeof cliSnapshotFixture>[]
    injectRequests?: LoopInjectRequest[]
  } = {},
) {
  await writeLoopState(dataDir, {
    ...defaultState(),
    goals: input.goals ?? [EVIDENCE_GOAL],
    loop: { ...defaultState().loop, observations: input.observations ?? [] },
    injectRequests: input.injectRequests ?? [],
  })
}

test('loop cli inject list: running は startedAt と表示時点の経過を出し、完了済みは従来通り', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    // 表示時点 LOOP_NOW_ISO（09:00）に対して 10 分前から実行中
    await writeCliEvidenceState(fixture.dataDir, {
      injectRequests: [
        cliInjectFixture({ startedAt: '2026-11-19T08:50:00.000Z' }),
        cliInjectFixture({
          key: 'loop-inject:cli-proposal:2',
          requestId: 'loop-inject:cli-proposal:2',
          startedAt: null,
          workOutcome: 'completed',
        }),
        cliInjectFixture({
          key: 'loop-inject:cli-proposal:3',
          requestId: 'loop-inject:cli-proposal:3',
          startedAt: null,
          workOutcome: undefined,
        }),
      ],
    })

    const result = await fixture.run(['inject', 'list'])
    assert.equal(result.ok, true, result.message)
    assert.match(result.output, /work: running @ 2026\/11\/19 17:50:00 \(10m 0s 経過\)/u)
    assert.match(result.output, /work: completed/u)
    // 記録が無いものは成功とは言わない
    assert.match(result.output, /work: （記録なし \/ model\/token: 不明）/u)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli inject list: 実行中の作業に続いている停滞だけを、検知した時点の経過とともに出す', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    await writeCliEvidenceState(fixture.dataDir, {
      injectRequests: [
        cliInjectFixture({
          status: 'pending',
          startedAt: '2026-11-19T08:20:00.000Z',
          stall: {
            kind: 'long_tool',
            operation: 'bash',
            detectedAt: '2026-11-19T08:55:00.000Z',
            elapsedMs: 1_830_000,
          },
        }),
        cliInjectFixture({
          key: 'loop-inject:cli-proposal:2',
          requestId: 'loop-inject:cli-proposal:2',
          status: 'pending',
          startedAt: '2026-11-19T08:50:00.000Z',
          stall: null,
        }),
      ],
    })

    const result = await fixture.run(['inject', 'list'])
    assert.equal(result.ok, true, result.message)
    assert.match(
      result.output,
      /work: running @ 2026\/11\/19 17:20:00 \(40m 0s 経過\) \/ stall: 同じ tool の実行が続いています（bash、30 分、2026\/11\/19 17:55:00 時点）/u,
    )
    assert.equal(result.output.match(/stall:/gu)?.length, 1)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli status: worker sessions の集計を出し、inject 一覧の経過は表示時点基準', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    await writeCliEvidenceState(fixture.dataDir, {
      injectRequests: [
        cliInjectFixture({ startedAt: '2026-11-19T08:50:00.000Z' }),
        cliInjectFixture({
          key: 'loop-inject:cli-proposal:2',
          requestId: 'loop-inject:cli-proposal:2',
          startedAt: null,
          workOutcome: 'completed',
        }),
        cliInjectFixture({
          key: 'loop-inject:cli-proposal:3',
          requestId: 'loop-inject:cli-proposal:3',
          startedAt: null,
          workOutcome: undefined,
        }),
      ],
    })

    const result = await fixture.run(['status'])
    assert.equal(result.ok, true, result.message)
    assert.match(result.output, /worker sessions: running 1 \/ finished 1 \/ no record 1/u)
    assert.match(result.output, /work: running @ 2026\/11\/19 17:50:00 \(10m 0s 経過\)/u)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

function cliWorkEvidenceFixture(finishedAt: string) {
  const startedAt = '2026-11-19T08:40:00.000Z'

  return {
    outcome: 'completed',
    startedAt,
    finishedAt,
    durationMs: Date.parse(finishedAt) - Date.parse(startedAt),
    attempts: 1,
    delivery: 'worker',
    target: { kind: 'unknown', reason: 'target unavailable' },
    verification: { status: 'unknown', reason: 'verification unavailable' },
    reportRef: null,
    modelUsage: null,
  } satisfies LoopInjectRequest['workEvidence']
}

test('loop cli status: 終了済み作業 session の根拠は pending に押し出されても最大 3 件・finishedAt 順に別出しする', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    await writeCliEvidenceState(fixture.dataDir, {
      injectRequests: [
        // workOutcome だけでは根拠にならない（evidence section には出さない）
        cliInjectFixture({
          key: 'loop-inject:outcome-only:1',
          requestId: 'loop-inject:outcome-only:1',
          workOutcome: 'completed',
        }),
        cliInjectFixture({
          key: 'loop-inject:evidence:old',
          requestId: 'loop-inject:evidence:old',
          workOutcome: 'completed',
          workEvidence: cliWorkEvidenceFixture('2026-11-19T08:50:00.000Z'),
        }),
        cliInjectFixture({
          key: 'loop-inject:evidence:new',
          requestId: 'loop-inject:evidence:new',
          workOutcome: 'completed',
          workEvidence: cliWorkEvidenceFixture('2026-11-19T08:55:00.000Z'),
        }),
        // 直近 3 件を pending / running が占める状態
        cliInjectFixture({
          key: 'loop-inject:pending:1',
          requestId: 'loop-inject:pending:1',
          status: 'pending',
          injectedAt: null,
        }),
        cliInjectFixture({
          key: 'loop-inject:pending:2',
          requestId: 'loop-inject:pending:2',
          status: 'pending',
          injectedAt: null,
        }),
        cliInjectFixture({
          key: 'loop-inject:running:1',
          requestId: 'loop-inject:running:1',
          startedAt: '2026-11-19T08:59:00.000Z',
        }),
      ],
    })

    const result = await fixture.run(['status'])
    assert.equal(result.ok, true, result.message)
    const headerIndex = result.output.indexOf(
      'recent work sessions (evidence, 上の一覧に無いものを finishedAt の新しい順に最大 3 件',
    )
    assert.notEqual(headerIndex, -1, result.output)
    const evidenceSection = result.output.slice(headerIndex)
    assert.match(
      evidenceSection,
      /- loop-inject:evidence:new \[injected\] dispatch work: completed @ 2026-11-19T08:55:00\.000Z \(900s\)/u,
    )
    assert.match(
      evidenceSection,
      /- loop-inject:evidence:old \[injected\] dispatch work: completed @ 2026-11-19T08:50:00\.000Z \(600s\)/u,
    )
    assert.ok(
      evidenceSection.indexOf('loop-inject:evidence:new') <
        evidenceSection.indexOf('loop-inject:evidence:old'),
      'finishedAt の新しい順に出る',
    )
    assert.doesNotMatch(evidenceSection, /loop-inject:outcome-only:1/u)
    assert.doesNotMatch(evidenceSection, /loop-inject:pending:/u)
    assert.doesNotMatch(evidenceSection, /loop-inject:running:1/u)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli status: 依頼の一覧に出ている作業は recent work sessions に重ねて出さない', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    await writeCliEvidenceState(fixture.dataDir, {
      injectRequests: [1, 2, 3, 4, 5].map((number) => {
        return cliInjectFixture({
          key: `loop-inject:evidence:${number}`,
          requestId: `loop-inject:evidence:${number}`,
          workOutcome: 'completed',
          workEvidence: cliWorkEvidenceFixture(`2026-11-19T08:5${number}:00.000Z`),
        })
      }),
    })

    const result = await fixture.run(['status'])
    assert.equal(result.ok, true, result.message)
    // 一覧には末尾 3 件が state の順に出る。一覧に無い 2 件だけが、そのあとに新しい順で続く
    assert.deepEqual(result.output.match(/loop-inject:evidence:\d/gu), [
      'loop-inject:evidence:3',
      'loop-inject:evidence:4',
      'loop-inject:evidence:5',
      'loop-inject:evidence:2',
      'loop-inject:evidence:1',
    ])
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli status: 根拠のある作業がすべて依頼の一覧に出ていれば recent work sessions を出さない', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    await writeCliEvidenceState(fixture.dataDir, {
      injectRequests: [
        cliInjectFixture({
          workOutcome: 'completed',
          workEvidence: cliWorkEvidenceFixture('2026-11-19T08:55:00.000Z'),
        }),
      ],
    })

    const result = await fixture.run(['status'])
    assert.equal(result.ok, true, result.message)
    assert.match(result.output, /loop-inject:cli-proposal:1/u)
    assert.doesNotMatch(result.output, /recent work sessions/u)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli status: 実行直前の確認で止めた依頼は、開始時刻が残っていても実行中・失敗と数えない', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    await writeCliEvidenceState(fixture.dataDir, {
      injectRequests: [
        cliInjectFixture({
          status: 'blocked',
          injectedAt: null,
          startedAt: '2026-11-19T08:50:00.000Z',
        }),
        cliInjectFixture({
          key: 'loop-inject:cli-proposal:2',
          requestId: 'loop-inject:cli-proposal:2',
          status: 'awaiting_verification',
          injectedAt: null,
          startedAt: '2026-11-19T08:50:00.000Z',
        }),
        cliInjectFixture({
          key: 'loop-inject:cli-proposal:3',
          requestId: 'loop-inject:cli-proposal:3',
          status: 'failed',
          injectedAt: null,
          startedAt: null,
        }),
      ],
    })

    const result = await fixture.run(['status'])
    assert.equal(result.ok, true, result.message)
    assert.match(
      result.output,
      /inject requests: pending 0 \/ injected 0 \/ failed 1 \/ awaiting_verification 1 \/ blocked 1（/u,
    )
    assert.match(result.output, /worker sessions: running 0 \/ finished 0 \/ no record 3/u)
    assert.doesNotMatch(result.output, /work: running/u)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli inject list: model/token usage の既知値と unknown を分けて表示する', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    await writeCliEvidenceState(fixture.dataDir, {
      injectRequests: [
        cliInjectFixture({
          workOutcome: 'completed',
          workEvidence: {
            outcome: 'completed',
            startedAt: '2026-11-19T08:40:00.000Z',
            finishedAt: '2026-11-19T08:55:00.000Z',
            durationMs: 900_000,
            attempts: 1,
            delivery: 'worker',
            target: { kind: 'revision', value: '0123456789abcdef0123456789abcdef01234567' },
            verification: {
              status: 'passed',
              method: 'npm run test',
              result: '129 files / 1203 tests passed',
            },
            reportRef: { conversationId: 42, itemIds: ['13:0'] },
            modelUsage: {
              models: ['faux/faux-1'],
              inputTokens: 7,
              outputTokens: 3,
              cacheReadTokens: 1,
              cacheWriteTokens: 0,
              totalTokens: 11,
            },
          },
        }),
        cliInjectFixture({
          key: 'loop-inject:unknown:1',
          requestId: 'loop-inject:unknown:1',
          proposalKey: 'unknown',
          workOutcome: 'unknown',
          workEvidence: {
            outcome: 'unknown',
            startedAt: '2026-11-19T08:40:00.000Z',
            finishedAt: '2026-11-19T08:55:00.000Z',
            durationMs: 900_000,
            attempts: 1,
            delivery: 'worker',
            target: { kind: 'unknown', reason: 'target unavailable' },
            verification: { status: 'unknown', reason: 'verification unavailable' },
            reportRef: null,
            modelUsage: null,
          },
        }),
      ],
    })

    const listed = await fixture.run(['inject', 'list'])
    assert.equal(listed.ok, true, listed.message)
    assert.match(listed.output, /model: faux\/faux-1 \/ tokens: 11/u)
    assert.match(listed.output, /target: revision 0123456789abcdef0123456789abcdef01234567/u)
    assert.match(
      listed.output,
      /verification: passed \/ npm run test \/ 129 files \/ 1203 tests passed/u,
    )
    assert.match(listed.output, /report: conversation 42 items 13:0/u)
    assert.match(listed.output, /target: unknown \(target unavailable\)/u)
    assert.match(listed.output, /verification: unknown \(verification unavailable\)/u)
    assert.match(listed.output, /report: unavailable/u)
    assert.match(listed.output, /model\/token: 不明/u)
    assert.doesNotMatch(listed.output, /tokens: 0/u)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli evidence: delivery 前後の open list の変化を出す（goal の status は評価しない）', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    await writeCliEvidenceState(fixture.dataDir, {
      observations: [
        cliSnapshotFixture('2026-11-19T08:00:00.000Z', {
          issueNumbers: ['10', '12'],
          prNumbers: ['29'],
        }),
        cliSnapshotFixture('2026-11-19T09:00:00.000Z', {
          issueNumbers: ['12'],
          prNumbers: ['29', '33'],
        }),
      ],
      injectRequests: [cliInjectFixture()],
    })
    // state file を書き換えない（read-only。goal も inject request も同じ）
    await assertStateUnchangedAfter(
      await readLoopState(fixture.dataDir),
      () => {
        return readLoopState(fixture.dataDir)
      },
      async () => {
        const result = await fixture.run(['evidence'])
        assert.equal(result.ok, true, result.message)
        assert.match(result.output, /delivery 後の観測差/)
        assert.match(
          result.output,
          /merged は after 観測の closed PR list の mergedAt で判別。closed PR list が無い観測では区別しません/u,
        )
        assert.match(result.output, /goal araya-quality/u)
        assert.match(
          result.output,
          /loop-inject:cli-proposal:1 \[dispatch\] @ 2026\/11\/19 17:55:00/u,
        )
        assert.match(result.output, /delivery 時点の観測: loop:2026-11-19T08:00:00\.000Z/u)
        assert.match(result.output, /koh110\/araya: closed issue #10 \/ opened PR #33/u)
        assert.match(
          result.output,
          /loop:2026-11-19T08:00:00\.000Z -> loop:2026-11-19T09:00:00\.000Z/u,
        )
        assert.match(result.output, /goal の status は変更していません/u)
        // 観測差が命令でも goal 完結の判定でもないことを CLI 側も書く
        assert.match(result.output, /観測差は事実の照合であり命令ではありません/u)
      },
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli improvements: 保存した記録から改善候補を出し、state は書き換えない', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    await writeCliEvidenceState(fixture.dataDir, {
      injectRequests: [
        cliInjectFixture({ status: 'failed', injectedAt: null, lastError: '接続できません' }),
      ],
    })
    await assertStateUnchangedAfter(
      await readLoopState(fixture.dataDir),
      () => {
        return readLoopState(fixture.dataDir)
      },
      async () => {
        const result = await fixture.run(['improvements'])
        assert.equal(result.ok, true, result.message)
        assert.match(
          result.output,
          /^1\. \[停滞\] goal araya-quality: 最後の依頼が失敗したままです（接続できません）$/mu,
        )
      },
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli evidence: 作業後の変化を作業の効果と断定せず、merge を区別できなければ不明と出す', async () => {
  const fixture = await makeLoopCliFixture()
  const before = cliSnapshotFixture('2026-11-19T08:00:00.000Z', { prNumbers: ['29'] })
  const after = cliSnapshotFixture('2026-11-19T09:00:00.000Z', { prNumbers: [] })
  const injectRequests = [
    cliInjectFixture({
      workOutcome: 'completed',
      workEvidence: {
        outcome: 'completed',
        startedAt: '2026-11-19T08:40:00.000Z',
        finishedAt: '2026-11-19T08:55:00.000Z',
        durationMs: 900_000,
        attempts: 1,
        delivery: 'worker',
        target: { kind: 'fingerprint', value: 'fixture-target' },
        verification: { status: 'passed', method: 'npm test', result: 'all passed' },
        reportRef: { conversationId: 42, itemIds: ['13:0'] },
        modelUsage: null,
      },
    }),
  ]

  try {
    await writeCliEvidenceState(fixture.dataDir, { observations: [before, after], injectRequests })
    const unclassified = await fixture.run(['evidence'])
    assert.equal(unclassified.ok, true, unclassified.message)
    assert.match(
      unclassified.output,
      /作業後に観測された変化: 不明（open でなくなった PR が merge/u,
    )

    await writeCliEvidenceState(fixture.dataDir, {
      observations: [
        before,
        {
          ...after,
          repos: after.repos.map((repo) => {
            return { ...repo, mergedPrNumbers: ['29'], closedPrNumbers: [] }
          }),
        },
      ],
      injectRequests,
    })
    const observed = await fixture.run(['evidence'])
    assert.equal(observed.ok, true, observed.message)
    assert.match(observed.output, /作業後に観測された変化: merged PR または closed issue あり/u)
    assert.match(observed.output, /この作業によるものとは限りません/u)
    assert.doesNotMatch(observed.output, /効果/u)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli evidence: 比較できる snapshot が無いときは空だと言い、 reason で案内する', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    // 観測 snapshot が 0 件
    await writeCliEvidenceState(fixture.dataDir, { injectRequests: [] })
    const noObservation = await fixture.run(['evidence'])
    assert.equal(noObservation.ok, true, noObservation.message)
    assert.match(noObservation.output, /delivery 前後を比較できる観測 snapshot がまだありません/u)
    assert.match(noObservation.output, /loop tick が gh 観測を走らせると snapshot が記録されます/u)

    // 観測はあるが delivery（inject）が無い
    await writeCliEvidenceState(fixture.dataDir, {
      observations: [cliSnapshotFixture('2026-11-19T08:00:00.000Z', { issueNumbers: ['10'] })],
      injectRequests: [],
    })
    const noDelivery = await fixture.run(['evidence'])
    assert.equal(noDelivery.ok, true, noDelivery.message)
    assert.match(noDelivery.output, /delivery 前後を比較できる観測 snapshot がまだありません/u)
    assert.match(noDelivery.output, /araya loop dispatch --key <proposal key>/u)

    // delivery があるが before snapshot が未取得（pruned も含む）
    await writeCliEvidenceState(fixture.dataDir, {
      observations: [cliSnapshotFixture('2026-11-19T09:00:00.000Z', { issueNumbers: ['10'] })],
      injectRequests: [cliInjectFixture({ deliveredEvidenceKey: null })],
    })
    const noBefore = await fixture.run(['evidence'])
    assert.equal(noBefore.ok, true, noBefore.message)
    assert.match(noBefore.output, /evidence 未取得/u)
    assert.match(noBefore.output, /比較可能な前後の観測 snapshot がありません/u)
    // 成功 delivery はあるが GitHub scope が無い goal。次の tick を待っても比較対象にはならない
    await writeCliEvidenceState(fixture.dataDir, {
      goals: [{ ...EVIDENCE_GOAL, key: 'local-only', scope: [] }],
      injectRequests: [cliInjectFixture({ goalKeys: ['local-only'] })],
    })
    const noGithubScope = await fixture.run(['evidence'])
    assert.equal(noGithubScope.ok, true, noGithubScope.message)
    assert.match(
      noGithubScope.output,
      /GitHub scope 付き goal に比較対象となる成功 delivery がありません/u,
    )
    assert.doesNotMatch(noGithubScope.output, /次の tick/u)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli evidence: state file を作らない・書き換えない（read-only の boundary）', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    await writeCliEvidenceState(fixture.dataDir, {
      observations: [cliSnapshotFixture('2026-11-19T08:00:00.000Z', { issueNumbers: ['10'] })],
      injectRequests: [cliInjectFixture()],
    })
    const file = path.join(fixture.dataDir, 'loop', 'state.json')
    await assertStateUnchangedAfter(
      await fs.readFile(file, 'utf8'),
      () => {
        return fs.readFile(file, 'utf8')
      },
      async () => {
        const result = await fixture.run(['evidence'])
        assert.equal(result.ok, true, result.message)
      },
    )

    // 不明な command の案内に evidence が出る（command 一覧から消えない）
    const unknown = await fixture.run(['evidance'])
    assert.equal(unknown.ok, false)
    assert.match(unknown.message, /loop_invalid_argument: 不明な command/u)
    assert.match(unknown.message, /evidence/u)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

// ---- goal purge（Issue #72: retire の 2 段目。key を明示した削除だけ）----

test('loop cli goal purge: retired の goal だけを state から除ける（active / paused は拒否、--key 必須、purge 後は goal 0 件でも list・status・evidence・history が rc 0）', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    await writeCliEvidenceState(fixture.dataDir, {
      goals: [
        { ...EVIDENCE_GOAL, objective: 'purge 前だけ見える目的の text' },
        {
          ...EVIDENCE_GOAL,
          key: 'retired-goal',
          objective: 'retired goal の目的の text',
          status: 'retired',
        },
      ],
    })

    // active は purge できない（retire が必要）
    const activeRejected = await fixture.run(['goal', 'purge', '--key', 'araya-quality'])
    assert.equal(activeRejected.ok, false)
    assert.match(
      activeRejected.message,
      /loop_goal_not_retired: goal araya-quality は status active です/u,
    )
    assert.match(activeRejected.message, /araya loop goal retire --key araya-quality/u)
    // paused も拒否（retire していない goal は消せない）
    assert.equal((await fixture.run(['goal', 'pause', '--key', 'araya-quality'])).ok, true)
    const pausedRejected = await fixture.run(['goal', 'purge', '--key', 'araya-quality'])
    assert.equal(pausedRejected.ok, false)
    assert.match(
      pausedRejected.message,
      /loop_goal_not_retired: goal araya-quality は status paused です/u,
    )
    // 無い key
    const missing = await fixture.run(['goal', 'purge', '--key', 'no-such-goal'])
    assert.equal(missing.ok, false)
    assert.match(missing.message, /loop_goal_not_found: goal key no-such-goal がありません/u)
    // key は --key でだけ受け取る（positional key は使わない）
    const missingFlag = await fixture.run(['goal', 'purge'])
    assert.equal(missingFlag.ok, false)
    assert.match(
      missingFlag.message,
      /loop_invalid_argument: --key が必要です（araya loop goal purge --key <key>/u,
    )
    const positional = await fixture.run(['goal', 'purge', 'retired-goal'])
    assert.equal(positional.ok, false)
    assert.match(positional.message, /loop_invalid_argument: --key が必要です/u)
    // 未知の goal subcommand の案内に purge が出る
    const unknown = await fixture.run(['goal', 'delete'])
    assert.equal(unknown.ok, false)
    assert.match(
      unknown.message,
      /goal の subcommand は list \/ add \/ update \/ pause \/ resume \/ retire \/ purge/u,
    )
    // 拒否した側は state を変えない
    assert.equal((await readLoopState(fixture.dataDir)).goals.length, 2)

    // purge は retired だけ。out は goal key と件数（objective などの text は出さない）
    const purged = await fixture.run(['goal', 'purge', '--key', 'retired-goal'])
    assert.equal(purged.ok, true, purged.message)
    assert.match(
      purged.output,
      /goal retired-goal を state から除去しました（status retired \/ goal 2 → 1 件）/u,
    )
    assert.match(
      purged.output,
      /履歴の goalKeys 参照は残しました: runs 0 \/ proposals 0 \/ inject requests 0 件/u,
    )
    assert.match(purged.output, /取り消しはできません/u)
    assert.doesNotMatch(purged.output, /目的の text/u)
    assert.deepEqual(
      (await readLoopState(fixture.dataDir)).goals.map((goal) => {
        return goal.key
      }),
      ['araya-quality'],
    )

    // resume した goal は purge できない（status gate が残り続ける）
    assert.equal((await fixture.run(['goal', 'resume', '--key', 'araya-quality'])).ok, true)
    assert.equal((await fixture.run(['goal', 'purge', '--key', 'araya-quality'])).ok, false)
    // retire → purge で goal を 0 件にできる
    assert.equal((await fixture.run(['goal', 'retire', '--key', 'araya-quality'])).ok, true)
    const lastPurged = await fixture.run(['goal', 'purge', '--key', 'araya-quality'])
    assert.equal(lastPurged.ok, true, lastPurged.message)
    assert.match(lastPurged.output, /goal 1 → 0 件/u)
    assert.deepEqual((await readLoopState(fixture.dataDir)).goals, [])

    // goal が 0 件になっても一覧・status・evidence・proposal history が読める（purge は state を壊さない）
    const list = await fixture.run(['goal', 'list'])
    assert.equal(list.ok, true, list.message)
    assert.match(list.output, /goal はありません/u)
    const status = await fixture.run(['status'])
    assert.equal(status.ok, true, status.message)
    assert.match(status.output, /active goals: 0\/0（max 20）/u)
    const evidence = await fixture.run(['evidence'])
    assert.equal(evidence.ok, true, evidence.message)
    const history = await fixture.run(['proposal', 'history'])
    assert.equal(history.ok, true, history.message)
    const injectList = await fixture.run(['inject', 'list'])
    assert.equal(injectList.ok, true, injectList.message)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli goal purge: 履歴の goalKeys 参照は key だけ残す（一覧は goal 一覧に無し marker 付き。goal の objective は出さない）', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    await writeCliEvidenceState(fixture.dataDir, {
      goals: [
        { ...EVIDENCE_GOAL, objective: '生きている goal の目的の text' },
        {
          ...EVIDENCE_GOAL,
          key: 'retired-goal',
          objective: 'purge する goal の目的の text',
          status: 'retired',
        },
      ],
      injectRequests: [
        cliInjectFixture({ goalKeys: ['retired-goal'] }),
        cliInjectFixture({
          key: 'loop-inject:cli-proposal-keep:1',
          requestId: 'loop-inject:cli-proposal-keep:1',
          proposalKey: 'cli-proposal-keep',
          goalKeys: ['araya-quality'],
        }),
      ],
    })
    await upsertProposal(fixture.dataDir, {
      key: 'cli-proposal',
      decision: 'dispatch',
      goalKeys: ['retired-goal'],
      reason: 'purge する goal の案件',
      occurrenceKey: 'loop:2026-11-19T08:00:00.000Z',
      nowMs: Date.parse('2026-11-19T08:00:00.000Z'),
      context: proposalContextFixture(),
    })
    await upsertProposal(fixture.dataDir, {
      key: 'cli-proposal-keep',
      decision: 'investigate',
      goalKeys: ['araya-quality'],
      reason: '生きている goal の案件',
      occurrenceKey: 'loop:2026-11-19T08:00:00.000Z',
      nowMs: Date.parse('2026-11-19T08:00:00.000Z'),
      context: proposalContextFixture(),
    })

    const purged = await fixture.run(['goal', 'purge', '--key', 'retired-goal'])
    assert.equal(purged.ok, true, purged.message)
    assert.match(purged.output, /inject requests 1 件/u)

    // proposal list / inject list / status は purge した key を「goal 一覧に無し」付きで出す（history snapshot はそのまま）
    const proposalList = await fixture.run(['proposal', 'list'])
    assert.equal(proposalList.ok, true, proposalList.message)
    assert.match(
      proposalList.output,
      /cli-proposal \[open\] dispatch goals=retired-goal（goal 一覧に無し）/u,
    )
    assert.match(proposalList.output, /cli-proposal-keep \[open\] investigate goals=araya-quality/u)
    assert.doesNotMatch(proposalList.output, /goals=araya-quality（goal 一覧に無し）/u)
    assert.doesNotMatch(proposalList.output, /araya-quality（goal 一覧に無し）/u)

    const injectList = await fixture.run(['inject', 'list'])
    assert.equal(injectList.ok, true, injectList.message)
    assert.match(injectList.output, /goals=retired-goal（goal 一覧に無し）/u)

    const status = await fixture.run(['status'])
    assert.equal(status.ok, true, status.message)
    assert.match(status.output, /goals=retired-goal（goal 一覧に無し）/u)

    // purge した goal の objective などの text はどこにも出ない（一覧系は key だけ参照する。残っている goal の objective は status に出る）
    for (const output of [purged.output, proposalList.output, injectList.output, status.output]) {
      assert.doesNotMatch(output, /purge する goal の目的の text/u)
    }

    // 一覧系は read-only（purge 後の state をそのまま保つ）
    const state = await readLoopState(fixture.dataDir)
    assert.deepEqual(
      state.goals.map((goal) => {
        return goal.key
      }),
      ['araya-quality'],
    )
    assert.deepEqual(state.injectRequests[0]?.goalKeys, ['retired-goal'])
    assert.deepEqual(state.proposals[0]?.goalKeys, ['retired-goal'])
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli evidence: purge 済み key を参照する delivery は案内だけ出す（goal の delivery 後 evidence は作らない）', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    await writeCliEvidenceState(fixture.dataDir, {
      goals: [EVIDENCE_GOAL, { ...EVIDENCE_GOAL, key: 'retired-goal', status: 'retired' }],
      observations: [
        cliSnapshotFixture('2026-11-19T08:00:00.000Z', { issueNumbers: ['10', '12'] }),
        cliSnapshotFixture('2026-11-19T09:00:00.000Z', { issueNumbers: ['12'] }),
      ],
      injectRequests: [
        cliInjectFixture(),
        cliInjectFixture({
          key: 'loop-inject:cli-retired:1',
          requestId: 'loop-inject:cli-retired:1',
          proposalKey: 'cli-retired',
          goalKeys: ['retired-goal'],
          injectedAt: '2026-11-19T08:50:00.000Z',
          updatedAt: '2026-11-19T08:50:00.000Z',
        }),
      ],
    })

    const before = await fixture.run(['evidence'])
    assert.equal(before.ok, true, before.message)
    // purge 前は retired goal も goal 単位の evidence が出る
    assert.match(before.output, /goal retired-goal/u)
    assert.doesNotMatch(before.output, /goal 一覧に無い key を参照する delivery/u)

    const purged = await fixture.run(['goal', 'purge', '--key', 'retired-goal'])
    assert.equal(purged.ok, true, purged.message)
    assert.match(purged.output, /成功 delivery 1 件の goal 後 evidence は以後出しません/u)

    const after = await fixture.run(['evidence'])
    assert.equal(after.ok, true, after.message)
    // goal 単位の evidence から purge した goal は消え、delivery 側の参照だけ出す
    assert.doesNotMatch(after.output, /goal retired-goal$/mu)
    assert.match(after.output, /goal araya-quality/u)
    assert.match(after.output, /goal 一覧に無い key を参照する delivery: 1 件（retired-goal）/u)
    assert.match(after.output, /purge した goal の delivery 後 evidence は作りません/u)

    // 比較できる goal evidence が無くなっても evidence は rc 0（空だと言い、案内に purge 済み key を出す）
    await writeCliEvidenceState(fixture.dataDir, {
      goals: [],
      observations: [cliSnapshotFixture('2026-11-19T08:00:00.000Z', { issueNumbers: ['10'] })],
      injectRequests: [cliInjectFixture({ goalKeys: ['retired-goal'] })],
    })
    const empty = await fixture.run(['evidence'])
    assert.equal(empty.ok, true, empty.message)
    assert.match(empty.output, /観測 snapshot がまだありません/u)
    assert.match(empty.output, /goal 一覧に無い key を参照する delivery: 1 件（retired-goal）/u)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli: goal update は --constraint の全置換で外れた制約を警告し、--constraint-append は追記する', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    const added = await fixture.run([
      'goal',
      'add',
      '--key',
      'quality',
      '--objective',
      '品質を上げる',
      '--constraint',
      '制約A,制約B',
    ])
    assert.equal(added.ok, true, added.message)

    const appended = await fixture.run([
      'goal',
      'update',
      '--key',
      'quality',
      '--constraint-append',
      '制約B,制約C',
    ])
    assert.equal(appended.ok, true, appended.message)
    assert.match(appended.output, /constraints: 制約A \/ 制約B → 制約A \/ 制約B \/ 制約C/u)
    assert.doesNotMatch(appended.output, /外れました/u)

    const replaced = await fixture.run([
      'goal',
      'update',
      '--key',
      'quality',
      '--constraint',
      '制約X',
    ])
    assert.equal(replaced.ok, true, replaced.message)
    assert.match(replaced.output, /⚠ constraints 3 件が外れました/u)

    const both = await fixture.run([
      'goal',
      'update',
      '--key',
      'quality',
      '--constraint',
      'x',
      '--constraint-append',
      'y',
    ])
    assert.equal(both.ok, false)
    assert.match(both.message, /同時に指定できません/u)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli: goal の --auto-dispatch は add・update で指定でき、inherit で戻せる（Issue #244）', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    const added = await fixture.run([
      'goal',
      'add',
      '--key',
      'quality',
      '--objective',
      '品質',
      '--auto-dispatch',
      'true',
    ])
    assert.equal(added.ok, true, added.message)
    assert.match(added.output, /autoDispatch: true/u)

    assert.match(
      (await fixture.run(['goal', 'update', '--key', 'quality', '--auto-dispatch', 'false']))
        .output,
      /autoDispatch: true → false/u,
    )

    const inherit = await fixture.run([
      'goal',
      'update',
      '--key',
      'quality',
      '--auto-dispatch',
      'inherit',
    ])
    assert.match(inherit.output, /autoDispatch: false → inherit/u)
    assert.match(inherit.output, /全体設定を継ぐ/u)

    const bad = await fixture.run(['goal', 'update', '--key', 'quality', '--auto-dispatch', 'yes'])
    assert.equal(bad.ok, false)
    assert.match(bad.message, /true か false/u)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli: goal の --permission は add・update で指定でき、inherit で戻せる（Issue #243）', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    const added = await fixture.run([
      'goal',
      'add',
      '--key',
      'quality',
      '--objective',
      '品質',
      '--permission',
      'read',
    ])
    assert.equal(added.ok, true, added.message)
    assert.match(added.output, /permission: read/u)

    assert.match(
      (await fixture.run(['goal', 'update', '--key', 'quality', '--permission', 'branch_pr']))
        .output,
      /permission: read → branch_pr/u,
    )

    const inherit = await fixture.run([
      'goal',
      'update',
      '--key',
      'quality',
      '--permission',
      'inherit',
    ])
    assert.match(inherit.output, /permission: branch_pr → inherit/u)
    assert.match(inherit.output, /未指定（作業可・merge\/deploy 不可）/u)

    const bad = await fixture.run(['goal', 'update', '--key', 'quality', '--permission', 'merge'])
    assert.equal(bad.ok, false)
    assert.match(bad.message, /read・branch_pr・inherit/u)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli: 不明な option は候補つきで拒否し、無変更の settings set を成功扱いにしない', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    await fixture.run(['goal', 'add', '--key', 'quality', '--objective', '品質を上げる'])

    const plural = await fixture.run(['goal', 'update', '--key', 'quality', '--constraints', 'x'])
    assert.equal(plural.ok, false)
    assert.match(plural.message, /不明な option --constraints.*--constraint のことですか/su)

    const camel = await fixture.run(['settings', 'set', '--proposalTtlHours', '720'])
    assert.equal(camel.ok, false)
    assert.match(camel.message, /--proposal-ttl-hours のことですか/u)

    const positional = await fixture.run(['settings', 'set', 'proposalTtlHours', '720'])
    assert.equal(positional.ok, false)
    assert.match(positional.message, /変更する項目を指定してください/u)

    const ok = await fixture.run(['settings', 'set', '--proposal-ttl-hours', '720'])
    assert.equal(ok.ok, true, ok.message)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli: subcommand 単位のヘルプに項目と置換・追記の違いを示す', () => {
  const help = loopSubcommandHelp(['goal', 'update', '--help'])
  assert.ok(help)
  assert.match(help, /--constraint-append/u)
  assert.match(help, /全置換/u)
  assert.match(loopSubcommandHelp(['settings', 'set', '-h']) ?? '', /--proposal-ttl-hours/u)
  assert.equal(loopSubcommandHelp(['status', '--help']), null)
})

test('loop cli preference: 好みを登録・訂正・取り下げし、履歴つきで一覧する', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    const added = await fixture.run([
      'preference',
      'add',
      '--text',
      '小さい PR に分ける',
      '--source',
      'issue #10',
    ])
    assert.equal(added.ok, true, added.message)
    const firstId = /pref-[0-9a-f]{8}/u.exec(added.output)?.[0] ?? ''
    const corrected = await fixture.run([
      'preference',
      'correct',
      '--id',
      firstId,
      '--text',
      'test を先に書く',
      '--source',
      '会話で訂正',
    ])
    assert.equal(corrected.ok, true, corrected.message)
    const secondId = /→ (pref-[0-9a-f]{8})/u.exec(corrected.output)?.[1] ?? ''

    assert.equal(
      (await fixture.run(['preference', 'list'])).output,
      [
        '使っている好み: 1 件（最大 20 件）',
        `- ${secondId} test を先に書く`,
        `    出所: 会話で訂正 / 登録: ${LOOP_NOW_ISO} / 訂正前: ${firstId}`,
        '使わなくなった好み: 1 件',
        `- ${firstId} 小さい PR に分ける`,
        `    出所: issue #10 / 登録: ${LOOP_NOW_ISO} / 終了: ${LOOP_NOW_ISO}（訂正後: ${secondId}）`,
      ].join('\n'),
    )

    const retired = await fixture.run([
      'preference',
      'retire',
      '--id',
      secondId,
      '--reason',
      '方針が変わった',
    ])
    assert.equal(retired.ok, true, retired.message)
    const listed = (await fixture.run(['preference', 'list'])).output
    assert.match(listed, /^使っている好み: 0 件/u)
    assert.match(listed, /（取り下げ: 方針が変わった）$/mu)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop cli preference: 項目が足りない・余るときは、保存せずに使い方を出す', async () => {
  const fixture = await makeLoopCliFixture()

  try {
    for (const args of [
      ['add', '--text', '好み'],
      ['add', '--text', '好み', '--source', '会話', '--id', 'pref-00000000'],
      ['correct', '--text', '好み', '--source', '会話'],
      ['retire', '--id', 'pref-00000000'],
      ['remove', '--id', 'pref-00000000'],
    ]) {
      const result = await fixture.run(['preference', ...args])
      assert.equal(result.ok, false)
      assert.match(
        result.message,
        /^loop_invalid_argument: .+\naraya loop preference list \| add \| correct \| retire$/mu,
      )
    }

    assert.equal((await readLoopState(fixture.dataDir)).preferences, undefined)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})
