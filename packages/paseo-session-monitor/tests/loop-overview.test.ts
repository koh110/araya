import { expect, test } from 'vite-plus/test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loopOverview } from '../server/core/loop-overview.ts'
import { loopOverviewRpc } from '../shared/monitor.ts'

const NOW = Date.parse('2026-06-01T00:00:00Z')
const LONG_OBJECTIVE = '長文の目標を最後まで表示する。'.repeat(24)

test('state.json が無ければ available=false + warning', () => {
  const overview = loopOverview(
    join(tmpdir(), `missing-${Date.now()}-loop.json`, 'state.json'),
    NOW,
  )
  expect(overview.available).toBe(false)
  expect(overview.warnings.length).toBe(1)
  expect(overview.warnings[0]).toMatch(/見つかりません/)
})

test('壊れた JSON では available=false + warning', () => {
  const dir = mkdtempSync(join(tmpdir(), 'session-monitor-loop-'))
  try {
    const path = join(dir, 'state.json')
    writeFileSync(path, '{broken', 'utf8')
    const overview = loopOverview(path, NOW)
    expect(overview.available).toBe(false)
    expect(overview.warnings[0]).toMatch(/読めません/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('正常な state.json から settings/goals/pending proposal/runs を取り出す', () => {
  const dir = mkdtempSync(join(tmpdir(), 'session-monitor-loop-'))
  try {
    const path = join(dir, 'state.json')
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        settings: { enabled: true, mode: 'propose', tickMinutes: 10, maxRunsPerDay: 24 },
        goals: [
          {
            key: 'reduce-waiting',
            status: 'active',
            objective: LONG_OBJECTIVE,
            scope: ['github:owner/repo'],
            constraints: ['カンマを含む条件, 引用符"と改行\nも保持する'],
            createdAt: '2026-05-01T00:00:00Z',
            updatedAt: '2026-05-31T23:00:00Z',
            reviewAt: '2026-06-15T00:00:00Z',
            lastPatrolAt: '2026-05-31T22:00:00Z',
          },
        ],
        loop: {
          consecutiveFailures: 2,
          failureCooldownUntil: NOW + 60_000,
          observations: [{}, {}],
        },
        runs: [{ updatedAt: '2026-05-31T22:00:00Z' }, { updatedAt: '2026-05-31T23:30:00Z' }],
        proposals: [
          {
            key: 'p1',
            decision: 'dispatch',
            goalKeys: ['reduce-waiting'],
            status: 'open',
            createdAt: '2026-05-31T23:30:00Z',
            expiresAt: '2026-06-01T01:00:00Z',
            context: { questions: [{ status: 'active' }] },
          },
          {
            key: 'p0',
            decision: 'request_human',
            goalKeys: [],
            status: 'resolved',
            createdAt: '2026-05-30T10:00:00Z',
            expiresAt: '2026-05-30T12:00:00Z',
          },
          {
            key: 'p2',
            decision: 'investigate',
            goalKeys: [],
            status: 'open',
            createdAt: '2026-05-29T10:00:00Z',
            expiresAt: '2026-05-29T12:00:00Z',
          },
        ],
        injectRequests: [
          {
            key: 'i1',
            status: 'injected',
            decision: 'dispatch',
            injectedAt: '2026-05-31T23:31:00Z',
          },
          { key: 'i0', status: 'pending', decision: 'investigate', injectedAt: null },
          { key: 'i2', status: 'failed', decision: 'investigate', injectedAt: null },
        ],
      }),
      'utf8',
    )
    const overview = loopOverview(path, NOW)
    expect(overview.available).toBe(true)
    expect(overview.settings).toEqual({
      enabled: true,
      mode: 'propose',
      tickMinutes: 10,
      maxRunsPerDay: 24,
    })
    expect(overview.goals.length).toBe(1)
    expect(overview.goals[0]).toEqual({
      key: 'reduce-waiting',
      status: 'active',
      objective: LONG_OBJECTIVE,
      scope: ['github:owner/repo'],
      constraints: ['カンマを含む条件, 引用符"と改行\nも保持する'],
      createdAt: '2026-05-01T00:00:00Z',
      updatedAt: '2026-05-31T23:00:00Z',
      reviewAt: '2026-06-15T00:00:00Z',
      lastPatrolAt: '2026-05-31T22:00:00Z',
    })
    expect(overview.pendingProposals.length).toBe(1)
    expect(overview.pendingProposals[0]?.decision).toBe('dispatch')
    expect(overview.pendingProposals[0]?.goals).toEqual([overview.goals[0]])
    expect(overview.recentRuns.count).toBe(2)
    expect(overview.recentRuns.lastRunAt).toBe('2026-05-31T23:30:00Z')
    expect(overview.loop.consecutiveFailures).toBe(2)
    expect(overview.loop.failureCooldownUntil).toBe(NOW + 60_000)
    expect(overview.loop.observationCount).toBe(2)
    expect(overview.injectRequests.length).toBe(2)
    expect(
      overview.injectRequests.map((inject) => {
        return inject.key
      }),
    ).toEqual(['i0', 'i2'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('proposal の理由と inject request の関連内容・metadata を全文で返す', () => {
  const dir = mkdtempSync(join(tmpdir(), 'session-monitor-hoot-detail-'))
  try {
    const path = join(dir, 'state.json')
    const proposalReason = 'proposal の理由\n' + '根拠を最後まで表示する。'.repeat(20)
    const lastError = 'inject の失敗理由\n詳細を省略しない'
    const proposalEvidenceKeys = Array.from({ length: 8 }, (_value, index) => {
      return `occurrence-${index + 1}`
    })
    const relatedGoal = {
      key: 'goal-1',
      status: 'paused',
      objective: LONG_OBJECTIVE,
      scope: ['scope, with comma', 'scope\nwith newline'],
      constraints: ['constraint "quoted"'],
      createdAt: '2026-05-01T00:00:00Z',
      updatedAt: '2026-05-31T23:00:00Z',
      reviewAt: null,
      lastPatrolAt: '2026-05-31T22:00:00Z',
    }
    writeFileSync(
      path,
      JSON.stringify({
        goals: [relatedGoal],
        proposals: [
          {
            key: 'p1',
            decision: 'dispatch',
            reason: proposalReason,
            goalKeys: ['goal-1'],
            status: 'open',
            createdAt: '2026-05-31T23:30:00Z',
            updatedAt: '2026-05-31T23:40:00Z',
            lastReminderAt: '2026-05-31T23:35:00Z',
            reminders: 2,
            expiresAt: '2026-06-01T01:00:00Z',
            context: { questions: [{ status: 'active' }] },
            evidenceOccurrenceKeys: proposalEvidenceKeys,
          },
        ],
        injectRequests: [
          {
            key: 'inject-1',
            proposalKey: 'p1',
            patrolGoalKey: null,
            goalKeys: ['goal-1'],
            decision: 'dispatch',
            authorizedBy: 'human',
            authorizedAt: '2026-05-31T23:45:00Z',
            status: 'pending',
            requestId: 'request-1',
            createdAt: '2026-05-31T23:45:00Z',
            updatedAt: '2026-05-31T23:46:00Z',
            attempts: 1,
            injectedAt: null,
            lastError: null,
            deliveredEvidenceKey: null,
          },
          {
            key: 'patrol-1',
            proposalKey: '',
            patrolGoalKey: 'goal-1',
            goalKeys: [],
            decision: 'noop',
            authorizedBy: 'mode_active',
            authorizedAt: '2026-05-31T23:50:00Z',
            status: 'failed',
            requestId: 'patrol-1',
            createdAt: '2026-05-31T23:50:00Z',
            updatedAt: '2026-05-31T23:55:00Z',
            attempts: 2,
            injectedAt: null,
            lastError,
            deliveredEvidenceKey: null,
          },
          {
            key: 'patrol-duplicate',
            proposalKey: '',
            patrolGoalKey: 'goal-1',
            goalKeys: ['goal-1'],
            decision: 'noop',
            authorizedBy: 'mode_active',
            authorizedAt: '2026-05-31T23:50:00Z',
            status: 'failed',
            requestId: 'patrol-duplicate',
            createdAt: '2026-05-31T23:50:00Z',
            updatedAt: '2026-05-31T23:55:00Z',
            attempts: 2,
            injectedAt: null,
            lastError,
            deliveredEvidenceKey: null,
          },
        ],
      }),
      'utf8',
    )

    const overview = loopOverview(path, NOW)
    expect(overview.pendingProposals[0]?.reason).toBe(proposalReason)
    expect(overview.pendingProposals[0]?.updatedAt).toBe('2026-05-31T23:40:00Z')
    expect(overview.pendingProposals[0]?.evidenceOccurrenceKeys).toEqual(proposalEvidenceKeys)
    expect(overview.pendingProposals[0]?.goals).toEqual([relatedGoal])
    expect(overview.injectRequests[0]).toEqual({
      key: 'inject-1',
      proposalKey: 'p1',
      patrolGoalKey: null,
      goalKeys: ['goal-1'],
      decision: 'dispatch',
      authorizedBy: 'human',
      authorizedAt: '2026-05-31T23:45:00Z',
      status: 'pending',
      requestId: 'request-1',
      createdAt: '2026-05-31T23:45:00Z',
      updatedAt: '2026-05-31T23:46:00Z',
      attempts: 1,
      injectedAt: null,
      lastError: null,
      deliveredEvidenceKey: null,
      startedAt: null,
      workOutcome: null,
      proposalReason,
      proposalEvidenceOccurrenceKeys: proposalEvidenceKeys,
      goals: [relatedGoal],
      patrolGoal: null,
    })
    expect(overview.injectRequests[1]).toEqual({
      key: 'patrol-1',
      proposalKey: '',
      patrolGoalKey: 'goal-1',
      goalKeys: [],
      decision: 'noop',
      authorizedBy: 'mode_active',
      authorizedAt: '2026-05-31T23:50:00Z',
      status: 'failed',
      requestId: 'patrol-1',
      createdAt: '2026-05-31T23:50:00Z',
      updatedAt: '2026-05-31T23:55:00Z',
      attempts: 2,
      injectedAt: null,
      lastError,
      deliveredEvidenceKey: null,
      startedAt: null,
      workOutcome: null,
      proposalReason: null,
      proposalEvidenceOccurrenceKeys: [],
      goals: [relatedGoal],
      patrolGoal: relatedGoal,
    })
    expect(overview.injectRequests[2]?.goals).toEqual([relatedGoal])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('cooldown 切れの failureCooldownUntil は null に正規化する', () => {
  const dir = mkdtempSync(join(tmpdir(), 'session-monitor-loop-'))
  try {
    const path = join(dir, 'state.json')
    writeFileSync(
      path,
      JSON.stringify({
        settings: {},
        goals: [],
        loop: { consecutiveFailures: 3, failureCooldownUntil: NOW - 1_000 },
        runs: [],
        proposals: [],
        injectRequests: [],
      }),
      'utf8',
    )
    const overview = loopOverview(path, NOW)
    expect(overview.loop.consecutiveFailures).toBe(3)
    expect(overview.loop.failureCooldownUntil).toBe(null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('空オブジェクトの state.json でも crash しない', () => {
  const dir = mkdtempSync(join(tmpdir(), 'session-monitor-loop-'))
  try {
    const path = join(dir, 'state.json')
    writeFileSync(path, '{}', 'utf8')
    const overview = loopOverview(path, NOW)
    expect(overview.available).toBe(true)
    expect(overview.settings.enabled).toBe(null)
    expect(overview.goals).toEqual([])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('workerSessions は実行直前の確認で止めた依頼を、開始時刻が残っていても実行中と数えない', () => {
  const dir = mkdtempSync(join(tmpdir(), 'session-monitor-held-'))
  try {
    const path = join(dir, 'state.json')
    writeFileSync(
      path,
      JSON.stringify({
        injectRequests: ['blocked', 'awaiting_verification'].map((status) => {
          return {
            key: `held-${status}`,
            status,
            decision: 'investigate',
            injectedAt: null,
            startedAt: '2026-05-31T23:32:00Z',
          }
        }),
      }),
      'utf8',
    )
    expect(loopOverview(path, NOW).workerSessions).toEqual({
      running: 0,
      finished: 0,
      noRecord: 2,
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('workerSessions は全 injectRequest を配送状態とは別に集計し、startedAt/workOutcome を返す', () => {
  const dir = mkdtempSync(join(tmpdir(), 'session-monitor-worker-'))
  try {
    const path = join(dir, 'state.json')
    writeFileSync(
      path,
      JSON.stringify({
        injectRequests: [
          {
            key: 'running-1',
            status: 'injected',
            decision: 'dispatch',
            injectedAt: '2026-05-31T23:31:00Z',
            startedAt: '2026-05-31T23:32:00Z',
            workOutcome: null,
          },
          {
            key: 'finished-1',
            status: 'injected',
            decision: 'dispatch',
            injectedAt: '2026-05-31T23:31:00Z',
            startedAt: '2026-05-31T23:32:00Z',
            workOutcome: 'completed',
          },
          { key: 'pending-1', status: 'pending', decision: 'investigate', injectedAt: null },
        ],
      }),
      'utf8',
    )
    const overview = loopOverview(path, NOW)
    expect(overview.workerSessions).toEqual({ running: 1, finished: 1, noRecord: 1 })
    // 未解決のみの表示用一覧は従来どおり pending のみ
    expect(
      overview.injectRequests.map((inject) => {
        return inject.key
      }),
    ).toEqual(['pending-1'])
    expect(overview.injectRequests[0]?.startedAt).toBeNull()
    expect(overview.injectRequests[0]?.workOutcome).toBeNull()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('recentWorkSessions は workEvidence を持つ終了済み session の根拠だけを直近 10 件出す', () => {
  const dir = mkdtempSync(join(tmpdir(), 'session-monitor-work-evidence-'))
  try {
    const path = join(dir, 'state.json')
    writeFileSync(
      path,
      JSON.stringify({
        injectRequests: [
          {
            key: 'done-1',
            requestId: 'loop-inject:0123456789abcdef:1',
            status: 'injected',
            decision: 'dispatch',
            goalKeys: ['goal-1'],
            injectedAt: '2026-05-31T23:31:00Z',
            startedAt: '2026-05-31T23:32:00Z',
            workOutcome: 'completed',
            workEvidence: {
              outcome: 'completed',
              startedAt: '2026-05-31T23:32:00Z',
              finishedAt: '2026-05-31T23:40:00Z',
              durationMs: 480000,
              attempts: 1,
              delivery: 'worker',
              target: { kind: 'revision', value: 'abc123' },
              verification: {
                status: 'passed',
                method: 'npm test token=supersecretvalue123',
                result: '全テスト合格 ghp_' + 'a'.repeat(24),
              },
              reportRef: { conversationId: 1, itemIds: ['item-1'] },
            },
          },
          {
            key: 'done-unknown',
            status: 'injected',
            decision: 'noop',
            patrolGoalKey: 'goal-2',
            goalKeys: ['goal-2'],
            workOutcome: 'unknown',
            workEvidence: {
              outcome: 'unknown',
              startedAt: null,
              finishedAt: '2026-05-31T23:50:00Z',
              durationMs: null,
              attempts: 2,
              delivery: 'worker',
              target: { kind: 'unknown', reason: '対象が特定できない' },
              verification: { status: 'unknown', reason: '検証未実施' },
              reportRef: null,
            },
          },
          // workOutcome だけでは根拠にならない（workEvidence 無しは recentWorkSessions に出さない）
          {
            key: 'outcome-only',
            status: 'injected',
            decision: 'dispatch',
            workOutcome: 'completed',
          },
        ],
      }),
      'utf8',
    )
    // RPC の schema は未定義の項目を黙って落とすので、画面が受け取る形で確かめる
    expect(
      loopOverviewRpc.output.parse({ overview: loopOverview(path, NOW) }).overview
        .recentWorkSessions,
    ).toEqual([
      {
        key: 'done-1',
        requestId: 'loop-inject:0123456789abcdef:1',
        decision: 'dispatch',
        patrolGoalKey: null,
        goalKeys: ['goal-1'],
        outcome: 'completed',
        startedAt: '2026-05-31T23:32:00Z',
        finishedAt: '2026-05-31T23:40:00Z',
        durationMs: 480000,
        attempts: 1,
        targetKind: 'revision',
        hasReportRef: true,
        verificationStatus: 'passed',
        verificationMethod: 'npm test token=[REDACTED]',
        verificationResult: '全テスト合格 [REDACTED]',
      },
      {
        key: 'done-unknown',
        requestId: null,
        decision: 'noop',
        patrolGoalKey: 'goal-2',
        goalKeys: ['goal-2'],
        outcome: 'unknown',
        startedAt: null,
        finishedAt: '2026-05-31T23:50:00Z',
        durationMs: null,
        attempts: 2,
        targetKind: 'unknown',
        hasReportRef: false,
        verificationStatus: 'unknown',
        verificationMethod: null,
        verificationResult: '検証未実施',
      },
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('recentWorkSessions は 10 件を超えたら古い session から落とす', () => {
  const dir = mkdtempSync(join(tmpdir(), 'session-monitor-work-evidence-limit-'))
  try {
    const path = join(dir, 'state.json')
    writeFileSync(
      path,
      JSON.stringify({
        injectRequests: Array.from({ length: 11 }, (_, index) => {
          return {
            key: `done-${index}`,
            status: 'injected',
            decision: 'dispatch',
            workEvidence: { outcome: 'completed' },
          }
        }),
      }),
      'utf8',
    )
    expect(
      loopOverview(path, NOW).recentWorkSessions.map((session) => {
        return session.key
      }),
    ).toEqual(
      Array.from({ length: 10 }, (_, index) => {
        return `done-${index + 1}`
      }),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('recentWorkSessions は対象と検証の記録が欠けた根拠を unknown と出す', () => {
  const dir = mkdtempSync(join(tmpdir(), 'session-monitor-work-evidence-missing-'))
  try {
    const path = join(dir, 'state.json')
    writeFileSync(
      path,
      JSON.stringify({
        injectRequests: [{ key: 'done-1', workEvidence: { outcome: 'completed' } }],
      }),
      'utf8',
    )
    expect(loopOverview(path, NOW).recentWorkSessions).toMatchObject([
      {
        outcome: 'completed',
        targetKind: 'unknown',
        hasReportRef: false,
        verificationStatus: 'unknown',
        verificationResult: null,
      },
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
