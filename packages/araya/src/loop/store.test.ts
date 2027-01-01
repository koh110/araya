import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { test } from 'vite-plus/test'

import {
  enqueueGoalPatrolInject,
  enqueueLoopInject,
  finishLoopInject,
  gatePendingInjectOnProposalVerification,
  goalEvidenceOf,
  loopStateFilePath,
  mergeSettings,
  pauseExpiredGoals,
  prepareGoalDeletion,
  purgeGoal,
  readLoopState,
  readLoopStateJson,
  replaceLoopStateJson,
  reviewLoopProposal,
  recordLoopDigest,
  recordLoopInjectStall,
  recordLoopRun,
  resetSchedule,
  resolveProposal,
  setGoal,
  setGoalStatus,
  setLoopConversationId,
  takePendingInject,
  takeProposalReminder,
  updateLoopState,
  updateGoal,
  updateSettings,
  upsertProposal as upsertProposalWithContext,
  writeLoopState,
  recordPreference,
  retirePreference,
} from './store.ts'
import {
  DEFAULT_GOAL_PATROL_MINUTES,
  DEFAULT_GOAL_REVIEW_DAYS,
  DEFAULT_INJECT_COOLDOWN_MINUTES,
  DEFAULT_MAX_INJECTS_PER_DAY,
  DEFAULT_NOTIFY_DECISIONS,
  OBSERVATION_SNAPSHOTS_KEPT,
  OBSERVATION_SNAPSHOTS_MAX,
  LOOP_STATE_VERSION,
  MAX_GOALS,
  GOAL_PATROL_MINUTES_MAX,
  GOAL_PATROL_MINUTES_MIN,
  GOAL_PATROL_MIN_INTERVAL_MS,
  MAX_GOAL_EVIDENCE_DELIVERIES,
  MAX_INJECTS_KEPT,
  MAX_INJECT_ATTEMPTS,
  MAX_OPEN_PROPOSALS,
  MAX_PROPOSAL_EVIDENCE_KEYS,
  MAX_PROPOSALS_KEPT,
  MAX_RUNS_KEPT,
  appendObservationSnapshot,
  anyGoalChanged,
  defaultSettings,
  defaultState,
  goalFingerprintsOf,
  goalPatrolDue,
  goalPatrolIntervalMs,
  goalPatrolKeyOf,
  isoUtc,
  pinnedEvidenceKeysOf,
  proposalKeyOf,
  proposalQuestionIdOf,
  utcDayKey,
  type LoopGoal,
  type LoopGoalInput,
  type LoopInjectRequest,
  type LoopObservationSnapshot,
  type LoopProposal,
  type LoopProposalContext,
  type LoopProposalQuestion,
  type LoopRun,
  type LoopSettings,
  type LoopState,
  MAX_ACTIVE_PREFERENCES,
  MAX_PREFERENCES_KEPT,
  activePreferencesOf,
  type LoopPreference,
} from './model.ts'
import { answerDecisionInboxQuestion } from '../decision-inbox.ts'
import { typed } from '../typed.ts'

const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
const MINUTE_MS = 60_000
const execFileAsync = promisify(execFile)
const LOOP_STATE_MIGRATION_SCRIPT = fileURLToPath(
  new URL('../../../../scripts/migrate-loop-state-v12.mjs', import.meta.url),
)
const ARCHIVED_PROPOSAL_MIGRATION_SCRIPT = fileURLToPath(
  new URL('../../../../scripts/migrate-archived-loop-proposals.mjs', import.meta.url),
)

async function makeLoopFixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'araya-loop-store-test-')))

  return { root, dataDir: path.join(root, 'data') }
}

// 操作の前に読んだ値が、操作の後も同じであることを確かめる（before は呼び出し側で先に評価する）
async function assertUnchangedBy<T>(
  before: T,
  action: () => Promise<unknown>,
  read: () => Promise<T>,
) {
  await action()
  assert.equal(await read(), before)
}

// goal を追加し、reviewAt が追加した時刻から days 日後であることを確かめる。beforeMs は呼び出し側で追加より前に取る
async function addGoalDueAfterDays(dataDir: string, key: string, beforeMs: number, days: number) {
  const added = await setGoal(dataDir, { key, objective: 'o' })
  const reviewAtMs = Date.parse(added.goal.reviewAt ?? '')
  assert.ok(reviewAtMs >= beforeMs + days * DAY_MS)
  assert.ok(reviewAtMs <= Date.now() + days * DAY_MS)
  return added
}

function proposalContextFixture() {
  return typed<LoopProposalContext>({
    observedAt: '2026-11-19T08:00:00.000Z',
    checkedAt: '2026-11-19T08:00:00.000Z',
    questions: [
      {
        question: 'test proposal の選択を確認する',
        items: [
          {
            label: 'Issue #206',
            url: 'https://github.com/koh110/araya/issues/206',
            observedState: 'OPEN',
            currentState: 'OPEN',
            baselineKey: 'issue-206',
            checkedAt: '2026-11-19T08:00:00.000Z',
            status: 'active',
            verification: {
              status: 'verified',
              lastAttemptAt: '2026-11-19T08:00:00.000Z',
              lastVerifiedAt: '2026-11-19T08:00:00.000Z',
              failureCode: null,
            },
          },
        ],
        choices: [
          { id: 'a', meaning: '提案を進める' },
          { id: 'b', meaning: '現状を維持する' },
        ],
        ask: 'この判断が欲しい: 提案を進めるか。',
        recommendation: null,
        status: 'active',
        statusReason: null,
        statusReasonCode: null,
        manuallyReviewedAt: null,
      },
    ],
  })
}

// 対象の現在状態を確認できず、すべての質問が stale になった判断文脈（人間は応答できない）
function staleProposalContextFixture() {
  const context = proposalContextFixture()

  return typed<LoopProposalContext>({
    ...context,
    questions: context.questions.map((question) => {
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
              lastVerifiedAt: item.verification.lastVerifiedAt,
              failureCode: null,
            },
          }
        }),
        status: 'stale' as const,
        statusReason: '対象の現在状態を確認できません',
        statusReasonCode: 'manual-review' as const,
      }
    }),
  })
}

async function upsertProposal(
  dataDir: string,
  input: Omit<Parameters<typeof upsertProposalWithContext>[1], 'context'>,
) {
  return await upsertProposalWithContext(dataDir, {
    ...input,
    context: proposalContextFixture(),
  })
}

function runFixture(occurrenceKey: string, decidedAt: string, overrides: Partial<LoopRun> = {}) {
  return typed<LoopRun>({
    occurrenceKey,
    // occurrenceKey は plannedAt そのもの（loop:<ISO>）。schedule の advance は plannedAt を使う
    plannedAt: occurrenceKey.replace('loop:', ''),
    decidedAt,
    // v2: 'model' は判断 run、'precheck' は観測変化なしの code 側 noop（model を呼んでいない）
    source: 'model',
    decision: 'noop',
    reason: '変化なし',
    summary: '',
    goalKeys: ['quality'],
    missedOccurrences: 0,
    dispatched: false,
    observedRepos: [],
    observationGaps: [],
    conversationReads: { calls: 0, entries: 0, chars: 0 },
    ...overrides,
  })
}

function goalFixture(key: string, overrides: Partial<LoopGoal> = {}) {
  return typed<LoopGoal>({
    key,
    objective: `${key} の objective`,
    scope: [],
    constraints: [],
    status: 'active',
    createdAt: '2026-11-19T00:00:00.000Z',
    updatedAt: '2026-11-19T00:00:00.000Z',
    reviewAt: null,
    lastPatrolAt: null,
    ...overrides,
  })
}

function proposalFixture(key: string, overrides: Partial<LoopProposal> = {}) {
  return typed<LoopProposal>({
    key,
    decision: 'request_human',
    goalKeys: ['araya-quality'],
    reason: '優先順位を決めてください',
    createdAt: '2026-11-19T08:00:00.000Z',
    updatedAt: '2026-11-19T08:00:00.000Z',
    lastReminderAt: null,
    reminders: 0,
    expiresAt: isoUtc(Date.parse('2026-11-19T08:00:00.000Z') + 72 * HOUR_MS),
    status: 'open',
    evidenceOccurrenceKeys: ['loop:2026-11-19T08:00:00.000Z'],
    context: proposalContextFixture(),
    ...overrides,
  })
}

// 形が壊れていることを test したい state は型を通さず渡す（writeLoopState / readLoopState の検査を通す）
function brokenState(patch: Record<string, unknown>) {
  return typed<LoopState>(Object.assign(defaultState(), patch))
}

function invalidSettingsPatch(values: Record<string, unknown>) {
  const patch: Partial<LoopSettings> = {}
  Object.assign(patch, values)
  return patch
}

test('loop store: 10 件の対象を含む proposal を保存・回答・読み戻せる', async () => {
  const fixture = await makeLoopFixture()
  const context = proposalContextFixture()
  const question = context.questions[0]
  const item = question?.items[0]
  assert.ok(question !== undefined && item !== undefined)
  const proposal = proposalFixture('ten-items', {
    context: {
      ...context,
      questions: [
        {
          ...question,
          items: Array.from({ length: 10 }, (_, index) => {
            return {
              ...item,
              label: `Issue #${index + 1}`,
              url: `https://github.com/koh110/araya/issues/${index + 1}`,
            }
          }),
        },
      ],
    },
  })

  try {
    await writeLoopState(fixture.dataDir, { ...defaultState(), proposals: [proposal] })
    assert.deepEqual((await readLoopState(fixture.dataDir)).proposals[0], proposal)
    assert.equal(
      (
        await answerDecisionInboxQuestion(fixture.dataDir, {
          itemId: `loop-proposal:${proposal.key}:${proposal.createdAt}`,
          questionId: proposalQuestionIdOf(proposal.context.questions[0]!),
          choiceId: 'a',
          text: '',
          requestId: 'ten-items-answer',
          correctsAnswerId: null,
          nowMs: Date.parse('2026-11-19T09:00:00.000Z'),
        })
      ).created,
      true,
    )
    assert.equal((await readLoopState(fixture.dataDir)).proposalAnswers?.[0]?.targets.length, 10)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: 初期 state は現行形式で enabled=false・mode=active・自動実行の settings 既定を持ち、goal と settings を lock 付きで更新できる', async () => {
  const fixture = await makeLoopFixture()

  try {
    const initial = await readLoopState(fixture.dataDir)
    assert.deepEqual(initial, defaultState())
    assert.equal(initial.version, LOOP_STATE_VERSION)
    assert.deepEqual(initial.settings.notifyDecisions, [...DEFAULT_NOTIFY_DECISIONS])
    assert.equal(initial.settings.precheckObservation, true)
    assert.equal(initial.settings.watchdogHours, 24)
    assert.equal(initial.settings.digestHourUtc, 21)
    assert.equal(initial.settings.resetConversationAfterRuns, 24)
    assert.equal(initial.settings.goalReviewDays, DEFAULT_GOAL_REVIEW_DAYS)
    assert.equal(initial.settings.proposalTtlHours, 72)
    assert.equal(initial.settings.maxProposalReminders, 3)
    assert.deepEqual(initial.proposals, [])
    assert.equal(initial.loop.lastModelRunAt, null)
    assert.equal(initial.loop.lastDigestAt, null)
    assert.equal(initial.loop.conversationRuns, 0)
    assert.deepEqual(initial.loop.goalFingerprints, {})

    const added = await setGoal(
      fixture.dataDir,
      {
        key: 'araya-quality',
        objective: 'open issue と draft PR を拾って次作業の提案を作る',
        scope: ['github:koh110/araya'],
        constraints: ['merge は人間の承認後だけ'],
      },
      { replace: false },
    )
    assert.equal(added.created, true)
    assert.equal(added.goal.key, 'araya-quality')
    // Goal に期限が明示されていなければ無期限。
    assert.equal(added.goal.reviewAt, null)
    assert.equal(initial.settings.enabled, false)
    assert.equal(initial.settings.mode, 'active')
    assert.equal(initial.settings.autoDispatch, true)
    assert.equal(initial.settings.maxRunsPerDay, 0)
    assert.equal(initial.settings.maxInjectsPerDay, 0)
    assert.equal(initial.settings.injectCooldownMinutes, 0)
    assert.equal(initial.settings.goalReviewDays, 0)

    await assert.rejects(() => {
      return setGoal(
        fixture.dataDir,
        { key: 'araya-quality', objective: 'duplicate' },
        { replace: false },
      )
    }, /loop_goal_exists/)

    assert.equal(
      (
        await setGoal(
          fixture.dataDir,
          { key: 'araya-quality', objective: '更新後の objective', scope: ['github:koh110/araya'] },
          { replace: true },
        )
      ).created,
      false,
    )
    const state = await readLoopState(fixture.dataDir)
    assert.equal(state.goals.length, 1)
    assert.equal(state.goals[0]?.objective, '更新後の objective')
    assert.equal(state.goals[0]?.createdAt, added.goal.createdAt)
    // 更新で reviewAt を渡さなければ前の期限を保つ
    assert.equal(state.goals[0]?.reviewAt, added.goal.reviewAt)

    assert.equal((await setGoalStatus(fixture.dataDir, 'araya-quality', 'paused')).status, 'paused')
    await assert.rejects(() => {
      return setGoalStatus(fixture.dataDir, 'missing-key', 'active')
    }, /loop_goal_not_found/)

    const settings = await updateSettings(fixture.dataDir, {
      enabled: true,
      tickMinutes: 15,
      maxRunsPerDay: 3,
      notifyDecisions: ['noop', 'request_human'],
      watchdogHours: 12,
    })
    assert.equal(settings.enabled, true)
    assert.equal(settings.tickMinutes, 15)
    assert.equal(settings.maxRunsPerDay, 3)
    assert.deepEqual(settings.notifyDecisions, ['noop', 'request_human'])
    assert.equal(settings.watchdogHours, 12)
    assert.equal(settings.mode, 'active')
    // 旧 notifyNoop はもう存在しない
    assert.equal('notifyNoop' in settings, false)

    assert.equal((await fs.stat(loopStateFilePath(fixture.dataDir))).mode & 0o777, 0o600)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: deadline がUTCの5桁年へ正規化されても期限未指定の部分編集で保持する', async () => {
  const fixture = await makeLoopFixture()

  try {
    const storedReviewAt = '+010000-01-01T00:30:00.000Z'
    assert.equal(
      (
        await setGoal(
          fixture.dataDir,
          {
            key: 'year-boundary',
            objective: 'before',
            reviewAt: '9999-12-31T23:30:00-01:00',
          },
          { replace: false },
        )
      ).goal.reviewAt,
      storedReviewAt,
    )

    const updated = await updateGoal(fixture.dataDir, 'year-boundary', {
      objective: 'updated through patch',
    })
    assert.equal(updated.goal.objective, 'updated through patch')
    assert.equal(updated.goal.reviewAt, storedReviewAt)

    const upserted = await setGoal(
      fixture.dataDir,
      { key: 'year-boundary', objective: 'updated through upsert' },
      { replace: true },
    )
    assert.equal(upserted.goal.objective, 'updated through upsert')
    assert.equal(upserted.goal.reviewAt, storedReviewAt)
    assert.equal((await readLoopState(fixture.dataDir)).goals[0]?.reviewAt, storedReviewAt)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: settings の検証（mode=active は inject gate として受け、tickMinutes と inject settings の range）', async () => {
  const fixture = await makeLoopFixture()

  try {
    // Issue #31 で mode=active は「承認された dispatch を main 会話へ inject してよい」 setting になった
    // （loop_mode_unimplemented は廃止）。autoDispatch の既定は true
    const active = await updateSettings(fixture.dataDir, { mode: 'active' })
    assert.equal(active.mode, 'active')
    assert.equal(active.autoDispatch, true)
    assert.equal(active.maxInjectsPerDay, DEFAULT_MAX_INJECTS_PER_DAY)
    assert.equal(active.injectCooldownMinutes, DEFAULT_INJECT_COOLDOWN_MINUTES)
    assert.equal((await readLoopState(fixture.dataDir)).settings.mode, 'active')

    await assert.rejects(() => {
      return updateSettings(fixture.dataDir, { tickMinutes: 1 })
    }, /loop_settings_invalid/)

    assert.equal((await updateSettings(fixture.dataDir, { maxRunsPerDay: 0 })).maxRunsPerDay, 0)

    // 新しい settings の範囲チェック（mergeSettings 直接でも同じ誤り）
    const current = defaultSettings()
    // 型は正しいが範囲外の patch と、型自体が壊れている patch の両方を store / mergeSettings で弾く
    const invalidPatches: Record<string, unknown>[] = [
      { notifyDecisions: ['noop', 'bogus'] },
      { precheckObservation: 'true' },
      { watchdogHours: 0 },
      { watchdogHours: 169 },
      { digestHourUtc: 24 },
      { resetConversationAfterRuns: -1 },
      { resetConversationAfterRuns: 1001 },
      { goalReviewDays: 366 },
      { proposalTtlHours: 0 },
      { proposalTtlHours: 721 },
      { maxProposalReminders: 11 },
      { mode: 'careful' },
      { autoDispatch: 'true' },
      { maxInjectsPerDay: -1 },
      { maxInjectsPerDay: 11 },
      { injectCooldownMinutes: -1 },
      { injectCooldownMinutes: 1441 },
    ]

    for (const patch of invalidPatches) {
      const settingsPatch = invalidSettingsPatch(patch)

      assert.throws(() => {
        return mergeSettings(current, settingsPatch)
      }, /loop_settings_invalid/u)

      await assert.rejects(() => {
        return updateSettings(fixture.dataDir, settingsPatch)
      }, /loop_settings_invalid/)
    }

    // 境界値は通る。notifyDecisions は重複を取り除いて保持
    const merged = mergeSettings(current, {
      notifyDecisions: ['noop', 'noop', 'wait'],
      precheckObservation: false,
      watchdogHours: 168,
      digestHourUtc: null,
      resetConversationAfterRuns: 0,
      goalReviewDays: 0,
      proposalTtlHours: 720,
      maxProposalReminders: 0,
      tickMinutes: 5,
      maxRunsPerDay: 48,
      autoDispatch: true,
      maxInjectsPerDay: 0,
      injectCooldownMinutes: 0,
    })
    assert.deepEqual(merged.notifyDecisions, ['noop', 'wait'])
    assert.equal(merged.precheckObservation, false)
    assert.equal(merged.watchdogHours, 168)
    assert.equal(merged.digestHourUtc, null)
    assert.equal(merged.resetConversationAfterRuns, 0)
    assert.equal(merged.goalReviewDays, 0)
    assert.equal(merged.proposalTtlHours, 720)
    assert.equal(merged.maxProposalReminders, 0)
    assert.equal(merged.autoDispatch, true)
    assert.equal(merged.maxInjectsPerDay, 0)
    assert.equal(merged.injectCooldownMinutes, 0)
    assert.equal(merged.enabled, current.enabled)
    assert.equal(merged.mode, current.mode)

    const settings = await updateSettings(fixture.dataDir, { mode: 'dry_run', watchdogHours: 1 })
    assert.equal(settings.mode, 'dry_run')
    assert.equal(settings.watchdogHours, 1)

    const state = await readLoopState(fixture.dataDir)
    assert.equal(state.settings.watchdogHours, 1)
    assert.equal('notifyNoop' in state.settings, false)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: 同時更新は lock で直列化され、両方の goal が残る', async () => {
  const fixture = await makeLoopFixture()

  try {
    await Promise.all([
      setGoal(fixture.dataDir, { key: 'goal-one', objective: 'one' }),
      setGoal(fixture.dataDir, { key: 'goal-two', objective: 'two' }),
      setGoal(fixture.dataDir, { key: 'goal-three', objective: 'three' }),
    ])

    // lock で直列化されるので 3 件とも残る。lock 取得順は process 側で決まるため goal の並びは fix しない
    assert.deepEqual(
      (await readLoopState(fixture.dataDir)).goals
        .map((goal) => {
          return goal.key
        })
        .sort(),
      ['goal-one', 'goal-three', 'goal-two'],
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: 同じ occurrenceKey の run は書き込まず、記録は直近分だけ保つ（source model / precheck を保持）', async () => {
  const fixture = await makeLoopFixture()

  try {
    const first = await recordLoopRun(
      fixture.dataDir,
      runFixture('loop:2026-11-19T00:00:00.000Z', '2026-11-19T00:00:01.000Z'),
    )
    assert.equal(first.recorded, true)
    assert.equal(first.run.source, 'model')

    const replay = await recordLoopRun(
      fixture.dataDir,
      runFixture('loop:2026-11-19T00:00:00.000Z', '2026-11-19T00:09:00.000Z'),
    )
    assert.equal(replay.recorded, false)
    assert.equal(replay.run.decidedAt, '2026-11-19T00:00:01.000Z')

    // precheck noop（model を呼んでいない）も occurrence を 1 件消費する run として残る
    assert.equal(
      (
        await recordLoopRun(
          fixture.dataDir,
          runFixture('loop:2026-11-19T01:00:00.000Z', '2026-11-19T01:00:01.000Z', {
            source: 'precheck',
            reason: '観測 fingerprint が前回と同じため model を呼ばない',
          }),
        )
      ).recorded,
      true,
    )

    let state = await readLoopState(fixture.dataDir)
    assert.equal(state.loop.lastOccurrenceAt, '2026-11-19T01:00:00.000Z')
    assert.equal(state.loop.lastRunAt, '2026-11-19T01:00:01.000Z')
    // recordLoopRun が watchdog の基準も進める（source: 'model' の run だけ。precheck noop と
    // 同じ occurrenceKey の replay は進めない）。tick は別途 lastModelRunAt を書き直さない
    assert.equal(state.loop.lastModelRunAt, '2026-11-19T00:00:01.000Z')
    assert.equal(state.runs[1]?.source, 'precheck')

    function padded(value: number) {
      return String(value).padStart(4, '0')
    }

    for (let index = 0; index < MAX_RUNS_KEPT + 5; index += 1) {
      await recordLoopRun(
        fixture.dataDir,
        runFixture(
          `loop:2026-11-20T00:${padded(index)}:00.000Z`,
          `2026-11-20T00:${padded(index)}:01.000Z`,
        ),
      )
    }

    state = await readLoopState(fixture.dataDir)
    assert.equal(state.runs.length, MAX_RUNS_KEPT)
    assert.equal(state.runs[0]?.occurrenceKey, `loop:2026-11-20T00:${padded(5)}:00.000Z`)
    assert.equal(
      state.runs.at(-1)?.occurrenceKey,
      `loop:2026-11-20T00:${padded(MAX_RUNS_KEPT + 4)}:00.000Z`,
    )

    await setLoopConversationId(fixture.dataDir, 42)
    await resetSchedule(fixture.dataDir)
    state = await readLoopState(fixture.dataDir)
    assert.equal(state.loop.conversationId, 42)
    assert.equal(state.loop.lastOccurrenceAt, null)
    // schedule reset は run 記録・settings・proposals を保つ
    assert.equal(state.runs.length, MAX_RUNS_KEPT)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store evidence: 同じ occurrence の run と observation を同じ更新で保存し、重複時は追加変更しない', async () => {
  const fixture = await makeLoopFixture()
  const snapshot = evidenceSnapshotFixture('2026-11-20T09:00:00.000Z', { issueNumbers: ['10'] })
  let mutationCalls = 0

  try {
    const run = runFixture('loop:2026-11-20T09:00:00.000Z', '2026-11-20T09:00:01.000Z')
    assert.equal(
      (
        await recordLoopRun(fixture.dataDir, run, (state) => {
          mutationCalls += 1
          state.loop.observations = appendObservationSnapshot(
            state.loop.observations,
            snapshot,
            pinnedEvidenceKeysOf(state),
          )
        })
      ).recorded,
      true,
    )

    const persisted = await readLoopState(fixture.dataDir)
    assert.deepEqual(
      persisted.runs.map((entry) => {
        return entry.occurrenceKey
      }),
      [run.occurrenceKey],
    )
    assert.deepEqual(
      persisted.loop.observations.map((entry) => {
        return entry.occurrenceKey
      }),
      [snapshot.occurrenceKey],
    )

    assert.equal(
      (
        await recordLoopRun(fixture.dataDir, run, (state) => {
          mutationCalls += 1
          state.loop.observations = appendObservationSnapshot(
            state.loop.observations,
            evidenceSnapshotFixture('2026-11-20T09:01:00.000Z'),
            pinnedEvidenceKeysOf(state),
          )
        })
      ).recorded,
      false,
    )
    assert.equal(mutationCalls, 1)
    assert.deepEqual(await readLoopState(fixture.dataDir), persisted)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: 壊れた state は復旧せず誤り、書き込みは atomic（一時 file を残さない）', async () => {
  const fixture = await makeLoopFixture()

  try {
    await writeLoopState(fixture.dataDir, defaultState())
    await fs.writeFile(loopStateFilePath(fixture.dataDir), '{ not json', 'utf8')

    await assert.rejects(() => {
      return readLoopState(fixture.dataDir)
    }, /loop_state_invalid/)

    await assert.rejects(() => {
      return updateLoopState(fixture.dataDir, (state) => {
        state.settings.enabled = true
      })
    }, /loop_state_invalid/)

    assert.deepEqual(
      (await fs.readdir(path.dirname(loopStateFilePath(fixture.dataDir)))).filter((entry) => {
        return entry.endsWith('.tmp')
      }),
      [],
    )

    await fs.writeFile(loopStateFilePath(fixture.dataDir), JSON.stringify({ version: 99 }), 'utf8')
    await assert.rejects(() => {
      return readLoopState(fixture.dataDir)
    }, /loop_state_invalid/)

    // version 2 でも field が欠けていれば loop_state_invalid（黙って既定値で作り直さない）
    await writeLoopState(fixture.dataDir, defaultState())

    const currentStateWithoutContext: { proposals: Array<Record<string, unknown>> } = JSON.parse(
      JSON.stringify({
        ...defaultState(),
        proposals: [proposalFixture('missing-required-context')],
      }),
    )
    delete currentStateWithoutContext.proposals[0]?.context
    await fs.writeFile(
      loopStateFilePath(fixture.dataDir),
      JSON.stringify(currentStateWithoutContext),
      'utf8',
    )
    await assert.rejects(() => {
      return readLoopState(fixture.dataDir)
    }, /loop_state_invalid/)

    await writeLoopState(fixture.dataDir, defaultState())

    // settings の range 外
    await assert.rejects(() => {
      return writeLoopState(
        fixture.dataDir,
        brokenState({ settings: { ...defaultSettings(), watchdogHours: 10_000 } }),
      )
    }, /loop_state_invalid/)

    // 旧 notifyNoop だけの settings（notifyDecisions が無い）は v2 の形ではない
    const legacySettings: Partial<LoopSettings> = JSON.parse(
      JSON.stringify({ ...defaultSettings(), notifyNoop: true }),
    )
    delete legacySettings.notifyDecisions
    await assert.rejects(() => {
      return writeLoopState(fixture.dataDir, brokenState({ settings: legacySettings }))
    }, /loop_state_invalid/)

    // run の source 欠落
    await assert.rejects(() => {
      return writeLoopState(
        fixture.dataDir,
        brokenState({
          runs: [
            {
              ...runFixture('loop:2026-11-19T00:00:00.000Z', '2026-11-19T00:00:01.000Z'),
              source: undefined,
            },
          ],
        }),
      )
    }, /loop_state_invalid/)

    // goal の reviewAt 欠落（v2 は null を含む reviewAt を要求する）
    await assert.rejects(() => {
      return writeLoopState(
        fixture.dataDir,
        brokenState({ goals: [{ ...goalFixture('no-review'), reviewAt: undefined }] }),
      )
    }, /loop_state_invalid/)

    // loop の新しい field 欠落
    await assert.rejects(() => {
      return writeLoopState(
        fixture.dataDir,
        brokenState({
          loop: {
            ...defaultState().loop,
            goalFingerprints: undefined,
            conversationRuns: undefined,
          },
        }),
      )
    }, /loop_state_invalid/)

    // proposals が配列でない（migration で埋める前提が崩れている）
    await assert.rejects(() => {
      return writeLoopState(fixture.dataDir, brokenState({ proposals: undefined }))
    }, /loop_state_invalid/)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: setGoalStatus は、想定した status と違う goal を変えない', async () => {
  const fixture = await makeLoopFixture()

  try {
    await writeLoopState(fixture.dataDir, {
      ...defaultState(),
      goals: [
        goalFixture('active-goal'),
        goalFixture('paused-goal', { status: 'paused' }),
        goalFixture('retired-goal', { status: 'retired' }),
      ],
    })
    const before = await readLoopState(fixture.dataDir)

    // 画面が古いまま操作しても、退役した goal を戻さない
    await assert.rejects(() => {
      return setGoalStatus(fixture.dataDir, 'retired-goal', 'active', { status: 'paused' })
    }, /loop_goal_changed: goal retired-goal は status retired です/u)
    await assert.rejects(() => {
      return setGoalStatus(fixture.dataDir, 'paused-goal', 'paused', { status: 'active' })
    }, /loop_goal_changed: goal paused-goal は status paused です/u)
    assert.deepEqual((await readLoopState(fixture.dataDir)).goals, before.goals)

    const paused = await setGoalStatus(fixture.dataDir, 'active-goal', 'paused', {
      status: 'active',
    })
    assert.equal(paused.status, 'paused')
    const resumed = await setGoalStatus(fixture.dataDir, 'paused-goal', 'active', {
      status: 'paused',
    })
    assert.equal(resumed.status, 'active')
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: setGoalStatus active は review 期限を過ぎた goal の期限を goalReviewDays だけ伸ばす（次の tick で再 pause しない）', async () => {
  const fixture = await makeLoopFixture()
  const nowMs = Date.now()
  const futureReviewAt = isoUtc(nowMs + DAY_MS)

  try {
    await writeLoopState(fixture.dataDir, {
      ...defaultState(),
      goals: [
        goalFixture('expired-goal', { reviewAt: isoUtc(nowMs - DAY_MS) }),
        goalFixture('future-goal', { reviewAt: futureReviewAt }),
        goalFixture('none-goal', { reviewAt: null }),
        goalFixture('paused-past-goal', { status: 'paused', reviewAt: '2026-01-01T00:00:00.000Z' }),
      ],
    })

    assert.deepEqual(
      (await pauseExpiredGoals(fixture.dataDir, nowMs)).map((goal) => {
        return goal.key
      }),
      ['expired-goal'],
    )

    const resumed = await setGoalStatus(fixture.dataDir, 'expired-goal', 'active')
    // 期限設定がない状態では resume 時に期限を解除する（次 tick で即 pause しない）
    assert.ok(Date.parse(resumed.updatedAt) >= nowMs)
    assert.equal(resumed.reviewAt, null)
    // resume 後は同じ goal を繰り返さない
    assert.equal((await pauseExpiredGoals(fixture.dataDir, Date.now())).length, 0)

    // まだ過ぎていない期限は動かさない
    assert.equal(
      (await setGoalStatus(fixture.dataDir, 'future-goal', 'active')).reviewAt,
      futureReviewAt,
    )

    // 無期限の goal は resume でも null のまま（期限を作らない）
    assert.equal((await setGoalStatus(fixture.dataDir, 'none-goal', 'active')).reviewAt, null)

    // pause は review 期限を変えない（resume で決める）
    assert.equal(
      (await setGoalStatus(fixture.dataDir, 'expired-goal', 'paused')).reviewAt,
      resumed.reviewAt,
    )

    // goalReviewDays=0 の設定で過ぎた期限を resume するなら無期限に戻す
    await updateSettings(fixture.dataDir, { goalReviewDays: 0 })
    assert.equal(
      (await setGoalStatus(fixture.dataDir, 'paused-past-goal', 'active')).reviewAt,
      null,
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: goal key / objective / scope / constraint の検証', async () => {
  const fixture = await makeLoopFixture()

  try {
    const created = await setGoal(fixture.dataDir, {
      key: 'araya-quality',
      objective: '  更新後の objective  ',
      scope: [' github:koh110/araya ', 'github:koh110/araya', 'local:notes'],
      constraints: ['merge は人間の承認後だけ', 'merge は人間の承認後だけ'],
    })
    assert.equal(created.goal.key, 'araya-quality')
    // scope / constraint の文字列はtrim・重複除去せず保持する
    assert.deepEqual(created.goal.scope, [
      ' github:koh110/araya ',
      'github:koh110/araya',
      'local:notes',
    ])
    assert.deepEqual(created.goal.constraints, [
      'merge は人間の承認後だけ',
      'merge は人間の承認後だけ',
    ])
    assert.equal(created.goal.objective, '更新後の objective')

    const invalidGoals: LoopGoalInput[] = [
      { key: 'Bad_Key', objective: 'o' },
      { key: '-lead', objective: 'o' },
      { key: 'a'.repeat(65), objective: 'o' },
      { key: '', objective: 'o' },
      { key: 'ok-key', objective: '   ' },
      { key: 'ok-key', objective: 'x'.repeat(1501) },
      {
        key: 'ok-key',
        objective: 'o',
        scope: Array.from({ length: 13 }, (unused, index) => {
          return `github:a${index}/b`
        }),
      },
      { key: 'ok-key', objective: 'o', scope: ['x'.repeat(201)] },
      { key: 'ok-key', objective: 'o', scope: ['\n'] },
      {
        key: 'ok-key',
        objective: 'o',
        constraints: Array.from({ length: 13 }, () => {
          return 'c'
        }),
      },
      { key: 'ok-key', objective: 'o', constraints: ['c'.repeat(301)] },
      { key: 'ok-key', objective: 'o', constraints: ['\n'] },
    ]

    for (const input of invalidGoals) {
      await assert.rejects(() => {
        return setGoal(fixture.dataDir, input, { replace: true })
      }, /loop_goal_invalid/)
    }

    // 誤り後も state は変わらない（書き込み前に止まる）
    assert.deepEqual(
      (await readLoopState(fixture.dataDir)).goals.map((goal) => {
        return goal.key
      }),
      ['araya-quality'],
    )

    // goal は最大 MAX_GOALS 件
    for (let index = 0; index < MAX_GOALS - 1; index += 1) {
      await setGoal(fixture.dataDir, { key: `goal-${index}`, objective: 'o' })
    }

    await assert.rejects(() => {
      return setGoal(fixture.dataDir, { key: 'goal-over-limit', objective: 'o' })
    }, /loop_goal_limit/)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: setGoal は settings.goalReviewDays で reviewAt を入れ、更新では保持し none / 日付 / ISO を受け取る', async () => {
  const fixture = await makeLoopFixture()

  try {
    await updateSettings(fixture.dataDir, { goalReviewDays: 7 })
    const added = await addGoalDueAfterDays(fixture.dataDir, 'review-default', Date.now(), 7)

    assert.equal(
      (
        await setGoal(
          fixture.dataDir,
          { key: 'review-default', objective: '更新' },
          { replace: true },
        )
      ).goal.reviewAt,
      added.goal.reviewAt,
    )

    assert.equal(
      (
        await setGoal(fixture.dataDir, {
          key: 'review-date',
          objective: 'o',
          reviewAt: '2026-12-01',
        })
      ).goal.reviewAt,
      '2026-12-01T00:00:00.000Z',
    )

    assert.equal(
      (
        await setGoal(fixture.dataDir, {
          key: 'review-iso',
          objective: 'o',
          reviewAt: '2026-12-02T09:30:00.000Z',
        })
      ).goal.reviewAt,
      '2026-12-02T09:30:00.000Z',
    )

    assert.equal(
      (
        await setGoal(fixture.dataDir, {
          key: 'review-none',
          objective: 'o',
          reviewAt: 'none',
        })
      ).goal.reviewAt,
      null,
    )

    assert.equal(
      (
        await setGoal(fixture.dataDir, {
          key: 'review-null',
          objective: 'o',
          reviewAt: null,
        })
      ).goal.reviewAt,
      null,
    )

    // 更新で 'none' を渡すと無期限に戻す
    assert.equal(
      (
        await setGoal(
          fixture.dataDir,
          { key: 'review-date', objective: '更新', reviewAt: 'none' },
          { replace: true },
        )
      ).goal.reviewAt,
      null,
    )

    await assert.rejects(() => {
      return setGoal(fixture.dataDir, { key: 'review-bad', objective: 'o', reviewAt: 'not-a-date' })
    }, /loop_goal_invalid/)

    // 不正な reviewAt の更新では既存 goal の期限がそのまま残る
    const state = await readLoopState(fixture.dataDir)
    assert.equal(
      state.goals.find((goal) => {
        return goal.key === 'review-default'
      })?.reviewAt,
      added.goal.reviewAt,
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

test('loop store: settings.goalReviewDays=0 は 新しい goal を無期限にする', async () => {
  const fixture = await makeLoopFixture()

  try {
    assert.equal((await updateSettings(fixture.dataDir, { goalReviewDays: 0 })).goalReviewDays, 0)

    assert.equal(
      (await setGoal(fixture.dataDir, { key: 'review-zero', objective: 'o' })).goal.reviewAt,
      null,
    )

    assert.equal(
      (await readLoopState(fixture.dataDir)).goals.find((goal) => {
        return goal.key === 'review-zero'
      })?.reviewAt,
      null,
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: pauseExpiredGoals は reviewAt を過ぎた active goal だけ paused にして変更分を返す', async () => {
  const fixture = await makeLoopFixture()

  try {
    await writeLoopState(fixture.dataDir, {
      ...defaultState(),
      goals: [
        goalFixture('expired-goal', { reviewAt: '2026-11-19T08:00:00.000Z' }),
        goalFixture('boundary-goal', { reviewAt: '2026-11-19T09:00:00.000Z' }),
        goalFixture('future-goal', { reviewAt: '2026-12-19T00:00:00.000Z' }),
        goalFixture('none-goal', { reviewAt: null }),
        goalFixture('already-paused', { status: 'paused', reviewAt: '2026-11-19T07:00:00.000Z' }),
        goalFixture('retired-goal', { status: 'retired', reviewAt: '2026-11-19T07:00:00.000Z' }),
      ],
    })

    const nowMs = Date.parse('2026-11-19T09:00:00.000Z')
    const paused = await pauseExpiredGoals(fixture.dataDir, nowMs)

    // reviewAt <= now の active だけ。境界（reviewAt === now）も含む
    assert.deepEqual(
      paused.map((goal) => {
        return goal.key
      }),
      ['expired-goal', 'boundary-goal'],
    )
    assert.deepEqual(
      paused.map((goal) => {
        return goal.updatedAt
      }),
      ['2026-11-19T09:00:00.000Z', '2026-11-19T09:00:00.000Z'],
    )
    assert.equal(paused[0]?.reviewAt, '2026-11-19T08:00:00.000Z')

    assert.deepEqual(
      (await readLoopState(fixture.dataDir)).goals.map((goal) => {
        return `${goal.key}=${goal.status}`
      }),
      [
        'expired-goal=paused',
        'boundary-goal=paused',
        'future-goal=active',
        'none-goal=active',
        'already-paused=paused',
        'retired-goal=retired',
      ],
    )

    // 2 回目以降は変更がない（毎回 paused を返さない）
    assert.deepEqual(await pauseExpiredGoals(fixture.dataDir, nowMs + DAY_MS), [])
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: upsertProposal は同じ key の open を更新し、open 上限と evidence 件数で抑止する', async () => {
  const fixture = await makeLoopFixture()

  try {
    const key = proposalKeyOf({ goalKeys: ['araya-quality'], decision: 'request_human' })
    const created = await upsertProposal(fixture.dataDir, {
      key,
      decision: 'request_human',
      goalKeys: ['araya-quality', 'araya-quality'],
      reason: '最初の理由',
      occurrenceKey: 'loop:2026-11-19T08:00:00.000Z',
      nowMs: Date.parse('2026-11-19T08:00:00.000Z'),
    })
    assert.equal(created.created, true)
    assert.equal(created.proposal?.key, key)
    assert.deepEqual(created.proposal?.goalKeys, ['araya-quality'])
    assert.equal(created.proposal?.status, 'open')
    assert.equal(created.proposal?.reminders, 0)
    assert.equal(created.proposal?.lastReminderAt, null)
    assert.equal(
      created.proposal?.expiresAt,
      isoUtc(Date.parse('2026-11-19T08:00:00.000Z') + 72 * HOUR_MS),
    )

    // 同じ key（同じ goal keys + decision）の open は 1 件に寄せる。期限・提醒回数・作成時刻は据え置く
    const merged = await upsertProposal(fixture.dataDir, {
      key,
      decision: 'request_human',
      goalKeys: ['araya-quality'],
      reason: 'x'.repeat(400),
      occurrenceKey: 'loop:2026-11-19T09:00:00.000Z',
      nowMs: Date.parse('2026-11-19T09:00:00.000Z'),
    })
    assert.equal(merged.created, false)
    assert.equal(merged.proposal?.createdAt, '2026-11-19T08:00:00.000Z')
    assert.equal(merged.proposal?.updatedAt, '2026-11-19T09:00:00.000Z')
    assert.equal(merged.proposal?.expiresAt, created.proposal?.expiresAt)
    assert.equal(merged.proposal?.reminders, 0)
    assert.equal(merged.proposal?.reason, 'x'.repeat(300))
    assert.deepEqual(merged.proposal?.evidenceOccurrenceKeys, [
      'loop:2026-11-19T08:00:00.000Z',
      'loop:2026-11-19T09:00:00.000Z',
    ])

    let state = await readLoopState(fixture.dataDir)
    assert.equal(state.proposals.length, 1)

    // evidence の occurrence key は新しいものを MAX_PROPOSAL_EVIDENCE_KEYS 件だけ保つ
    for (let index = 3; index <= 14; index += 1) {
      await upsertProposal(fixture.dataDir, {
        key,
        decision: 'request_human',
        goalKeys: ['araya-quality'],
        reason: '同じ状況',
        occurrenceKey: `loop:${index}`,
        nowMs: Date.parse('2026-11-19T09:30:00.000Z'),
      })
    }

    state = await readLoopState(fixture.dataDir)
    const evidence = state.proposals[0]?.evidenceOccurrenceKeys ?? []
    assert.equal(evidence.length, MAX_PROPOSAL_EVIDENCE_KEYS)
    assert.equal(evidence[0], 'loop:5')
    assert.equal(evidence.at(-1), 'loop:14')

    // open が MAX_OPEN_PROPOSALS 以上では新しい proposal を作らない（既存の open 更新は続く）
    const room =
      MAX_OPEN_PROPOSALS -
      (await readLoopState(fixture.dataDir)).proposals.filter((proposal) => {
        return proposal.status === 'open'
      }).length
    assert.ok(room > 0)

    for (let index = 0; index < room + 2; index += 1) {
      const result = await upsertProposal(fixture.dataDir, {
        key: `other-${index}`,
        decision: 'dispatch',
        goalKeys: [`goal-${index}`],
        reason: 'r',
        occurrenceKey: `loop:other-${index}`,
        nowMs: Date.parse('2026-11-19T10:00:00.000Z'),
      })
      assert.equal(result.created, index < room)
      assert.equal(result.proposal === null, index >= room)
    }

    state = await readLoopState(fixture.dataDir)
    assert.equal(
      state.proposals.filter((proposal) => {
        return proposal.status === 'open'
      }).length,
      MAX_OPEN_PROPOSALS,
    )

    const stillUpdated = await upsertProposal(fixture.dataDir, {
      key,
      decision: 'request_human',
      goalKeys: ['araya-quality'],
      reason: '上限後も更新される',
      occurrenceKey: 'loop:late',
      nowMs: Date.parse('2026-11-19T10:30:00.000Z'),
    })
    assert.equal(stillUpdated.created, false)
    assert.equal(stillUpdated.proposal?.reason, '上限後も更新される')

    // resolved 済みの同じ key は新しい open として作り直す（open 枠を 1 件空けてから確認する）
    const reopenedKey = 'resolved-then-open'
    await resolveProposal(fixture.dataDir, 'other-0', Date.parse('2026-11-19T11:00:00.000Z'))

    assert.equal(
      (
        await upsertProposal(fixture.dataDir, {
          key: reopenedKey,
          decision: 'investigate',
          goalKeys: ['goal-x'],
          reason: 'old',
          occurrenceKey: 'loop:old',
          nowMs: Date.parse('2026-11-19T11:10:00.000Z'),
        })
      ).created,
      true,
    )

    await resolveProposal(fixture.dataDir, reopenedKey, Date.parse('2026-11-19T11:20:00.000Z'))

    const reopened = await upsertProposal(fixture.dataDir, {
      key: reopenedKey,
      decision: 'investigate',
      goalKeys: ['goal-x'],
      reason: 'new',
      occurrenceKey: 'loop:new',
      nowMs: Date.parse('2026-11-19T11:30:00.000Z'),
    })
    assert.equal(reopened.created, true)
    assert.equal(reopened.proposal?.status, 'open')
    assert.equal(reopened.proposal?.reminders, 0)
    assert.equal(reopened.proposal?.createdAt, '2026-11-19T11:30:00.000Z')

    assert.deepEqual(
      (await readLoopState(fixture.dataDir)).proposals
        .filter((proposal) => {
          return proposal.key === reopenedKey
        })
        .map((proposal) => {
          return `${proposal.status}:${proposal.reason}`
        }),
      ['resolved:old', 'open:new'],
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: 質問が無効になった同じ key の proposal は、期限内なら積み上げず 1 件を更新する', async () => {
  const fixture = await makeLoopFixture()

  try {
    const key = proposalKeyOf({ goalKeys: ['araya-quality'], decision: 'investigate' })
    const baseMs = Date.parse('2026-11-19T00:00:00.000Z')
    function input(hour: number, context: LoopProposalContext) {
      return {
        key,
        decision: 'investigate' as const,
        goalKeys: ['araya-quality'],
        reason: `${hour} 時の理由`,
        occurrenceKey: `loop:${hour}`,
        nowMs: baseMs + hour * HOUR_MS,
        context,
      }
    }

    // 有効な質問がある間の更新と、質問が無効になった後の再提案を、同じ key で繰り返す
    const results = [
      await upsertProposalWithContext(fixture.dataDir, input(0, proposalContextFixture())),
      await upsertProposalWithContext(fixture.dataDir, input(1, staleProposalContextFixture())),
      await upsertProposalWithContext(fixture.dataDir, input(2, staleProposalContextFixture())),
      await upsertProposalWithContext(fixture.dataDir, input(3, staleProposalContextFixture())),
    ]

    assert.deepEqual(
      results.map((result) => {
        return result.created
      }),
      [true, false, false, false],
    )

    const state = await readLoopState(fixture.dataDir)
    assert.equal(state.proposals.length, 1)
    const [proposal] = state.proposals
    assert.equal(proposal?.status, 'open')
    assert.equal(proposal?.createdAt, '2026-11-19T00:00:00.000Z')
    assert.equal(proposal?.updatedAt, '2026-11-19T03:00:00.000Z')
    // 期限は最初の提案のまま据え置き、更新のたびに延ばさない
    assert.equal(proposal?.expiresAt, results[0]?.proposal?.expiresAt)
    assert.equal(proposal?.reason, '3 時の理由')
    assert.deepEqual(proposal?.evidenceOccurrenceKeys, ['loop:0', 'loop:1', 'loop:2', 'loop:3'])
    assert.equal(proposal?.context.questions[0]?.status, 'stale')
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: 期限が切れた stale proposal は更新せず保持し、同じ key の再提案は新しい record にする', async () => {
  const fixture = await makeLoopFixture()

  try {
    const key = proposalKeyOf({ goalKeys: ['araya-quality'], decision: 'investigate' })
    const baseMs = Date.parse('2026-11-19T00:00:00.000Z')
    assert.equal(
      (
        await upsertProposalWithContext(fixture.dataDir, {
          key,
          decision: 'investigate',
          goalKeys: ['araya-quality'],
          reason: '期限内の提案',
          occurrenceKey: 'loop:first',
          nowMs: baseMs,
          context: staleProposalContextFixture(),
        })
      ).created,
      true,
    )

    // 既定の期限（72 時間）を過ぎた提案は、未回答の記録としてそのまま残す
    assert.equal(
      (
        await upsertProposalWithContext(fixture.dataDir, {
          key,
          decision: 'investigate',
          goalKeys: ['araya-quality'],
          reason: '期限後の提案',
          occurrenceKey: 'loop:second',
          nowMs: baseMs + 73 * HOUR_MS,
          context: staleProposalContextFixture(),
        })
      ).created,
      true,
    )

    assert.deepEqual(
      (await readLoopState(fixture.dataDir)).proposals.map((proposal) => {
        return [proposal.reason, proposal.updatedAt]
      }),
      [
        ['期限内の提案', '2026-11-19T00:00:00.000Z'],
        ['期限後の提案', '2026-11-22T01:00:00.000Z'],
      ],
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: 有効な質問を持つ再提案は、stale の proposal を書き換えず新しい record にする', async () => {
  const fixture = await makeLoopFixture()

  try {
    const key = proposalKeyOf({ goalKeys: ['araya-quality'], decision: 'request_human' })
    const baseMs = Date.parse('2026-11-19T00:00:00.000Z')
    assert.equal(
      (
        await upsertProposalWithContext(fixture.dataDir, {
          key,
          decision: 'request_human',
          goalKeys: ['araya-quality'],
          reason: '状態を確認できなかった提案',
          occurrenceKey: 'loop:stale',
          nowMs: baseMs,
          context: staleProposalContextFixture(),
        })
      ).created,
      true,
    )

    // 質問が有効になった再提案は、新しい期限と作成時刻を持つ別の提案として人間に提示する
    assert.equal(
      (
        await upsertProposalWithContext(fixture.dataDir, {
          key,
          decision: 'request_human',
          goalKeys: ['araya-quality'],
          reason: '状態を確認できた提案',
          occurrenceKey: 'loop:active',
          nowMs: baseMs + HOUR_MS,
          context: proposalContextFixture(),
        })
      ).created,
      true,
    )

    assert.deepEqual(
      (await readLoopState(fixture.dataDir)).proposals.map((proposal) => {
        return [proposal.reason, proposal.createdAt, proposal.context.questions[0]?.status]
      }),
      [
        ['状態を確認できなかった提案', '2026-11-19T00:00:00.000Z', 'stale'],
        ['状態を確認できた提案', '2026-11-19T01:00:00.000Z', 'active'],
      ],
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: key が違う stale proposal は、同じ goal を対象にしていても更新しない', async () => {
  const fixture = await makeLoopFixture()

  try {
    const baseMs = Date.parse('2026-11-19T00:00:00.000Z')
    const inputs = [
      { decision: 'investigate', goalKeys: ['araya-quality'] },
      { decision: 'request_human', goalKeys: ['araya-quality'] },
      { decision: 'request_human', goalKeys: ['araya-quality', 'araya-docs'] },
    ] as const

    for (const [index, entry] of inputs.entries()) {
      assert.equal(
        (
          await upsertProposalWithContext(fixture.dataDir, {
            key: proposalKeyOf(entry),
            decision: entry.decision,
            goalKeys: [...entry.goalKeys],
            reason: `提案 ${index}`,
            occurrenceKey: `loop:${index}`,
            nowMs: baseMs + index * HOUR_MS,
            context: staleProposalContextFixture(),
          })
        ).created,
        true,
      )
    }

    const state = await readLoopState(fixture.dataDir)
    assert.equal(
      new Set(
        state.proposals.map((proposal) => {
          return proposal.key
        }),
      ).size,
      3,
    )
    assert.equal(state.proposals.length, 3)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: resolved になった proposal は、stale の再提案でも reopen せず新しい record にする', async () => {
  const fixture = await makeLoopFixture()

  try {
    const key = proposalKeyOf({ goalKeys: ['araya-quality'], decision: 'request_human' })
    const baseMs = Date.parse('2026-11-19T00:00:00.000Z')
    await upsertProposalWithContext(fixture.dataDir, {
      key,
      decision: 'request_human',
      goalKeys: ['araya-quality'],
      reason: '回答済みの提案',
      occurrenceKey: 'loop:answered',
      nowMs: baseMs,
      context: proposalContextFixture(),
    })
    await resolveProposal(fixture.dataDir, key, baseMs + HOUR_MS)

    assert.equal(
      (
        await upsertProposalWithContext(fixture.dataDir, {
          key,
          decision: 'request_human',
          goalKeys: ['araya-quality'],
          reason: '回答後の再提案',
          occurrenceKey: 'loop:reproposed',
          nowMs: baseMs + 2 * HOUR_MS,
          context: staleProposalContextFixture(),
        })
      ).created,
      true,
    )

    assert.deepEqual(
      (await readLoopState(fixture.dataDir)).proposals.map((proposal) => {
        return [proposal.reason, proposal.status]
      }),
      [
        ['回答済みの提案', 'resolved'],
        ['回答後の再提案', 'open'],
      ],
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: 積み上がった同じ key の stale proposal がある場合は、並び順によらず最新の提案を更新する', async () => {
  // 一覧は同じ key の最新の提案（createdAt 基準）を代表にするので、更新先も配列の並びではなく createdAt で決める
  for (const placement of ['append', 'prepend'] as const) {
    const fixture = await makeLoopFixture()

    try {
      const key = proposalKeyOf({ goalKeys: ['araya-quality'], decision: 'investigate' })
      const baseMs = Date.parse('2026-11-19T00:00:00.000Z')
      function input(hour: number) {
        return {
          key,
          decision: 'investigate' as const,
          goalKeys: ['araya-quality'],
          reason: `${hour} 時の理由`,
          occurrenceKey: `loop:${hour}`,
          nowMs: baseMs + hour * HOUR_MS,
          context: staleProposalContextFixture(),
        }
      }

      // 重複が積み上がる旧実装の状態を再現する: 期限内の stale な open 提案が同じ key で 2 件ある
      await upsertProposalWithContext(fixture.dataDir, input(0))
      await updateLoopState(fixture.dataDir, (state) => {
        const [first] = state.proposals
        assert.ok(first !== undefined)
        const newer = {
          ...first,
          reason: '1 時の理由',
          createdAt: '2026-11-19T01:00:00.000Z',
          updatedAt: '2026-11-19T01:00:00.000Z',
          expiresAt: '2026-11-22T01:00:00.000Z',
          evidenceOccurrenceKeys: ['loop:1'],
        }
        if (placement === 'append') state.proposals.push(newer)
        else state.proposals.unshift(newer)
      })

      assert.equal(
        (await upsertProposalWithContext(fixture.dataDir, input(2))).created,
        false,
        placement,
      )

      assert.deepEqual(
        Object.fromEntries(
          (await readLoopState(fixture.dataDir)).proposals.map((proposal) => {
            return [proposal.createdAt, proposal.reason]
          }),
        ),
        {
          '2026-11-19T00:00:00.000Z': '0 時の理由',
          '2026-11-19T01:00:00.000Z': '2 時の理由',
        },
        placement,
      )
    } finally {
      await fs.rm(fixture.root, { recursive: true, force: true })
    }
  }
})

test('loop store: proposal key は decision と goal keys だけから決まる（順序・重複を正規化し fingerprint を含まない）', async () => {
  const fixture = await makeLoopFixture()

  try {
    const keyAb = proposalKeyOf({ goalKeys: ['goal-b', 'goal-a'], decision: 'request_human' })
    const keyShuffled = proposalKeyOf({
      goalKeys: ['goal-a', 'goal-b', 'goal-a'],
      decision: 'request_human',
    })

    assert.equal(keyAb, keyShuffled)
    assert.notEqual(
      keyAb,
      proposalKeyOf({
        goalKeys: ['goal-b', 'goal-a'],
        decision: 'investigate',
      }),
    )
    assert.notEqual(keyAb, proposalKeyOf({ goalKeys: ['goal-a'], decision: 'request_human' }))
    assert.match(keyAb, /^[0-9a-f]{16}$/u)

    // goal keys の並びを変えて生成した key も同じ open proposal を更新する（run の fingerprint は key に無関係）
    assert.equal(
      (
        await upsertProposal(fixture.dataDir, {
          key: keyAb,
          decision: 'request_human',
          goalKeys: ['goal-b', 'goal-a'],
          reason: '初回の理由',
          occurrenceKey: 'loop:2026-11-19T06:00:00.000Z',
          nowMs: Date.parse('2026-11-19T06:00:00.000Z'),
        })
      ).created,
      true,
    )
    const second = await upsertProposal(fixture.dataDir, {
      key: keyShuffled,
      decision: 'request_human',
      goalKeys: ['goal-a', 'goal-b', 'goal-a'],
      reason: '更新後の理由',
      occurrenceKey: 'loop:2026-11-19T07:00:00.000Z',
      nowMs: Date.parse('2026-11-19T07:00:00.000Z'),
    })

    assert.equal(second.created, false)
    assert.equal(second.proposal?.key, keyAb)
    assert.deepEqual(second.proposal?.goalKeys, ['goal-a', 'goal-b'])
    assert.equal(second.proposal?.reason, '更新後の理由')
    assert.deepEqual(second.proposal?.evidenceOccurrenceKeys, [
      'loop:2026-11-19T06:00:00.000Z',
      'loop:2026-11-19T07:00:00.000Z',
    ])
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: upsertProposal は保持上限で resolved のみ古い順に落とし open / expired を残す', async () => {
  const fixture = await makeLoopFixture()

  try {
    await writeLoopState(fixture.dataDir, {
      ...defaultState(),
      goals: [goalFixture('araya-quality')],
      proposals: Array.from({ length: MAX_PROPOSALS_KEPT }, (unused, index) => {
        return proposalFixture(`k${String(index).padStart(3, '0')}`, {
          status: index < MAX_PROPOSALS_KEPT - 6 ? 'resolved' : 'open',
        })
      }),
    })

    assert.equal(
      (
        await upsertProposal(fixture.dataDir, {
          key: 'brand-new',
          decision: 'dispatch',
          goalKeys: ['araya-quality'],
          reason: 'new',
          occurrenceKey: 'loop:new',
          nowMs: Date.parse('2026-11-19T09:00:00.000Z'),
        })
      ).created,
      true,
    )

    const state = await readLoopState(fixture.dataDir)
    assert.equal(state.proposals.length, MAX_PROPOSALS_KEPT)
    // 古い resolved（k000）が落ち、期限超過を含む open は残る
    assert.equal(
      state.proposals.some((proposal) => {
        return proposal.key === 'k000'
      }),
      false,
    )
    assert.deepEqual(
      state.proposals
        .filter((proposal) => {
          return proposal.status === 'open'
        })
        .map((proposal) => {
          return proposal.key
        }),
      [
        ...Array.from({ length: 6 }, (unused, index) => {
          return `k${String(MAX_PROPOSALS_KEPT - 6 + index).padStart(3, '0')}`
        }),
        'brand-new',
      ],
    )
    assert.equal(
      state.proposals.filter((proposal) => {
        return proposal.status === 'open'
      }).length,
      7,
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: 期限切れopen proposal は上限を超えても state から落とさない', async () => {
  const fixture = await makeLoopFixture()

  try {
    await writeLoopState(fixture.dataDir, {
      ...defaultState(),
      proposals: Array.from({ length: MAX_PROPOSALS_KEPT }, (unused, index) => {
        return proposalFixture(`expired-${String(index).padStart(3, '0')}`, {
          expiresAt: '2026-11-19T08:59:00.000Z',
        })
      }),
    })

    await upsertProposal(fixture.dataDir, {
      key: 'new-proposal',
      decision: 'request_human',
      goalKeys: [],
      reason: '人間の判断をお願いします',
      occurrenceKey: 'loop:new-proposal',
      nowMs: Date.parse('2026-11-19T09:00:00.000Z'),
    })

    const state = await readLoopState(fixture.dataDir)
    assert.equal(state.proposals.length, MAX_PROPOSALS_KEPT + 1)
    assert.equal(
      state.proposals.filter((proposal) => {
        return proposal.status === 'open'
      }).length,
      MAX_PROPOSALS_KEPT + 1,
    )
    assert.equal(state.proposals.at(-1)?.key, 'new-proposal')
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: takeProposalReminder は期限切れを state 変更せず、backoff で 1 件だけ取り出す', async () => {
  const fixture = await makeLoopFixture()

  try {
    await writeLoopState(fixture.dataDir, {
      ...defaultState(),
      proposals: [
        proposalFixture('p-backoff', { expiresAt: '2026-12-19T00:00:00.000Z' }),
        proposalFixture('p-expired', {
          decision: 'dispatch',
          goalKeys: ['other-goal'],
          createdAt: '2026-11-19T07:00:00.000Z',
          expiresAt: '2026-11-19T08:59:00.000Z',
        }),
      ],
    })

    const everyMs = HOUR_MS

    // 期限前（createdAt + everyMs > now）は送らない
    assert.equal(
      await takeProposalReminder(fixture.dataDir, {
        nowMs: Date.parse('2026-11-19T08:59:59.000Z'),
        everyMs,
      }),
      null,
    )

    const first = await takeProposalReminder(fixture.dataDir, {
      nowMs: Date.parse('2026-11-19T09:00:00.000Z'),
      everyMs,
    })
    assert.equal(first?.proposal.key, 'p-backoff')
    assert.equal(first?.reminderIndex, 1)
    assert.equal(first?.proposal.reminders, 1)
    assert.equal(first?.proposal.lastReminderAt, '2026-11-19T09:00:00.000Z')
    assert.equal(first?.proposal.status, 'open')

    // 同じ now では 2 件目を送らず、期限切れproposalのstatusはopenのまま
    assert.equal(
      await takeProposalReminder(fixture.dataDir, {
        nowMs: Date.parse('2026-11-19T09:00:00.000Z'),
        everyMs,
      }),
      null,
    )
    let state = await readLoopState(fixture.dataDir)
    assert.equal(
      state.proposals.find((proposal) => {
        return proposal.key === 'p-expired'
      })?.status,
      'open',
    )

    // backoff は everyMs * 2 ** reminders（60 分 → 120 分 → 240 分）
    assert.equal(
      await takeProposalReminder(fixture.dataDir, {
        nowMs: Date.parse('2026-11-19T10:59:00.000Z'),
        everyMs,
      }),
      null,
    )

    const second = await takeProposalReminder(fixture.dataDir, {
      nowMs: Date.parse('2026-11-19T11:00:00.000Z'),
      everyMs,
    })
    assert.equal(second?.reminderIndex, 2)
    assert.equal(second?.proposal.reminders, 2)

    const third = await takeProposalReminder(fixture.dataDir, {
      nowMs: Date.parse('2026-11-19T15:00:00.000Z'),
      everyMs,
    })
    assert.equal(third?.reminderIndex, 3)
    assert.equal(third?.proposal.reminders, 3)

    // maxProposalReminders（既定 3）を超えたら送らない
    assert.equal(
      await takeProposalReminder(fixture.dataDir, {
        nowMs: Date.parse('2026-11-19T23:00:00.000Z'),
        everyMs,
      }),
      null,
    )

    state = await readLoopState(fixture.dataDir)
    assert.deepEqual(
      state.proposals.map((proposal) => {
        return `${proposal.key}=${proposal.status}/${proposal.reminders}`
      }),
      ['p-backoff=open/3', 'p-expired=open/0'],
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: takeProposalReminder は maxProposalReminders=0 で送らず、期限切れstatusも変えない', async () => {
  const fixture = await makeLoopFixture()

  try {
    await writeLoopState(fixture.dataDir, {
      ...defaultState(),
      settings: { ...defaultSettings(), maxProposalReminders: 0 },
      proposals: [
        proposalFixture('p-zero', { decision: 'dispatch', expiresAt: '2026-11-19T08:30:00.000Z' }),
      ],
    })

    assert.equal(
      await takeProposalReminder(fixture.dataDir, {
        nowMs: Date.parse('2026-11-19T09:00:00.000Z'),
        everyMs: HOUR_MS,
      }),
      null,
    )

    const state = await readLoopState(fixture.dataDir)
    assert.equal(state.proposals[0]?.status, 'open')
    assert.equal(state.proposals[0]?.reminders, 0)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: resolveProposal は open を resolved にし、open が無い key は loop_proposal_not_found', async () => {
  const fixture = await makeLoopFixture()

  try {
    await writeLoopState(fixture.dataDir, {
      ...defaultState(),
      proposals: [
        proposalFixture('p-open', { reminders: 2, lastReminderAt: '2026-11-19T08:40:00.000Z' }),
        proposalFixture('p-expiring', { status: 'open', expiresAt: '2026-11-19T08:30:00.000Z' }),
      ],
    })

    const resolved = await resolveProposal(
      fixture.dataDir,
      'p-open',
      Date.parse('2026-11-19T09:00:00.000Z'),
    )
    assert.equal(resolved.status, 'resolved')
    assert.equal(resolved.updatedAt, '2026-11-19T09:00:00.000Z')
    assert.equal(resolved.reason, '優先順位を決めてください')
    // 閉じた経緯（誰が・いつ・なぜ）が proposal に残る
    assert.deepEqual(resolved.closure, {
      at: '2026-11-19T09:00:00.000Z',
      by: 'human',
      reason: '人間が proposal resolve で解決済みにした',
    })

    assert.equal(
      (await readLoopState(fixture.dataDir)).proposals.find((proposal) => {
        return proposal.key === 'p-open'
      })?.status,
      'resolved',
    )

    // 同じ key をもう resolve できない（open だけでは探す）
    await assert.rejects(() => {
      return resolveProposal(fixture.dataDir, 'p-open')
    }, /loop_proposal_not_found/)

    await assert.rejects(() => {
      return resolveProposal(fixture.dataDir, 'missing-key')
    }, /loop_proposal_not_found/)

    // 期限切れの open も resolve 対象にならない（takeProposalReminder で closed になる）
    await takeProposalReminder(fixture.dataDir, {
      nowMs: Date.parse('2026-11-19T09:00:00.000Z'),
      everyMs: HOUR_MS,
    })
    await assert.rejects(() => {
      return resolveProposal(fixture.dataDir, 'p-expiring')
    }, /loop_proposal_not_found/)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: recordLoopDigest は loop.lastDigestAt を書き UTC 日の key を返す', async () => {
  const fixture = await makeLoopFixture()

  try {
    const nowMs = Date.parse('2026-11-19T21:05:00.000Z')
    const day = await recordLoopDigest(fixture.dataDir, nowMs)
    assert.equal(day, utcDayKey(nowMs))
    assert.equal(day, '2026-11-19')

    let state = await readLoopState(fixture.dataDir)
    assert.equal(state.loop.lastDigestAt, '2026-11-19T21:05:00.000Z')

    // 同じ UTC 日でも記録は更新される（1 日 1 回の抑止は tick 側の lastDigestAt 比較）
    assert.equal(
      await recordLoopDigest(fixture.dataDir, Date.parse('2026-11-19T22:00:00.000Z')),
      '2026-11-19',
    )
    state = await readLoopState(fixture.dataDir)
    assert.equal(state.loop.lastDigestAt, '2026-11-19T22:00:00.000Z')

    assert.equal(
      await recordLoopDigest(fixture.dataDir, Date.parse('2026-11-20T00:10:00.000Z')),
      '2026-11-20',
    )
    state = await readLoopState(fixture.dataDir)
    assert.equal(state.loop.lastDigestAt, '2026-11-20T00:10:00.000Z')
    // digest 記録は schedule・run・proposal を壊さない
    assert.equal(state.loop.lastOccurrenceAt, null)
    assert.deepEqual(state.proposals, [])
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: goal 別の autoDispatch は全体設定を上書きし、false の goal を含む proposal は自動承認しない（Issue #244）', async () => {
  const fixture = await makeLoopFixture()
  const nowMs = Date.parse('2026-11-20T01:00:00.000Z')

  try {
    await updateSettings(fixture.dataDir, {
      mode: 'active',
      autoDispatch: false,
      injectCooldownMinutes: 60,
    })
    await setGoal(fixture.dataDir, {
      key: 'quality',
      objective: 'o',
      scope: ['github:koh110/araya'],
    })
    await setGoal(fixture.dataDir, { key: 'ship', objective: 'o', scope: ['github:koh110/araya'] })
    function keyOf(goalKeys: string[]) {
      return proposalKeyOf({ goalKeys, decision: 'dispatch' })
    }
    for (const goalKeys of [['quality'], ['ship'], ['quality', 'ship']]) {
      await upsertProposal(fixture.dataDir, {
        key: keyOf(goalKeys),
        decision: 'dispatch',
        goalKeys,
        reason: 'r',
        occurrenceKey: 'loop:2026-11-20T00:00:00.000Z',
        nowMs: Date.parse('2026-11-20T00:00:00.000Z'),
      })
    }
    function auto(goalKeys: string[]) {
      return enqueueLoopInject(fixture.dataDir, {
        proposalKey: keyOf(goalKeys),
        authorizedBy: 'mode_active',
        nowMs,
      })
    }

    // 全体 false・goal 未指定: 従来どおり自動承認しない
    assert.equal((await auto(['quality'])).skipped, 'auto_dispatch_off')

    // goal だけ true: その goal の proposal だけ自動承認できる。false を継ぐ goal が混ざれば承認しない
    await updateGoal(fixture.dataDir, 'quality', { autoDispatch: true })
    assert.equal((await auto(['ship'])).skipped, 'auto_dispatch_off')
    assert.equal((await auto(['quality', 'ship'])).skipped, 'auto_dispatch_off')
    assert.equal((await auto(['quality'])).request?.authorizedBy, 'mode_active')

    // 全体 true でも goal が false なら承認しない。inherit（null）で全体設定へ戻る
    await updateSettings(fixture.dataDir, { autoDispatch: true })
    await updateGoal(fixture.dataDir, 'ship', { autoDispatch: false })
    assert.equal((await auto(['ship'])).skipped, 'auto_dispatch_off')
    await updateGoal(fixture.dataDir, 'ship', { autoDispatch: null })
    assert.equal(
      (await readLoopState(fixture.dataDir)).goals.find((goal) => {
        return goal.key === 'ship'
      })?.autoDispatch,
      undefined,
    )
    // cooldown は goal ごと: quality の承認が cooldown 中でも ship の承認は待たせない
    assert.equal((await auto(['ship'])).skipped, null)

    // 値を省いた goal の再 set で保存済みの指定を消さない
    await setGoal(fixture.dataDir, {
      key: 'quality',
      objective: 'o2',
      scope: ['github:koh110/araya'],
    })
    assert.equal(
      (await readLoopState(fixture.dataDir)).goals.find((goal) => {
        return goal.key === 'quality'
      })?.autoDispatch,
      true,
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: goal の permission は保存・更新でき、省略した再 set で消えず、不正値の state は拒否する（Issue #243）', async () => {
  const fixture = await makeLoopFixture()
  async function permissionOf() {
    return (await readLoopState(fixture.dataDir)).goals.find((goal) => {
      return goal.key === 'quality'
    })?.permission
  }

  try {
    await setGoal(fixture.dataDir, { key: 'quality', objective: 'o', permission: 'read' })
    assert.equal(await permissionOf(), 'read')
    await setGoal(fixture.dataDir, { key: 'quality', objective: 'o2' })
    assert.equal(await permissionOf(), 'read')
    await updateGoal(fixture.dataDir, 'quality', { permission: 'branch_pr' })
    assert.equal(await permissionOf(), 'branch_pr')
    await updateGoal(fixture.dataDir, 'quality', { objective: 'o3' })
    assert.equal(await permissionOf(), 'branch_pr')
    await updateGoal(fixture.dataDir, 'quality', { permission: null })
    assert.equal(await permissionOf(), undefined)

    const broken = brokenState({
      goals: (await readLoopState(fixture.dataDir)).goals.map((goal) => {
        return { ...goal, permission: 'merge' }
      }),
    })
    await assert.rejects(() => {
      return writeLoopState(fixture.dataDir, broken)
    })
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: mode_active は人間が回答して閉じた proposal を再 open しないが、明示的な human dispatch はできる', async () => {
  const fixture = await makeLoopFixture()
  const proposalKey = proposalKeyOf({ goalKeys: ['quality'], decision: 'dispatch' })

  try {
    await setGoal(fixture.dataDir, {
      key: 'quality',
      objective: 'quality の objective',
      scope: ['github:koh110/araya'],
    })
    await updateSettings(fixture.dataDir, { mode: 'active', autoDispatch: true })
    await writeLoopState(fixture.dataDir, {
      ...(await readLoopState(fixture.dataDir)),
      proposals: [
        proposalFixture(proposalKey, {
          decision: 'dispatch',
          status: 'resolved',
          closure: {
            at: '2026-11-19T09:00:00.000Z',
            by: 'human',
            reason: '判断待ちへの回答で解決',
          },
        }),
      ],
    })

    assert.deepEqual(
      await enqueueLoopInject(fixture.dataDir, {
        proposalKey,
        authorizedBy: 'mode_active',
        nowMs: Date.parse('2026-11-20T01:00:00.000Z'),
      }),
      { request: null, skipped: 'already_answered' },
    )
    let state = await readLoopState(fixture.dataDir)
    assert.equal(state.proposals[0]?.status, 'resolved')
    assert.equal(state.proposals[0]?.closure?.by, 'human')
    assert.deepEqual(state.injectRequests, [])

    const manual = await enqueueLoopInject(fixture.dataDir, {
      proposalKey,
      authorizedBy: 'human',
      nowMs: Date.parse('2026-11-20T01:01:00.000Z'),
    })
    assert.equal(manual.request?.status, 'pending')
    assert.equal(manual.request?.authorizedBy, 'human')
    state = await readLoopState(fixture.dataDir)
    assert.equal(state.proposals[0]?.status, 'open')
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: mode_active は人間が一部に回答した open な提案を実行せず、回答で閉じた後は同じ key の古い record も開き直さない', async () => {
  const fixture = await makeLoopFixture()
  const proposalKey = proposalKeyOf({ goalKeys: ['quality'], decision: 'dispatch' })
  const context = proposalContextFixture()
  const [first] = context.questions
  assert.ok(first !== undefined)
  const second = { ...first, ask: 'この判断が欲しい: 先に関連 issue も確認するか。' }
  const proposal = proposalFixture(proposalKey, {
    decision: 'dispatch',
    goalKeys: ['quality'],
    context: { ...context, questions: [first, second] },
  })
  async function answer(question: LoopProposalQuestion, requestId: string, nowMs: number) {
    return await answerDecisionInboxQuestion(fixture.dataDir, {
      itemId: `loop-proposal:${proposal.key}:${proposal.createdAt}`,
      questionId: proposalQuestionIdOf(question),
      choiceId: 'a',
      text: '',
      requestId,
      correctsAnswerId: null,
      nowMs,
    })
  }
  async function automatic(nowMs: number) {
    return await enqueueLoopInject(fixture.dataDir, {
      proposalKey,
      authorizedBy: 'mode_active',
      nowMs,
    })
  }

  try {
    await setGoal(fixture.dataDir, {
      key: 'quality',
      objective: 'quality の objective',
      scope: ['github:koh110/araya'],
    })
    await updateSettings(fixture.dataDir, { mode: 'active', autoDispatch: true })
    await writeLoopState(fixture.dataDir, {
      ...(await readLoopState(fixture.dataDir)),
      proposals: [
        // 先に並ぶ古い record は、以前の自動承認で Main へ渡し終えて閉じたもの
        proposalFixture(proposalKey, {
          decision: 'dispatch',
          goalKeys: ['quality'],
          createdAt: '2026-11-18T08:00:00.000Z',
          updatedAt: '2026-11-18T09:00:00.000Z',
          status: 'resolved',
          closure: { at: '2026-11-18T09:00:00.000Z', by: 'inject_delivered', reason: '届いた' },
        }),
        proposal,
      ],
    })

    // 一部の質問だけ回答した open な提案: 回答は Main へ届くので、自動承認で二重に渡さない
    await answer(first, 'answer-first', Date.parse('2026-11-19T09:00:00.000Z'))
    assert.deepEqual(await automatic(Date.parse('2026-11-19T09:01:00.000Z')), {
      request: null,
      skipped: 'already_answered',
    })
    let state = await readLoopState(fixture.dataDir)
    assert.equal(state.proposals[1]?.status, 'open')
    assert.deepEqual(state.injectRequests, [])

    // 全問回答で閉じた後: open が無くても、先に並ぶ別の閉じた record を開き直して実行しない
    await answer(second, 'answer-second', Date.parse('2026-11-19T09:02:00.000Z'))
    assert.deepEqual(await automatic(Date.parse('2026-11-19T09:03:00.000Z')), {
      request: null,
      skipped: 'already_answered',
    })
    state = await readLoopState(fixture.dataDir)
    assert.deepEqual(
      state.proposals.map((entry) => {
        return [entry.createdAt, entry.status, entry.closure?.by]
      }),
      [
        ['2026-11-18T08:00:00.000Z', 'resolved', 'inject_delivered'],
        ['2026-11-19T08:00:00.000Z', 'resolved', 'human'],
      ],
    )
    assert.deepEqual(state.injectRequests, [])
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: mode_active は回答の無い閉じた record も開き直さず、proposal_closed として見送る', async () => {
  const fixture = await makeLoopFixture()
  const proposalKey = proposalKeyOf({ goalKeys: ['quality'], decision: 'dispatch' })
  const delivered = proposalFixture(proposalKey, {
    decision: 'dispatch',
    goalKeys: ['quality'],
    status: 'resolved',
    closure: { at: '2026-11-19T09:00:00.000Z', by: 'inject_delivered', reason: '届いた' },
  })

  try {
    await setGoal(fixture.dataDir, {
      key: 'quality',
      objective: 'quality の objective',
      scope: ['github:koh110/araya'],
    })
    await updateSettings(fixture.dataDir, { mode: 'active', autoDispatch: true })
    await writeLoopState(fixture.dataDir, {
      ...(await readLoopState(fixture.dataDir)),
      proposals: [delivered],
    })

    assert.deepEqual(
      await enqueueLoopInject(fixture.dataDir, {
        proposalKey,
        authorizedBy: 'mode_active',
        nowMs: Date.parse('2026-11-19T10:00:00.000Z'),
      }),
      { request: null, skipped: 'proposal_closed' },
    )
    const state = await readLoopState(fixture.dataDir)
    assert.deepEqual(
      state.proposals.map((entry) => {
        return [entry.createdAt, entry.status, entry.closure?.by]
      }),
      [[delivered.createdAt, 'resolved', 'inject_delivered']],
    )
    assert.deepEqual(state.injectRequests, [])
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: 全質問に回答した investigate の提案は、同じ質問の再提案でも未回答に戻らない', async () => {
  const fixture = await makeLoopFixture()
  const proposalKey = proposalKeyOf({ goalKeys: ['quality'], decision: 'investigate' })
  const [question] = proposalContextFixture().questions
  assert.ok(question !== undefined)
  async function propose(nowMs: number) {
    // helper は毎回同じ判断文脈（proposalContextFixture）を渡すので、同じ質問の再提案になる
    return await upsertProposal(fixture.dataDir, {
      key: proposalKey,
      decision: 'investigate',
      goalKeys: ['quality'],
      reason: '調査の提案',
      occurrenceKey: `loop:${isoUtc(nowMs)}`,
      nowMs,
    })
  }

  try {
    const first = await propose(Date.parse('2026-11-19T08:00:00.000Z'))
    assert.ok(first.proposal !== null)
    await answerDecisionInboxQuestion(fixture.dataDir, {
      itemId: `loop-proposal:${first.proposal.key}:${first.proposal.createdAt}`,
      questionId: proposalQuestionIdOf(question),
      choiceId: 'b',
      text: '',
      requestId: 'answer-investigate',
      correctsAnswerId: null,
      nowMs: Date.parse('2026-11-19T09:00:00.000Z'),
    })

    const again = await propose(Date.parse('2026-11-19T10:00:00.000Z'))

    assert.equal(again.created, true)
    assert.equal(again.proposal?.status, 'resolved')
    assert.equal(again.proposal?.closure?.by, 'human')
    const state = await readLoopState(fixture.dataDir)
    assert.deepEqual(
      state.proposals.map((entry) => {
        return [entry.createdAt, entry.status]
      }),
      [
        ['2026-11-19T08:00:00.000Z', 'resolved'],
        ['2026-11-19T10:00:00.000Z', 'resolved'],
      ],
    )
    // 回答は再提案の record にも引き継がれ、選んだ選択肢のまま 1 件だけ残る
    assert.deepEqual(
      (state.proposalAnswers ?? []).map((answer) => {
        return [answer.choiceId, answer.proposalCreatedAts]
      }),
      [['b', ['2026-11-19T08:00:00.000Z', '2026-11-19T10:00:00.000Z']]],
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: investigate proposal も inject request になる（人間の承認 / autoDispatch gate）', async () => {
  const fixture = await makeLoopFixture()
  const investigateKey = proposalKeyOf({ goalKeys: ['quality'], decision: 'investigate' })
  const requestHumanKey = proposalKeyOf({ goalKeys: ['quality'], decision: 'request_human' })

  try {
    await setGoal(fixture.dataDir, {
      key: 'quality',
      objective: 'quality の objective',
      scope: ['github:koh110/araya'],
    })
    for (const [key, decision] of [
      [investigateKey, 'investigate'],
      [requestHumanKey, 'request_human'],
    ] as const) {
      await upsertProposal(fixture.dataDir, {
        key,
        decision,
        goalKeys: ['quality'],
        reason: `${decision} の理由`,
        occurrenceKey: 'loop:2026-11-20T00:00:00.000Z',
        nowMs: Date.parse('2026-11-20T00:00:00.000Z'),
      })
    }

    await updateSettings(fixture.dataDir, {
      mode: 'dry_run',
      autoDispatch: false,
      maxInjectsPerDay: 2,
    })
    // dry_run では investigate でも request を作らない
    await assert.rejects(() => {
      return enqueueLoopInject(fixture.dataDir, {
        proposalKey: investigateKey,
        authorizedBy: 'human',
        nowMs: Date.parse('2026-11-20T01:00:00.000Z'),
      })
    }, /loop_mode_dry_run/)

    await updateSettings(fixture.dataDir, { mode: 'active' })

    // autoDispatch=false の限り mode=active でも自動では作らない
    const auto = await enqueueLoopInject(fixture.dataDir, {
      proposalKey: investigateKey,
      authorizedBy: 'mode_active',
      nowMs: Date.parse('2026-11-20T01:00:00.000Z'),
    })
    assert.equal(auto.request, null)
    assert.equal(auto.skipped, 'auto_dispatch_off')

    const enqueued = await enqueueLoopInject(fixture.dataDir, {
      proposalKey: investigateKey,
      authorizedBy: 'human',
      nowMs: Date.parse('2026-11-20T01:00:00.000Z'),
    })
    assert.equal(enqueued.request?.proposalKey, investigateKey)
    assert.equal(enqueued.request?.status, 'pending')
    assert.equal(enqueued.request?.authorizedBy, 'human')

    await assert.rejects(() => {
      return enqueueLoopInject(fixture.dataDir, {
        proposalKey: requestHumanKey,
        authorizedBy: 'human',
        nowMs: Date.parse('2026-11-20T02:30:00.000Z'),
      })
    }, /loop_inject_not_injectable/)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: inject request は mode gate・cooldown・daily limit・pending 重複で作り、take / finish で status を進める', async () => {
  const fixture = await makeLoopFixture()
  const proposalKey = proposalKeyOf({ goalKeys: ['quality'], decision: 'dispatch' })
  const otherKey = proposalKeyOf({ goalKeys: ['docs'], decision: 'dispatch' })
  const requestHumanKey = proposalKeyOf({ goalKeys: ['quality'], decision: 'request_human' })

  try {
    await setGoal(fixture.dataDir, {
      key: 'quality',
      objective: 'quality の objective',
      scope: ['github:koh110/araya'],
    })
    await setGoal(fixture.dataDir, {
      key: 'docs',
      objective: 'docs の objective',
      scope: ['github:koh110/araya'],
    })

    for (const [key, decision] of [
      [proposalKey, 'dispatch'],
      [otherKey, 'dispatch'],
      [requestHumanKey, 'request_human'],
    ] as const) {
      await upsertProposal(fixture.dataDir, {
        key,
        decision,
        goalKeys: decision === 'dispatch' && key === otherKey ? ['docs'] : ['quality'],
        reason: `${decision} の理由`,
        occurrenceKey: 'loop:2026-11-20T00:00:00.000Z',
        nowMs: Date.parse('2026-11-20T00:00:00.000Z'),
      })
    }

    await updateSettings(fixture.dataDir, {
      mode: 'dry_run',
      autoDispatch: false,
      maxInjectsPerDay: 2,
    })
    // dry_run では request さえ作らない（mode=active のときだけ inject を考える）
    await assert.rejects(() => {
      return enqueueLoopInject(fixture.dataDir, {
        proposalKey,
        authorizedBy: 'human',
        nowMs: Date.parse('2026-11-20T01:00:00.000Z'),
      })
    }, /loop_mode_dry_run/)

    await updateSettings(fixture.dataDir, { mode: 'active' })

    // autoDispatch=false の限り mode=active でも request は作らない
    const auto = await enqueueLoopInject(fixture.dataDir, {
      proposalKey,
      authorizedBy: 'mode_active',
      nowMs: Date.parse('2026-11-20T01:00:00.000Z'),
    })
    assert.equal(auto.request, null)
    assert.equal(auto.skipped, 'auto_dispatch_off')

    const enqueued = await enqueueLoopInject(fixture.dataDir, {
      proposalKey,
      authorizedBy: 'human',
      nowMs: Date.parse('2026-11-20T01:00:00.000Z'),
    })
    assert.equal(enqueued.skipped, null)
    const request = enqueued.request
    assert.notEqual(request, null)
    assert.equal(request?.status, 'pending')
    assert.equal(request?.attempts, 0)
    assert.equal(request?.authorizedBy, 'human')
    assert.equal(request?.decision, 'dispatch')
    assert.deepEqual(request?.goalKeys, ['quality'])
    assert.equal(request?.requestId, request?.key)

    // 同じ proposal に pending の間は重ねて作らない
    const again = await enqueueLoopInject(fixture.dataDir, {
      proposalKey,
      authorizedBy: 'human',
      nowMs: Date.parse('2026-11-20T01:10:00.000Z'),
    })
    assert.equal(again.request, null)
    assert.equal(again.skipped, 'already_pending')

    await assert.rejects(() => {
      return enqueueLoopInject(fixture.dataDir, {
        proposalKey: 'loop-prop-missing',
        authorizedBy: 'human',
        nowMs: Date.parse('2026-11-20T01:20:00.000Z'),
      })
    }, /loop_proposal_not_found/)

    // inject してよい decision は dispatch / investigate（request_human は人間への依頼なので提案のまま）
    await assert.rejects(() => {
      return enqueueLoopInject(fixture.dataDir, {
        proposalKey: requestHumanKey,
        authorizedBy: 'human',
        nowMs: Date.parse('2026-11-20T01:20:00.000Z'),
      })
    }, /loop_inject_not_injectable/)

    // take は attempts を 1 増やす。requestId は attempt を含まないので、再試行でも同じ dedupe key
    // （Pi durable が同じ dispatch を 2 度走らせない）
    const taken = await takePendingInject(fixture.dataDir, Date.parse('2026-11-20T02:10:00.000Z'))
    assert.equal(taken?.key, request?.key)
    assert.equal(taken?.attempts, 1)
    assert.equal(taken?.requestId, request?.key)
    assert.equal(taken?.requestId, request?.requestId)

    // 失敗はまだ上限（2 attempt）に達していないので pending に戻す
    const failedOnce = await finishLoopInject(fixture.dataDir, request?.key ?? '', {
      ok: false,
      nowMs: Date.parse('2026-11-20T02:11:00.000Z'),
      error: 'gateway closed',
    })
    assert.equal(failedOnce.request.status, 'pending')
    assert.equal(failedOnce.request.attempts, 1)
    assert.equal(failedOnce.request.lastError, 'gateway closed')
    // 失敗では proposal を open のまま残す（人間が dispatch をやり直せる）
    assert.equal(failedOnce.proposalResolved, false)

    const takenAgain = await takePendingInject(
      fixture.dataDir,
      Date.parse('2026-11-20T02:12:00.000Z'),
    )
    assert.equal(takenAgain?.attempts, 2)
    assert.equal(takenAgain?.requestId, request?.key)

    // 上限に達した失敗は failed。failed は next poll で選ばれない
    const failedTwice = await finishLoopInject(fixture.dataDir, request?.key ?? '', {
      ok: false,
      nowMs: Date.parse('2026-11-20T02:13:00.000Z'),
      error: 'session stopped',
    })
    assert.equal(failedTwice.request.status, 'failed')
    assert.equal(failedTwice.request.attempts, MAX_INJECT_ATTEMPTS)
    assert.equal(failedTwice.proposalResolved, false)
    assert.equal(
      await takePendingInject(fixture.dataDir, Date.parse('2026-11-20T02:14:00.000Z')),
      null,
    )

    // cooldown（120 分に伸ばした）は同じ proposal への新しい request も抑える
    await updateSettings(fixture.dataDir, { injectCooldownMinutes: 120 })
    const cooling = await enqueueLoopInject(fixture.dataDir, {
      proposalKey,
      authorizedBy: 'human',
      nowMs: Date.parse('2026-11-20T02:20:00.000Z'),
    })
    assert.equal(cooling.request, null)
    assert.equal(cooling.skipped, 'cooldown')

    // cooldown を過ぎると key の index が上がる（pending かどうかは無関係に 1 案件 1 key）
    const later = await enqueueLoopInject(fixture.dataDir, {
      proposalKey,
      authorizedBy: 'human',
      nowMs: Date.parse('2026-11-20T05:00:00.000Z'),
    })
    assert.equal(later.skipped, null)
    assert.notEqual(later.request?.key, request?.key)
    assert.match(later.request?.key ?? '', /:\d+$/u)

    // 注入成功: injected になり lastError を消す
    assert.equal(
      (await takePendingInject(fixture.dataDir, Date.parse('2026-11-20T05:01:00.000Z')))?.key,
      later.request?.key,
    )
    const injected = await finishLoopInject(fixture.dataDir, later.request?.key ?? '', {
      ok: true,
      nowMs: Date.parse('2026-11-20T05:01:30.000Z'),
    })
    assert.equal(injected.request.status, 'injected')
    assert.equal(injected.request.injectedAt, '2026-11-20T05:01:30.000Z')
    assert.equal(injected.request.lastError, null)
    // worker の結末が無い場合は完了の根拠を作らない（成功とは言わない）
    assert.equal(injected.request.workEvidence, null)
    // delivery が届いた proposal は open に戻さない（再提醒と「未完了 pending」を止める）
    assert.equal(injected.proposalResolved, true)

    assert.deepEqual(
      (await readLoopState(fixture.dataDir)).proposals
        .filter((entry) => {
          return entry.key === proposalKey
        })
        .map((entry) => {
          return entry.status
        }),
      ['resolved'],
    )

    // daily limit は人間の承認も数える（cooldown を切って別の proposal で試す）
    await updateSettings(fixture.dataDir, { injectCooldownMinutes: 0 })
    const overLimit = await enqueueLoopInject(fixture.dataDir, {
      proposalKey: otherKey,
      authorizedBy: 'human',
      nowMs: Date.parse('2026-11-20T05:30:00.000Z'),
    })
    assert.equal(overLimit.request, null)
    assert.equal(overLimit.skipped, 'daily_limit')

    // maxInjectsPerDay=0 なら無制限（proposal 経由でも daily_limit にならない）
    await updateSettings(fixture.dataDir, { maxInjectsPerDay: 0 })
    const unlimited = await enqueueLoopInject(fixture.dataDir, {
      proposalKey: otherKey,
      authorizedBy: 'human',
      nowMs: Date.parse('2026-11-20T06:00:00.000Z'),
    })
    assert.equal(unlimited.skipped, null)
    assert.notEqual(unlimited.request, null)

    const state = await readLoopState(fixture.dataDir)
    assert.equal(state.injectRequests.length, 3)
    assert.deepEqual(
      state.injectRequests.map((entry) => {
        return entry.status
      }),
      ['failed', 'injected', 'pending'],
    )
    // inject の記録は schedule・proposal・run を壊さない
    assert.equal(state.proposals.length, 3)
    assert.equal(state.loop.lastOccurrenceAt, null)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: legacy stale のreviewとdispatch acknowledgementを同じrequestに保存する', async () => {
  const fixture = await makeLoopFixture()
  const proposalKey = 'legacy-stale-dispatch'
  const nowMs = Date.parse('2026-11-20T01:00:00.000Z')

  try {
    await writeLoopState(fixture.dataDir, {
      ...defaultState(),
      settings: { ...defaultState().settings, mode: 'active' },
      proposals: [
        proposalFixture(proposalKey, {
          decision: 'dispatch',
          context: staleProposalContextFixture(),
        }),
      ],
    })
    await assert.rejects(
      enqueueLoopInject(fixture.dataDir, {
        proposalKey,
        authorizedBy: 'human',
        acknowledgeUnverified: true,
        nowMs,
      }),
      (error: unknown) => {
        return (
          error instanceof Error &&
          'code' in error &&
          error.code === 'loop_proposal_review_required'
        )
      },
    )
    const awaiting = await enqueueLoopInject(fixture.dataDir, {
      proposalKey,
      authorizedBy: 'human',
      nowMs,
    })
    assert.equal(awaiting.skipped, null)
    assert.equal(awaiting.request?.status, 'awaiting_verification')
    assert.equal(awaiting.request?.attempts, 0)
    assert.equal(awaiting.request?.verificationAcknowledgedAt, null)
    assert.equal(await takePendingInject(fixture.dataDir, nowMs), null)

    await assert.rejects(
      enqueueLoopInject(fixture.dataDir, {
        proposalKey,
        authorizedBy: 'human',
        acknowledgeUnverified: true,
        nowMs,
      }),
      (error: unknown) => {
        return (
          error instanceof Error &&
          'code' in error &&
          error.code === 'loop_proposal_review_required'
        )
      },
    )
    await reviewLoopProposal(fixture.dataDir, proposalKey, nowMs + 500)

    const acknowledgedAt = nowMs + 1_000
    const acknowledged = await enqueueLoopInject(fixture.dataDir, {
      proposalKey,
      authorizedBy: 'human',
      acknowledgeUnverified: true,
      nowMs: acknowledgedAt,
    })
    assert.equal(acknowledged.request?.key, awaiting.request?.key)
    assert.equal(acknowledged.request?.requestId, awaiting.request?.requestId)
    assert.equal(acknowledged.request?.authorizedAt, awaiting.request?.authorizedAt)
    assert.equal(acknowledged.request?.attempts, 0)
    assert.equal(
      acknowledged.request?.verificationAcknowledgedAt,
      new Date(acknowledgedAt).toISOString(),
    )
    assert.equal(acknowledged.request?.status, 'pending')
    const ready = await takePendingInject(fixture.dataDir, acknowledgedAt)
    assert.equal(ready?.key, awaiting.request?.key)
    assert.equal(ready?.attempts, 1)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: 確認待ちの依頼をもう一度承認すると、その時点の提案を実行する', async () => {
  const fixture = await makeLoopFixture()
  const proposalKey = 'reproposed-dispatch'
  const reproposedAt = '2026-11-20T09:30:00.000Z'
  const acknowledgedAtMs = Date.parse('2026-11-20T09:40:00.000Z')
  const context = proposalContextFixture()

  try {
    // 前回の承認の後に、提案が閉じて同じ key で作り直された
    await writeLoopState(fixture.dataDir, {
      ...defaultState(),
      settings: { ...defaultState().settings, mode: 'active' },
      proposals: [
        proposalFixture(proposalKey, { decision: 'dispatch', status: 'archived' }),
        proposalFixture(proposalKey, {
          decision: 'dispatch',
          createdAt: reproposedAt,
          expiresAt: '2026-11-23T09:30:00.000Z',
        }),
      ],
      injectRequests: [
        evidenceInjectFixture(0, {
          proposalKey,
          status: 'awaiting_verification',
          authorizedAt: '2026-11-20T09:20:00.000Z',
          verificationAcknowledgedAt: '2026-11-20T09:25:00.000Z',
        }),
      ],
    })

    const { request } = await enqueueLoopInject(fixture.dataDir, {
      proposalKey,
      authorizedBy: 'human',
      acknowledgeUnverified: true,
      nowMs: acknowledgedAtMs,
    })
    const gate = await gatePendingInjectOnProposalVerification(fixture.dataDir, {
      key: request?.key ?? '',
      context,
      expectedContext: context,
      nowMs: acknowledgedAtMs,
    })
    assert.equal(gate.status, 'ready')
    assert.equal('proposal' in gate ? gate.proposal?.createdAt : null, reproposedAt)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: 順番待ちの間に承認した提案が開き直されても、承認前に期限が切れていた提案は実行しない', async () => {
  const fixture = await makeLoopFixture()
  const nowMs = Date.parse('2026-11-20T09:40:00.000Z')
  const context = proposalContextFixture()
  const request = evidenceInjectFixture(0, { authorizedAt: '2026-11-20T09:20:00.000Z' })

  try {
    await writeLoopState(fixture.dataDir, {
      ...defaultState(),
      settings: { ...defaultState().settings, mode: 'active' },
      proposals: [
        proposalFixture(request.proposalKey, {
          decision: 'dispatch',
          expiresAt: '2026-11-20T08:00:00.000Z',
        }),
        // 承認した後に、人間が閉じた
        proposalFixture(request.proposalKey, {
          decision: 'dispatch',
          createdAt: '2026-11-20T09:00:00.000Z',
          expiresAt: '2026-11-23T09:00:00.000Z',
          status: 'resolved',
        }),
      ],
      injectRequests: [request],
    })
    await enqueueLoopInject(fixture.dataDir, {
      proposalKey: request.proposalKey,
      authorizedBy: 'human',
      nowMs,
    })

    assert.equal(
      (
        await gatePendingInjectOnProposalVerification(fixture.dataDir, {
          key: request.key,
          context,
          expectedContext: context,
          nowMs,
        })
      ).status,
      'blocked',
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: 実行直前の確認で止めた依頼だけ、どの理由でも開始時刻を消す', async () => {
  const fixture = await makeLoopFixture()
  const context = proposalContextFixture()

  try {
    // 3 件とも取り出した直後の状態。changed は確認中に提案が変わり、closed は確認の前に提案が閉じた
    await writeLoopState(fixture.dataDir, {
      ...defaultState(),
      proposals: [
        proposalFixture('changed', { decision: 'dispatch' }),
        proposalFixture('closed', { decision: 'dispatch', status: 'resolved' }),
        proposalFixture('verified', { decision: 'dispatch' }),
      ],
      injectRequests: ['changed', 'closed', 'verified'].map((proposalKey, index) => {
        return evidenceInjectFixture(index, {
          proposalKey,
          startedAt: '2026-11-20T09:30:00.000Z',
        })
      }),
    })

    for (const { key, proposalKey } of (await readLoopState(fixture.dataDir)).injectRequests) {
      await gatePendingInjectOnProposalVerification(fixture.dataDir, {
        key,
        context,
        expectedContext:
          proposalKey === 'changed'
            ? { ...context, checkedAt: '2026-11-20T09:31:00.000Z' }
            : context,
        nowMs: Date.parse('2026-11-20T09:32:00.000Z'),
      })
    }

    assert.deepEqual(
      (await readLoopState(fixture.dataDir)).injectRequests.map((entry) => {
        return [entry.proposalKey, entry.status, entry.attempts, entry.startedAt]
      }),
      [
        ['changed', 'awaiting_verification', 0, null],
        ['closed', 'blocked', 0, null],
        ['verified', 'pending', 1, '2026-11-20T09:30:00.000Z'],
      ],
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: inject request は直近保持で prune しても pending を落とさない', async () => {
  const fixture = await makeLoopFixture()

  try {
    await updateSettings(fixture.dataDir, {
      mode: 'active',
      injectCooldownMinutes: 0,
      maxInjectsPerDay: 10,
    })

    // 満杯の injected 記録を直接書いてから新しい pending を足す
    const old: LoopInjectRequest[] = []

    for (let index = 0; index < MAX_INJECTS_KEPT; index += 1) {
      old.push({
        key: `loop-inject:old:${index}`,
        requestId: `loop-inject:old:${index}`,
        proposalKey: `loop-prop-old:${index}`,
        decision: 'dispatch',
        goalKeys: ['quality'],
        authorizedBy: 'human',
        authorizedAt: `2026-11-19T0${index % 10}:00:00.000Z`,
        status: index === 0 ? 'awaiting_verification' : 'injected',
        attempts: 1,
        createdAt: `2026-11-19T0${index % 10}:00:00.000Z`,
        updatedAt: `2026-11-19T0${index % 10}:00:05.000Z`,
        injectedAt: `2026-11-19T0${index % 10}:00:05.000Z`,
        lastError: null,
        deliveredEvidenceKey: null,
        patrolGoalKey: null,
        verificationAcknowledgedAt: null,
      })
    }

    await updateLoopState(fixture.dataDir, (state) => {
      state.injectRequests = old

      return state.injectRequests
    })

    await setGoal(fixture.dataDir, { key: 'quality', objective: 'quality の objective' })
    await upsertProposal(fixture.dataDir, {
      key: 'loop-prop-new',
      decision: 'dispatch',
      goalKeys: ['quality'],
      reason: '新しい dispatch',
      occurrenceKey: 'loop:2026-11-20T00:00:00.000Z',
      nowMs: Date.parse('2026-11-20T01:00:00.000Z'),
    })

    const enqueued = await enqueueLoopInject(fixture.dataDir, {
      proposalKey: 'loop-prop-new',
      authorizedBy: 'human',
      nowMs: Date.parse('2026-11-20T01:00:00.000Z'),
    })
    assert.notEqual(enqueued.request, null)

    const state = await readLoopState(fixture.dataDir)
    assert.equal(state.injectRequests.length, MAX_INJECTS_KEPT)
    assert.equal(state.injectRequests.at(-1)?.key, enqueued.request?.key)
    // 未確認requestは保持し、次に古いterminal requestを落とす
    assert.equal(state.injectRequests[0]?.key, 'loop-inject:old:0')
    assert.equal(
      state.injectRequests.some((entry) => {
        return entry.key === 'loop-inject:old:1'
      }),
      false,
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: conversationRead settings の validation と per-run の read 記録', async () => {
  const fixture = await makeLoopFixture()

  try {
    assert.equal((await readLoopState(fixture.dataDir)).settings.conversationRead, false)

    await assert.rejects(async () => {
      return await updateSettings(
        fixture.dataDir,
        invalidSettingsPatch({ conversationRead: 'yes' }),
      )
    }, /loop_settings_invalid: conversationRead/u)

    // 判断 run の tool 使用実績は run ごとに記録し、次の run に引き継がない
    await recordLoopRun(fixture.dataDir, {
      occurrenceKey: 'loop:2026-11-19T08:00:00.000Z',
      plannedAt: '2026-11-19T08:00:00.000Z',
      decidedAt: '2026-11-19T08:00:01.000Z',
      source: 'model',
      decision: 'wait',
      reason: 'main 会話を確認した',
      summary: '',
      goalKeys: [],
      missedOccurrences: 0,
      dispatched: false,
      observedRepos: [],
      observationGaps: [],
      conversationReads: { calls: 3, entries: 12, chars: 4_200 },
    })
    await recordLoopRun(fixture.dataDir, {
      occurrenceKey: 'loop:2026-11-19T08:05:00.000Z',
      plannedAt: '2026-11-19T08:05:00.000Z',
      decidedAt: '2026-11-19T08:05:01.000Z',
      source: 'model',
      decision: 'noop',
      reason: '変化なし',
      summary: '',
      goalKeys: [],
      missedOccurrences: 0,
      dispatched: false,
      observedRepos: [],
      observationGaps: [],
      conversationReads: { calls: 0, entries: 0, chars: 0 },
    })

    const after = await readLoopState(fixture.dataDir)
    assert.deepEqual(after.runs[0]?.conversationReads, { calls: 3, entries: 12, chars: 4_200 })
    assert.deepEqual(after.runs[1]?.conversationReads, { calls: 0, entries: 0, chars: 0 })
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})
test('loop store: inject の delivery で open proposal を resolved にし、人間の再 dispatch は同じ key を open にやり直す', async () => {
  const fixture = await makeLoopFixture()

  try {
    await updateSettings(fixture.dataDir, {
      mode: 'active',
      injectCooldownMinutes: 0,
      maxInjectsPerDay: 10,
    })

    const key = proposalKeyOf({ goalKeys: ['quality'], decision: 'investigate' })
    await upsertProposal(fixture.dataDir, {
      key,
      decision: 'investigate',
      goalKeys: ['quality'],
      reason: 'open issue の再現条件を読む',
      occurrenceKey: 'loop:2026-11-20T00:00:00.000Z',
      nowMs: Date.parse('2026-11-20T00:00:00.000Z'),
    })

    const enqueued = await enqueueLoopInject(fixture.dataDir, {
      proposalKey: key,
      authorizedBy: 'human',
      nowMs: Date.parse('2026-11-20T00:10:00.000Z'),
    })
    assert.equal(enqueued.skipped, null)

    assert.equal(
      (
        await finishLoopInject(fixture.dataDir, enqueued.request?.key ?? '', {
          ok: true,
          nowMs: Date.parse('2026-11-20T00:11:00.000Z'),
        })
      ).proposalResolved,
      true,
    )

    const delivered = await readLoopState(fixture.dataDir)
    assert.deepEqual(
      delivered.proposals.map((entry) => {
        return `${entry.status}:${entry.reminders}`
      }),
      ['resolved:0'],
    )
    assert.equal(delivered.proposals[0]?.closure?.by, 'inject_delivered')
    assert.equal(delivered.proposals[0]?.closure?.at, '2026-11-20T00:11:00.000Z')
    // resolved は pending ではないので再提醒走らない
    assert.equal(
      await takeProposalReminder(fixture.dataDir, {
        nowMs: Date.parse('2026-11-21T00:00:00.000Z'),
        everyMs: HOUR_MS,
      }),
      null,
    )

    // 人間が同じ案件を承認し直すと open にやり直す（期限・提醒は新しいものになる）。key の index は上がる
    const again = await enqueueLoopInject(fixture.dataDir, {
      proposalKey: key,
      authorizedBy: 'human',
      nowMs: Date.parse('2026-11-21T01:00:00.000Z'),
    })
    assert.equal(again.skipped, null)
    assert.match(again.request?.key ?? '', /:\d+$/u)

    const sameKey = (await readLoopState(fixture.dataDir)).proposals.filter((entry) => {
      return entry.key === key
    })
    assert.equal(sameKey.length, 1)
    assert.equal(sameKey[0]?.status, 'open')
    assert.equal(sameKey[0]?.createdAt, '2026-11-21T01:00:00.000Z')
    assert.equal(sameKey[0]?.expiresAt, '2026-11-24T01:00:00.000Z')
    assert.equal(sameKey[0]?.reminders, 0)
    assert.equal(sameKey[0]?.lastReminderAt, null)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: 作業が終わったら同じ key の最新の提案を閉じ、期限切れの古い提案は残す', async () => {
  const request = evidenceInjectFixture(0, { authorizedAt: '2026-11-20T09:20:00.000Z' })

  // 最新の提案は作業中に作り直されたもの。すでに閉じていれば何も変えない
  for (const [status, statusAfter] of [
    ['open', 'resolved'],
    ['archived', 'archived'],
  ] as const) {
    const fixture = await makeLoopFixture()

    try {
      await writeLoopState(fixture.dataDir, {
        ...defaultState(),
        proposals: [
          proposalFixture(request.proposalKey, {
            decision: 'dispatch',
            expiresAt: '2026-11-20T08:00:00.000Z',
          }),
          proposalFixture(request.proposalKey, {
            decision: 'dispatch',
            createdAt: '2026-11-20T09:30:00.000Z',
            expiresAt: '2026-11-23T09:30:00.000Z',
            status,
          }),
        ],
        injectRequests: [request],
      })
      await finishLoopInject(fixture.dataDir, request.key, {
        ok: true,
        nowMs: Date.parse('2026-11-20T09:40:00.000Z'),
      })

      assert.deepEqual(
        (await readLoopState(fixture.dataDir)).proposals.map((proposal) => {
          return proposal.status
        }),
        ['open', statusAfter],
      )
    } finally {
      await fs.rm(fixture.root, { recursive: true, force: true })
    }
  }
})

test('loop store: 同じ key の提案が複数あるとき、dispatch は最も新しい提案を承認する', async () => {
  const key = 'repeated-dispatch'
  const older = proposalFixture(key, {
    decision: 'dispatch',
    createdAt: '2026-11-19T07:00:00.000Z',
    context: staleProposalContextFixture(),
  })
  const newer = proposalFixture(key, { decision: 'dispatch' })

  // open が並ぶ場合と、すべて閉じていて開き直す場合
  for (const status of ['open', 'resolved'] as const) {
    const fixture = await makeLoopFixture()

    try {
      await writeLoopState(fixture.dataDir, {
        ...defaultState(),
        settings: { ...defaultState().settings, mode: 'active' },
        proposals: [
          { ...older, status },
          { ...newer, status },
        ],
      })
      const { request } = await enqueueLoopInject(fixture.dataDir, {
        proposalKey: key,
        authorizedBy: 'human',
        nowMs: Date.parse('2026-11-20T01:00:00.000Z'),
      })

      // 古い提案を選ぶと、質問が無効なので確認待ちになる
      assert.equal(request?.status, 'pending')
      assert.deepEqual(
        (await readLoopState(fixture.dataDir)).proposals.map((proposal) => {
          return proposal.status
        }),
        [status, 'open'],
      )
    } finally {
      await fs.rm(fixture.root, { recursive: true, force: true })
    }
  }
})

test('loop store: 同じ key の期限切れの提案が残っていても、期限内の提案を review できる', async () => {
  const fixture = await makeLoopFixture()
  const key = 'repeated-review'
  const context = staleProposalContextFixture()

  try {
    await writeLoopState(fixture.dataDir, {
      ...defaultState(),
      proposals: [
        proposalFixture(key, { context, expiresAt: '2026-11-19T20:00:00.000Z' }),
        proposalFixture(key, { context, createdAt: '2026-11-19T21:00:00.000Z' }),
      ],
    })

    assert.equal(
      (await reviewLoopProposal(fixture.dataDir, key, Date.parse('2026-11-20T01:00:00.000Z')))
        .createdAt,
      '2026-11-19T21:00:00.000Z',
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: 同じ key に open と closed が並ぶとき dispatch は open を選び、expired だけなら誤りにする', async () => {
  const fixture = await makeLoopFixture()

  try {
    await updateSettings(fixture.dataDir, {
      mode: 'active',
      injectCooldownMinutes: 0,
      maxInjectsPerDay: 10,
    })

    const key = proposalKeyOf({ goalKeys: ['quality'], decision: 'dispatch' })
    await writeLoopState(fixture.dataDir, {
      ...defaultState(),
      settings: {
        ...defaultState().settings,
        mode: 'active',
        injectCooldownMinutes: 0,
        maxInjectsPerDay: 10,
      },
      proposals: [
        proposalFixture(key, { decision: 'dispatch', goalKeys: ['quality'], status: 'resolved' }),
        proposalFixture(key, {
          decision: 'dispatch',
          goalKeys: ['quality'],
          status: 'open',
          createdAt: '2026-11-20T02:00:00.000Z',
          updatedAt: '2026-11-20T02:00:00.000Z',
          reason: '新しい観測で再提案された',
        }),
      ],
    })

    assert.equal(
      (
        await enqueueLoopInject(fixture.dataDir, {
          proposalKey: key,
          authorizedBy: 'human',
          nowMs: Date.parse('2026-11-20T02:10:00.000Z'),
        })
      ).skipped,
      null,
    )

    const state = await readLoopState(fixture.dataDir)
    assert.deepEqual(
      state.proposals.map((entry) => {
        return entry.status
      }),
      ['resolved', 'open'],
    )

    // expired だけの key は承認できない（open に戻さない）
    await writeLoopState(fixture.dataDir, {
      ...state,
      proposals: [
        proposalFixture(key, {
          decision: 'dispatch',
          goalKeys: ['quality'],
          expiresAt: '2026-11-19T08:59:00.000Z',
        }),
      ],
      injectRequests: [],
    })

    await assert.rejects(() => {
      return enqueueLoopInject(fixture.dataDir, {
        proposalKey: key,
        authorizedBy: 'human',
        nowMs: Date.parse('2026-11-20T03:00:00.000Z'),
      })
    }, /loop_proposal_not_found.*status: expired/u)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: pending inject が入った open proposal は再提醒を抑止し、inject が failed で戻る', async () => {
  const fixture = await makeLoopFixture()

  try {
    await updateSettings(fixture.dataDir, {
      mode: 'active',
      injectCooldownMinutes: 0,
      maxInjectsPerDay: 10,
      maxProposalReminders: 3,
    })

    const key = proposalKeyOf({ goalKeys: ['quality'], decision: 'investigate' })
    await upsertProposal(fixture.dataDir, {
      key,
      decision: 'investigate',
      goalKeys: ['quality'],
      reason: 'read-only で再現条件を確認する',
      occurrenceKey: 'loop:2026-11-20T00:00:00.000Z',
      nowMs: Date.parse('2026-11-20T00:00:00.000Z'),
    })

    assert.equal(
      (
        await enqueueLoopInject(fixture.dataDir, {
          proposalKey: key,
          authorizedBy: 'human',
          nowMs: Date.parse('2026-11-20T00:10:00.000Z'),
        })
      ).skipped,
      null,
    )

    // main 会話へ渡す列に入っている間は提醒しない
    assert.equal(
      await takeProposalReminder(fixture.dataDir, {
        nowMs: Date.parse('2026-11-20T10:00:00.000Z'),
        everyMs: HOUR_MS,
      }),
      null,
    )

    // attempts 上限（2 回）まで失敗させて failed にする（pending inject が無くなるまで抑止が続く）
    let failed = await finishLoopInject(
      fixture.dataDir,
      (await takePendingInject(fixture.dataDir, Date.parse('2026-11-20T10:10:00.000Z')))?.key ?? '',
      {
        ok: false,
        nowMs: Date.parse('2026-11-20T10:11:00.000Z'),
        error: 'gateway closed',
      },
    )
    assert.equal(failed.request.status, 'pending')
    assert.equal(failed.proposalResolved, false)
    assert.equal(
      await takeProposalReminder(fixture.dataDir, {
        nowMs: Date.parse('2026-11-20T10:30:00.000Z'),
        everyMs: HOUR_MS,
      }),
      null,
    )

    failed = await finishLoopInject(
      fixture.dataDir,
      (await takePendingInject(fixture.dataDir, Date.parse('2026-11-20T10:20:00.000Z')))?.key ?? '',
      {
        ok: false,
        nowMs: Date.parse('2026-11-20T10:21:00.000Z'),
        error: 'session stopped',
      },
    )
    assert.equal(failed.request.status, 'failed')
    assert.equal(failed.proposalResolved, false)

    // pending が無くなったので提醒が走る（proposal は open のまま）
    const reminder = await takeProposalReminder(fixture.dataDir, {
      nowMs: Date.parse('2026-11-20T11:00:00.000Z'),
      everyMs: HOUR_MS,
    })
    assert.equal(reminder?.proposal.key, key)
    assert.equal(reminder?.reminderIndex, 1)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

// ---- delivery 後の effect evidence（Issue #10 acceptance 5）----

const EVIDENCE_GOAL_KEY = 'evidence-quality'
const EVIDENCE_REPO = 'koh110/araya'

function evidenceInjectFixture(index: number, overrides: Partial<LoopInjectRequest> = {}) {
  const key = `loop-inject:evidence-proposal:${index}`

  return typed<LoopInjectRequest>({
    key,
    requestId: key,
    proposalKey: 'evidence-proposal',
    decision: 'dispatch',
    goalKeys: [EVIDENCE_GOAL_KEY],
    authorizedBy: 'human',
    authorizedAt: '2026-11-20T09:20:00.000Z',
    status: 'pending',
    attempts: 1,
    createdAt: '2026-11-20T09:20:00.000Z',
    updatedAt: '2026-11-20T09:20:00.000Z',
    injectedAt: null,
    lastError: null,
    deliveredEvidenceKey: null,
    patrolGoalKey: null,
    ...overrides,
    verificationAcknowledgedAt: overrides.verificationAcknowledgedAt ?? null,
  })
}

function evidenceSnapshotFixture(
  at: string,
  overrides: {
    issueNumbers?: string[]
    prNumbers?: string[]
    mergedPrNumbers?: string[]
    closedPrNumbers?: string[]
    fingerprint?: string | null
  } = {},
) {
  return {
    occurrenceKey: `loop:${at}`,
    observedAt: at,
    repos: [
      {
        repo: EVIDENCE_REPO,
        openIssues: overrides.issueNumbers?.length ?? 0,
        openPrs: overrides.prNumbers?.length ?? 0,
        draftPrs: 0,
        issueNumbers: overrides.issueNumbers ?? [],
        prNumbers: overrides.prNumbers ?? [],
        ...(overrides.mergedPrNumbers === undefined
          ? {}
          : {
              mergedPrNumbers: overrides.mergedPrNumbers,
              closedPrNumbers: overrides.closedPrNumbers ?? [],
            }),
        fingerprint:
          overrides.fingerprint === undefined ? '0123456789abcdef' : overrides.fingerprint,
      },
    ],
  }
}

async function writeEvidenceState(
  dataDir: string,
  input: {
    goals?: LoopGoal[]
    observations?: LoopObservationSnapshot[]
    injectRequests?: LoopInjectRequest[]
  },
) {
  await updateLoopState(dataDir, (state) => {
    state.goals = input.goals ?? [
      goalFixture(EVIDENCE_GOAL_KEY, { scope: [`github:${EVIDENCE_REPO}`] }),
    ]
    state.loop.observations = input.observations ?? []
    state.injectRequests = input.injectRequests ?? []
  })
}

test('loop store: version 11 migration は既存 work evidence を unknown として保全する', async () => {
  const fixture = await makeLoopFixture()

  try {
    const finishedAt = '2026-11-20T01:12:30.000Z'
    const legacyRequest = {
      key: 'loop-inject:v11-evidence:1',
      proposalKey: 'proposal-v11-evidence',
      patrolGoalKey: null,
      goalKeys: ['quality'],
      decision: 'dispatch',
      authorizedBy: 'human',
      authorizedAt: finishedAt,
      status: 'injected',
      requestId: 'loop-inject:v11-evidence:1',
      createdAt: finishedAt,
      updatedAt: finishedAt,
      attempts: 1,
      startedAt: null,
      workOutcome: 'completed',
      workEvidence: {
        outcome: 'completed',
        startedAt: null,
        finishedAt,
        durationMs: null,
        attempts: 1,
        delivery: 'worker',
        modelUsage: null,
      },
      injectedAt: finishedAt,
      lastError: null,
      deliveredEvidenceKey: null,
      verificationAcknowledgedAt: null,
    }
    const legacyState = {
      ...defaultState(),
      version: 11,
      injectRequests: [legacyRequest],
    }
    await fs.mkdir(path.dirname(loopStateFilePath(fixture.dataDir)), { recursive: true })

    await fs.writeFile(
      loopStateFilePath(fixture.dataDir),
      JSON.stringify({
        ...legacyState,
        injectRequests: [
          {
            ...legacyRequest,
            workEvidence: { ...legacyRequest.workEvidence, target: null },
          },
        ],
      }),
      'utf8',
    )
    await assertUnchangedBy(
      await fs.readFile(loopStateFilePath(fixture.dataDir), 'utf8'),
      async () => {
        await assert.rejects(readLoopState(fixture.dataDir), /loop_state_invalid/u)
        await assert.rejects(
          execFileAsync(process.execPath, [LOOP_STATE_MIGRATION_SCRIPT, fixture.dataDir], {
            timeout: 60_000,
          }),
          /loop_state_invalid/u,
        )
      },
      () => {
        return fs.readFile(loopStateFilePath(fixture.dataDir), 'utf8')
      },
    )

    await fs.writeFile(loopStateFilePath(fixture.dataDir), JSON.stringify(legacyState), 'utf8')
    await assert.rejects(readLoopState(fixture.dataDir), /loop_state_invalid/u)

    await execFileAsync(process.execPath, [LOOP_STATE_MIGRATION_SCRIPT, fixture.dataDir], {
      timeout: 60_000,
    })

    const migrated = await readLoopState(fixture.dataDir)
    assert.equal(migrated.version, LOOP_STATE_VERSION)
    assert.deepEqual(migrated.injectRequests[0]?.workEvidence, {
      outcome: 'completed',
      startedAt: null,
      finishedAt,
      durationMs: null,
      attempts: 1,
      delivery: 'worker',
      modelUsage: null,
      target: {
        kind: 'unknown',
        reason: 'version 12 より前の state に対象 revision / fingerprint がありません',
      },
      verification: {
        status: 'unknown',
        reason: 'version 12 より前の state に検証結果がありません',
      },
      reportRef: null,
    })
    await assertUnchangedBy(
      await fs.readFile(loopStateFilePath(fixture.dataDir), 'utf8'),
      () => {
        return execFileAsync(process.execPath, [LOOP_STATE_MIGRATION_SCRIPT, fixture.dataDir], {
          timeout: 60_000,
        })
      },
      () => {
        return fs.readFile(loopStateFilePath(fixture.dataDir), 'utf8')
      },
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: deploy migration が直前の state を現行形式へ変換し、通常 read は旧形式を拒否する', async () => {
  const fixture = await makeLoopFixture()

  try {
    await fs.mkdir(path.dirname(loopStateFilePath(fixture.dataDir)), { recursive: true })
    await fs.writeFile(
      loopStateFilePath(fixture.dataDir),
      JSON.stringify({
        ...defaultState(),
        version: 9,
        proposals: [{ ...proposalFixture('expired-before-v10'), status: 'expired' }],
      }),
      'utf8',
    )

    await assert.rejects(readLoopState(fixture.dataDir), /loop_state_invalid/u)
    await execFileAsync(process.execPath, [LOOP_STATE_MIGRATION_SCRIPT, fixture.dataDir], {
      timeout: 60_000,
    })
    const migrated = await readLoopState(fixture.dataDir)
    assert.equal(migrated.version, LOOP_STATE_VERSION)
    assert.equal(migrated.proposals[0]?.status, 'open')

    assert.equal(
      JSON.parse(await fs.readFile(loopStateFilePath(fixture.dataDir), 'utf8')).version,
      LOOP_STATE_VERSION,
    )
    await execFileAsync(process.execPath, [LOOP_STATE_MIGRATION_SCRIPT, fixture.dataDir], {
      timeout: 60_000,
    })
    await resetSchedule(fixture.dataDir)
    assert.equal(
      JSON.parse(await fs.readFile(loopStateFilePath(fixture.dataDir), 'utf8')).version,
      LOOP_STATE_VERSION,
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: v10 migration は legacy stale を要確認にし、保留回答のIDと認可情報を維持する', async () => {
  const fixture = await makeLoopFixture()

  try {
    const proposal = proposalFixture('legacy-stale-v10')
    const question = proposal.context.questions[0]
    const reference = question?.items[0]
    assert.ok(question)
    assert.ok(reference)
    const legacyRequest = {
      key: 'loop-inject:legacy-stale-v10:1',
      requestId: 'loop-inject:legacy-stale-v10:1',
      proposalKey: proposal.key,
      decision: 'dispatch',
      goalKeys: proposal.goalKeys,
      authorizedBy: 'human',
      authorizedAt: '2026-11-19T08:40:00.000Z',
      status: 'pending',
      attempts: 2,
      createdAt: '2026-11-19T08:40:00.000Z',
      updatedAt: '2026-11-19T08:40:00.000Z',
      injectedAt: null,
      lastError: null,
      deliveredEvidenceKey: null,
      patrolGoalKey: null,
    }
    await fs.mkdir(path.dirname(loopStateFilePath(fixture.dataDir)), { recursive: true })
    await fs.writeFile(
      loopStateFilePath(fixture.dataDir),
      JSON.stringify({
        ...defaultState(),
        version: 10,
        proposals: [
          {
            ...proposal,
            context: {
              observedAt: proposal.context.observedAt,
              checkedAt: proposal.context.checkedAt,
              questions: [
                {
                  question: question.question,
                  items: [
                    {
                      label: reference.label,
                      url: reference.url,
                      observedState: reference.observedState,
                      currentState: reference.currentState,
                      baselineKey: null,
                      checkedAt: '2026-11-19T08:30:00.000Z',
                      status: 'stale',
                    },
                  ],
                  choices: question.choices,
                  ask: question.ask,
                  recommendation: question.recommendation,
                  status: 'stale',
                  statusReason: '参照先の現在状態を再確認できません',
                },
              ],
            },
          },
        ],
        injectRequests: [legacyRequest],
      }),
      'utf8',
    )
    await assert.rejects(readLoopState(fixture.dataDir), /loop_state_invalid/u)

    await execFileAsync(process.execPath, [LOOP_STATE_MIGRATION_SCRIPT, fixture.dataDir], {
      timeout: 60_000,
    })

    const migrated = await readLoopState(fixture.dataDir)
    const migratedProposal = migrated.proposals[0]
    const migratedQuestion = migratedProposal?.context.questions[0]
    const migratedReference = migratedQuestion?.items[0]
    const migratedRequest = migrated.injectRequests[0]
    assert.equal(migrated.version, LOOP_STATE_VERSION)
    assert.equal(migratedProposal?.expiresAt, proposal.expiresAt)
    assert.equal(migratedQuestion?.status, 'stale')
    assert.equal(migratedQuestion?.statusReasonCode, 'manual-review')
    assert.equal(migratedReference?.status, 'stale')
    assert.equal(migratedReference?.baselineKey, null)
    assert.equal(migratedReference?.verification.status, 'review_required')
    assert.equal(migratedRequest?.requestId, legacyRequest.requestId)
    assert.equal(migratedRequest?.authorizedBy, 'human')
    assert.equal(migratedRequest?.attempts, 2)
    assert.equal(migratedRequest?.status, 'awaiting_verification')
    assert.equal(migratedRequest?.verificationAcknowledgedAt, null)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: deploy migration は既存archiveと一致するopen proposalを終端化し、その後upsertも既存記録を変更しない', async () => {
  const fixture = await makeLoopFixture()

  try {
    const createdAt = '2026-11-19T08:00:00.000Z'
    const nowMs = Date.parse('2026-11-19T10:00:00.000Z')
    const key = 'archived-proposal-key'
    const archivedProposal = proposalFixture(key, {
      createdAt,
      updatedAt: createdAt,
      expiresAt: isoUtc(nowMs + 72 * HOUR_MS),
      context: staleProposalContextFixture(),
    })
    await writeLoopState(fixture.dataDir, {
      ...defaultState(),
      proposals: [archivedProposal],
    })

    const itemId = `loop-proposal:${key}:${createdAt}`
    const archiveDirectory = path.join(
      fixture.dataDir,
      'plugin-data',
      'session-monitor',
      'decision-inbox-archive',
    )
    await fs.mkdir(archiveDirectory, { recursive: true })
    await fs.writeFile(
      path.join(
        archiveDirectory,
        `${createHash('sha256').update(itemId, 'utf8').digest('hex')}.json`,
      ),
      JSON.stringify({
        version: 1,
        archivedAt: '2026-11-19T09:00:00.000Z',
        item: {
          id: itemId,
          source: 'loop-proposal',
          sourceKey: key,
          owner: null,
          status: 'stale',
          title: 'Loop proposal: request_human',
          question: '以前の判断項目',
          context: '',
          choices: [],
          createdAt,
          updatedAt: createdAt,
          dueAt: archivedProposal.expiresAt,
          goalKeys: archivedProposal.goalKeys,
          evidenceOccurrenceKeys: archivedProposal.evidenceOccurrenceKeys,
        },
      }),
    )

    await execFileAsync(process.execPath, [ARCHIVED_PROPOSAL_MIGRATION_SCRIPT, fixture.dataDir], {
      timeout: 60_000,
    })

    const terminalProposal = (await readLoopState(fixture.dataDir)).proposals[0]
    assert.equal(terminalProposal?.status, 'archived')
    assert.equal(terminalProposal?.updatedAt, archivedProposal.updatedAt)
    assert.equal(terminalProposal?.reason, archivedProposal.reason)

    await upsertProposalWithContext(fixture.dataDir, {
      key,
      decision: 'request_human',
      goalKeys: archivedProposal.goalKeys,
      reason: '新しい観測による提案',
      occurrenceKey: 'loop:after-archive',
      nowMs,
      context: staleProposalContextFixture(),
    })
    assert.deepEqual(
      (await readLoopState(fixture.dataDir)).proposals.map((proposal) => {
        return [proposal.status, proposal.reason, proposal.createdAt]
      }),
      [
        ['archived', archivedProposal.reason, createdAt],
        ['open', '新しい観測による提案', isoUtc(nowMs)],
      ],
    )

    await assertUnchangedBy(
      await fs.readFile(loopStateFilePath(fixture.dataDir), 'utf8'),
      () => {
        return execFileAsync(
          process.execPath,
          [ARCHIVED_PROPOSAL_MIGRATION_SCRIPT, fixture.dataDir],
          { timeout: 60_000 },
        )
      },
      () => {
        return fs.readFile(loopStateFilePath(fixture.dataDir), 'utf8')
      },
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store evidence: delivery に成功した request だけ delivery 時点で届いていた観測 key を記録する', async () => {
  const fixture = await makeLoopFixture()

  try {
    await writeEvidenceState(fixture.dataDir, {
      observations: [
        evidenceSnapshotFixture('2026-11-20T08:00:00.000Z', { issueNumbers: ['10'] }),
        evidenceSnapshotFixture('2026-11-20T10:00:00.000Z', { issueNumbers: ['10', '12'] }),
      ],
      injectRequests: [
        evidenceInjectFixture(1),
        evidenceInjectFixture(2),
        evidenceInjectFixture(3),
      ],
    })

    const delivered = await finishLoopInject(fixture.dataDir, evidenceInjectFixture(1).key, {
      ok: true,
      nowMs: Date.parse('2026-11-20T10:05:00.000Z'),
    })
    assert.equal(delivered.request.status, 'injected')
    // delivery の時点で届いていた最新の snapshot（未来の snapshot は選ばない）
    assert.equal(delivered.request.deliveredEvidenceKey, 'loop:2026-11-20T10:00:00.000Z')

    // 観測が届く前の delivery は null のまま（evidence 未取得）
    assert.equal(
      (
        await finishLoopInject(fixture.dataDir, evidenceInjectFixture(2).key, {
          ok: true,
          nowMs: Date.parse('2026-11-20T07:00:00.000Z'),
        })
      ).request.deliveredEvidenceKey,
      null,
    )

    // 失敗 delivery は evidence を記録しない（届いていない案件が evidence を持つように見せない）
    const failed = await finishLoopInject(fixture.dataDir, evidenceInjectFixture(3).key, {
      ok: false,
      nowMs: Date.parse('2026-11-20T11:00:00.000Z'),
      error: 'gateway closed',
    })
    assert.equal(failed.request.status, 'pending')
    assert.equal(failed.request.deliveredEvidenceKey, null)

    assert.equal((await readLoopState(fixture.dataDir)).injectRequests.length, 3)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store evidence: delivery 前後の open list の変化を決定的に計算する（closed / merged は断定しない）', async () => {
  const fixture = await makeLoopFixture()

  try {
    await writeEvidenceState(fixture.dataDir, {
      observations: [
        evidenceSnapshotFixture('2026-11-20T09:00:00.000Z', {
          issueNumbers: ['10', '12'],
          prNumbers: ['29', '31'],
        }),
        evidenceSnapshotFixture('2026-11-20T10:00:00.000Z', {
          issueNumbers: ['12'],
          prNumbers: ['29', '31', '33'],
        }),
      ],
      injectRequests: [
        evidenceInjectFixture(1, {
          status: 'injected',
          injectedAt: '2026-11-20T09:30:00.000Z',
          deliveredEvidenceKey: 'loop:2026-11-20T09:00:00.000Z',
        }),
      ],
    })
    const state = await readLoopState(fixture.dataDir)

    const evidence = goalEvidenceOf(state, Date.parse('2026-11-20T11:00:00.000Z'))
    assert.equal(evidence.length, 1)
    assert.equal(evidence[0]?.goalKey, EVIDENCE_GOAL_KEY)

    const delivery = evidence[0]?.deliveries[0]
    assert.notEqual(delivery, undefined)
    assert.equal(delivery?.injectKey, evidenceInjectFixture(1).key)
    assert.equal(delivery?.proposalKey, 'evidence-proposal')
    assert.equal(delivery?.deliveredEvidenceKey, 'loop:2026-11-20T09:00:00.000Z')
    assert.equal(delivery?.delta.length, 1)
    assert.deepEqual(delivery?.delta[0], {
      repo: EVIDENCE_REPO,
      closedIssues: ['10'],
      closedPrs: [],
      mergedPrs: [],
      unclassifiedPrs: [],
      openedIssues: [],
      openedPrs: ['33'],
      beforeKey: 'loop:2026-11-20T09:00:00.000Z',
      afterKey: 'loop:2026-11-20T10:00:00.000Z',
    })

    // 同じ state なら何度呼んでも同じ（model を呼ばない pure function）
    assert.deepEqual(goalEvidenceOf(state, Date.parse('2026-11-20T11:00:00.000Z')), evidence)

    // delivery 以降の観測がまだ無い時点では比較できない（as of 時刻より future の snapshot は使わない）
    assert.deepEqual(
      goalEvidenceOf(state, Date.parse('2026-11-20T09:30:00.000Z'))[0]?.deliveries[0]?.delta,
      [],
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store evidence: after の closed PR list で merged / closed を区別し、無ければ区別しない', async () => {
  const fixture = await makeLoopFixture()

  try {
    await writeEvidenceState(fixture.dataDir, {
      observations: [
        evidenceSnapshotFixture('2026-11-20T09:00:00.000Z', {
          prNumbers: ['29', '31', '32', '33'],
        }),
        evidenceSnapshotFixture('2026-11-20T10:00:00.000Z', {
          prNumbers: ['33'],
          mergedPrNumbers: ['29'],
          closedPrNumbers: ['31'],
        }),
        // closed PR list の無い legacy snapshot が after でも merged は出さない（推測しない）
        evidenceSnapshotFixture('2026-11-20T11:00:00.000Z', {
          prNumbers: ['33'],
        }),
      ],
      injectRequests: [
        evidenceInjectFixture(1, {
          status: 'injected',
          injectedAt: '2026-11-20T09:30:00.000Z',
          deliveredEvidenceKey: 'loop:2026-11-20T09:00:00.000Z',
        }),
      ],
    })
    const state = await readLoopState(fixture.dataDir)
    // after は delivery 以降で一番新しい観測なので、closed list の無い 11:00 snapshot が選ばれる
    const deltaAt11 = goalEvidenceOf(state, Date.parse('2026-11-20T11:30:00.000Z'))[0]
      ?.deliveries[0]?.delta[0]
    assert.deepEqual(deltaAt11?.closedPrs, ['29', '31', '32'])
    assert.deepEqual(deltaAt11?.mergedPrs, [])
    assert.deepEqual(deltaAt11?.unclassifiedPrs, ['29', '31', '32'])

    // 10:00 の時点では closed PR list があるので merged が区別できる
    const deltaAt10 = goalEvidenceOf(state, Date.parse('2026-11-20T10:30:00.000Z'))[0]
      ?.deliveries[0]?.delta[0]
    assert.deepEqual(deltaAt10?.closedPrs, ['29', '31', '32'])
    assert.deepEqual(deltaAt10?.mergedPrs, ['29'])
    // closed PR list は件数に上限があるので、どちらにも無い PR は区別できないまま残す
    assert.deepEqual(deltaAt10?.unclassifiedPrs, ['32'])
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store evidence: fingerprint が無い partial snapshot は repo evidence の delta に使わない', async () => {
  const fixture = await makeLoopFixture()

  try {
    const before = evidenceSnapshotFixture('2026-11-20T09:00:00.000Z', { issueNumbers: ['10'] })
    const partialAfter: LoopObservationSnapshot = evidenceSnapshotFixture(
      '2026-11-20T10:00:00.000Z',
    )
    partialAfter.repos[0]!.openIssues = null
    partialAfter.repos[0]!.fingerprint = null
    await writeEvidenceState(fixture.dataDir, {
      observations: [before, partialAfter],
      injectRequests: [
        evidenceInjectFixture(1, {
          status: 'injected',
          injectedAt: '2026-11-20T09:30:00.000Z',
          deliveredEvidenceKey: before.occurrenceKey,
        }),
      ],
    })

    assert.deepEqual(
      goalEvidenceOf(
        await readLoopState(fixture.dataDir),
        Date.parse('2026-11-20T11:00:00.000Z'),
      )[0]?.deliveries[0]?.delta,
      [],
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store evidence: 観測 gap・delivery の無い goal・delivery 数に bound があり、goal 完結は評価しない', async () => {
  const fixture = await makeLoopFixture()

  try {
    const many = [1, 2, 3, 4, 5].map((index) => {
      return evidenceInjectFixture(index, {
        status: 'injected',
        injectedAt: `2026-11-20T0${index}:30:00.000Z`,
        deliveredEvidenceKey: 'loop:2026-11-20T00:00:00.000Z',
      })
    })
    await writeEvidenceState(fixture.dataDir, {
      goals: [
        goalFixture(EVIDENCE_GOAL_KEY, { scope: [`github:${EVIDENCE_REPO}`] }),
        goalFixture('retired-goal', { scope: [`github:${EVIDENCE_REPO}`], status: 'retired' }),
        // github scope が無い goal は比較する open list が無いので evidence に出さない
        goalFixture('local-goal', { scope: [] }),
      ],
      observations: [
        evidenceSnapshotFixture('2026-11-20T00:00:00.000Z', {
          issueNumbers: ['10'],
          fingerprint: null,
        }),
        evidenceSnapshotFixture('2026-11-20T06:00:00.000Z', {
          issueNumbers: ['10'],
          fingerprint: null,
        }),
      ],
      injectRequests: many,
    })
    const state = await readLoopState(fixture.dataDir)

    const evidence = goalEvidenceOf(state, Date.parse('2026-11-20T12:00:00.000Z'))
    // retired-goal にはこの request の delivery が無い（goalKeys は EVIDENCE_GOAL_KEY だけ）ので evidence 自体出ない。
    // delivery がある retired goal は出す（下の test で固定）
    assert.deepEqual(
      evidence.map((entry) => {
        return entry.goalKey
      }),
      [EVIDENCE_GOAL_KEY],
    )
    // goal あたり直近 MAX_GOAL_EVIDENCE_DELIVERIES delivery だけ（古い delivery を prompt に伸ばさない）
    assert.equal(evidence[0]?.deliveries.length, MAX_GOAL_EVIDENCE_DELIVERIES)
    assert.deepEqual(
      evidence[0]?.deliveries.map((entry) => {
        return entry.injectKey
      }),
      [many[2]?.key, many[3]?.key, many[4]?.key],
    )
    // 観測に gap がある repo（fingerprint null）は比較 side にしない。goal の status は変わらない
    assert.deepEqual(evidence[0]?.deliveries[0]?.delta, [])
    assert.equal(
      state.goals.every((goal) => {
        return goal.status === (goal.key === 'retired-goal' ? 'retired' : 'active')
      }),
      true,
    )

    // delivery の記録が無い goal は evidence 自体を出さない
    await writeEvidenceState(fixture.dataDir, { injectRequests: [] })
    assert.deepEqual(
      goalEvidenceOf(await readLoopState(fixture.dataDir), Date.parse('2026-11-20T12:00:00.000Z')),
      [],
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store evidence: goal あたり直近 3 delivery は injectedAt の新しい順で選ぶ（state の配列順に依存しない）', async () => {
  const fixture = await makeLoopFixture()

  try {
    await writeEvidenceState(fixture.dataDir, {
      observations: [
        evidenceSnapshotFixture('2026-11-20T00:00:00.000Z', {
          issueNumbers: ['10'],
          prNumbers: ['29'],
        }),
        evidenceSnapshotFixture('2026-11-20T12:00:00.000Z', {
          issueNumbers: [],
          prNumbers: ['29', '31'],
        }),
      ],
      // 配列は作成順。injectedAt は違う順（古い pending が後で injected になった状態）
      injectRequests: [
        evidenceInjectFixture(1, {
          status: 'injected',
          injectedAt: '2026-11-20T10:00:00.000Z',
          deliveredEvidenceKey: 'loop:2026-11-20T00:00:00.000Z',
        }),
        evidenceInjectFixture(2, {
          status: 'injected',
          injectedAt: '2026-11-20T01:00:00.000Z',
          deliveredEvidenceKey: 'loop:2026-11-20T00:00:00.000Z',
        }),
        evidenceInjectFixture(3, {
          status: 'injected',
          injectedAt: '2026-11-20T09:00:00.000Z',
          deliveredEvidenceKey: 'loop:2026-11-20T00:00:00.000Z',
        }),
        evidenceInjectFixture(4, {
          status: 'injected',
          injectedAt: '2026-11-20T11:00:00.000Z',
          deliveredEvidenceKey: 'loop:2026-11-20T00:00:00.000Z',
        }),
      ],
    })
    const evidence = goalEvidenceOf(
      await readLoopState(fixture.dataDir),
      Date.parse('2026-11-20T13:00:00.000Z'),
    )

    assert.deepEqual(
      evidence[0]?.deliveries.map((entry) => {
        return entry.injectKey
      }),
      [evidenceInjectFixture(3).key, evidenceInjectFixture(1).key, evidenceInjectFixture(4).key],
    )
    // 選んだ delivery すべてで比較ができている（before / after が決定的）
    assert.deepEqual(evidence[0]?.deliveries[0]?.delta[0]?.closedIssues, ['10'])
    assert.deepEqual(evidence[0]?.deliveries[0]?.delta[0]?.openedPrs, ['31'])
    assert.equal(evidence[0]?.deliveries[0]?.delta[0]?.afterKey, 'loop:2026-11-20T12:00:00.000Z')
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store evidence: retired goal も delivery があれば evidence に出す（retire が妥当だったかを delivery 後の open list で確かめる）', async () => {
  const fixture = await makeLoopFixture()

  try {
    await writeEvidenceState(fixture.dataDir, {
      goals: [
        goalFixture('retired-goal', { scope: [`github:${EVIDENCE_REPO}`], status: 'retired' }),
        // github scope が無い goal は比較する open list が無いので、delivery があっても出さない
        goalFixture('local-goal', { scope: [], status: 'retired' }),
      ],
      observations: [
        evidenceSnapshotFixture('2026-11-20T09:00:00.000Z', { issueNumbers: ['36'] }),
        evidenceSnapshotFixture('2026-11-20T12:00:00.000Z', { issueNumbers: [] }),
      ],
      injectRequests: [
        evidenceInjectFixture(1, {
          goalKeys: ['retired-goal'],
          status: 'injected',
          injectedAt: '2026-11-20T09:30:00.000Z',
          deliveredEvidenceKey: 'loop:2026-11-20T09:00:00.000Z',
        }),
        evidenceInjectFixture(2, {
          goalKeys: ['local-goal'],
          status: 'injected',
          injectedAt: '2026-11-20T09:30:00.000Z',
          deliveredEvidenceKey: 'loop:2026-11-20T09:00:00.000Z',
        }),
      ],
    })
    const state = await readLoopState(fixture.dataDir)
    const evidence = goalEvidenceOf(state, Date.parse('2026-11-20T13:00:00.000Z'))

    assert.deepEqual(
      evidence.map((entry) => {
        return entry.goalKey
      }),
      ['retired-goal'],
    )
    assert.deepEqual(evidence[0]?.deliveries[0]?.delta[0]?.closedIssues, ['36'])
    // evidence を出しても goal の status は動かさない
    assert.equal(state.goals[0]?.status, 'retired')
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store evidence: after は delivery 以降で一番新しい観測（delivery 直後の 1 回だけで打ち切らない）', async () => {
  const fixture = await makeLoopFixture()

  try {
    await writeEvidenceState(fixture.dataDir, {
      observations: [
        evidenceSnapshotFixture('2026-11-20T09:00:00.000Z', {
          issueNumbers: ['10'],
          prNumbers: ['29'],
        }),
        evidenceSnapshotFixture('2026-11-20T10:00:00.000Z', {
          issueNumbers: ['10'],
          prNumbers: ['29'],
        }),
        // 修正が数 occurrence 後に効いた case。delivery 直後の観測は変わっていないが、今は変わっている
        evidenceSnapshotFixture('2026-11-20T12:00:00.000Z', {
          issueNumbers: ['12'],
          prNumbers: ['29', '33'],
        }),
      ],
      injectRequests: [
        evidenceInjectFixture(1, {
          status: 'injected',
          injectedAt: '2026-11-20T09:30:00.000Z',
          deliveredEvidenceKey: 'loop:2026-11-20T09:00:00.000Z',
        }),
      ],
    })
    const state = await readLoopState(fixture.dataDir)
    const delta = goalEvidenceOf(state, Date.parse('2026-11-20T13:00:00.000Z'))[0]?.deliveries[0]
      ?.delta[0]

    assert.equal(delta?.beforeKey, 'loop:2026-11-20T09:00:00.000Z')
    assert.equal(delta?.afterKey, 'loop:2026-11-20T12:00:00.000Z')
    assert.deepEqual(delta?.closedIssues, ['10'])
    assert.deepEqual(delta?.openedIssues, ['12'])
    assert.deepEqual(delta?.openedPrs, ['33'])
    // as of 時刻より前の観測までしか使わない（future の snapshot を比較しない）
    assert.equal(
      goalEvidenceOf(state, Date.parse('2026-11-20T10:30:00.000Z'))[0]?.deliveries[0]?.delta[0]
        ?.afterKey,
      'loop:2026-11-20T10:00:00.000Z',
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store evidence: delivery が参照している snapshot は window から落とさない（評価する前に before 側を消さない）', () => {
  const all = Array.from({ length: 27 }, (_entry, index) => {
    return evidenceSnapshotFixture(`2026-11-20T00:${String(index).padStart(2, '0')}:00.000Z`, {
      issueNumbers: [String(index)],
    })
  })
  const next = evidenceSnapshotFixture('2026-11-20T01:00:00.000Z', { issueNumbers: ['99'] })
  function pinnedKeys(count: number) {
    return new Set(
      all.slice(0, count).map((entry) => {
        return entry.occurrenceKey
      }),
    )
  }

  // pinned 10 件 + window 8 件。pinned でも window でもない中間だけが落ちる
  const kept = appendObservationSnapshot(all, next, pinnedKeys(10))
  assert.equal(kept.length, 10 + OBSERVATION_SNAPSHOTS_KEPT)
  assert.equal(
    kept.some((entry) => {
      return entry.occurrenceKey === all[0]?.occurrenceKey
    }),
    true,
  )
  assert.equal(
    kept.some((entry) => {
      return entry.occurrenceKey === all[9]?.occurrenceKey
    }),
    true,
  )
  assert.equal(
    kept.some((entry) => {
      return entry.occurrenceKey === all[10]?.occurrenceKey
    }),
    false,
  )
  assert.equal(
    kept.some((entry) => {
      return entry.occurrenceKey === all[26]?.occurrenceKey
    }),
    true,
  )
  assert.equal(kept.at(-1)?.occurrenceKey, next.occurrenceKey)

  // pinned が window 分以上あっても bound（OBSERVATION_SNAPSHOTS_MAX）までに収める（pinned は inject 数以下）
  const capped = appendObservationSnapshot(all, next, pinnedKeys(20))
  assert.equal(capped.length, OBSERVATION_SNAPSHOTS_MAX)
  assert.equal(
    capped.some((entry) => {
      return entry.occurrenceKey === all[0]?.occurrenceKey
    }),
    true,
  )

  // pinned していない同じ occurrenceKey は window 内で 1 件に揃う
  const rewritten = appendObservationSnapshot(kept, next)
  assert.equal(
    rewritten.filter((entry) => {
      return entry.occurrenceKey === next.occurrenceKey
    }).length,
    1,
  )
  assert.equal(rewritten.length <= OBSERVATION_SNAPSHOTS_MAX, true)

  const state = defaultState()
  state.injectRequests = [
    evidenceInjectFixture(1, { deliveredEvidenceKey: 'loop:2026-11-20T00:00:00.000Z' }),
  ]
  assert.deepEqual([...pinnedEvidenceKeysOf(state)], ['loop:2026-11-20T00:00:00.000Z'])
  assert.equal(OBSERVATION_SNAPSHOTS_MAX, OBSERVATION_SNAPSHOTS_KEPT + MAX_INJECTS_KEPT)
})

test('loop store evidence validation: occurrence key でない文字列と snapshot の未知 field は loop_state_invalid（state file 経由で external text を表示・prompt に入れない）', async () => {
  const fixture = await makeLoopFixture()

  try {
    async function writeBroken(mutate: (state: Record<string, unknown>) => void) {
      const broken = JSON.parse(
        JSON.stringify({
          ...defaultState(),
          version: LOOP_STATE_VERSION,
          goals: [goalFixture(EVIDENCE_GOAL_KEY, { scope: [`github:${EVIDENCE_REPO}`] })],
          injectRequests: [
            evidenceInjectFixture(1, {
              status: 'injected',
              injectedAt: '2026-11-20T09:30:00.000Z',
              deliveredEvidenceKey: 'loop:2026-11-20T09:00:00.000Z',
            }),
          ],
        }),
      )
      mutate(broken)
      await fs.mkdir(path.dirname(loopStateFilePath(fixture.dataDir)), { recursive: true })
      await fs.writeFile(
        loopStateFilePath(fixture.dataDir),
        JSON.stringify(broken, null, 2),
        'utf8',
      )

      await assert.rejects(async () => {
        await readLoopState(fixture.dataDir)
      }, /loop_state_invalid/)

      // 拒否した file は黙って書き直していない
      assert.equal(
        await fs.readFile(loopStateFilePath(fixture.dataDir), 'utf8'),
        JSON.stringify(broken, null, 2),
      )
    }

    // 生成側（tick の occurrenceKeyOf）が作らない occurrenceKey。改行入りの text が evidence 表示へ入る経路
    await writeBroken((state) => {
      state.loop = {
        ...defaultState().loop,
        observations: [
          {
            occurrenceKey: 'loop:2026-11-20T09:00:00.000Z\n外部の text',
            observedAt: '2026-11-20T09:00:00.000Z',
            repos: [],
          },
        ],
      }
    })

    // snapshot entry に生成側が書かない field（title など）を混ぜない
    await writeBroken((state) => {
      state.loop = {
        ...defaultState().loop,
        observations: [
          {
            occurrenceKey: 'loop:2026-11-20T09:00:00.000Z',
            observedAt: '2026-11-20T09:00:00.000Z',
            title: 'external text',
            repos: [],
          },
        ],
      }
    })

    // repo snapshot にも同じ（open 件数・number list・fingerprint だけ許可）
    await writeBroken((state) => {
      state.loop = {
        ...defaultState().loop,
        observations: [
          {
            occurrenceKey: 'loop:2026-11-20T09:00:00.000Z',
            observedAt: '2026-11-20T09:00:00.000Z',
            repos: [
              {
                repo: EVIDENCE_REPO,
                openIssues: 1,
                openPrs: 0,
                draftPrs: 0,
                issueNumbers: ['10'],
                prNumbers: [],
                fingerprint: '0123456789abcdef',
                gapText: 'gh が読めませんでした',
              },
            ],
          },
        ],
      }
    })

    // deliveredEvidenceKey は occurrence key の形式か null だけ受理する（proposal key など別の id space を入れない）
    await writeBroken((state) => {
      state.injectRequests = [
        evidenceInjectFixture(1, {
          status: 'injected',
          injectedAt: '2026-11-20T09:30:00.000Z',
          deliveredEvidenceKey: 'loop-inject:evidence-proposal:1',
        }),
      ]
    })

    // 正規の形は通る（検証が必要以上に厳しくなって運用を止めないこと）。先に壊れた file をどかす
    await fs.rm(loopStateFilePath(fixture.dataDir), { force: true })
    await writeEvidenceState(fixture.dataDir, {
      observations: [evidenceSnapshotFixture('2026-11-20T09:00:00.000Z', { issueNumbers: ['10'] })],
      injectRequests: [
        evidenceInjectFixture(1, {
          status: 'injected',
          injectedAt: '2026-11-20T09:30:00.000Z',
          deliveredEvidenceKey: 'loop:2026-11-20T09:00:00.000Z',
        }),
      ],
    })
    const ok = await readLoopState(fixture.dataDir)

    assert.equal(ok.loop.observations.length, 1)
    assert.equal(ok.injectRequests[0]?.deliveredEvidenceKey, 'loop:2026-11-20T09:00:00.000Z')
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store evidence: deliveredEvidenceKey が delivery 後の観測を指している state は before 未取得（delivery 後同士の差を delivery 前後の差にしない）', async () => {
  const fixture = await makeLoopFixture()

  try {
    await writeEvidenceState(fixture.dataDir, {
      observations: [
        evidenceSnapshotFixture('2026-11-20T09:00:00.000Z', { issueNumbers: ['10'] }),
        evidenceSnapshotFixture('2026-11-20T10:00:00.000Z', { issueNumbers: ['12'] }),
      ],
      injectRequests: [
        evidenceInjectFixture(1, {
          status: 'injected',
          injectedAt: '2026-11-20T09:30:00.000Z',
          // delivery（09:30）より後の観測を指している。正規の生成経路ではこうならない
          deliveredEvidenceKey: 'loop:2026-11-20T10:00:00.000Z',
        }),
      ],
    })
    const state = await readLoopState(fixture.dataDir)
    const evidence = goalEvidenceOf(state, Date.parse('2026-11-20T13:00:00.000Z'))

    // delivery 自体は出す（記録を消さない）が、before 未取得なので delivery 前後の差は出さない
    assert.equal(evidence[0]?.deliveries.length, 1)
    assert.deepEqual(evidence[0]?.deliveries[0]?.delta, [])
    // 壊れている可能性のある key を黙って直さない
    assert.equal(state.injectRequests[0]?.deliveredEvidenceKey, 'loop:2026-11-20T10:00:00.000Z')
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store evidence: after は observations の配列順ではなく observedAt の最大で選ぶ（state の並びが古い順でなくても同じ結果）', async () => {
  const fixture = await makeLoopFixture()

  try {
    await writeEvidenceState(fixture.dataDir, {
      observations: [
        // 配列の並びが古い順でない state（手で直した file・window 外から戻した pinned など）
        evidenceSnapshotFixture('2026-11-20T12:00:00.000Z', { issueNumbers: ['12'] }),
        evidenceSnapshotFixture('2026-11-20T10:00:00.000Z', { issueNumbers: ['10', '11'] }),
        evidenceSnapshotFixture('2026-11-20T09:00:00.000Z', { issueNumbers: ['10', '11'] }),
      ],
      injectRequests: [
        evidenceInjectFixture(1, {
          status: 'injected',
          injectedAt: '2026-11-20T09:30:00.000Z',
          deliveredEvidenceKey: 'loop:2026-11-20T09:00:00.000Z',
        }),
      ],
    })
    const state = await readLoopState(fixture.dataDir)
    const delta = goalEvidenceOf(state, Date.parse('2026-11-20T13:00:00.000Z'))[0]?.deliveries[0]
      ?.delta[0]

    assert.equal(delta?.beforeKey, 'loop:2026-11-20T09:00:00.000Z')
    assert.equal(delta?.afterKey, 'loop:2026-11-20T12:00:00.000Z')
    assert.deepEqual(delta?.closedIssues, ['10', '11'])
    assert.deepEqual(delta?.openedIssues, ['12'])
    // as of より後の観測は使わない（配列の先頭が最新でも同じ）
    assert.equal(
      goalEvidenceOf(state, Date.parse('2026-11-20T10:30:00.000Z'))[0]?.deliveries[0]?.delta[0]
        ?.afterKey,
      'loop:2026-11-20T10:00:00.000Z',
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

// ---- goal purge（Issue #72: retire の 2 段目。人間が key を明示した削除だけ）----

test('loop store purgeGoal: retired goal だけを state.goals から除き、goal 単位の fingerprint も消す（履歴の goalKeys・観測 snapshot・他の goal の evidence は保つ）', async () => {
  const fixture = await makeLoopFixture()

  try {
    await updateLoopState(fixture.dataDir, (state) => {
      state.goals = [
        goalFixture(EVIDENCE_GOAL_KEY, { scope: [`github:${EVIDENCE_REPO}`] }),
        goalFixture('retired-goal', { scope: [`github:${EVIDENCE_REPO}`], status: 'retired' }),
      ]
      state.loop.observations = [
        evidenceSnapshotFixture('2026-11-20T09:00:00.000Z', { issueNumbers: ['36'] }),
        evidenceSnapshotFixture('2026-11-20T12:00:00.000Z', { issueNumbers: [] }),
      ]
      // fingerprint は goal 単位の derived data（tick が goals から作り直す）。purge で goal と一緒に落とす
      state.loop.goalFingerprints = goalFingerprintsOf(
        state.goals,
        state.loop.observations[1]!.repos,
      )
      state.runs = [
        runFixture('loop:2026-11-20T09:00:00.000Z', '2026-11-20T09:00:01.000Z', {
          goalKeys: ['retired-goal'],
        }),
        runFixture('loop:2026-11-20T10:00:00.000Z', '2026-11-20T10:00:01.000Z'),
      ]
      state.proposals = [
        proposalFixture('p-retired', { goalKeys: ['retired-goal'], status: 'resolved' }),
        proposalFixture('p-open'),
      ]
      state.injectRequests = [
        evidenceInjectFixture(1, {
          goalKeys: ['retired-goal'],
          status: 'injected',
          injectedAt: '2026-11-20T09:30:00.000Z',
          deliveredEvidenceKey: 'loop:2026-11-20T09:00:00.000Z',
        }),
        evidenceInjectFixture(2, {
          status: 'injected',
          injectedAt: '2026-11-20T09:40:00.000Z',
          deliveredEvidenceKey: 'loop:2026-11-20T09:00:00.000Z',
        }),
      ]
    })
    const before = await readLoopState(fixture.dataDir)
    assert.deepEqual(
      goalEvidenceOf(before, Date.parse('2026-11-20T13:00:00.000Z')).map((entry) => {
        return entry.goalKey
      }),
      [EVIDENCE_GOAL_KEY, 'retired-goal'],
    )

    assert.deepEqual(await purgeGoal(fixture.dataDir, 'retired-goal'), {
      key: 'retired-goal',
      status: 'retired',
      goalsBefore: 2,
      goalsAfter: 1,
      references: {
        runs: 1,
        proposals: 1,
        injectRequests: 1,
        pendingInjectRequests: 0,
        injectedDeliveries: 1,
      },
    })

    const after = await readLoopState(fixture.dataDir)
    assert.deepEqual(
      after.goals.map((goal) => {
        return goal.key
      }),
      [EVIDENCE_GOAL_KEY],
    )
    // runs / proposals / inject request の goalKeys は history snapshot。purge は書き換えない
    assert.deepEqual(after.runs[0]?.goalKeys, ['retired-goal'])
    assert.deepEqual(after.proposals[0]?.goalKeys, ['retired-goal'])
    assert.deepEqual(after.injectRequests[0]?.goalKeys, ['retired-goal'])
    assert.equal(after.injectRequests[0]?.deliveredEvidenceKey, 'loop:2026-11-20T09:00:00.000Z')
    assert.equal(after.loop.observations.length, 2)
    // goal 単位の fingerprint だけ goal と一緒に除く（他の goal の fingerprint はそのまま）
    assert.deepEqual(Object.keys(after.loop.goalFingerprints), [EVIDENCE_GOAL_KEY])
    // purge した goal の delivery 後 evidence は出ない。他の goal の evidence は残る
    assert.deepEqual(
      goalEvidenceOf(after, Date.parse('2026-11-20T13:00:00.000Z')).map((entry) => {
        return entry.goalKey
      }),
      [EVIDENCE_GOAL_KEY],
    )
    // purge 直後の fingerprint 比較が「goal を削った」変化にならない（保存済み値が goals からの計算と一致）
    const currentFingerprints = goalFingerprintsOf(after.goals, after.loop.observations[1]!.repos)

    assert.equal(anyGoalChanged(after.loop.goalFingerprints, currentFingerprints), false)
    // 該当 key を残したままにすると goal が消えた変化として precheck を越えて model を呼ぶ（purge が fingerprint も消す理由）
    assert.equal(
      anyGoalChanged(
        {
          ...after.loop.goalFingerprints,
          'retired-goal': before.loop.goalFingerprints['retired-goal'] ?? '',
        },
        currentFingerprints,
      ),
      true,
    )

    // state file は mode 0600・同じ version を保つ（purge で schema も goalKeys の bound も変えない）
    const saved = JSON.parse(await fs.readFile(loopStateFilePath(fixture.dataDir), 'utf8'))
    assert.equal(saved.version, LOOP_STATE_VERSION)
    assert.deepEqual(
      saved.goals.map((goal: { key: string }) => {
        return goal.key
      }),
      [EVIDENCE_GOAL_KEY],
    )
    assert.equal((await fs.stat(loopStateFilePath(fixture.dataDir))).mode & 0o777, 0o600)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store goal deletion: preview pins a persisted identity and stale confirmation cannot purge a replacement', async () => {
  const fixture = await makeLoopFixture()

  try {
    await updateLoopState(fixture.dataDir, (state) => {
      state.goals = [goalFixture('retired-goal', { status: 'retired' })]
    })

    const first = await prepareGoalDeletion(fixture.dataDir, 'retired-goal')
    assert.match(first.goal.identity ?? '', /^[0-9a-f-]{36}$/u)
    assert.match(first.revision, /^[0-9a-f]{64}$/u)
    assert.equal((await readLoopState(fixture.dataDir)).goals[0]?.identity, first.goal.identity)

    await purgeGoal(fixture.dataDir, 'retired-goal')
    await setGoal(fixture.dataDir, {
      key: 'retired-goal',
      objective: '同じ key の別 Goal',
      scope: [],
      constraints: [],
      reviewAt: null,
    })
    await setGoalStatus(fixture.dataDir, 'retired-goal', 'retired')

    await assert.rejects(() => {
      return purgeGoal(fixture.dataDir, 'retired-goal', {
        identity: first.goal.identity ?? '',
        revision: first.revision,
      })
    }, /loop_goal_changed/u)
    assert.equal((await readLoopState(fixture.dataDir)).goals[0]?.objective, '同じ key の別 Goal')

    const current = await prepareGoalDeletion(fixture.dataDir, 'retired-goal')
    assert.equal(
      (
        await purgeGoal(fixture.dataDir, 'retired-goal', {
          identity: current.goal.identity ?? '',
          revision: current.revision,
        })
      ).key,
      'retired-goal',
    )
    assert.equal((await readLoopState(fixture.dataDir)).goals.length, 0)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store purgeGoal: active / paused は loop_goal_not_retired、無い key は loop_goal_not_found（拒否した側は state を変えない）', async () => {
  const fixture = await makeLoopFixture()

  try {
    await updateLoopState(fixture.dataDir, (state) => {
      state.goals = [
        goalFixture('active-goal'),
        goalFixture('paused-goal', { status: 'paused' }),
        goalFixture('retired-goal', { status: 'retired' }),
      ]
    })

    await assert.rejects(() => {
      return purgeGoal(fixture.dataDir, 'active-goal')
    }, /loop_goal_not_retired: goal active-goal は status active です。purge は retired だけ除きます/u)
    await assert.rejects(() => {
      return purgeGoal(fixture.dataDir, 'paused-goal')
    }, /loop_goal_not_retired: goal paused-goal は status paused です/u)
    await assert.rejects(() => {
      return purgeGoal(fixture.dataDir, 'missing-goal')
    }, /loop_goal_not_found: goal key missing-goal がありません/u)
    // 空 key（trim 後 empty）も goal として存在しないので not_found
    await assert.rejects(() => {
      return purgeGoal(fixture.dataDir, '   ')
    }, /loop_goal_not_found/u)

    const unchanged = await readLoopState(fixture.dataDir)
    assert.equal(unchanged.goals.length, 3)
    assert.deepEqual(
      unchanged.goals.map((goal) => {
        return goal.status
      }),
      ['active', 'paused', 'retired'],
    )

    // retire すれば purge できる。goal が 0 件になっても state は valid（goal list / status が読める）
    await setGoalStatus(fixture.dataDir, 'active-goal', 'retired')
    await setGoalStatus(fixture.dataDir, 'paused-goal', 'retired')
    assert.equal((await purgeGoal(fixture.dataDir, 'active-goal')).goalsAfter, 2)
    assert.equal((await purgeGoal(fixture.dataDir, 'paused-goal')).goalsAfter, 1)
    assert.equal((await purgeGoal(fixture.dataDir, 'retired-goal')).goalsAfter, 0)

    const empty = await readLoopState(fixture.dataDir)
    assert.deepEqual(empty.goals, [])
    assert.deepEqual(empty.loop.goalFingerprints, {})
    // goal 0 件の state はそのまま読める（purge が state の形を壊さない）
    assert.deepEqual(
      empty.runs.map((run) => {
        return run.goalKeys
      }),
      [],
    )
    // 空 goal list でも goal add はできる（purge で slot が空く）
    assert.equal(
      (
        await setGoal(
          fixture.dataDir,
          {
            key: 'active-goal',
            objective: '同じ key で作り直した goal',
            scope: [],
            constraints: [],
          },
          { replace: true },
        )
      ).goal.key,
      'active-goal',
    )
    assert.equal((await readLoopState(fixture.dataDir)).goals.length, 1)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store purgeGoal: goal が MAX_GOALS 件で追加できない state でも、retire + purge すると slot が空く', async () => {
  const fixture = await makeLoopFixture()

  try {
    await updateLoopState(fixture.dataDir, (state) => {
      state.goals = Array.from({ length: MAX_GOALS }, (unused, index) => {
        return goalFixture(`goal-${index}`)
      })
    })

    await assert.rejects(() => {
      return setGoal(
        fixture.dataDir,
        { key: 'goal-new', objective: 'goal を追加したい', scope: [], constraints: [] },
        { replace: true },
      )
    }, /loop_goal_limit/u)

    await setGoalStatus(fixture.dataDir, 'goal-0', 'retired')
    assert.equal((await purgeGoal(fixture.dataDir, 'goal-0')).goalsAfter, MAX_GOALS - 1)

    assert.equal(
      (
        await setGoal(
          fixture.dataDir,
          { key: 'goal-new', objective: 'purge 後に追加できた goal', scope: [], constraints: [] },
          { replace: true },
        )
      ).goal.key,
      'goal-new',
    )
    const state = await readLoopState(fixture.dataDir)
    assert.equal(state.goals.length, MAX_GOALS)
    assert.equal(
      state.goals.some((goal) => {
        return goal.key === 'goal-0'
      }),
      false,
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

// ---- goal 定期巡査（patrol）----

test('loop store: goalPatrolMinutes は 0..43200 の range で検証し、既定は DEFAULT_GOAL_PATROL_MINUTES', async () => {
  const fixture = await makeLoopFixture()

  try {
    assert.equal(defaultSettings().goalPatrolMinutes, DEFAULT_GOAL_PATROL_MINUTES)
    assert.equal(goalPatrolIntervalMs(defaultSettings()), DEFAULT_GOAL_PATROL_MINUTES * MINUTE_MS)
    // goalPatrolMinutes=0 では goalPatrolDue が never を返す（間隔 helper 自体は下限に丸まる）
    assert.equal(
      goalPatrolIntervalMs({ ...defaultSettings(), goalPatrolMinutes: 0 }),
      GOAL_PATROL_MIN_INTERVAL_MS,
    )
    // 60 分は GOAL_PATROL_MIN_INTERVAL_MS（30 分）より大きいのでそのまま
    assert.equal(goalPatrolIntervalMs({ ...defaultSettings(), goalPatrolMinutes: 60 }), HOUR_MS)
    // 30 分は GOAL_PATROL_MIN_INTERVAL_MS と一致
    assert.equal(
      goalPatrolIntervalMs({ ...defaultSettings(), goalPatrolMinutes: 30 }),
      GOAL_PATROL_MIN_INTERVAL_MS,
    )
    // 下限より小さい値は 30 分に丸まる
    assert.equal(
      goalPatrolIntervalMs({ ...defaultSettings(), goalPatrolMinutes: 5 }),
      GOAL_PATROL_MIN_INTERVAL_MS,
    )

    assert.equal(
      (
        await updateSettings(fixture.dataDir, {
          goalPatrolMinutes: GOAL_PATROL_MINUTES_MIN,
        })
      ).goalPatrolMinutes,
      GOAL_PATROL_MINUTES_MIN,
    )
    assert.equal(
      (
        await updateSettings(fixture.dataDir, {
          goalPatrolMinutes: GOAL_PATROL_MINUTES_MAX,
        })
      ).goalPatrolMinutes,
      GOAL_PATROL_MINUTES_MAX,
    )
    assert.equal(
      (await updateSettings(fixture.dataDir, { goalPatrolMinutes: 30 })).goalPatrolMinutes,
      30,
    )

    for (const invalid of [
      GOAL_PATROL_MINUTES_MIN - 1,
      GOAL_PATROL_MINUTES_MAX + 1,
      '7',
      1.2,
      0.5,
    ]) {
      const settingsPatch = invalidSettingsPatch({ goalPatrolMinutes: invalid })
      await assert.rejects(() => {
        return updateSettings(fixture.dataDir, settingsPatch)
      }, /loop_settings_invalid/)
    }

    // goalPatrolDue は goalPatrolMinutes=0 では never。基準は lastPatrolAt → updatedAt → createdAt
    const settings = defaultSettings()
    const goal = goalFixture('quality', { updatedAt: '2026-11-19T00:00:00.000Z' })
    assert.equal(goalPatrolDue(goal, [], { ...settings, goalPatrolMinutes: 0 }, 0), false)
    assert.equal(
      goalPatrolDue(goal, [], settings, Date.parse('2026-11-19T00:30:00.000Z')),
      false,
      '既定 60 分未満では期限が来ない',
    )
    assert.equal(
      goalPatrolDue(goal, [], settings, Date.parse('2026-11-19T01:00:00.000Z')),
      true,
      'updatedAt から 60 分（既定 goalPatrolMinutes）たつと期限が来る',
    )
    assert.equal(
      goalPatrolDue(
        goalFixture('quality', { lastPatrolAt: '2026-11-25T00:00:00.000Z' }),
        [],
        settings,
        Date.parse('2026-12-02T00:00:00.000Z'),
      ),
      true,
      'lastPatrolAt があればそこから数える',
    )
    // 30 分間隔の巡査
    assert.equal(
      goalPatrolDue(
        goalFixture('quality', { lastPatrolAt: '2026-11-25T00:00:00.000Z' }),
        [],
        { ...settings, goalPatrolMinutes: 30 },
        Date.parse('2026-11-25T00:29:59.999Z'),
      ),
      false,
      '30 分未満では期限が来ない',
    )
    assert.equal(
      goalPatrolDue(
        goalFixture('quality', { lastPatrolAt: '2026-11-25T00:00:00.000Z' }),
        [],
        { ...settings, goalPatrolMinutes: 30 },
        Date.parse('2026-11-25T00:30:00.000Z'),
      ),
      true,
      'lastPatrolAt から 30 分たつと期限が来る',
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: enqueueGoalPatrolInject は dry_run 拒否・goal_not_found・inactive goal skip・pending 重複・cooldown と daily limit', async () => {
  const fixture = await makeLoopFixture()
  const nowMs = Date.parse('2026-11-20T00:00:00.000Z')

  try {
    await setGoal(fixture.dataDir, {
      key: 'quality',
      objective: 'quality の objective',
      scope: ['github:koh110/araya'],
    })

    await updateSettings(fixture.dataDir, {
      mode: 'dry_run',
      autoDispatch: false,
      maxInjectsPerDay: 2,
    })
    // dry_run では request を一切作らない（patrol も mode gate を通る）
    await assert.rejects(() => {
      return enqueueGoalPatrolInject(fixture.dataDir, 'quality', nowMs)
    }, /loop_mode_dry_run/)

    await updateSettings(fixture.dataDir, { mode: 'active', injectCooldownMinutes: 0 })
    await assert.rejects(() => {
      return enqueueGoalPatrolInject(fixture.dataDir, 'no-such-goal', nowMs)
    }, /loop_goal_not_found/)

    // autoDispatch=false でも patrol は autoDispatch の対象外なので作れる
    const enqueued = await enqueueGoalPatrolInject(fixture.dataDir, 'quality', nowMs)
    assert.equal(enqueued.skipped, null)
    const request = enqueued.request
    assert.notEqual(request, null)
    assert.equal(request?.status, 'pending')
    assert.equal(request?.patrolGoalKey, 'quality')
    assert.equal(request?.proposalKey, '')
    assert.equal(request?.decision, 'noop')
    assert.deepEqual(request?.goalKeys, ['quality'])
    assert.equal(request?.key, goalPatrolKeyOf('quality', nowMs))
    assert.equal(request?.requestId, request?.key)
    assert.equal(request?.authorizedBy, 'mode_active')
    assert.equal(request?.attempts, 0)

    // 同じ goal の巡査が pending の間重ねない
    const again = await enqueueGoalPatrolInject(fixture.dataDir, 'quality', nowMs + 60_000)
    assert.equal(again.request, null)
    assert.equal(again.skipped, 'already_pending')

    // delivery 成功で lastPatrolAt が進む
    await finishLoopInject(fixture.dataDir, request?.key ?? '', { ok: true, nowMs })
    assert.equal((await readLoopState(fixture.dataDir)).goals[0]?.lastPatrolAt, isoUtc(nowMs))

    // cooldown と maxInjectsPerDay は proposal 経由と同じ枠を共有する
    await updateSettings(fixture.dataDir, { injectCooldownMinutes: 60 })
    const cooled = await enqueueGoalPatrolInject(fixture.dataDir, 'quality', nowMs + 60_000)
    assert.equal(cooled.request, null)
    assert.equal(cooled.skipped, 'cooldown')

    await updateSettings(fixture.dataDir, { injectCooldownMinutes: 0, maxInjectsPerDay: 1 })
    const limited = await enqueueGoalPatrolInject(fixture.dataDir, 'quality', nowMs + 2 * HOUR_MS)
    assert.equal(limited.request, null)
    assert.equal(limited.skipped, 'daily_limit')

    // maxInjectsPerDay=0 は無制限（same UTC 日で count が多くても skip しない）
    await updateSettings(fixture.dataDir, { maxInjectsPerDay: 0 })
    const unlimited1 = await enqueueGoalPatrolInject(
      fixture.dataDir,
      'quality',
      nowMs + 4 * HOUR_MS,
    )
    assert.equal(unlimited1.skipped, null)
    await finishLoopInject(fixture.dataDir, unlimited1.request?.key ?? '', {
      ok: true,
      nowMs: nowMs + 4 * HOUR_MS,
    })
    const unlimited2 = await enqueueGoalPatrolInject(
      fixture.dataDir,
      'quality',
      nowMs + 5 * HOUR_MS,
    )
    assert.equal(unlimited2.skipped, null)
    assert.notEqual(unlimited2.request, null)

    // inactive goal は skip（error にしない）
    await updateSettings(fixture.dataDir, { maxInjectsPerDay: DEFAULT_MAX_INJECTS_PER_DAY })
    await setGoalStatus(fixture.dataDir, 'quality', 'paused')
    const paused = await enqueueGoalPatrolInject(fixture.dataDir, 'quality', nowMs + 3 * HOUR_MS)
    assert.equal(paused.request, null)
    assert.equal(paused.skipped, 'goal_not_active')
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: 期限を判定してから受け付けるまでに前の巡査が終わっていたら、続けて巡査を始めない', async () => {
  const fixture = await makeLoopFixture()
  const nowMs = Date.parse('2026-11-20T00:00:00.000Z')

  try {
    await setGoal(fixture.dataDir, { key: 'quality', objective: 'quality の objective' })
    await updateSettings(fixture.dataDir, {
      mode: 'active',
      goalPatrolMinutes: 60,
      injectCooldownMinutes: 0,
    })
    const { request } = await enqueueGoalPatrolInject(fixture.dataDir, 'quality', nowMs)
    // 期限の判定に使った時刻（nowMs + 1 分）より前に終わり、その後で記録された巡査
    await finishLoopInject(fixture.dataDir, request?.key ?? '', {
      ok: true,
      nowMs: nowMs + 30_000,
    })

    assert.deepEqual(await enqueueGoalPatrolInject(fixture.dataDir, 'quality', nowMs + 60_000), {
      request: null,
      skipped: 'not_due',
    })
    // 前の巡査から 60 分たてば受け付ける
    assert.equal(
      (await enqueueGoalPatrolInject(fixture.dataDir, 'quality', nowMs + HOUR_MS + 30_000)).skipped,
      null,
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

// 巡査の間隔が 60 分で、どの goal も巡査の期限が来ている state を書く
async function writePatrolState(dataDir: string, overrides: Partial<LoopState> = {}) {
  await writeLoopState(dataDir, {
    ...defaultState(),
    settings: {
      ...defaultSettings(),
      mode: 'active',
      goalPatrolMinutes: 60,
      injectCooldownMinutes: 0,
    },
    goals: [goalFixture('quality'), goalFixture('other')],
    ...overrides,
  })
}

// 巡査を 1 件作り、試行の上限まで失敗させる
async function failGoalPatrol(dataDir: string, goalKey: string, nowMs: number) {
  const { request } = await enqueueGoalPatrolInject(dataDir, goalKey, nowMs)
  assert.ok(request !== null)

  for (let attempt = 0; attempt < MAX_INJECT_ATTEMPTS; attempt += 1) {
    await takePendingInject(dataDir, nowMs)
    await finishLoopInject(dataDir, request.key, { ok: false, nowMs, error: '届かない' })
  }
}

test('loop store: 巡査の配送が試行の上限まで失敗した goal だけ、失敗から間隔ぶん次の巡査を受け付けない', async () => {
  const fixture = await makeLoopFixture()
  const failedAtMs = Date.parse('2026-11-20T00:00:00.000Z')

  try {
    await writePatrolState(fixture.dataDir)
    await failGoalPatrol(fixture.dataDir, 'quality', failedAtMs)

    assert.deepEqual(
      await enqueueGoalPatrolInject(fixture.dataDir, 'quality', failedAtMs + HOUR_MS - 1),
      { request: null, skipped: 'not_due' },
    )
    assert.equal(
      (await enqueueGoalPatrolInject(fixture.dataDir, 'other', failedAtMs)).skipped,
      null,
    )
    assert.equal(
      (await enqueueGoalPatrolInject(fixture.dataDir, 'quality', failedAtMs + HOUR_MS)).skipped,
      null,
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: 巡査の期限は、届いた巡査と失敗した巡査の遅いほうから数える', async () => {
  const fixture = await makeLoopFixture()
  const startMs = Date.parse('2026-11-20T00:00:00.000Z')

  try {
    for (const { deliveredAtMs, failedAtMs } of [
      { deliveredAtMs: startMs, failedAtMs: startMs + 50 * MINUTE_MS },
      { deliveredAtMs: startMs + 50 * MINUTE_MS, failedAtMs: startMs },
    ]) {
      await writePatrolState(fixture.dataDir)
      await failGoalPatrol(fixture.dataDir, 'quality', failedAtMs)
      await updateLoopState(fixture.dataDir, (state) => {
        for (const goal of state.goals) {
          goal.lastPatrolAt = isoUtc(deliveredAtMs)
        }
      })
      const dueAtMs = startMs + 50 * MINUTE_MS + HOUR_MS

      assert.equal(
        (await enqueueGoalPatrolInject(fixture.dataDir, 'quality', dueAtMs - 1)).skipped,
        'not_due',
      )
      assert.equal(
        (await enqueueGoalPatrolInject(fixture.dataDir, 'quality', dueAtMs)).skipped,
        null,
      )
    }
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

// 記録の枠を埋める依頼を、古い順に並べる
function keptInjectFixtures(status: LoopInjectRequest['status'], count: number) {
  return Array.from({ length: count }, (_, index) => {
    return typed<LoopInjectRequest>({
      key: `loop-inject:${status}:${index}`,
      requestId: `loop-inject:${status}:${index}`,
      proposalKey: `${status}-${index}`,
      decision: 'dispatch',
      goalKeys: ['quality'],
      authorizedBy: 'human',
      authorizedAt: '2026-11-19T00:00:00.000Z',
      status,
      attempts: 0,
      createdAt: '2026-11-19T00:00:00.000Z',
      updatedAt: '2026-11-19T00:00:00.000Z',
      injectedAt: null,
      lastError: null,
      deliveredEvidenceKey: null,
      patrolGoalKey: null,
      verificationAcknowledgedAt: null,
    })
  })
}

// 提案を人が承認し、その依頼を積む
async function enqueueApprovedProposal(
  dataDir: string,
  { proposalKey, goalKey, nowMs }: { proposalKey: string; goalKey: string; nowMs: number },
) {
  await upsertProposal(dataDir, {
    key: proposalKey,
    decision: 'dispatch',
    goalKeys: [goalKey],
    reason: '人が承認した作業',
    occurrenceKey: 'loop:2026-11-20T00:00:00.000Z',
    nowMs,
  })

  return await enqueueLoopInject(dataDir, { proposalKey, authorizedBy: 'human', nowMs })
}

// 依頼を積む 2 つの入口。取り下げた依頼と待ちの依頼は、どちらでも同じように扱う
function enqueueEntriesOf(dataDir: string, proposalKey: string, nowMs: number) {
  return Object.entries({
    提案: async () => {
      return await enqueueApprovedProposal(dataDir, { proposalKey, goalKey: 'quality', nowMs })
    },
    巡査: async () => {
      return await enqueueGoalPatrolInject(dataDir, 'quality', nowMs)
    },
  })
}

test('loop store: 取り下げた依頼で枠が埋まっていたら、いちばん古い 1 件を落として、提案の依頼も巡査も積む', async () => {
  const fixture = await makeLoopFixture()
  const nowMs = Date.parse('2026-11-20T00:00:00.000Z')
  const waiting = [
    ...keptInjectFixtures('pending', 1),
    ...keptInjectFixtures('awaiting_verification', 1),
  ]
  const blocked = keptInjectFixtures('blocked', MAX_INJECTS_KEPT - waiting.length)

  try {
    // 取り下げた依頼は再開しない。同じ提案（blocked-5）を承認し直すと、別の依頼になる
    for (const [name, enqueue] of enqueueEntriesOf(fixture.dataDir, 'blocked-5', nowMs)) {
      await writePatrolState(fixture.dataDir, { injectRequests: [...waiting, ...blocked] })
      const { request, skipped } = await enqueue()

      assert.deepEqual([name, skipped], [name, null])
      assert.deepEqual((await readLoopState(fixture.dataDir)).injectRequests, [
        ...waiting,
        ...blocked.slice(1),
        request,
      ])
    }
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: 待ちの依頼だけで枠が埋まっていたら、何も落とさず、提案の依頼も巡査も積まない', async () => {
  const fixture = await makeLoopFixture()
  const waiting = [
    ...keptInjectFixtures('pending', 1),
    ...keptInjectFixtures('awaiting_verification', MAX_INJECTS_KEPT - 1),
  ]

  try {
    for (const [name, enqueue] of enqueueEntriesOf(
      fixture.dataDir,
      'approved',
      Date.parse('2026-11-20T00:00:00.000Z'),
    )) {
      await writePatrolState(fixture.dataDir, { injectRequests: waiting })

      assert.deepEqual([name, await enqueue()], [name, { request: null, skipped: 'queue_full' }])
      assert.deepEqual((await readLoopState(fixture.dataDir)).injectRequests, waiting)
    }
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: 確認待ちの依頼で枠が埋まっているとき、待っている巡査の失敗の記録は、提案の依頼でだけ落とす', async () => {
  const fixture = await makeLoopFixture()
  const failedAtMs = Date.parse('2026-11-20T00:00:00.000Z')
  const held = keptInjectFixtures('awaiting_verification', MAX_INJECTS_KEPT - 1)

  try {
    await writePatrolState(fixture.dataDir, { injectRequests: held })
    await failGoalPatrol(fixture.dataDir, 'quality', failedAtMs)

    // 落とすと quality の巡査がすぐ作り直され、失敗する goal どうしで枠を取り合って止まらない
    assert.equal(
      (await enqueueGoalPatrolInject(fixture.dataDir, 'other', failedAtMs + HOUR_MS - 1)).skipped,
      'queue_full',
    )

    assert.equal(
      (
        await enqueueApprovedProposal(fixture.dataDir, {
          proposalKey: 'approved',
          goalKey: 'other',
          nowMs: failedAtMs,
        })
      ).skipped,
      null,
    )
    assert.equal(
      (await readLoopState(fixture.dataDir)).injectRequests.some((entry) => {
        return entry.patrolGoalKey === 'quality'
      }),
      false,
    )

    // 待ち終えた記録は、ほかの goal の巡査でも落とす
    await writePatrolState(fixture.dataDir, { injectRequests: held })
    await failGoalPatrol(fixture.dataDir, 'quality', failedAtMs)
    assert.equal(
      (await enqueueGoalPatrolInject(fixture.dataDir, 'other', failedAtMs + HOUR_MS)).skipped,
      null,
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: patrol request の finish は delivery 成功只在り goal.lastPatrolAt を進め、retry では進めない', async () => {
  const fixture = await makeLoopFixture()
  const nowMs = Date.parse('2026-11-20T00:00:00.000Z')

  try {
    await setGoal(fixture.dataDir, { key: 'quality', objective: 'quality の objective' })
    await updateSettings(fixture.dataDir, { mode: 'active', injectCooldownMinutes: 0 })
    const key =
      (await enqueueGoalPatrolInject(fixture.dataDir, 'quality', nowMs)).request?.key ?? ''

    // 失敗（retry）では lastPatrolAt は進まない
    const failed = await finishLoopInject(fixture.dataDir, key, {
      ok: false,
      nowMs,
      error: 'discord bot が落ちていた',
    })
    assert.equal(failed.request.status, 'pending')
    assert.equal(failed.request.attempts, 1)
    assert.equal((await readLoopState(fixture.dataDir)).goals[0]?.lastPatrolAt, null)

    // 2 回目の失敗で attempts 上限に達し failed になる（pending に戻らない）
    await takePendingInject(fixture.dataDir, nowMs + 60_000)
    assert.equal(
      (
        await finishLoopInject(fixture.dataDir, key, {
          ok: false,
          nowMs: nowMs + 60_000,
          error: 'まだ届かない',
        })
      ).request.status,
      'failed',
    )
    assert.equal((await readLoopState(fixture.dataDir)).goals[0]?.lastPatrolAt, null)

    // delivery 成功只在り lastPatrolAt が進む（markGoalPatrolDelivered は goal 不在でも失敗しない）
    await updateLoopState(fixture.dataDir, (state) => {
      const target = state.injectRequests.find((entry) => {
        return entry.key === key
      })
      if (target === undefined) {
        throw new Error('test setup: request missing')
      }
      target.status = 'pending'
      target.attempts = 1
      target.lastError = null
    })
    assert.equal(
      (
        await finishLoopInject(fixture.dataDir, key, {
          ok: true,
          nowMs: nowMs + 2 * HOUR_MS,
        })
      ).request.status,
      'injected',
    )
    assert.equal(
      (await readLoopState(fixture.dataDir)).goals[0]?.lastPatrolAt,
      isoUtc(nowMs + 2 * HOUR_MS),
    )

    // goal が消えていても finishLoopInject は失敗しない（no-op）
    await updateLoopState(fixture.dataDir, (state) => {
      const existingRequest = state.injectRequests[0]
      if (existingRequest === undefined) {
        throw new Error('test setup: inject request missing')
      }
      state.injectRequests.push({
        ...existingRequest,
        key: goalPatrolKeyOf('gone-goal', 1),
        patrolGoalKey: 'gone-goal',
        status: 'pending',
        injectedAt: null,
        attempts: 0,
      })
    })
    assert.equal(
      (
        await finishLoopInject(fixture.dataDir, goalPatrolKeyOf('gone-goal', 1), {
          ok: true,
          nowMs,
        })
      ).request.status,
      'injected',
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: setGoal の更新は createdAt / lastPatrolAt を保持する（patrol 基準を goal 編集でリセットしない）', async () => {
  const fixture = await makeLoopFixture()
  // 巡査済みにした goal を編集しても、追加時の createdAt と巡査の基準が残ることを確かめる
  async function assertEditKeepsBaseline(createdAt: string) {
    await updateLoopState(fixture.dataDir, (state) => {
      const goal = state.goals.find((entry) => {
        return entry.key === 'quality'
      })
      if (goal === undefined) {
        throw new Error('test setup: goal missing')
      }
      goal.lastPatrolAt = '2026-11-20T00:00:00.000Z'
      goal.updatedAt = '2026-11-20T00:00:00.000Z'
    })

    const updated = await setGoal(
      fixture.dataDir,
      { key: 'quality', objective: 'quality の objective（更新）' },
      { replace: true },
    )
    assert.equal(updated.goal.createdAt, createdAt)
    assert.equal(updated.goal.lastPatrolAt, '2026-11-20T00:00:00.000Z')
  }

  try {
    await assertEditKeepsBaseline(
      (
        await setGoal(fixture.dataDir, {
          key: 'quality',
          objective: 'quality の objective',
        })
      ).goal.createdAt,
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: upsertProposal は判断文脈を保存し、stale / resolved は open にしない', async () => {
  const fixture = await makeLoopFixture()

  try {
    function contextFor(status: 'active' | 'stale' | 'resolved') {
      return typed<LoopProposalContext>({
        observedAt: '2026-11-19T08:00:00.000Z',
        checkedAt: '2026-11-19T08:30:00.000Z',
        questions: [
          {
            question: 'PR #187 の処置を決めますか？',
            items: [
              {
                label: 'PR #187',
                url: 'https://github.com/koh110/araya/pull/187',
                observedState: 'OPEN・mergeStateStatus CONFLICTING',
                currentState:
                  status === 'active'
                    ? 'OPEN・mergeStateStatus CONFLICTING'
                    : 'CLOSED・updatedAt 2026-11-19T08:20:00.000Z',
                baselineKey: status === 'active' ? 'baseline-187' : null,
                checkedAt: '2026-11-19T08:30:00.000Z',
                status,
                verification: {
                  status: 'verified',
                  lastAttemptAt: '2026-11-19T08:30:00.000Z',
                  lastVerifiedAt: '2026-11-19T08:30:00.000Z',
                  failureCode: null,
                },
              },
            ],
            choices: [
              { id: 'a', meaning: 'rebase して conflict を解消する' },
              { id: 'b', meaning: '変更せず author の対応を待つ' },
            ],
            ask: 'この判断が欲しい: PR #187 を rebase してよいか。',
            recommendation: null,
            status,
            statusReason: status === 'active' ? null : '対象 PR の状態が変わりました',
            statusReasonCode:
              status === 'active'
                ? null
                : status === 'resolved'
                  ? 'reference-resolved'
                  : 'decision-relevant-change',
            manuallyReviewedAt: null,
          },
        ],
      })
    }
    const inputs = [
      ['context-active', 'active'],
      ['context-stale', 'stale'],
      ['context-resolved', 'resolved'],
    ] as const

    for (const [key, contextStatus] of inputs) {
      const result = await upsertProposalWithContext(fixture.dataDir, {
        key,
        decision: 'request_human',
        goalKeys: ['araya-quality'],
        reason: `proposal ${key}`,
        occurrenceKey: `loop:${key}`,
        context: contextFor(contextStatus),
        nowMs: Date.parse('2026-11-19T08:00:00.000Z'),
      })
      assert.equal(result.proposal?.context.questions[0]?.status, contextStatus)
      assert.equal(
        result.proposal?.status,
        contextStatus === 'active' ? 'open' : contextStatus === 'stale' ? 'open' : 'resolved',
      )
    }

    assert.equal((await readLoopState(fixture.dataDir)).proposals.length, 3)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: closure は不正な形を拒否し、記録のない過去の proposal は読める', async () => {
  const fixture = await makeLoopFixture()

  try {
    const legacy = proposalFixture('p-legacy', { status: 'resolved' })
    assert.equal(legacy.closure, undefined)
    await writeLoopState(fixture.dataDir, { ...defaultState(), proposals: [legacy] })
    assert.equal((await readLoopState(fixture.dataDir)).proposals[0]?.closure, undefined)

    const withClosure = proposalFixture('p-closed', {
      status: 'resolved',
      closure: { at: '2026-11-19T09:00:00.000Z', by: 'inject_delivered', reason: '届いた' },
    })
    await writeLoopState(fixture.dataDir, { ...defaultState(), proposals: [withClosure] })
    assert.equal(
      (await readLoopState(fixture.dataDir)).proposals[0]?.closure?.by,
      'inject_delivered',
    )

    // 型では作れない不正な by は、state の JSON を直接書き換えた場合を想定して検証する
    const badState = JSON.parse(JSON.stringify({ ...defaultState(), proposals: [withClosure] }))
    badState.proposals[0].closure.by = 'someone'
    await assert.rejects(writeLoopState(fixture.dataDir, badState), /loop_state_invalid/)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: patrol の ID は履歴が削られても再利用せず、試行上限で残った pending は次の巡査を止めない', async () => {
  const fixture = await makeLoopFixture()

  try {
    await setGoal(fixture.dataDir, goalFixture('quality'))
    // 止まった request を片付けるまでの 1 時間より、巡査の間隔を長くする（同じだと、止まった時刻から
    // 待ち直していても気付けない）
    await updateSettings(fixture.dataDir, {
      mode: 'active',
      goalPatrolMinutes: 120,
      injectCooldownMinutes: 0,
    })
    const start = Date.parse('2026-12-01T00:00:00.000Z')
    const keys = new Set<string>()

    for (let i = 0; i < MAX_INJECTS_KEPT + 3; i += 1) {
      const nowMs = start + i * 2 * HOUR_MS
      const { request } = await enqueueGoalPatrolInject(fixture.dataDir, 'quality', nowMs)
      assert.ok(request !== null)
      keys.add(request.key)
      await takePendingInject(fixture.dataDir, nowMs)
      await finishLoopInject(fixture.dataDir, request.key, { ok: true, nowMs })
    }

    assert.equal(keys.size, MAX_INJECTS_KEPT + 3)

    // 2 回取り出したまま完了が記録されなかった request
    const stuckAt = start + 100 * HOUR_MS
    await enqueueGoalPatrolInject(fixture.dataDir, 'quality', stuckAt)
    await takePendingInject(fixture.dataDir, stuckAt)
    await takePendingInject(fixture.dataDir, stuckAt)
    await updateLoopState(fixture.dataDir, (state) => {
      for (const entry of state.injectRequests) {
        entry.startedAt = null
      }
    })

    assert.equal(
      (await enqueueGoalPatrolInject(fixture.dataDir, 'quality', stuckAt + 60_000)).skipped,
      'already_pending',
    )

    assert.ok(
      (await enqueueGoalPatrolInject(fixture.dataDir, 'quality', stuckAt + HOUR_MS)).request !==
        null,
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('updateLoopState: 変更が無ければ state file を書き直さない', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'araya-loop-unchanged-'))

  try {
    await updateLoopState(dataDir, (state) => {
      state.settings.enabled = true
    })
    await assertUnchangedBy(
      (await fs.stat(loopStateFilePath(dataDir))).ino,
      () => {
        return updateLoopState(dataDir, () => {})
      },
      async () => {
        return (await fs.stat(loopStateFilePath(dataDir))).ino
      },
    )
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('loop store: finishLoopInject は worker の結末に完了の根拠を残す（#229）', async () => {
  const fixture = await makeLoopFixture()

  try {
    await updateSettings(fixture.dataDir, { mode: 'active', injectCooldownMinutes: 0 })
    async function enqueueOne(key: string, at: string) {
      await upsertProposal(fixture.dataDir, {
        key,
        decision: 'dispatch',
        goalKeys: ['quality'],
        reason: '根拠の記録',
        occurrenceKey: `loop:${at}`,
        nowMs: Date.parse(at),
      })
      const enqueued = await enqueueLoopInject(fixture.dataDir, {
        proposalKey: key,
        authorizedBy: 'human',
        nowMs: Date.parse(at),
      })
      assert.notEqual(enqueued.request, null)
      return enqueued.request?.key ?? ''
    }
    // 積んだ request を 1 回取り出してから、完了を記録する key を返す
    async function takeThenKey(key: string, takenAt: string) {
      assert.equal((await takePendingInject(fixture.dataDir, Date.parse(takenAt)))?.attempts, 1)
      return key
    }

    // completed: startedAt を消す前に、開始・終了時刻と所要時間を根拠として残す
    const finished = await finishLoopInject(
      fixture.dataDir,
      await takeThenKey(
        await enqueueOne('evidence-completed', '2026-11-20T01:00:00.000Z'),
        '2026-11-20T01:10:00.000Z',
      ),
      JSON.parse(
        JSON.stringify({
          ok: true,
          workOutcome: 'completed',
          workEvidence: {
            target: { kind: 'revision', value: '0123456789abcdef0123456789abcdef01234567' },
            verification: {
              status: 'passed',
              method: 'npm run test',
              result: '129 files / 1203 tests passed',
            },
            reportRef: { conversationId: 42, itemIds: ['7:0'] },
          },
          modelUsage: {
            models: ['faux/faux-1'],
            inputTokens: 7,
            outputTokens: 3,
            cacheReadTokens: 1,
            cacheWriteTokens: 0,
            totalTokens: 11,
          },
          nowMs: Date.parse('2026-11-20T01:12:30.000Z'),
        }),
      ),
    )
    assert.deepEqual(finished.request.workEvidence, {
      outcome: 'completed',
      startedAt: '2026-11-20T01:10:00.000Z',
      finishedAt: '2026-11-20T01:12:30.000Z',
      durationMs: 150_000,
      attempts: 1,
      delivery: 'worker',
      target: { kind: 'revision', value: '0123456789abcdef0123456789abcdef01234567' },
      verification: {
        status: 'passed',
        method: 'npm run test',
        result: '129 files / 1203 tests passed',
      },
      reportRef: { conversationId: 42, itemIds: ['7:0'] },
      modelUsage: {
        models: ['faux/faux-1'],
        inputTokens: 7,
        outputTokens: 3,
        cacheReadTokens: 1,
        cacheWriteTokens: 0,
        totalTokens: 11,
      },
    })
    assert.equal(finished.request.startedAt, null)

    // failed の結末も根拠として残す（完了とは言わない）
    const failed = await finishLoopInject(
      fixture.dataDir,
      await takeThenKey(
        await enqueueOne('evidence-failed', '2026-11-20T02:00:00.000Z'),
        '2026-11-20T02:01:00.000Z',
      ),
      {
        ok: true,
        workOutcome: 'failed',
        nowMs: Date.parse('2026-11-20T02:02:00.000Z'),
      },
    )
    assert.equal(failed.request.workEvidence?.outcome, 'failed')
    assert.equal(failed.request.workEvidence?.durationMs, 60_000)
    assert.equal(failed.request.workEvidence?.modelUsage, null)
    assert.deepEqual(failed.request.workEvidence?.target, {
      kind: 'unknown',
      reason: 'worker did not provide a target',
    })
    assert.deepEqual(failed.request.workEvidence?.verification, {
      status: 'unknown',
      reason: 'worker did not provide verification',
    })
    assert.equal(failed.request.workEvidence?.reportRef, null)

    const unverified = await finishLoopInject(
      fixture.dataDir,
      await takeThenKey(
        await enqueueOne('evidence-unverified-completed', '2026-11-20T03:00:00.000Z'),
        '2026-11-20T03:01:00.000Z',
      ),
      {
        ok: true,
        workOutcome: 'completed',
        workEvidence: {
          target: { kind: 'revision', value: '0123456789abcdef0123456789abcdef01234567' },
          verification: { status: 'unknown', reason: 'verification was not run' },
          reportRef: null,
        },
        nowMs: Date.parse('2026-11-20T03:02:00.000Z'),
      },
    )
    assert.equal(unverified.request.workOutcome, 'unknown')
    assert.equal(unverified.request.workEvidence?.outcome, 'unknown')

    const invalidState = JSON.parse(
      JSON.stringify({ ...defaultState(), injectRequests: [finished.request] }),
    )
    delete invalidState.injectRequests[0].workEvidence.target
    await assert.rejects(writeLoopState(fixture.dataDir, invalidState), /loop_state_invalid/u)

    // 配送失敗では根拠を残さない
    assert.equal(
      (
        await finishLoopInject(
          fixture.dataDir,
          await takeThenKey(
            await enqueueOne('evidence-delivery-failed', '2026-11-20T04:00:00.000Z'),
            '2026-11-20T04:01:00.000Z',
          ),
          {
            ok: false,
            nowMs: Date.parse('2026-11-20T04:02:00.000Z'),
            error: 'boom',
          },
        )
      ).request.workEvidence,
      null,
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

const STALL_FIXTURE = {
  kind: 'long_tool',
  operation: 'bash',
  detectedAt: '2026-11-20T01:40:00.000Z',
  elapsedMs: 1_800_000,
} as const

async function enqueuePatrolFixture(dataDir: string, nowMs: number) {
  await setGoal(dataDir, {
    key: 'quality',
    objective: 'quality の objective',
    scope: ['github:koh110/araya'],
  })
  await updateSettings(dataDir, { mode: 'active', injectCooldownMinutes: 0 })
  return (await enqueueGoalPatrolInject(dataDir, 'quality', nowMs)).request?.key ?? ''
}

test('loop store: 続いている停滞を inject request に残し、動き出すか試行が終わると消す（#229）', async () => {
  const fixture = await makeLoopFixture()
  const nowMs = Date.parse('2026-11-20T01:40:00.000Z')

  try {
    const key = await enqueuePatrolFixture(fixture.dataDir, nowMs)

    async function record(stall: typeof STALL_FIXTURE | null) {
      return {
        recorded: await recordLoopInjectStall(fixture.dataDir, key, stall, nowMs),
        stall: (await readLoopState(fixture.dataDir)).injectRequests[0]?.stall,
      }
    }

    // 始まっていない作業の検知は残さない
    assert.deepEqual(await record(STALL_FIXTURE), { recorded: false, stall: undefined })

    await takePendingInject(fixture.dataDir, nowMs)
    assert.deepEqual(await record(STALL_FIXTURE), { recorded: true, stall: STALL_FIXTURE })
    assert.deepEqual(await record(null), { recorded: true, stall: null })

    // 停滞中に再起動しても、繋ぎ直した試行へ引き継がない
    await record(STALL_FIXTURE)
    const retaken = await takePendingInject(fixture.dataDir, nowMs)
    assert.equal(retaken?.key, key)
    assert.equal(retaken?.stall, null)

    // 試行が終わったら消し、遅れて届いた検知は残さない
    await record(STALL_FIXTURE)
    assert.equal(
      (await finishLoopInject(fixture.dataDir, key, { ok: false, nowMs, error: 'boom' })).request
        .stall,
      null,
    )
    assert.deepEqual(await record(STALL_FIXTURE), { recorded: false, stall: null })
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: 停滞の記録に決めた項目以外を含む state は、巡査の依頼でも読まない（#229）', async () => {
  const fixture = await makeLoopFixture()

  try {
    await enqueuePatrolFixture(fixture.dataDir, Date.parse('2026-11-20T01:40:00.000Z'))
    const state = await readLoopState(fixture.dataDir)

    for (const stall of [
      // tool の引数（command や path）は state に複製しない
      { ...STALL_FIXTURE, detail: 'npm run test' },
      { ...STALL_FIXTURE, kind: 'other' },
      { ...STALL_FIXTURE, operation: '' },
      { ...STALL_FIXTURE, detectedAt: '2026-11-20' },
      { ...STALL_FIXTURE, elapsedMs: -1 },
    ]) {
      await fs.writeFile(
        loopStateFilePath(fixture.dataDir),
        JSON.stringify({
          ...state,
          injectRequests: state.injectRequests.map((request) => {
            return { ...request, stall }
          }),
        }),
      )
      await assert.rejects(
        readLoopState(fixture.dataDir),
        /loop_state_invalid/u,
        JSON.stringify(stall),
      )
    }
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('loop store: 項目の形式が壊れた巡査の依頼は、JSON 編集で保存できない（#402）', async () => {
  const fixture = await makeLoopFixture()

  try {
    await enqueuePatrolFixture(fixture.dataDir, Date.parse('2026-11-20T01:40:00.000Z'))
    const state = await readLoopState(fixture.dataDir)
    const before = await readLoopStateJson(fixture.dataDir)

    for (const broken of [
      { status: 'other' },
      // 取り出されないまま実行待ちに残り、その goal の次の巡査も止める
      { attempts: 'many' },
      { requestId: '' },
      { createdAt: 1 },
      { lastError: 1 },
      { startedAt: '2026-11-20' },
      { workOutcome: 'other' },
      { workEvidence: 1 },
      // 提案も、巡査する goal も無い依頼
      { patrolGoalKey: null },
    ]) {
      await assert.rejects(
        replaceLoopStateJson(
          fixture.dataDir,
          JSON.stringify({
            ...state,
            injectRequests: state.injectRequests.map((request) => {
              return { ...request, ...broken }
            }),
          }),
          before.revision,
        ),
        /loop_state_invalid/u,
        JSON.stringify(broken),
      )
    }

    assert.deepEqual(await readLoopStateJson(fixture.dataDir), before)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

const PREFERENCE_NOW_MS = Date.parse('2026-12-31T00:00:00.000Z')

function preferenceFixture(index: number, overrides: Partial<LoopPreference> = {}) {
  return {
    id: `pref-${index.toString(16).padStart(8, '0')}`,
    text: `好み ${index}`,
    source: '会話で決めた',
    supersedes: null,
    createdAt: isoUtc(PREFERENCE_NOW_MS + index),
    endedAt: null,
    retireReason: null,
    ...overrides,
  } satisfies LoopPreference
}

test('loop store: 好みを訂正・取り下げしても、前の文面と出所を履歴に残す', async () => {
  const { root, dataDir } = await makeLoopFixture()

  try {
    const first = await recordPreference(
      dataDir,
      { text: ' 小さい PR に分ける ', source: 'issue #10', supersedes: null },
      PREFERENCE_NOW_MS,
    )
    const second = await recordPreference(
      dataDir,
      { text: 'test を先に書く', source: '会話で訂正', supersedes: first.id },
      PREFERENCE_NOW_MS + 1,
    )
    const { preferences } = await readLoopState(dataDir)

    assert.deepEqual(preferences, [
      {
        id: first.id,
        text: '小さい PR に分ける',
        source: 'issue #10',
        supersedes: null,
        createdAt: isoUtc(PREFERENCE_NOW_MS),
        endedAt: isoUtc(PREFERENCE_NOW_MS + 1),
        retireReason: null,
      },
      {
        id: second.id,
        text: 'test を先に書く',
        source: '会話で訂正',
        supersedes: first.id,
        createdAt: isoUtc(PREFERENCE_NOW_MS + 1),
        endedAt: null,
        retireReason: null,
      },
    ])
    assert.deepEqual(activePreferencesOf(preferences), preferences?.slice(1))

    // 使わなくなった好みは、もう一度訂正も取り下げもできない。失敗した操作は何も書かない
    await assertUnchangedBy(
      await fs.readFile(loopStateFilePath(dataDir), 'utf8'),
      async () => {
        await assert.rejects(
          recordPreference(dataDir, { text: '別の文面', source: '会話', supersedes: first.id }),
          /loop_preference_not_found/u,
        )
        await assert.rejects(
          retirePreference(dataDir, first.id, '理由'),
          /loop_preference_not_found/u,
        )
        await assert.rejects(retirePreference(dataDir, second.id, ' '), /loop_preference_invalid/u)
      },
      async () => {
        return await fs.readFile(loopStateFilePath(dataDir), 'utf8')
      },
    )

    await retirePreference(dataDir, second.id, '方針が変わった', PREFERENCE_NOW_MS + 2)
    const retired = (await readLoopState(dataDir)).preferences

    assert.equal(retired?.at(-1)?.endedAt, isoUtc(PREFERENCE_NOW_MS + 2))
    assert.equal(retired?.at(-1)?.retireReason, '方針が変わった')
    assert.deepEqual(activePreferencesOf(retired), [])
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('loop store: 好みの上限を超えたら、使っているものは残し、早く終わった履歴から消す', async () => {
  const { root, dataDir } = await makeLoopFixture()

  try {
    const before = Array.from({ length: MAX_PREFERENCES_KEPT }, (_, index) => {
      // 登録した順と終わった順を逆にする
      return index < MAX_ACTIVE_PREFERENCES
        ? preferenceFixture(index)
        : preferenceFixture(index, {
            endedAt: isoUtc(PREFERENCE_NOW_MS + 10_000 - index),
            retireReason: '不要になった',
          })
    })

    await writeLoopState(dataDir, { ...defaultState(), preferences: before })
    await assert.rejects(
      recordPreference(dataDir, { text: '21 件目', source: '会話', supersedes: null }),
      /loop_preference_limit/u,
    )

    // 訂正なら使う数が増えないので、上限に達していても置き換えられる
    await recordPreference(
      dataDir,
      { text: '訂正した好み', source: '会話', supersedes: preferenceFixture(0).id },
      PREFERENCE_NOW_MS + 20_000,
    )
    const after = (await readLoopState(dataDir)).preferences ?? []
    const keptIds = after.map((preference) => {
      return preference.id
    })

    assert.equal(after.length, MAX_PREFERENCES_KEPT)
    assert.equal(activePreferencesOf(after).length, MAX_ACTIVE_PREFERENCES)
    assert.equal(after.at(-1)?.text, '訂正した好み')
    assert.deepEqual(
      before.flatMap(({ id }) => {
        return keptIds.includes(id) ? [] : [id]
      }),
      [preferenceFixture(MAX_PREFERENCES_KEPT - 1).id],
    )
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('loop store: 好みに改行や制御文字を入れさせず、壊れた記録は保存しない', async () => {
  const { root, dataDir } = await makeLoopFixture()

  try {
    // この機能より前の state は、好み 0 件として読む
    await writeLoopState(dataDir, defaultState())
    assert.deepEqual(activePreferencesOf((await readLoopState(dataDir)).preferences), [])

    for (const text of [' ', 'あ'.repeat(301), '好み\n# 出力', '好み\u2028# 出力', '好み\u0007']) {
      await assert.rejects(
        recordPreference(dataDir, { text, source: '会話', supersedes: null }),
        /loop_preference_invalid: text/u,
      )
      await assert.rejects(
        recordPreference(dataDir, { text: '好み', source: text, supersedes: null }),
        /loop_preference_invalid: source/u,
      )
    }

    for (const preferences of [
      [preferenceFixture(0, { text: '好み\n# 出力' })],
      [preferenceFixture(0, { retireReason: '使っているのに、取り下げた理由がある' })],
      [preferenceFixture(0), preferenceFixture(0)],
      Array.from({ length: MAX_ACTIVE_PREFERENCES + 1 }, (_, index) => {
        return preferenceFixture(index)
      }),
    ]) {
      await assert.rejects(
        writeLoopState(dataDir, { ...defaultState(), preferences }),
        /loop_state_invalid/u,
      )
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
