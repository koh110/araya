// HOOT の Wakeup loop（Issue #21）の最小形。interval だけの schedule occurrence を deterministic に決め、
// 判断 run を 1 回走らせて record し、必要なら Discord へ 1 件送る。
// 実行前の gate（enabled・active goal の有無・daily limit・occurrence の重複）と、観測 fingerprint の
// precheck（変化がなければ model を呼ばない）を deterministic な code だけで通す。

import { createHash } from 'node:crypto'

import { collectSecretValues, createRedactor, type Redactor } from '../infrastructure/redaction.ts'
import type { HootObservation } from './observe.ts'
import type { AnyDiscoveryPlugin, PluginContext, PluginOccurrenceView, PluginRun } from './plugin.ts'
import {
  PROMPT_RECENT_RUNS,
  buildDecisionPrompt,
  buildInjectPrompt,
  hootConversationInstructions,
} from './prompt.ts'
import {
  EMPTY_CONVERSATION_READS,
  HOOT_DECISIONS,
  INJECTABLE_DECISIONS,
  MAX_INJECT_ATTEMPTS,
  MAX_INJECT_ERROR_CHARS,
  MAX_REASON_CHARS,
  MAX_SUMMARY_CHARS,
  PROPOSAL_DECISIONS,
  activeGoalsOf,
  appendObservationSnapshot,
  anyGoalChanged,
  OBSERVATION_SNAPSHOT_REPOS_MAX,
  goalHasUnknownFingerprint,
  goalFingerprintsOf,
  pluginTargetsOf,
  isoUtc,
  parseDecision,
  parseIso,
  pinnedEvidenceKeysOf,
  conversationReadsOf,
  proposalKeyOf,
  reviewPassed,
  tickMinutesOf,
  utcDayKey,
  utcHour,
  type HootDecision,
  type HootGoal,
  type HootInjectRequest,
  type HootObservationSnapshot,
  type HootProposal,
  type HootRun,
  type HootSettings,
  type HootState,
} from './model.ts'
import {
  enqueueHootInject,
  finishHootInject,
  goalEvidenceOf,
  pauseExpiredGoals,
  readHootState,
  recordHootDigest,
  recordHootRun,
  setHootConversationId,
  takePendingInject,
  takeProposalReminder,
  updateHootState,
  upsertProposal,
  type HootInjectSkip,
} from './store.ts'

export const HOOT_TICK_POLL_MS = 60_000
export const HOOT_NOTICE_MAX_CHARS = 1800
export const HOOT_FAILURE_NOTICE_AFTER = 3
export const HOOT_DIGEST_DECISION_LINES = 6
// digest に並べる open proposal の行数（全部は Discord に流さない。full list は CLI）
export const HOOT_DIGEST_PROPOSAL_LINES = 3

export type HootDecideInput = {
  prompt: string
  requestId: string
  conversationId: number | null
  instructions: string
  // settings.conversationRead。true のときだけ判断会話に main 会話を読む read-only tool が入る
  conversationRead: boolean
}

export type HootDecideResult = {
  text: string
  conversationId: number
  // 判断 run が tool を使った実績。host 以外（test・fake）は省略できる
  conversationReads?: { calls: number; entries: number; chars: number }
}

// main Discord 会話への inject。bot process が chatHandler 経由で実装する（tool を持つのは main 会話だけ）
export type HootInjectInput = {
  content: string
  notice: string
  requestId: string
  proposalKey: string
  injectKey: string
}

export type HootTickDeps = {
  dataDir: string
  devRoot: string
  decide: (input: HootDecideInput) => Promise<HootDecideResult>
  deliver?: (text: string, nonce: string) => Promise<void>
  dispatchInject?: (input: HootInjectInput) => Promise<void>
  redactor: Redactor
  log: (entry: Record<string, unknown>) => void
  nowMs: () => number
  env?: Readonly<Record<string, string | undefined>>
  pollMs?: number
  runCommand?: PluginContext['runCommand']
  observationTimeoutMs?: number
  // 注入する discovery plugin。class 固有 plugin は host 側 assembly で決める
  plugins?: readonly AnyDiscoveryPlugin[]
}

export type HootInjectOutcome =
  | { kind: 'nothing' }
  | { kind: 'injected'; injectKey: string; proposalKey: string; attempts: number }
  | { kind: 'failed'; injectKey: string; proposalKey: string; attempts: number; message: string }
  | { kind: 'unavailable'; injectKey: string; message: string }

export type HootTickOutcome =
  | { kind: 'disabled' }
  | { kind: 'no_active_goal' }
  | { kind: 'failure_cooldown'; cooldownUntil: string }
  | { kind: 'goals_review_paused'; goals: string[] }
  | { kind: 'not_due'; occurrenceKey: string; dueAt: string }
  | { kind: 'occurrence_recorded'; occurrenceKey: string }
  | { kind: 'daily_limit'; runsToday: number; maxRunsPerDay: number }
  | { kind: 'already_running' }
  | {
      kind: 'prechecked_noop'
      occurrenceKey: string
      reason: string
      remindersSent: number
      digestSent: boolean
    }
  | {
      kind: 'ran'
      occurrenceKey: string
      decision: HootDecision
      notified: boolean
      proposalKey: string | null
      injectKey: string | null
      injectSkipped: HootInjectSkip | null
      remindersSent: number
      digestSent: boolean
    }
  | { kind: 'failed'; occurrenceKey: string; consecutiveFailures: number; message: string }

function occurrenceKeyOf(plannedAtMs: number) {
  return `hoot:${isoUtc(plannedAtMs)}`
}

function noticeNonce(occurrenceKey: string) {
  return `hoot-${createHash('sha256').update(occurrenceKey).digest('hex').slice(0, 18)}`
}

export function buildHootNotice(run: HootRun, settings: HootSettings) {
  const dispatchedNote = dispatchNoteOf(run.decision, settings)
  const lines = [
    `HOOT 判断 [${run.decision}] ${run.plannedAt}`,
    `REASON: ${run.reason}`,
    `goals: ${run.goalKeys.length > 0 ? run.goalKeys.join(', ') : '（なし）'}`,
    dispatchedNote,
  ]

  if (run.summary !== '') {
    lines.push(`根拠: ${run.summary.split('\n').slice(0, 4).join(' / ')}`)
  }

  if (run.observationGaps.length > 0) {
    lines.push(`observation gaps: ${run.observationGaps.join(' / ')}`)
  }

  return lines.join('\n').slice(0, HOOT_NOTICE_MAX_CHARS)
}

// dispatch が何を意味するかを通知に書く（mode と autoDispatch で変わる）
function dispatchNoteOf(decision: HootDecision, settings: HootSettings) {
  if (decision !== 'dispatch' && decision !== 'investigate') {
    return `mode: ${settings.mode}`
  }

  if (settings.mode === 'dry_run') {
    return 'mode: dry_run（提案の記録だけ。作業は実行していません）'
  }

  if (decision === 'investigate') {
    // investigate は「main 会話に read-only 調査をさせる」案件として承認できる
    return settings.autoDispatch
      ? 'mode: active + autoDispatch（investigate も次の poll で main Discord 会話へ inject します）'
      : 'mode: active（araya hoot dispatch --key <proposal key>（CLI）か Discord の `hoot dispatch --key <proposal key>` で承認すると main Discord 会話の read-only 調査案件になります）'
  }

  return settings.autoDispatch
    ? 'mode: active + autoDispatch（次の poll で main Discord 会話へ inject します）'
    : 'mode: active（araya hoot dispatch --key <proposal key>（CLI）か Discord の `hoot dispatch --key <proposal key>` で承認すると main Discord 会話へ inject します）'
}

function buildReviewPauseNotice(goal: HootGoal) {
  return [
    `HOOT goal review: ${goal.key} を自動 paused にしました（reviewAt ${goal.reviewAt}）`,
    '続けるには araya hoot goal resume --key ' +
      goal.key +
      '（Discord なら `hoot goal resume --key ' +
      goal.key +
      '`）、終わらせるなら araya hoot goal retire --key ' +
      goal.key +
      '（`hoot goal retire --key ' +
      goal.key +
      '`）',
  ]
    .join('\n')
    .slice(0, HOOT_NOTICE_MAX_CHARS)
}

function buildReminderNotice(proposal: HootProposal, reminderIndex: number, maxReminders: number) {
  return [
    `HOOT 提案の再提醒 ${reminderIndex}/${maxReminders} [${proposal.decision}] ${proposal.key}`,
    `REASON: ${proposal.reason}`,
    `goals: ${proposal.goalKeys.join(', ') || '（なし）'}`,
    `期限: ${proposal.expiresAt}（応答がなければ期限切れになります）`,
  ]
    .join('\n')
    .slice(0, HOOT_NOTICE_MAX_CHARS)
}

function buildDigestNotice(
  runs: readonly HootRun[],
  openProposals: readonly HootProposal[],
  gaps: number,
  nowMs: number,
) {
  const counts = new Map<string, number>()

  for (const run of runs) {
    counts.set(run.decision, (counts.get(run.decision) ?? 0) + 1)
  }

  const decisionLines = [...counts.entries()]
    .sort((left, right) => {
      return right[1] - left[1]
    })
    .slice(0, HOOT_DIGEST_DECISION_LINES)
    .map(([decision, count]) => {
      return `${decision}: ${count}`
    })
  const latestRequest = runs.findLast((run) => {
    return run.decision === 'request_human'
  })
  const lines = [
    `HOOT digest ${utcDayKey(nowMs)}`,
    `runs: ${runs.length}（model 判断 ${
      runs.filter((run) => {
        return run.source === 'model'
      }).length
    } / precheck noop ${
      runs.length -
      runs.filter((run) => {
        return run.source === 'model'
      }).length
    }）`,
    decisionLines.length > 0 ? decisionLines.join(' / ') : '判断なし',
  ]

  if (latestRequest !== undefined) {
    lines.push(`最新の request_human: ${latestRequest.reason}`)
  }

  lines.push(`open proposals: ${openProposals.length}`)

  for (const proposal of openProposals.slice(0, HOOT_DIGEST_PROPOSAL_LINES)) {
    // 人間が `araya hoot proposal resolve --key <key>` で応答できるよう key をそのまま出す
    lines.push(`  - [${proposal.decision}] ${proposal.key} ${proposal.reason.slice(0, 120)}`)
  }

  if (openProposals.length > HOOT_DIGEST_PROPOSAL_LINES) {
    lines.push(
      `  （他 ${openProposals.length - HOOT_DIGEST_PROPOSAL_LINES} 件は araya hoot proposal list）`,
    )
  }

  if (gaps > 0) {
    lines.push(`observation gaps: ${gaps} 件`)
  }

  return lines.join('\n').slice(0, HOOT_NOTICE_MAX_CHARS)
}

// model を呼ばずに 1 日の run を数える。precheck noop は model budget を使わない
function modelRunsOfToday(state: HootState, nowMs: number) {
  const day = utcDayKey(nowMs)

  return state.runs.filter((run) => {
    const decidedAt = parseIso(run.decidedAt)

    return run.source === 'model' && decidedAt !== null && utcDayKey(decidedAt) === day
  }).length
}

export function createHootLoop(deps: HootTickDeps) {
  const pollMs = deps.pollMs ?? HOOT_TICK_POLL_MS
  const controller = new AbortController()
  // 実行中 flag だけ memory。連続失敗・cooldown・fingerprint・proposal は state file（durable）
  let running = false

  const plugins = deps.plugins ?? []
  const pluginCtx: PluginContext = {
    cwd: deps.devRoot,
    env: deps.env,
    nowMs: deps.nowMs,
    runCommand: deps.runCommand,
    timeoutMs: deps.observationTimeoutMs,
  }

  function pluginTextRedactor(plugin: AnyDiscoveryPlugin) {
    const redactor = createRedactor([
      ...collectSecretValues(pluginCtx.env ?? {}),
      ...plugin.secretValues(pluginCtx),
    ])

    return (text: string) => {
      return deps.redactor.redact(redactor.redact(text))
    }
  }

  function safePluginFailure(plugin: AnyDiscoveryPlugin, phase: string, error: unknown) {
    try {
      const message = pluginTextRedactor(plugin)(errorMessage(error))
        .replace(/\s+/gu, ' ')
        .trim()
        .slice(0, 200)

      return message === '' ? `plugin ${phase} failed` : message
    } catch {
      // redaction 自体に失敗した場合も plugin の生 error を state/log へ出さない
      return `plugin ${phase} failed`
    }
  }

  function safePluginView(plugin: AnyDiscoveryPlugin, view: PluginOccurrenceView) {
    const redact = pluginTextRedactor(plugin)

    return {
      ...view,
      observation: {
        ...view.observation,
        repos: view.observation.repos.map((repo) => {
          return {
            ...repo,
            items: repo.items.map((item) => redact(item)),
            gaps: repo.gaps.map((gap) => redact(gap)),
          }
        }),
      },
    }
  }

  // 注入された discovery plugin を宣言順に走らせる。plugin ごとの失敗は loop を止めない
  // （境界 doc 受け入れ条件 3: safeObserve と同型の failure path）
  async function observeAll(goals: HootState['goals']): Promise<PluginRun[]> {
    const runs: PluginRun[] = []

    for (const plugin of plugins) {
      const scopeTargets = pluginTargetsOf(goals, plugin.id)
      let targets: string[]

      try {
        targets = scopeTargets.filter((target) => plugin.acceptsTarget(target)).slice(0, plugin.maxTargets)
      } catch (error) {
        const message = safePluginFailure(plugin, 'target validation', error)
        deps.log({ type: 'hoot_observation_failed', pluginId: plugin.id, message })
        runs.push({
          plugin,
          targets: scopeTargets,
          observations: scopeTargets.map((target) => {
            return { target, fingerprint: null, gaps: [message] }
          }),
        })
        continue
      }

      if (targets.length === 0) {
        continue
      }

      const selectedTargets = Object.freeze([...targets])

      try {
        const collected = await plugin.collect(selectedTargets, pluginCtx)
        const redact = pluginTextRedactor(plugin)
        const selected = new Set(selectedTargets)
        const byTarget = new Map<string, (typeof collected)[number]>()

        for (const entry of collected) {
          if (!selected.has(entry.target) || byTarget.has(entry.target)) {
            continue
          }

          byTarget.set(entry.target, {
            ...entry,
            gaps: entry.gaps.map((gap) => {
              return redact(gap).replace(/\s+/gu, ' ').trim().slice(0, 200)
            }),
          })
        }

        runs.push({
          plugin,
          targets: selectedTargets,
          observations: selectedTargets.map((target) => {
            return (
              byTarget.get(target) ?? {
                target,
                fingerprint: null,
                gaps: ['plugin omitted observation for selected target'],
              }
            )
          }),
        })
      } catch (error) {
        const message = safePluginFailure(plugin, 'collect', error)
        deps.log({
          type: 'hoot_observation_failed',
          pluginId: plugin.id,
          message,
        })
        runs.push({
          plugin,
          targets: selectedTargets,
          observations: selectedTargets.map((target) => {
            return { target, fingerprint: null, gaps: [message] }
          }),
        })
      }
    }

    return runs
  }

  // plugin が assemble する occurrence view（prompt・evidence snapshot）を plugin 順に連結する。
  // view を持たない plugin の観測は fingerprint・gap だけ lifecycle に出す（class 中立 snapshot は実装順 2）
  function mergeOccurrence(occurrenceKey: string, runs: PluginRun[]) {
    const views: PluginOccurrenceView[] = []
    const safeRuns: PluginRun[] = []

    for (const run of runs) {
      try {
        const view = run.plugin.assemble(occurrenceKey, run.observations, pluginCtx)

        if (view !== null) {
          views.push(safePluginView(run.plugin, view))
        }
        safeRuns.push(run)
      } catch (error) {
        const message = safePluginFailure(run.plugin, 'assemble', error)
        deps.log({
          type: 'hoot_observation_failed',
          pluginId: run.plugin.id,
          message,
        })
        safeRuns.push({
          ...run,
          observations: run.targets.map((target) => {
            const observation = run.observations.find((entry) => entry.target === target)

            return {
              target,
              fingerprint: null,
              gaps: [...(observation?.gaps ?? []), message],
            }
          }),
        })
      }
    }
    const firstView = views[0]
    const observation: HootObservation = {
      collectedAt:
        firstView === undefined ? isoUtc(pluginCtx.nowMs()) : firstView.observation.collectedAt,
      repos: views.flatMap((view) => view.observation.repos),
    }
    const snapshots = views.flatMap((view) => {
      return view.snapshot === null ? [] : [view.snapshot]
    })

    // evidence view が無い occurrence（client 故障・観測可能な scope 無し）は比較 side を作らない
    if (observation.repos.length === 0 || snapshots.length === 0) {
      return { observation, snapshot: null, pluginRuns: safeRuns }
    }

    if (snapshots.length === 1) {
      return { observation, snapshot: snapshots[0] ?? null, pluginRuns: safeRuns }
    }

    // 複数 class の evidence view は実装順 2 までの暫定連結（上限は state validation の上限に揃える）
    return {
      observation,
      snapshot: {
        occurrenceKey,
        observedAt: snapshots[0]?.observedAt ?? observation.collectedAt,
        repos: snapshots.flatMap((snapshot) => snapshot.repos).slice(0, OBSERVATION_SNAPSHOT_REPOS_MAX),
      },
      pluginRuns: safeRuns,
    }
  }

  async function notify(text: string, nonce: string) {
    if (deps.deliver === undefined) {
      return false
    }

    try {
      await deps.deliver(text, nonce)

      return true
    } catch (error) {
      deps.log({
        type: 'hoot_notice_failed',
        nonce,
        message: deps.redactor.redact(errorMessage(error)),
      })

      return false
    }
  }

  // review 期限を過ぎた goal を自動 paused にし、goal ごとに 1 件だけ案内する
  async function pauseExpiredGoalsAndNotify(now: number) {
    const paused = await pauseExpiredGoals(deps.dataDir, now)

    for (const goal of paused) {
      deps.log({ type: 'hoot_goal_review_paused', key: goal.key, reviewAt: goal.reviewAt ?? '' })
      await notify(
        buildReviewPauseNotice(goal),
        noticeNonce(`review:${goal.key}:${goal.reviewAt ?? ''}`),
      )
    }

    return paused
  }

  // 未解決 proposal の再提醒を 1 件だけ送る（backoff: tickMinutes * 2^n、上限 maxProposalReminders）
  async function sendOneReminder(now: number, everyMs: number) {
    const taken = await takeProposalReminder(deps.dataDir, { nowMs: now, everyMs })

    if (taken === null) {
      return 0
    }

    const state = await readHootState(deps.dataDir)
    const sent = await notify(
      buildReminderNotice(taken.proposal, taken.reminderIndex, state.settings.maxProposalReminders),
      noticeNonce(`reminder:${taken.proposal.key}:${taken.reminderIndex}`),
    )
    deps.log({
      type: 'hoot_proposal_reminder',
      key: taken.proposal.key,
      decision: taken.proposal.decision,
      reminderIndex: taken.reminderIndex,
      sent,
    })

    return 1
  }

  async function sendDigestIfNeeded(now: number) {
    const state = await readHootState(deps.dataDir)
    const settings = state.settings

    if (settings.digestHourUtc === null || utcHour(now) !== settings.digestHourUtc) {
      return false
    }

    const last = parseIso(state.loop.lastDigestAt)

    if (last !== null && utcDayKey(last) === utcDayKey(now)) {
      return false
    }

    const day = utcDayKey(now)
    const runs = state.runs.filter((run) => {
      const decidedAt = parseIso(run.decidedAt)

      return decidedAt !== null && utcDayKey(decidedAt) === day
    })
    const openProposals = state.proposals.filter((proposal) => {
      return proposal.status === 'open'
    })
    const gaps = runs.reduce((total, run) => {
      return total + run.observationGaps.length
    }, 0)
    const sent = await notify(
      buildDigestNotice(runs, openProposals, gaps, now),
      noticeNonce(`digest:${day}`),
    )

    if (sent) {
      await recordHootDigest(deps.dataDir, now)
    }

    deps.log({
      type: 'hoot_digest',
      day,
      runs: runs.length,
      openProposals: openProposals.length,
      sent,
    })

    return sent
  }

  // pending inject request を 1 件 main Discord 会話へ渡す。schedule の occurrence とは独立に動く
  // （人間が承認した案件を次の tick まで待たない）
  async function injectOnce(): Promise<HootInjectOutcome> {
    const state = await readHootState(deps.dataDir)

    if (!state.settings.enabled) {
      return { kind: 'nothing' }
    }

    const now = deps.nowMs()
    const taken = await takePendingInject(deps.dataDir, now)

    if (taken === null) {
      return { kind: 'nothing' }
    }

    if (deps.dispatchInject === undefined) {
      const settled = await finishHootInject(deps.dataDir, taken.key, {
        ok: false,
        nowMs: deps.nowMs(),
        error: 'hoot_inject_unavailable: main 会話を持つ Discord bot process で実行してください',
      })
      // ok: false なので proposal は open のまま（人間が dispatch をやり直せる）
      deps.log({
        type: 'hoot_inject_unavailable',
        injectKey: taken.key,
        attempts: settled.request.attempts,
      })

      if (settled.request.status === 'failed') {
        await notify(
          [
            `HOOT dispatch の inject をできませんでした（proposal: ${taken.proposalKey} / attempt ${settled.request.attempts}）。main 会話を持つ Discord bot process で動かしてください`,
            `hoot inject list（CLI か Discord）で状態を確認し、必要なら hoot dispatch --key ${taken.proposalKey} で新しい承認を作り直してください（同じ案件は自動で再実行しません）`,
          ].join('\n'),
          noticeNonce(`inject-unavailable:${taken.key}`),
        )
      }

      return {
        kind: 'unavailable',
        injectKey: taken.key,
        message: settled.request.lastError ?? 'hoot_inject_unavailable',
      }
    }

    // prompt を作るための proposal・goal を取り出し後に読み直す（tick 本体や CLI の変更を反映する）
    const fresh = await readHootState(deps.dataDir)
    const proposal = fresh.proposals.find((entry) => {
      return entry.key === taken.proposalKey
    })

    if (proposal === undefined) {
      const settled = await finishHootInject(deps.dataDir, taken.key, {
        ok: false,
        nowMs: deps.nowMs(),
        error: `hoot_proposal_not_found: proposal ${taken.proposalKey} が state から消えました`,
      })
      deps.log({
        type: 'hoot_inject_proposal_missing',
        injectKey: taken.key,
        proposalKey: taken.proposalKey,
      })

      if (settled.request.status === 'failed') {
        await notify(
          [
            `HOOT dispatch の inject をできませんでした（proposal: ${taken.proposalKey} が state から消えました / attempt ${settled.request.attempts}）`,
            `araya hoot proposal list / araya hoot inject list で状態を確認してください`,
          ].join('\n'),
          noticeNonce(`inject-proposal-missing:${taken.key}`),
        )
      }

      return {
        kind: 'failed',
        injectKey: taken.key,
        proposalKey: taken.proposalKey,
        attempts: settled.request.attempts,
        message: settled.request.lastError ?? 'hoot_proposal_not_found',
      }
    }

    const goals = taken.goalKeys
      .map((key) => {
        return fresh.goals.find((goal) => {
          return goal.key === key
        })
      })
      .filter((goal) => {
        return goal !== undefined
      }) as HootGoal[]
    const { content, notice } = buildInjectPrompt({ goals, proposal, request: taken })

    try {
      await deps.dispatchInject({
        content,
        notice,
        requestId: taken.requestId,
        proposalKey: taken.proposalKey,
        injectKey: taken.key,
      })
    } catch (error) {
      const message = deps.redactor.redact(errorMessage(error)).slice(0, MAX_INJECT_ERROR_CHARS)
      const settled = await finishHootInject(deps.dataDir, taken.key, {
        ok: false,
        nowMs: deps.nowMs(),
        error: message,
      })
      deps.log({
        type: 'hoot_inject_failed',
        injectKey: taken.key,
        proposalKey: taken.proposalKey,
        attempts: settled.request.attempts,
        status: settled.request.status,
        message,
      })

      if (settled.request.status === 'failed') {
        await notify(
          [
            `HOOT dispatch の inject に失敗しました（proposal: ${taken.proposalKey} / attempt ${settled.request.attempts}）`,
            `error: ${message}`,
            `hoot inject list（CLI か Discord）で状態を確認し、必要なら hoot dispatch --key ${taken.proposalKey} で新しい承認を作り直してください（同じ案件は自動で再実行しません）`,
          ].join('\n'),
          noticeNonce(`inject-failed:${taken.key}`),
        )
      }

      return {
        kind: 'failed',
        injectKey: taken.key,
        proposalKey: taken.proposalKey,
        attempts: settled.request.attempts,
        message,
      }
    }

    const settled = await finishHootInject(deps.dataDir, taken.key, {
      ok: true,
      nowMs: deps.nowMs(),
    })
    deps.log({
      type: 'hoot_inject',
      injectKey: taken.key,
      proposalKey: taken.proposalKey,
      authorizedBy: taken.authorizedBy,
      attempts: settled.request.attempts,
      contentChars: content.length,
      // proposal を resolved に寄せたかどうか（寄せた場合は後続 run には「inject 済み」側で見る）
      proposalResolved: settled.proposalResolved,
    })

    return {
      kind: 'injected',
      injectKey: taken.key,
      proposalKey: taken.proposalKey,
      attempts: settled.request.attempts,
    }
  }

  async function tickOnce(): Promise<HootTickOutcome> {
    if (running) {
      return { kind: 'already_running' }
    }

    const state = await readHootState(deps.dataDir)

    if (!state.settings.enabled) {
      return { kind: 'disabled' }
    }

    const now = deps.nowMs()
    const cooldownUntil = parseIso(state.loop.failureCooldownUntil)

    if (cooldownUntil !== null && cooldownUntil > now) {
      return { kind: 'failure_cooldown', cooldownUntil: state.loop.failureCooldownUntil ?? '' }
    }

    const settings = state.settings
    const everyMs = tickMinutesOf(settings)
    // state file への write は本当に期限切れの goal があるときだけ（60 秒 poll で毎回書き換えない）
    const expiredGoal = state.goals.find((goal) => {
      return goal.status === 'active' && reviewPassed(goal, now)
    })
    const reviewPaused = expiredGoal === undefined ? [] : await pauseExpiredGoalsAndNotify(now)

    if (reviewPaused.length > 0) {
      return {
        kind: 'goals_review_paused',
        goals: reviewPaused.map((goal) => {
          return goal.key
        }),
      }
    }

    const goals = activeGoalsOf(state)

    if (goals.length === 0) {
      return { kind: 'no_active_goal' }
    }

    // 停止中に過ぎた occurrence は catch-up せず、now 以下の最新の occurrence 1 件で判断する
    const lastOccurrenceAt = parseIso(state.loop.lastOccurrenceAt)
    const elapsed = lastOccurrenceAt === null ? 0 : Math.floor((now - lastOccurrenceAt) / everyMs)
    let plannedAt: number
    let missedOccurrences = 0

    if (lastOccurrenceAt === null) {
      plannedAt = now
    } else if (elapsed < 1) {
      plannedAt = lastOccurrenceAt + everyMs
    } else {
      plannedAt = lastOccurrenceAt + elapsed * everyMs
      missedOccurrences = elapsed - 1
    }

    const occurrenceKey = occurrenceKeyOf(plannedAt)

    if (plannedAt > now) {
      return { kind: 'not_due', occurrenceKey, dueAt: isoUtc(plannedAt) }
    }

    if (
      state.runs.some((run) => {
        return run.occurrenceKey === occurrenceKey
      })
    ) {
      // crash などで schedule だけ戻っていない状態。同じ occurrence を再び走らせない
      await updateHootState(deps.dataDir, (next) => {
        next.loop.lastOccurrenceAt = isoUtc(plannedAt)
      })

      return { kind: 'occurrence_recorded', occurrenceKey }
    }

    const runsToday = modelRunsOfToday(state, now)

    if (runsToday >= settings.maxRunsPerDay) {
      return { kind: 'daily_limit', runsToday, maxRunsPerDay: settings.maxRunsPerDay }
    }

    running = true
    const startedAt = now
    // 観測 snapshot は model 判断の成否に関わらず occurrence の事実として残す（失敗 path でも追記する）
    let occurrenceSnapshot: HootObservationSnapshot | null = null

    try {
      const pluginRuns = await observeAll(goals)
      const merged = mergeOccurrence(occurrenceKey, pluginRuns)
      const observationRuns = merged.pluginRuns
      const observation = merged.observation
      const gaps = observationRuns.flatMap((run) => {
        // class 内の label に target を含む gap text はそのまま使う（prefix の重複を避ける）
        return run.observations.flatMap((entry) => {
          return entry.gaps.map((gap) => {
            return gap.includes(entry.target) ? gap : `${entry.target}: ${gap}`
          })
        })
      })
      const repoFingerprints = observationRuns.flatMap((run) => {
        return run.observations.map((entry) => {
          return { pluginId: run.plugin.id, repo: entry.target, fingerprint: entry.fingerprint }
        })
      })
      const fingerprints = goalFingerprintsOf(goals, repoFingerprints)
      const fingerprintsChanged =
        goals.some((goal) => {
          return goalHasUnknownFingerprint(goal, repoFingerprints)
        }) || anyGoalChanged(state.loop.goalFingerprints, fingerprints)
      // 今回の occurrence の観測 snapshot（model run にも precheck noop にも付ける）。
      // evidence view を作れる plugin が無い occurrence は比較 side に使えないので作らない
      occurrenceSnapshot = merged.snapshot
      // delivery 後の evidence を prompt に載せるため、state file へ追記する予定の snapshot を加えた
      // state で計算する（追記しないと同じ値になる。計算は state.json の値だけから決定的）
      const evidenceState =
        occurrenceSnapshot === null
          ? state
          : {
              ...state,
              loop: {
                ...state.loop,
                observations: appendObservationSnapshot(
                  state.loop.observations,
                  occurrenceSnapshot,
                  pinnedEvidenceKeysOf(state),
                ),
              },
            }
      const lastModelRunAt = parseIso(state.loop.lastModelRunAt)
      const watchdogDue =
        settings.watchdogHours > 0 &&
        (lastModelRunAt === null || lastModelRunAt + settings.watchdogHours * 3_600_000 <= now)

      if (gaps.length > 0) {
        deps.log({ type: 'hoot_observation_gaps', occurrenceKey, gaps: gaps.slice(0, 12) })
      }

      // 変化がない occurrence で model を叩かない（#21「変化がない場合は不要な LLM 呼出しを抑制」）。
      // precheck が発動するのは fingerprint 不変・watchdog 前・**gap なし**のときだけ。観測に gap が
      // 1 件でもある occurrence は precheck しない（証拠が欠けている状態で code 側の noop を確定させず、
      // model 側に request_human を出す機会を残す。model 呼び出しは maxRunsPerDay で抑止し、件数は digest に出す）
      const prechecked =
        settings.precheckObservation && !fingerprintsChanged && !watchdogDue && gaps.length === 0

      if (prechecked) {
        const run: HootRun = {
          occurrenceKey,
          plannedAt: isoUtc(plannedAt),
          decidedAt: isoUtc(deps.nowMs()),
          source: 'precheck',
          decision: 'noop',
          reason: '観測 fingerprint が前回と同じため model を呼ばない',
          summary: '',
          goalKeys: goals.map((goal) => {
            return goal.key
          }),
          missedOccurrences: Math.min(1000, missedOccurrences),
          dispatched: false,
          observedRepos: observation.repos.map((repo) => {
            return repo.repo
          }),
          observationGaps: [],
          conversationReads: { ...EMPTY_CONVERSATION_READS },
        }
        const recorded = await recordHootRun(deps.dataDir, run, (next) => {
          next.loop.goalFingerprints = fingerprints
          next.loop.consecutiveFailures = 0
          next.loop.failureCooldownUntil = null

          if (occurrenceSnapshot !== null) {
            next.loop.observations = appendObservationSnapshot(
              next.loop.observations,
              occurrenceSnapshot,
              pinnedEvidenceKeysOf(next),
            )
          }
        })

        if (recorded.run.occurrenceKey !== occurrenceKey) {
          deps.log({ type: 'hoot_run_conflict', occurrenceKey })

          return { kind: 'occurrence_recorded', occurrenceKey }
        }

        // precheck noop の occurrence も観測 snapshot を残す。delivery 後の evidence 比較で
        // before / after の side になる（model を呼ばない occurrence でも effect は起きる）
        deps.log({ type: 'hoot_precheck_noop', occurrenceKey, goals: run.goalKeys })

        const remindersSent = await sendOneReminder(deps.nowMs(), everyMs)
        const digestSent = await sendDigestIfNeeded(deps.nowMs())

        return {
          kind: 'prechecked_noop',
          occurrenceKey,
          reason: 'observation_unchanged',
          remindersSent,
          digestSent,
        }
      }

      const reuseConversation =
        settings.resetConversationAfterRuns === 0 ||
        state.loop.conversationRuns < settings.resetConversationAfterRuns

      if (!reuseConversation) {
        deps.log({ type: 'hoot_conversation_reset', conversationRuns: state.loop.conversationRuns })
      }

      const openProposals = state.proposals.filter((proposal) => {
        return proposal.status === 'open'
      })
      const recentInjects = state.injectRequests.filter((request) => {
        return request.status === 'injected'
      })
      const prompt = buildDecisionPrompt({
        goals,
        settings,
        observation,
        recentRuns: state.runs.slice(-PROMPT_RECENT_RUNS),
        openProposals,
        recentInjects,
        // delivery 後の観測差（effect evidence）。state.json と今回の観測だけから決定的に計算した事実
        goalEvidence: goalEvidenceOf(evidenceState, deps.nowMs()),
        nowMs: plannedAt,
      })
      const decided = await deps.decide({
        prompt,
        requestId: occurrenceKey,
        conversationId: reuseConversation ? state.loop.conversationId : null,
        instructions: hootConversationInstructions(settings.conversationRead),
        conversationRead: settings.conversationRead,
      })
      const parsed = parseDecision(decided.text)
      const decidedAtMs = deps.nowMs()
      const run: HootRun = {
        occurrenceKey,
        plannedAt: isoUtc(plannedAt),
        decidedAt: isoUtc(decidedAtMs),
        source: 'model',
        decision: parsed.decision,
        reason: deps.redactor.redact(parsed.reason).slice(0, MAX_REASON_CHARS),
        summary: deps.redactor.redact(parsed.summary).slice(0, MAX_SUMMARY_CHARS),
        goalKeys: goals.map((goal) => {
          return goal.key
        }),
        missedOccurrences: Math.min(1000, missedOccurrences),
        // 判断 run 自身は dispatch しない。P0 では dispatch・investigate も提案の記録だけ
        dispatched: false,
        observedRepos: observation.repos.map((repo) => {
          return repo.repo
        }),
        observationGaps: gaps.slice(0, 12),
        // 判断 run が main 会話を読んだ実績。tool を使わなかった run は 0
        conversationReads: conversationReadsOf(
          decided.conversationReads?.calls ?? 0,
          decided.conversationReads?.entries ?? 0,
          decided.conversationReads?.chars ?? 0,
        ),
      }
      const recorded = await recordHootRun(deps.dataDir, run, (next) => {
        next.loop.goalFingerprints = fingerprints
        next.loop.conversationRuns = reuseConversation ? next.loop.conversationRuns + 1 : 1
        next.loop.consecutiveFailures = 0
        next.loop.failureCooldownUntil = null

        if (occurrenceSnapshot !== null) {
          next.loop.observations = appendObservationSnapshot(
            next.loop.observations,
            occurrenceSnapshot,
            pinnedEvidenceKeysOf(next),
          )
        }
      })

      if (recorded.run.occurrenceKey !== occurrenceKey) {
        deps.log({ type: 'hoot_run_conflict', occurrenceKey })

        return { kind: 'occurrence_recorded', occurrenceKey }
      }

      if (decided.conversationId !== state.loop.conversationId) {
        // 会話を新しくしたのは tick 側か host 側か。host 側（resume 失敗）も state に新しい id を覚えさせる
        const reason = reuseConversation ? 'host_recreated' : 'threshold'

        if (reuseConversation) {
          deps.log({
            type: 'hoot_conversation_recreated',
            previousConversationId: state.loop.conversationId,
            conversationId: decided.conversationId,
          })
        }

        await setHootConversationId(deps.dataDir, decided.conversationId)
        deps.log({
          type: 'hoot_conversation_id_saved',
          reason,
          conversationId: decided.conversationId,
        })
      }

      let proposalKey: string | null = null

      if (PROPOSAL_DECISIONS.includes(parsed.decision)) {
        proposalKey = proposalKeyOf({
          goalKeys: run.goalKeys,
          decision: parsed.decision,
        })
        const upserted = await upsertProposal(deps.dataDir, {
          key: proposalKey,
          decision: parsed.decision,
          goalKeys: run.goalKeys,
          reason: run.reason,
          occurrenceKey,
          nowMs: decidedAtMs,
        })

        if (upserted.proposal === null) {
          deps.log({ type: 'hoot_proposal_limit', occurrenceKey, key: proposalKey })
          proposalKey = null
        } else {
          deps.log({
            type: 'hoot_proposal',
            occurrenceKey,
            key: upserted.proposal.key,
            decision: upserted.proposal.decision,
            created: upserted.created,
          })
        }
      }

      // mode=active + autoDispatch のときだけ、inject 可能な判断（dispatch / investigate）を inject request にする（Issue #31）。
      // dry_run・autoDispatch=false では人間の CLI 承認が無い限り main 会話に流さない
      let injectKey: string | null = null
      let injectSkipped: HootInjectSkip | null = null

      if (
        settings.mode === 'active' &&
        settings.autoDispatch &&
        INJECTABLE_DECISIONS.includes(parsed.decision) &&
        proposalKey !== null
      ) {
        const enqueued = await enqueueHootInject(deps.dataDir, {
          proposalKey,
          authorizedBy: 'mode_active',
          nowMs: decidedAtMs,
        })
        injectKey = enqueued.request?.key ?? null
        injectSkipped = enqueued.skipped

        deps.log({
          type: enqueued.request === null ? 'hoot_inject_skipped' : 'hoot_inject_queued',
          occurrenceKey,
          proposalKey,
          injectKey: enqueued.request?.key ?? null,
          skipped: injectSkipped,
        })
      }

      const shouldNotify = settings.notifyDecisions.includes(parsed.decision)

      if (shouldNotify) {
        await notify(buildHootNotice(recorded.run, settings), noticeNonce(occurrenceKey))
      }

      deps.log({
        type: 'hoot_run',
        occurrenceKey,
        decision: run.decision,
        parsed: parsed.parsed,
        durationMs: decidedAtMs - startedAt,
        missedOccurrences: run.missedOccurrences,
        notify: shouldNotify,
        watchdog: watchdogDue,
      })

      const remindersSent = hasOpenProposals(state)
        ? await sendOneReminder(deps.nowMs(), everyMs)
        : 0
      const digestSent = await sendDigestIfNeeded(deps.nowMs())

      return {
        kind: 'ran',
        occurrenceKey,
        decision: run.decision,
        notified: shouldNotify,
        proposalKey,
        injectKey,
        injectSkipped,
        remindersSent,
        digestSent,
      }
    } catch (error) {
      const consecutiveFailures = state.loop.consecutiveFailures + 1
      const cooldownAt = deps.nowMs() + everyMs

      try {
        await updateHootState(deps.dataDir, (next) => {
          next.loop.consecutiveFailures = consecutiveFailures
          next.loop.failureCooldownUntil = isoUtc(cooldownAt)

          // 判断に失敗した occurrence でも観測は届いている。delivery 後の evidence の side を失わない
          // （delivery が参照する snapshot は window より古くなっても保持する）
          if (occurrenceSnapshot !== null) {
            next.loop.observations = appendObservationSnapshot(
              next.loop.observations,
              occurrenceSnapshot,
              pinnedEvidenceKeysOf(next),
            )
          }
        })
      } catch (stateError) {
        deps.log({
          type: 'hoot_state_update_failed',
          message: deps.redactor.redact(errorMessage(stateError)),
        })
      }

      deps.log({
        type: 'hoot_run_failed',
        occurrenceKey,
        consecutiveFailures,
        // model・gh 由来の error text は秘密を含みうるので log に書く前に伏せる
        message: deps.redactor.redact(errorMessage(error)).slice(0, 500),
      })

      // 同じ streak の通知を 1 回にする（durable な連続失敗数の 3 件目で 1 件送る）
      if (consecutiveFailures === HOOT_FAILURE_NOTICE_AFTER) {
        await notify(
          `HOOT 判断 run が ${consecutiveFailures} 回続けて失敗しました。araya hoot status と discord.log を確認してください`,
          noticeNonce(`${occurrenceKey}:failure:${consecutiveFailures}`),
        )
      }

      return {
        kind: 'failed',
        occurrenceKey,
        consecutiveFailures,
        message: deps.redactor.redact(errorMessage(error)).slice(0, 500),
      }
    } finally {
      running = false
    }
  }

  async function run() {
    while (!controller.signal.aborted) {
      // inject は schedule より先に処理する（承認済みの案件を次の occurrence まで待たない）
      try {
        await injectOnce()
      } catch (error) {
        deps.log({
          type: 'hoot_inject_poll_failed',
          message: deps.redactor.redact(errorMessage(error)).slice(0, 500),
        })
      }

      try {
        await tickOnce()
      } catch (error) {
        deps.log({
          type: 'hoot_tick_failed',
          message: deps.redactor.redact(errorMessage(error)).slice(0, 500),
        })
      }

      await sleep(pollMs, controller.signal)
    }
  }

  function stop() {
    controller.abort()
  }

  return { tickOnce, injectOnce, run, stop }
}

function hasOpenProposals(state: HootState) {
  return state.proposals.some((proposal) => {
    return proposal.status === 'open'
  })
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

async function sleep(ms: number, signal: AbortSignal) {
  if (signal.aborted) {
    return
  }

  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)

    function onAbort() {
      clearTimeout(timer)
      resolve()
    }

    signal.addEventListener('abort', onAbort, { once: true })
  })
}
