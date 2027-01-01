// loop の durable な state（<dataDir>/loop/state.json）の read / write。
// 旧 schema の変換は deploy の停止工程だけで行い、通常の read / write は現行形式に限定する。
// 書くのは Araya の常駐 process と `araya loop` CLI。両者が同時に動くので proper-lockfile で
// read-modify-write を直列化する。壊れた JSON は復旧せず誤り（人間が直す）。

import { createRequire } from 'node:module'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { LOOP_LOCK_STALE_MS, MAX_LOOP_STATE_JSON_BYTES } from './limits.ts'

import {
  DIGEST_HOUR_UTC_MAX,
  DIGEST_HOUR_UTC_MIN,
  GOAL_PATROL_MINUTES_MAX,
  GOAL_PATROL_MINUTES_MIN,
  GOAL_REVIEW_DAYS_MAX,
  GOAL_REVIEW_DAYS_MIN,
  LOOP_DECISIONS,
  GITHUB_SCOPE_PATTERN,
  INJECTABLE_DECISIONS,
  INJECT_COOLDOWN_MINUTES_MAX,
  INJECT_COOLDOWN_MINUTES_MIN,
  DEFAULT_MAX_CONCURRENT_WORKERS,
  MAX_GOALS,
  MAX_GOAL_EVIDENCE_DELIVERIES,
  MAX_INJECTS_KEPT,
  MAX_INJECTS_PER_DAY_MAX,
  MAX_INJECTS_PER_DAY_MIN,
  MAX_INJECT_ATTEMPTS,
  MAX_INJECT_ERROR_CHARS,
  MAX_OPEN_PROPOSALS,
  MAX_PROPOSALS_KEPT,
  MAX_PROPOSAL_ANSWER_DELIVERY_ATTEMPTS,
  MAX_PROPOSAL_EVIDENCE_KEYS,
  MAX_PROPOSAL_REMINDERS_MAX,
  MAX_REASON_CHARS,
  MAX_PROPOSAL_REMINDERS_MIN,
  MAX_RUNS_KEPT,
  MAX_RUNS_PER_DAY_MAX,
  MAX_RUNS_PER_DAY_MIN,
  PROPOSAL_TTL_HOURS_MAX,
  PROPOSAL_TTL_HOURS_MIN,
  TICK_MINUTES_MAX,
  TICK_MINUTES_MIN,
  WATCHDOG_HOURS_MAX,
  WATCHDOG_HOURS_MIN,
  approvedProposalOf,
  deliverableProposalAnswersOf,
  effectiveProposalAnswersOf,
  goalPatrolDue,
  goalPatrolIntervalMs,
  goalPatrolKeyOf,
  loopError,
  injectKeyOf,
  lastInjectAtOf,
  isLoopStateShape,
  isLoopProposalExpired,
  isLoopProposalFullyAnswered,
  isLoopProposalPending,
  latestProposalOf,
  PROPOSAL_ANSWER_DELIVERY_LEASE_MS,
  proposalAnswerRetryDelayMs,
  proposalQuestionIdOf,
  reviewPassed,
  settleInterruptedProposalAnswers,
  utcDayKey,
  type LoopDecision,
  type LoopGoal,
  type LoopGoalEvidence,
  type LoopGoalEvidenceDelta,
  type LoopGoalEvidenceDelivery,
  type LoopGoalInput,
  type LoopGoalPermission,
  type LoopObservationSnapshot,
  type LoopInjectAuthorizer,
  type LoopInjectRequest,
  type LoopInjectStall,
  type LoopModelUsage,
  type LoopProposal,
  type LoopProposalAnswer,
  type LoopProposalContext,
  type LoopRun,
  type LoopSettings,
  type LoopState,
  type LoopWorkEvidencePayload,
  type LoopWorkOutcome,
  defaultState,
  isoUtc,
  isProposalAutoDispatchAllowed,
  normalizeGoalInput,
  parseIso,
  MAX_ACTIVE_PREFERENCES,
  MAX_PREFERENCES_KEPT,
  activePreferencesOf,
  preferenceTextOf,
  type LoopPreference,
} from './model.ts'
import { nextQueued } from './queue.ts'
import { typed } from '../typed.ts'

type Lockfile = {
  lock: (target: string, options: Record<string, unknown>) => Promise<() => Promise<void>>
}

const properLockfile: Lockfile = createRequire(import.meta.url)('proper-lockfile')

export function loopDirectory(dataDir: string) {
  return path.join(dataDir, 'loop')
}

export function loopStateFilePath(dataDir: string) {
  return path.join(loopDirectory(dataDir), 'state.json')
}

function isEnoent(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

async function readLoopStateFromDisk(dataDir: string) {
  const filePath = loopStateFilePath(dataDir)
  let text: string

  try {
    text = await fs.readFile(filePath, 'utf8')
  } catch (error) {
    if (isEnoent(error)) {
      return defaultState()
    }

    throw error
  }

  let value: unknown

  try {
    value = JSON.parse(text)
  } catch {
    throw loopError('loop_state_invalid', `${filePath} は有効な JSON ではありません`)
  }

  if (!isLoopStateShape(value)) {
    throw loopError('loop_state_invalid', `${filePath} が現在の loop state 形式ではありません`)
  }

  return value
}

export async function readLoopState(dataDir: string) {
  return await readLoopStateFromDisk(dataDir)
}

export type LoopStateJsonSnapshot = { json: string; revision: string }

function serializeLoopStateJson(state: LoopState) {
  return `${JSON.stringify(state, null, 2)}\n`
}

function loopStateJsonRevision(json: string) {
  return createHash('sha256').update(json, 'utf8').digest('hex')
}

export async function readLoopStateJson(dataDir: string) {
  const json = serializeLoopStateJson(await readLoopState(dataDir))
  if (Buffer.byteLength(json, 'utf8') > MAX_LOOP_STATE_JSON_BYTES) {
    throw loopError('loop_state_invalid', 'Loop state JSON が5 MiBを超えています')
  }
  return typed<LoopStateJsonSnapshot>({ json, revision: loopStateJsonRevision(json) })
}

export async function replaceLoopStateJson(
  dataDir: string,
  json: string,
  expectedRevision: string,
) {
  if (Buffer.byteLength(json, 'utf8') > MAX_LOOP_STATE_JSON_BYTES) {
    throw loopError('loop_state_invalid', 'Loop state JSON は5 MiB以内にしてください')
  }
  let replacement: unknown
  try {
    replacement = JSON.parse(json)
  } catch {
    throw loopError('loop_state_invalid', '有効なJSONではありません。保存せず修正してください')
  }
  if (!isLoopStateShape(replacement)) {
    throw loopError('loop_state_invalid', 'Loop state JSON の形式が不正です')
  }

  return updateLoopState(dataDir, (state) => {
    if (loopStateJsonRevision(serializeLoopStateJson(state)) !== expectedRevision) {
      throw loopError(
        'loop_state_conflict',
        'Loop state が他の操作で更新されています。最新JSONを読み直してください',
      )
    }
    const replacementGoalKeys = new Set(
      replacement.goals.map((goal) => {
        return goal.key
      }),
    )
    if (
      state.goals.some((goal) => {
        return !replacementGoalKeys.has(goal.key)
      })
    ) {
      throw loopError(
        'loop_goal_delete_requires_purge',
        'Goal の削除は退役状態を確認してから専用の削除操作を使ってください',
      )
    }
    for (const goal of replacement.goals) {
      const existing = state.goals.find((current) => {
        return current.key === goal.key
      })
      if (existing?.identity !== undefined) {
        if (goal.identity !== existing.identity) {
          throw loopError('loop_goal_identity_immutable', 'Goal identity は変更できません')
        }
        continue
      }
      if (goal.identity !== undefined) {
        throw loopError('loop_goal_identity_immutable', 'Goal identity は変更できません')
      }
      goal.identity = randomUUID()
    }
    for (const key of Object.keys(state)) {
      Reflect.deleteProperty(state, key)
    }
    Object.assign(state, replacement)
    synchronizeProposalStatuses(state)
    const savedJson = serializeLoopStateJson(state)
    return typed<LoopStateJsonSnapshot>({
      json: savedJson,
      revision: loopStateJsonRevision(savedJson),
    })
  })
}

function synchronizeProposalStatuses(state: LoopState) {
  // 人間が state JSON の編集で全質問を stale にした場合、親 proposal も open のまま残さない。
  // 通常の Loop read では再導出せず、upsert が明示的な再提案を作れる余地を保つ。
  for (const proposal of state.proposals) {
    const questions = proposal.context.questions
    if (
      proposal.status !== 'open' ||
      questions.length === 0 ||
      questions.some((question) => {
        return question.status === 'active'
      })
    ) {
      continue
    }

    const allResolved = questions.every((question) => {
      return question.status === 'resolved'
    })
    proposal.status = allResolved ? 'resolved' : 'archived'
    proposal.closure = {
      at: proposal.updatedAt,
      by: allResolved ? 'context_resolved' : 'context_stale',
      reason: allResolved
        ? 'すべての質問の対象が解決済みになった'
        : '未解決の質問がすべて stale になり、回答対象が残っていない',
    }
  }
}

// 同じ directory の一時 file（mode 0600）に書いてから rename する
export async function writeLoopState(dataDir: string, state: LoopState) {
  if (!isLoopStateShape(state)) {
    throw loopError('loop_state_invalid', 'loop state の形が壊れています')
  }

  const directory = loopDirectory(dataDir)
  await fs.mkdir(directory, { recursive: true, mode: 0o700 })
  const temporaryPath = path.join(directory, `.state.${randomBytes(6).toString('hex')}.tmp`)

  try {
    await fs.writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    })
    await fs.rename(temporaryPath, loopStateFilePath(dataDir))
  } catch (error) {
    await fs.rm(temporaryPath, { force: true }).catch(() => {
      // 一時 file が無いなどの後始末の失敗は元の誤りに隠す
    })

    throw error
  }
}

// 変更が無ければ書かない。書くと loop の file watcher が起き、同じ判定を繰り返して空回りする
async function writeIfChanged<T>(dataDir: string, state: LoopState, before: string, result: T) {
  if (JSON.stringify(state) !== before) {
    await writeLoopState(dataDir, state)
  }

  return result
}

export async function updateLoopState<T>(
  dataDir: string,
  mutate: (state: LoopState) => T | Promise<T>,
) {
  const directory = loopDirectory(dataDir)
  await fs.mkdir(directory, { recursive: true, mode: 0o700 })

  return await releaseAfter(
    await properLockfile.lock(directory, {
      lockfilePath: path.join(directory, '.state.lock'),
      stale: LOOP_LOCK_STALE_MS,
      retries: { retries: 20, factor: 1.6, minTimeout: 40, maxTimeout: 1000 },
    }),
    async () => {
      const state = await readLoopStateFromDisk(dataDir)

      // 引数は左から評価するので、変更前の内容を取ってから mutate を実行する
      return await writeIfChanged(dataDir, state, JSON.stringify(state), await mutate(state))
    },
  )
}

async function releaseAfter<T>(release: () => Promise<void>, work: () => Promise<T>) {
  try {
    return await work()
  } finally {
    await release()
  }
}

export function mergeSettings(current: LoopSettings, patch: Partial<LoopSettings>) {
  const next: LoopSettings = { ...current }

  if (patch.enabled !== undefined) {
    next.enabled = patch.enabled
  }

  if (patch.mode !== undefined) {
    if (patch.mode !== 'dry_run' && patch.mode !== 'active') {
      throw loopError('loop_settings_invalid', "mode は 'dry_run' または 'active' にしてください")
    }

    // active は「承認された dispatch をメイン会話へ inject してよい」を意味する（Issue #31）。
    // 既定の autoDispatch=false では人間の `araya loop dispatch` が無い限り inject しない
    next.mode = patch.mode
  }

  if (patch.conversationRead !== undefined) {
    if (typeof patch.conversationRead !== 'boolean') {
      throw loopError('loop_settings_invalid', 'conversationRead は true / false にしてください')
    }

    // 判断 run にメイン会話を読む read-only tool を渡すかどうか。true でも tool は読むだけで、
    // 会話への submit・file 編集・loop state 変更はできない
    next.conversationRead = patch.conversationRead
  }

  if (patch.tickMinutes !== undefined) {
    if (
      !Number.isInteger(patch.tickMinutes) ||
      patch.tickMinutes < TICK_MINUTES_MIN ||
      patch.tickMinutes > TICK_MINUTES_MAX
    ) {
      throw loopError(
        'loop_settings_invalid',
        `tickMinutes は ${TICK_MINUTES_MIN}〜${TICK_MINUTES_MAX} の integer にしてください`,
      )
    }

    next.tickMinutes = patch.tickMinutes
  }

  if (patch.maxRunsPerDay !== undefined) {
    if (
      !Number.isInteger(patch.maxRunsPerDay) ||
      patch.maxRunsPerDay < MAX_RUNS_PER_DAY_MIN ||
      patch.maxRunsPerDay > MAX_RUNS_PER_DAY_MAX
    ) {
      throw loopError(
        'loop_settings_invalid',
        `maxRunsPerDay は ${MAX_RUNS_PER_DAY_MIN}〜${MAX_RUNS_PER_DAY_MAX} の integer にしてください（0 で無制限）`,
      )
    }

    next.maxRunsPerDay = patch.maxRunsPerDay
  }

  if (patch.notifyDecisions !== undefined) {
    const decisions = [...new Set(patch.notifyDecisions)]

    for (const entry of decisions) {
      if (!LOOP_DECISIONS.includes(entry)) {
        throw loopError(
          'loop_settings_invalid',
          `notifyDecisions は ${LOOP_DECISIONS.join(' / ')} の組合せにしてください（${entry}）`,
        )
      }
    }

    next.notifyDecisions = decisions
  }

  if (patch.precheckObservation !== undefined) {
    if (typeof patch.precheckObservation !== 'boolean') {
      throw loopError('loop_settings_invalid', 'precheckObservation は true / false にしてください')
    }

    next.precheckObservation = patch.precheckObservation
  }

  if (patch.watchdogHours !== undefined) {
    assertBoundedInt(patch.watchdogHours, WATCHDOG_HOURS_MIN, WATCHDOG_HOURS_MAX, 'watchdogHours')
    next.watchdogHours = patch.watchdogHours
  }

  if (patch.digestHourUtc !== undefined) {
    if (patch.digestHourUtc !== null) {
      assertBoundedInt(
        patch.digestHourUtc,
        DIGEST_HOUR_UTC_MIN,
        DIGEST_HOUR_UTC_MAX,
        'digestHourUtc',
      )
    }

    next.digestHourUtc = patch.digestHourUtc
  }

  if (patch.resetConversationAfterRuns !== undefined) {
    assertBoundedInt(patch.resetConversationAfterRuns, 0, 1000, 'resetConversationAfterRuns')
    next.resetConversationAfterRuns = patch.resetConversationAfterRuns
  }

  if (patch.goalReviewDays !== undefined) {
    assertBoundedInt(
      patch.goalReviewDays,
      GOAL_REVIEW_DAYS_MIN,
      GOAL_REVIEW_DAYS_MAX,
      'goalReviewDays',
    )
    next.goalReviewDays = patch.goalReviewDays
  }

  if (patch.goalPatrolMinutes !== undefined) {
    assertBoundedInt(
      patch.goalPatrolMinutes,
      GOAL_PATROL_MINUTES_MIN,
      GOAL_PATROL_MINUTES_MAX,
      'goalPatrolMinutes',
    )
    next.goalPatrolMinutes = patch.goalPatrolMinutes
  }

  if (patch.proposalTtlHours !== undefined) {
    assertBoundedInt(
      patch.proposalTtlHours,
      PROPOSAL_TTL_HOURS_MIN,
      PROPOSAL_TTL_HOURS_MAX,
      'proposalTtlHours',
    )
    next.proposalTtlHours = patch.proposalTtlHours
  }

  if (patch.maxProposalReminders !== undefined) {
    assertBoundedInt(
      patch.maxProposalReminders,
      MAX_PROPOSAL_REMINDERS_MIN,
      MAX_PROPOSAL_REMINDERS_MAX,
      'maxProposalReminders',
    )
    next.maxProposalReminders = patch.maxProposalReminders
  }

  if (patch.autoDispatch !== undefined) {
    if (typeof patch.autoDispatch !== 'boolean') {
      throw loopError('loop_settings_invalid', 'autoDispatch は true / false にしてください')
    }

    next.autoDispatch = patch.autoDispatch
  }

  if (patch.maxInjectsPerDay !== undefined) {
    assertBoundedInt(
      patch.maxInjectsPerDay,
      MAX_INJECTS_PER_DAY_MIN,
      MAX_INJECTS_PER_DAY_MAX,
      'maxInjectsPerDay',
    )
    next.maxInjectsPerDay = patch.maxInjectsPerDay
  }

  if (patch.injectCooldownMinutes !== undefined) {
    assertBoundedInt(
      patch.injectCooldownMinutes,
      INJECT_COOLDOWN_MINUTES_MIN,
      INJECT_COOLDOWN_MINUTES_MAX,
      'injectCooldownMinutes',
    )
    next.injectCooldownMinutes = patch.injectCooldownMinutes
  }

  return next
}

function assertBoundedInt(value: unknown, min: number, max: number, name: string) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw loopError(
      'loop_settings_invalid',
      `${name} は ${min}〜${max} の integer にしてください（${String(value)}）`,
    )
  }
}

export async function setGoal(
  dataDir: string,
  input: LoopGoalInput,
  options: { replace?: boolean } = {},
) {
  return await updateLoopState(dataDir, (state) => {
    const existingIndex = state.goals.findIndex((goal) => {
      return goal.key === input.key.trim()
    })

    if (existingIndex < 0 && state.goals.length >= MAX_GOALS) {
      throw loopError('loop_goal_limit', `goal は最大 ${MAX_GOALS} 件です`)
    }

    if (existingIndex >= 0 && options.replace === false) {
      throw loopError('loop_goal_exists', `goal key ${input.key} は既にあります`)
    }

    const goal = normalizeGoalInput(
      {
        ...input,
        // 省略時は新規 goal に既定期限を適用し、既存 goal は保存済み期限を後段でそのまま保つ
        reviewAt: input.reviewAt,
        // 編集で省略した場合は保存済みの指定を保つ（下で previous から戻す）
        autoDispatch: input.autoDispatch,
        permission: input.permission,
      },
      Date.now(),
      state.settings.goalReviewDays,
    )

    if (existingIndex >= 0) {
      const previous = state.goals[existingIndex]
      // 編集で巡査の基準時刻をリセットしない（lastPatrolAt / createdAt は既存の値を守る）
      state.goals[existingIndex] = {
        ...goal,
        identity: previous?.identity ?? goal.identity,
        // 保存済み期限を再入力として正規化し直さない（年境界等の表現も含めて維持する）
        reviewAt:
          input.reviewAt === undefined
            ? previous === undefined
              ? goal.reviewAt
              : previous.reviewAt
            : goal.reviewAt,
        // objective 等の編集で paused / retired を暗黙に active へ戻さない
        status: previous?.status ?? goal.status,
        createdAt: previous?.createdAt ?? goal.createdAt,
        lastPatrolAt: previous?.lastPatrolAt ?? goal.lastPatrolAt,
      }
      const keptAutoDispatch = input.autoDispatch ?? previous?.autoDispatch
      if (keptAutoDispatch === undefined) {
        delete state.goals[existingIndex]?.autoDispatch
      } else if (state.goals[existingIndex] !== undefined) {
        state.goals[existingIndex].autoDispatch = keptAutoDispatch
      }
      const keptPermission = input.permission ?? previous?.permission
      if (keptPermission === undefined) {
        delete state.goals[existingIndex]?.permission
      } else if (state.goals[existingIndex] !== undefined) {
        state.goals[existingIndex].permission = keptPermission
      }

      const updatedGoal = state.goals[existingIndex]
      if (updatedGoal === undefined) {
        throw loopError('loop_goal_not_found', `goal key ${input.key} がありません`)
      }
      return { goal: updatedGoal, created: false }
    }

    state.goals.push(goal)

    return { goal, created: true }
  })
}

export type LoopGoalUpdatePatch = {
  objective?: string
  scope?: readonly string[]
  constraints?: readonly string[]
  reviewAt?: string | null
  // true / false で上書き、null で全体設定を継ぐ状態へ戻す
  autoDispatch?: boolean | null
  // read / branch_pr で指定し、null で未指定（従来どおり）へ戻す
  permission?: LoopGoalPermission | null
}

export async function updateGoal(dataDir: string, key: string, patch: LoopGoalUpdatePatch) {
  if (
    patch.objective === undefined &&
    patch.scope === undefined &&
    patch.constraints === undefined &&
    patch.reviewAt === undefined &&
    patch.autoDispatch === undefined &&
    patch.permission === undefined
  ) {
    throw loopError('loop_invalid_argument', 'goal update では変更する項目を指定してください')
  }

  return await updateLoopState(dataDir, (state) => {
    const index = state.goals.findIndex((goal) => {
      return goal.key === key.trim()
    })
    const previous = state.goals[index]

    if (previous === undefined) {
      throw loopError(
        'loop_goal_not_found',
        `goal key ${key} がありません（update を使ってください）`,
      )
    }

    const goal = normalizeGoalInput(
      {
        key: previous.key,
        objective: patch.objective !== undefined ? patch.objective : previous.objective,
        scope: patch.scope !== undefined ? patch.scope : previous.scope,
        constraints: patch.constraints !== undefined ? patch.constraints : previous.constraints,
        reviewAt: patch.reviewAt,
      },
      Date.now(),
      state.settings.goalReviewDays,
    )
    const updated: LoopGoal = {
      ...goal,
      identity: previous.identity ?? goal.identity,
      // 期限未指定の部分更新は保存済み値をそのまま維持し、入力validatorへ再投入しない
      reviewAt: patch.reviewAt === undefined ? previous.reviewAt : goal.reviewAt,
      status: previous.status,
      createdAt: previous.createdAt,
      lastPatrolAt: previous.lastPatrolAt,
    }
    const nextAutoDispatch =
      patch.autoDispatch === undefined ? previous.autoDispatch : (patch.autoDispatch ?? undefined)
    if (nextAutoDispatch === undefined) {
      delete updated.autoDispatch
    } else {
      updated.autoDispatch = nextAutoDispatch
    }
    const nextPermission =
      patch.permission === undefined ? previous.permission : (patch.permission ?? undefined)
    if (nextPermission === undefined) {
      delete updated.permission
    } else {
      updated.permission = nextPermission
    }
    state.goals[index] = updated

    return { goal: updated, created: false }
  })
}

export type LoopGoalDeletionExpectation = { identity: string; revision: string }
export type LoopGoalDeletionPreview = { goal: LoopGoal; revision: string }

function loopGoalDeletionRevision(goal: LoopGoal) {
  return createHash('sha256')
    .update(
      JSON.stringify({
        identity: goal.identity,
        key: goal.key,
        objective: goal.objective,
        scope: goal.scope,
        constraints: goal.constraints,
        status: goal.status,
        createdAt: goal.createdAt,
        updatedAt: goal.updatedAt,
        reviewAt: goal.reviewAt,
        autoDispatch: goal.autoDispatch ?? null,
        permission: goal.permission ?? null,
        lastPatrolAt: goal.lastPatrolAt,
      }),
      'utf8',
    )
    .digest('hex')
}

export async function prepareGoalDeletion(dataDir: string, key: string) {
  const wanted = key.trim()
  const current = (await readLoopState(dataDir)).goals.find((goal) => {
    return goal.key === wanted
  })
  if (current === undefined) {
    throw loopError('loop_goal_not_found', `goal key ${wanted} がありません`)
  }
  if (current.identity !== undefined) {
    return {
      goal: structuredClone(current),
      revision: loopGoalDeletionRevision(current),
    } satisfies LoopGoalDeletionPreview
  }

  return await updateLoopState<LoopGoalDeletionPreview>(dataDir, (state) => {
    const goal = state.goals.find((entry) => {
      return entry.key === wanted
    })
    if (goal === undefined) {
      throw loopError('loop_goal_not_found', `goal key ${wanted} がありません`)
    }
    goal.identity ??= randomUUID()
    return { goal: structuredClone(goal), revision: loopGoalDeletionRevision(goal) }
  })
}

export async function setGoalStatus(
  dataDir: string,
  key: string,
  status: LoopGoal['status'],
  // 操作した人が見ていた goal。違っていれば変えない
  expected?: LoopGoalDeletionExpectation | Pick<LoopGoal, 'status'>,
) {
  return await updateLoopState(dataDir, (state) => {
    const goal = state.goals.find((entry) => {
      return entry.key === key.trim()
    })

    if (goal === undefined) {
      throw loopError('loop_goal_not_found', `goal key ${key} がありません`)
    }
    if (expected !== undefined && 'status' in expected) {
      if (goal.status !== expected.status) {
        throw loopError(
          'loop_goal_changed',
          `goal ${key.trim()} は status ${goal.status} です。再読込してください`,
        )
      }
    } else if (
      expected !== undefined &&
      (goal.identity !== expected.identity || loopGoalDeletionRevision(goal) !== expected.revision)
    ) {
      throw loopError(
        'loop_goal_changed',
        `goal ${key.trim()} は確認後に変更されています。再読込してください`,
      )
    }

    const nowMs = Date.now()
    goal.status = status
    goal.updatedAt = isoUtc(nowMs)

    // review 期限を過ぎた goal を active に戻すとき、期限を伸ばさないと次の tick で即再 pause になる
    // （無期限の goal は null のまま。まだ過ぎていない期限は動かさない）
    if (status === 'active' && goal.reviewAt !== null && reviewPassed(goal, nowMs)) {
      const days = state.settings.goalReviewDays
      goal.reviewAt = days === 0 ? null : isoUtc(nowMs + days * 86_400_000)
    }

    return goal
  })
}

// ---- goal purge（retire の 2 段目。人間が key を明示した削除だけ）----
// state.goals から 1 件取り除くのは、retired の goal key を明示されたときだけ。active / paused は
// 拒否する（自動 purge・retired からの自動除去は作らない）。runs / proposals / injectRequests の
// goalKeys は history snapshot なので触らない（参照だけ残す。表示の扱いは docs/spec/loop-minimal.md）。
// goal 単位の derived data（loop.goalFingerprints の該当 key）は goal と一緒に落とす。残すと purge 後に
// 同じ key を goal add したとき、古い fingerprint と比較して「変化なし」の precheck に使われる。
// 観測 snapshot と inject request の deliveredEvidenceKey は goal 単位ではないので保つ（他の goal の
// evidence が失われない）。purge した goal 自身の evidence は goal が無いため以後出ない
type LoopGoalPurgeReferences = {
  runs: number
  proposals: number
  injectRequests: number
  pendingInjectRequests: number
  injectedDeliveries: number
}

export type LoopGoalPurge = {
  key: string
  status: LoopGoal['status']
  goalsBefore: number
  goalsAfter: number
  references: LoopGoalPurgeReferences
}

export async function purgeGoal(
  dataDir: string,
  key: string,
  expected?: LoopGoalDeletionExpectation,
) {
  const wanted = key.trim()

  return await updateLoopState<LoopGoalPurge>(dataDir, (state) => {
    const index = state.goals.findIndex((goal) => {
      return goal.key === wanted
    })

    if (index < 0) {
      throw loopError(
        'loop_goal_not_found',
        `goal key ${wanted} がありません（araya loop goal list で key を確認してください）`,
      )
    }

    const goal = state.goals[index]
    if (
      expected !== undefined &&
      (goal === undefined ||
        goal.identity !== expected.identity ||
        loopGoalDeletionRevision(goal) !== expected.revision)
    ) {
      throw loopError(
        'loop_goal_changed',
        `goal ${wanted} は確認後に変更されています。再読込してください`,
      )
    }

    if (goal === undefined || goal.status !== 'retired') {
      throw loopError(
        'loop_goal_not_retired',
        `goal ${wanted} は status ${goal?.status ?? 'unknown'} です。purge は retired だけ除きます（先に araya loop goal retire --key ${wanted}）`,
      )
    }

    state.goals.splice(index, 1)
    state.loop.goalFingerprints = Object.fromEntries(
      Object.entries(state.loop.goalFingerprints).filter(([fingerKey]) => {
        return fingerKey !== wanted
      }),
    )

    function referencesGoal(goalKeys: readonly string[]) {
      return goalKeys.includes(wanted)
    }

    return {
      key: wanted,
      status: goal.status,
      // 直前の splice で goal を 1 件だけ除いている
      goalsBefore: state.goals.length + 1,
      goalsAfter: state.goals.length,
      references: {
        runs: state.runs.filter((entry) => {
          return referencesGoal(entry.goalKeys)
        }).length,
        proposals: state.proposals.filter((entry) => {
          return referencesGoal(entry.goalKeys)
        }).length,
        injectRequests: state.injectRequests.filter((entry) => {
          return referencesGoal(entry.goalKeys)
        }).length,
        pendingInjectRequests: state.injectRequests.filter((entry) => {
          return entry.status === 'pending' && referencesGoal(entry.goalKeys)
        }).length,
        injectedDeliveries: state.injectRequests.filter((entry) => {
          return (
            entry.status === 'injected' &&
            entry.injectedAt !== null &&
            referencesGoal(entry.goalKeys)
          )
        }).length,
      },
    }
  })
}

export async function updateSettings(dataDir: string, patch: Partial<LoopSettings>) {
  return await updateLoopState(dataDir, (state) => {
    state.settings = mergeSettings(state.settings, patch)

    return state.settings
  })
}

export async function resetSchedule(dataDir: string) {
  return await updateLoopState(dataDir, (state) => {
    state.loop.lastOccurrenceAt = null

    return state.loop
  })
}

// 間隔を待たずに一度だけ tick を走らせる要求を残す。enabled・cooldown・daily limit・
// fingerprint precheck の gate はそのまま効く（迂回するのは間隔だけ）。走ったら tick 側で消す
export async function requestLoopWake(dataDir: string) {
  return await updateLoopState(dataDir, (state) => {
    state.loop.wakeRequestedAt = isoUtc(Date.now())

    return state.loop
  })
}

// 同じ occurrenceKey の run があれば書かない（再起動で同じ tick を再び実行しないための guard）
export async function recordLoopRun(
  dataDir: string,
  run: LoopRun,
  mutateState?: (state: LoopState) => void,
) {
  return await updateLoopState(dataDir, (state) => {
    const existing = state.runs.find((entry) => {
      return entry.occurrenceKey === run.occurrenceKey
    })

    if (existing !== undefined) {
      return { run: existing, recorded: false }
    }

    state.runs.push(run)

    if (state.runs.length > MAX_RUNS_KEPT) {
      state.runs.splice(0, state.runs.length - MAX_RUNS_KEPT)
    }

    state.loop.lastOccurrenceAt = run.plannedAt
    state.loop.lastRunAt = run.decidedAt
    // wake 要求はこの run で消費した（実行中の wake は run 自体で足りる）
    state.loop.wakeRequestedAt = null

    // model を呼んだ run は watchdog の基準も同時に進める（precheck noop は lastModelRunAt を進めない）
    if (run.source === 'model') {
      state.loop.lastModelRunAt = run.decidedAt
    }

    mutateState?.(state)

    return { run, recorded: true }
  })
}

export async function setLoopConversationId(dataDir: string, conversationId: number) {
  return await updateLoopState(dataDir, (state) => {
    if (state.loop.conversationId === conversationId) {
      return conversationId
    }

    state.loop.conversationId = conversationId

    return conversationId
  })
}

// review 期限を過ぎた active goal を自動 paused にする（model を呼ばない決定的な歯止め）
export async function pauseExpiredGoals(dataDir: string, nowMs: number) {
  return await updateLoopState(dataDir, (state) => {
    const paused: LoopGoal[] = []

    for (const goal of state.goals) {
      if (goal.status === 'active' && reviewPassed(goal, nowMs)) {
        goal.status = 'paused'
        goal.updatedAt = isoUtc(nowMs)
        paused.push({ ...goal })
      }
    }

    return paused
  })
}

// 再提案の更新先を選ぶ。応答できる pending があればそれを優先する。
// 再提案も有効な質問を持たないときは、質問が無効になった同じ key の期限内 open 提案も更新先にする。
// 人間が応答できない提案を毎回別の record にすると、同じ確認が積み上がり続けるため。
// 期限切れの提案は未回答の記録として残し、更新先にしない。
function findProposalToUpdate(
  proposals: readonly LoopProposal[],
  input: { key: string; nowMs: number; reuseWithoutActiveQuestion: boolean },
) {
  const pending = proposals.find((proposal) => {
    return proposal.key === input.key && isLoopProposalPending(proposal, input.nowMs)
  })

  if (pending !== undefined || !input.reuseWithoutActiveQuestion) {
    return pending
  }

  // 一覧は同じ key の最新の提案を代表にするため、更新も最新の提案へ寄せる（積み上がった旧 record は触らない）
  return latestProposalOf(proposals, input.key, (proposal) => {
    return proposal.status === 'open' && !isLoopProposalExpired(proposal, input.nowMs)
  })
}

// 判断 run の提案を goal keys + decision で 1 件に寄せる（人間が応答するまで同じ種類の提案を積み上げない）。
// 根拠の観測 fingerprint と occurrence key は evidence として proposal に残す
export async function upsertProposal(
  dataDir: string,
  input: {
    key: string
    decision: LoopDecision
    goalKeys: readonly string[]
    reason: string
    occurrenceKey: string
    nowMs: number
    context: LoopProposalContext
  },
) {
  return await updateLoopState(dataDir, (state) => {
    const nowIso = isoUtc(input.nowMs)
    function statusFromContext(context: LoopProposalContext) {
      return context.questions.length > 0 &&
        context.questions.every((question) => {
          return question.status === 'resolved'
        })
        ? 'resolved'
        : 'open'
    }
    const proposalStatus = statusFromContext(input.context)
    const existing = findProposalToUpdate(state.proposals, {
      key: input.key,
      nowMs: input.nowMs,
      // 人間が応答できない再提案（open で有効な質問が無い）だけが、無効になった open 提案の更新先を探す
      reuseWithoutActiveQuestion:
        proposalStatus === 'open' &&
        !input.context.questions.some((question) => {
          return question.status === 'active'
        }),
    })

    if (existing !== undefined) {
      // 最新の観測で reason と evidence だけ更新する。期限と提醒の回数は人間が応答するまで据え置く
      existing.reason = input.reason.slice(0, MAX_REASON_CHARS)
      existing.updatedAt = nowIso
      existing.context = input.context
      existing.status = statusFromContext(input.context)

      if (!existing.evidenceOccurrenceKeys.includes(input.occurrenceKey)) {
        existing.evidenceOccurrenceKeys.push(input.occurrenceKey)

        if (existing.evidenceOccurrenceKeys.length > MAX_PROPOSAL_EVIDENCE_KEYS) {
          existing.evidenceOccurrenceKeys.splice(
            0,
            existing.evidenceOccurrenceKeys.length - MAX_PROPOSAL_EVIDENCE_KEYS,
          )
        }
      }

      // 回答は質問の fingerprint で record に紐づくので、同じ質問の再提案は回答済みのまま残る。
      // 未回答の有効な質問が残らなければ、回答済みの判断を open のまま再提醒・再表示しない
      if (
        existing.status === 'open' &&
        isLoopProposalFullyAnswered(state.proposalAnswers, existing)
      ) {
        existing.closure = {
          at: nowIso,
          by: 'human',
          reason: `有効な質問はすべて人間が回答済み（最新の回答 ${
            [...effectiveProposalAnswersOf(state.proposalAnswers, existing).values()].reduce<
              LoopProposalAnswer | undefined
            >((latest, answer) => {
              return latest === undefined || answer.answeredAt >= latest.answeredAt
                ? answer
                : latest
            }, undefined)?.id ?? '不明'
          }）`,
        }
        existing.status = 'resolved'
      }

      return { proposal: existing, created: false }
    }

    // 人間の回答で閉じた同じ key の提案が期限内なら、同じ質問（fingerprint）の回答を新しい record にも適用する。
    // open のまま更新される record と同じく、期限までは回答済みの質問を人間に聞き直さない
    const activeQuestionIds = new Set(
      input.context.questions.flatMap((question) => {
        return question.status === 'active' ? [proposalQuestionIdOf(question)] : []
      }),
    )
    const carriedAnswers = state.proposals
      .filter((proposal) => {
        return (
          proposal.key === input.key &&
          proposal.status === 'resolved' &&
          proposal.closure?.by === 'human' &&
          !isLoopProposalExpired(proposal, input.nowMs)
        )
      })
      .flatMap((proposal) => {
        return [...effectiveProposalAnswersOf(state.proposalAnswers, proposal).values()]
      })
      .filter((answer) => {
        return activeQuestionIds.has(answer.questionId)
      })
    const answeredQuestionIds = new Set(
      carriedAnswers.map((answer) => {
        return answer.questionId
      }),
    )
    const alreadyAnswered =
      proposalStatus === 'open' &&
      activeQuestionIds.size > 0 &&
      [...activeQuestionIds].every((questionId) => {
        return answeredQuestionIds.has(questionId)
      })

    if (
      proposalStatus === 'open' &&
      !alreadyAnswered &&
      state.proposals.filter((proposal) => {
        return isLoopProposalPending(proposal, input.nowMs)
      }).length >= MAX_OPEN_PROPOSALS
    ) {
      return { proposal: null, created: false }
    }

    const proposal: LoopProposal = {
      key: input.key,
      decision: input.decision,
      goalKeys: [...new Set(input.goalKeys)].sort(),
      reason: input.reason.slice(0, MAX_REASON_CHARS),
      createdAt: nowIso,
      updatedAt: nowIso,
      lastReminderAt: null,
      reminders: 0,
      expiresAt: isoUtc(input.nowMs + state.settings.proposalTtlHours * 3_600_000),
      status: alreadyAnswered ? 'resolved' : proposalStatus,
      evidenceOccurrenceKeys: [input.occurrenceKey],
      context: input.context,
      ...(alreadyAnswered
        ? {
            closure: {
              at: nowIso,
              by: 'human' as const,
              reason: '同じ質問に人間が回答済み（回答で閉じた同じ確認の期限内）',
            },
          }
        : {}),
    }
    for (const answer of carriedAnswers) {
      if (
        !answer.proposalCreatedAts.includes(nowIso) &&
        answer.proposalCreatedAts.length < MAX_PROPOSALS_KEPT
      ) {
        answer.proposalCreatedAts.push(nowIso)
      }
    }
    state.proposals.push(proposal)

    while (state.proposals.length > MAX_PROPOSALS_KEPT) {
      // archive snapshot は別に保持されるため、件数上限を超えたら resolved / archived を古い順に整理する。
      const terminalIndex = state.proposals.findIndex((entry) => {
        return entry.status === 'resolved' || entry.status === 'archived'
      })
      if (terminalIndex < 0) break
      state.proposals.splice(terminalIndex, 1)
    }

    return { proposal, created: true }
  })
}

type ProposalReminder = {
  proposal: LoopProposal
  reminderIndex: number
}

// 期限切れを closed にし、再提醒が約束通り届くものを 1 件取り出す（backoff: tickMinutes * 2^n）
export async function takeProposalReminder(
  dataDir: string,
  input: { nowMs: number; everyMs: number },
) {
  return await updateLoopState(dataDir, (state) => {
    if (state.settings.maxProposalReminders === 0) {
      return null
    }

    // main 会話へ渡す列に入っている案件（pending inject）を人間に再提醒しない。delivery は常駐 process
    // 側で進むので、pending inject が無い場合だけ期限 backoff で提醒する
    const pendingInjectKeys = new Set(
      state.injectRequests
        .filter((entry) => {
          return entry.status === 'pending'
        })
        .map((entry) => {
          return entry.proposalKey
        }),
    )

    const due = state.proposals.find((proposal) => {
      if (proposal.status !== 'open' || proposal.reminders >= state.settings.maxProposalReminders) {
        return false
      }
      if (!isLoopProposalPending(proposal, input.nowMs)) return false

      if (pendingInjectKeys.has(proposal.key)) {
        return false
      }

      const base = parseIso(proposal.lastReminderAt ?? proposal.createdAt)

      if (base === null) {
        return false
      }

      return base + input.everyMs * 2 ** proposal.reminders <= input.nowMs
    })

    if (due === undefined) {
      return null
    }

    due.reminders += 1
    due.lastReminderAt = isoUtc(input.nowMs)

    return { proposal: { ...due }, reminderIndex: due.reminders } satisfies ProposalReminder
  })
}

export async function resolveProposal(dataDir: string, key: string, nowMs = Date.now()) {
  return await updateLoopState(dataDir, (state) => {
    const proposal = state.proposals.find((entry) => {
      return entry.key === key.trim() && isLoopProposalPending(entry, nowMs)
    })

    if (proposal === undefined) {
      throw loopError('loop_proposal_not_found', `open な proposal key ${key} がありません`)
    }

    proposal.status = 'resolved'
    proposal.updatedAt = isoUtc(nowMs)
    proposal.closure = {
      at: proposal.updatedAt,
      by: 'human',
      reason: '人間が proposal resolve で解決済みにした',
    }

    return proposal
  })
}

// 判断 run が見た同一の open proposal だけを閉じる。並行して更新・回答された提案は上書きしない。
export async function closeReconciledProposal(
  dataDir: string,
  input: { key: string; createdAt: string; updatedAt: string; reason: string; nowMs: number },
) {
  return await updateLoopState(dataDir, (state) => {
    const proposal = state.proposals.find((entry) => {
      return (
        entry.key === input.key &&
        entry.createdAt === input.createdAt &&
        entry.updatedAt === input.updatedAt &&
        entry.status === 'open' &&
        !isLoopProposalExpired(entry, input.nowMs)
      )
    })
    if (proposal === undefined) return false

    proposal.status = 'archived'
    proposal.updatedAt = isoUtc(input.nowMs)
    proposal.closure = {
      at: proposal.updatedAt,
      by: 'loop_reconciled',
      reason: input.reason.slice(0, MAX_REASON_CHARS),
    }
    return true
  })
}

export async function reviewLoopProposal(dataDir: string, key: string, nowMs = Date.now()) {
  return await updateLoopState(dataDir, (state) => {
    const proposal = latestProposalOf(state.proposals, key.trim(), (entry) => {
      return entry.status === 'open' && !isLoopProposalExpired(entry, nowMs)
    })
    if (proposal === undefined) {
      throw loopError('loop_proposal_not_found', `期限内のopen proposal key ${key} がありません`)
    }

    const nowIso = isoUtc(nowMs)
    let reviewedQuestions = 0
    proposal.context = {
      ...proposal.context,
      questions: proposal.context.questions.map((question) => {
        if (question.status !== 'stale' || question.statusReasonCode !== 'manual-review') {
          return question
        }
        const items = question.items.map((item) => {
          if (item.status !== 'stale' || item.verification.status !== 'review_required') {
            return item
          }
          return { ...item, status: 'active' as const }
        })
        if (
          !items.some((item, index) => {
            return item !== question.items[index]
          })
        ) {
          return question
        }
        reviewedQuestions += 1
        return {
          ...question,
          items,
          status: 'active' as const,
          statusReason: null,
          statusReasonCode: null,
          manuallyReviewedAt: nowIso,
        }
      }),
    }

    if (reviewedQuestions === 0) {
      throw loopError(
        'loop_proposal_review_not_required',
        `proposal ${key.trim()} に人間確認が必要なlegacy stale質問はありません`,
      )
    }
    proposal.updatedAt = nowIso
    return structuredClone(proposal)
  })
}

// ---- メイン会話への inject request（Issue #31）----
// ここに tool は無い。pending を作るのは承認（人間の CLI か mode=active + autoDispatch）で、
// 実行（main 会話への submit）は常駐 process だけが行う

export type LoopInjectSkip =
  | 'cooldown'
  | 'daily_limit'
  | 'auto_dispatch_off'
  | 'already_pending'
  // 待ちが保持上限まで溜まっている
  | 'queue_full'
  // 人間が回答した提案。自動承認は実行も開き直しもしない（明示的な human dispatch は可能）
  | 'already_answered'
  // 同じ key に open な提案が無く、閉じた record しかない。自動承認は開き直さない
  | 'proposal_closed'
  | 'verification_required'
  // patrol 対象の goal が active でない（paused / retired）
  | 'goal_not_active'
  // 前の巡査が終わったばかりで、次の期限が来ていない
  | 'not_due'

export type LoopInjectEnqueue = {
  request: LoopInjectRequest | null
  skipped: LoopInjectSkip | null
}

export async function enqueueLoopInject(
  dataDir: string,
  input: {
    proposalKey: string
    authorizedBy: LoopInjectAuthorizer
    nowMs: number
    acknowledgeUnverified?: boolean
  },
) {
  return await updateLoopState<LoopInjectEnqueue>(dataDir, (state) => {
    if (state.settings.mode !== 'active') {
      throw loopError(
        'loop_mode_dry_run',
        'mode が dry_run の間は main 会話への inject を作りません（araya loop settings set --mode active / Discord の /loop settings set mode:active）',
      )
    }

    const key = input.proposalKey.trim()
    // 同じ key に open と closed が並びえる（resolved 済みの案件が同じ状況で再提案されるため）。
    // 人間が承認するのは open の方なので open を先に選ぶ。inject された proposal を人間がもう一度
    // 承認したときは inject の delivery で resolved になっているので、新しい open を作り直す
    const proposal =
      latestProposalOf(state.proposals, key, (entry) => {
        return entry.status === 'open' && !isLoopProposalExpired(entry, input.nowMs)
      }) ??
      latestProposalOf(state.proposals, key, (entry) => {
        return entry.status === 'resolved'
      })

    if (proposal === undefined) {
      const any = state.proposals.find((entry) => {
        return entry.key === key
      })
      throw loopError(
        'loop_proposal_not_found',
        `proposal key ${key} ${
          any === undefined
            ? 'ありません'
            : `は open ではありません（status: ${
                any.status === 'open' && isLoopProposalExpired(any, input.nowMs)
                  ? 'expired'
                  : any.status
              }）`
        }`,
      )
    }

    // 自動承認は閉じた record を開き直さず、人間が回答した提案を実行しない（回答と同じ判断を二重に
    // Main へ渡さない。一部の質問だけに回答した open な提案も含む）。閉じた record には、回答の
    // 引き継ぎで最初から閉じた再提案と、同じ key で先に並ぶ別の閉じた record がある。
    // 人間が loop dispatch を明示した場合は別操作として従来どおり受け付ける。
    if (input.authorizedBy === 'mode_active') {
      if (proposal.status !== 'open') {
        return {
          request: null,
          skipped: state.proposals.some((entry) => {
            return entry.key === key && entry.status === 'resolved' && entry.closure?.by === 'human'
          })
            ? 'already_answered'
            : 'proposal_closed',
        }
      }
      if (effectiveProposalAnswersOf(state.proposalAnswers, proposal).size > 0) {
        return { request: null, skipped: 'already_answered' }
      }
    }

    if (proposal.status !== 'open') {
      const nowIso = isoUtc(input.nowMs)
      proposal.status = 'open'
      proposal.createdAt = nowIso
      proposal.updatedAt = nowIso
      proposal.lastReminderAt = null
      proposal.reminders = 0
      proposal.expiresAt = isoUtc(input.nowMs + state.settings.proposalTtlHours * 3_600_000)
      proposal.evidenceOccurrenceKeys = proposal.evidenceOccurrenceKeys.slice(
        -MAX_PROPOSAL_EVIDENCE_KEYS,
      )
    }

    if (!INJECTABLE_DECISIONS.includes(proposal.decision)) {
      throw loopError(
        'loop_inject_not_injectable',
        `proposal ${key} の decision ${proposal.decision} は inject できません（${INJECTABLE_DECISIONS.join(' / ')} だけ）`,
      )
    }

    if (
      input.authorizedBy === 'mode_active' &&
      !isProposalAutoDispatchAllowed(proposal.goalKeys, state.goals, state.settings.autoDispatch)
    ) {
      return { request: null, skipped: 'auto_dispatch_off' }
    }

    const sameProposal = state.injectRequests.filter((entry) => {
      return entry.proposalKey === proposal.key
    })

    if (
      input.authorizedBy === 'human' &&
      input.acknowledgeUnverified === true &&
      proposal.context.questions.some((question) => {
        return question.status === 'stale' && question.statusReasonCode === 'manual-review'
      })
    ) {
      throw loopError(
        'loop_proposal_review_required',
        `proposal ${key} のlegacy staleは先に araya loop proposal review --key ${key} で確認してください`,
      )
    }

    // 人間のacknowledgementは既存requestへ記録し、ID・認可・attemptsを新規化しない。
    if (
      sameProposal.some((entry) => {
        return entry.status === 'pending'
      })
    ) {
      return { request: null, skipped: 'already_pending' }
    }

    const existingAwaiting = sameProposal.find((entry) => {
      return entry.status === 'awaiting_verification'
    })
    if (existingAwaiting !== undefined) {
      if (input.authorizedBy === 'human' && input.acknowledgeUnverified === true) {
        existingAwaiting.verificationAcknowledgedAt = isoUtc(input.nowMs)
        existingAwaiting.status = 'pending'
        existingAwaiting.updatedAt = isoUtc(input.nowMs)
        return { request: { ...existingAwaiting }, skipped: null }
      }
      return { request: null, skipped: 'already_pending' }
    }

    const needsVerification = proposal.context.questions.some((question) => {
      return (
        question.status !== 'resolved' &&
        (question.status === 'stale' ||
          question.items.some((item) => {
            return (
              item.status !== 'resolved' &&
              (item.baselineKey === null || item.verification.status !== 'verified')
            )
          }))
      )
    })
    if (input.authorizedBy === 'mode_active' && needsVerification) {
      return { request: null, skipped: 'verification_required' }
    }

    const nowIso = isoUtc(input.nowMs)
    const cooldownMinutes = state.settings.injectCooldownMinutes

    if (cooldownMinutes > 0) {
      const lastAt = lastInjectAtOf(state.injectRequests, {
        goalKeys: proposal.goalKeys,
        proposalKey: proposal.key,
      })

      if (lastAt !== null && lastAt + cooldownMinutes * 60_000 > input.nowMs) {
        return { request: null, skipped: 'cooldown' }
      }
    }

    const day = utcDayKey(input.nowMs)
    // maxInjectsPerDay = 0 は無制限（daily limit を使わない）
    if (
      state.settings.maxInjectsPerDay > 0 &&
      state.injectRequests.filter((entry) => {
        const createdAt = parseIso(entry.createdAt)

        return createdAt !== null && utcDayKey(createdAt) === day
      }).length >= state.settings.maxInjectsPerDay
    ) {
      return { request: null, skipped: 'daily_limit' }
    }

    const request: LoopInjectRequest = {
      key: injectKeyOf(proposal.key, input.nowMs),
      proposalKey: proposal.key,
      goalKeys: [...proposal.goalKeys],
      // proposal 経由の inject は patrol ではない
      patrolGoalKey: null,
      decision: proposal.decision,
      authorizedBy: input.authorizedBy,
      authorizedAt: nowIso,
      status:
        needsVerification &&
        !(input.authorizedBy === 'human' && input.acknowledgeUnverified === true)
          ? 'awaiting_verification'
          : 'pending',
      requestId: injectKeyOf(proposal.key, input.nowMs),
      createdAt: nowIso,
      updatedAt: nowIso,
      attempts: 0,
      injectedAt: null,
      lastError: null,
      // delivery 前なので evidence はまだ未取得
      deliveredEvidenceKey: null,
      verificationAcknowledgedAt:
        needsVerification && input.acknowledgeUnverified === true ? nowIso : null,
    }
    if (state.injectRequests.length >= MAX_INJECTS_KEPT) {
      const dropIndex = state.injectRequests.findIndex((entry) => {
        return entry.status === 'injected' || entry.status === 'failed'
      })

      if (dropIndex < 0) {
        return { request: null, skipped: 'queue_full' }
      }

      state.injectRequests.splice(dropIndex, 1)
    }

    state.injectRequests.push(request)

    return { request, skipped: null }
  })
}

const STALE_EXHAUSTED_INJECT_MS = 3_600_000

// goal の定期巡査（patrol）の inject request を作る。proposal を経由しないので autoDispatch /
// proposal の decision / INJECTABLE_DECISIONS の制約はここでは検査しない。ただし mode=dry_run では
// 一切 request を作らない（patrol も autoDispatch の対象にしない：tick 側で settings.enabled / mode の
// gate を通る）。同じ goal の pending request があれば重ねない。cooldown / maxInjectsPerDay は
// proposal 経由と同じ枠を共有する（1 UTC 日の inject 量を人間の承認と巡査で取り分ける）
export async function enqueueGoalPatrolInject(dataDir: string, goalKey: string, nowMs: number) {
  return await updateLoopState<LoopInjectEnqueue>(dataDir, (state) => {
    if (state.settings.mode !== 'active') {
      throw loopError(
        'loop_mode_dry_run',
        'mode が dry_run の間は main 会話への inject を作りません（araya loop settings set --mode active / Discord の /loop settings set mode:active）',
      )
    }

    const goal = state.goals.find((entry) => {
      return entry.key === goalKey.trim()
    })

    if (goal === undefined) {
      throw loopError('loop_goal_not_found', `goal key ${goalKey} がありません`)
    }

    if (goal.status !== 'active') {
      return { request: null, skipped: 'goal_not_active' }
    }

    const sameGoal = state.injectRequests.filter((entry) => {
      return entry.patrolGoalKey === goal.key
    })

    // 止まった request を下で failed にする前に取り出す（failed にした時刻からは待ち直さない）
    const failedPatrols = sameGoal.filter((entry) => {
      return entry.status === 'failed'
    })

    // 上限まで試したまま pending に残った request（実行中の停止・ID 重複）は二度と取り出されない。
    // 実行中の配送を打ち切らないよう、更新が止まって十分経ったものだけ failed にする
    for (const entry of sameGoal) {
      if (
        entry.status === 'pending' &&
        !entry.startedAt &&
        entry.attempts >= MAX_INJECT_ATTEMPTS &&
        nowMs - (parseIso(entry.updatedAt) ?? 0) >= STALE_EXHAUSTED_INJECT_MS
      ) {
        entry.status = 'failed'
        entry.updatedAt = isoUtc(nowMs)
        entry.lastError = 'loop_inject_exhausted: 試行上限のまま完了が記録されませんでした'
      }
    }

    // 同じ goal への巡査が未完了のうちに重ねない（前回の巡査が pending のまま次回期限が来ない）
    if (
      sameGoal.some((entry) => {
        return entry.status === 'pending'
      })
    ) {
      return { request: null, skipped: 'already_pending' }
    }

    const nowIso = isoUtc(nowMs)
    const cooldownMinutes = state.settings.injectCooldownMinutes

    if (cooldownMinutes > 0) {
      const lastAt = lastInjectAtOf(state.injectRequests, { goalKeys: [goal.key] })

      if (lastAt !== null && lastAt + cooldownMinutes * 60_000 > nowMs) {
        return { request: null, skipped: 'cooldown' }
      }
    }

    const day = utcDayKey(nowMs)
    // maxInjectsPerDay = 0 は無制限（daily limit を使わない）
    if (
      state.settings.maxInjectsPerDay > 0 &&
      state.injectRequests.filter((entry) => {
        const createdAt = parseIso(entry.createdAt)

        return createdAt !== null && utcDayKey(createdAt) === day
      }).length >= state.settings.maxInjectsPerDay
    ) {
      return { request: null, skipped: 'daily_limit' }
    }

    // 呼び出し側が期限を判定してからここまでの間に、前の巡査が終わっていることがある
    if (
      (goal.lastPatrolAt !== null || failedPatrols.length > 0) &&
      !goalPatrolDue(goal, failedPatrols, state.settings, nowMs)
    ) {
      return { request: null, skipped: 'not_due' }
    }

    // patrol request は proposal を持たない（proposalKey は empty）。patrolGoalKey が対象 goal
    const request: LoopInjectRequest = {
      key: goalPatrolKeyOf(goal.key, nowMs),
      proposalKey: '',
      patrolGoalKey: goal.key,
      goalKeys: [goal.key],
      decision: 'noop',
      // 巡査は人間の review 期限と違って判断 run の提案ではなく schedule 由来。mode=active が
      // 承認したことになる（authorizedBy の既存の値だけで表す）
      authorizedBy: 'mode_active',
      authorizedAt: nowIso,
      status: 'pending',
      requestId: goalPatrolKeyOf(goal.key, nowMs),
      createdAt: nowIso,
      updatedAt: nowIso,
      attempts: 0,
      injectedAt: null,
      lastError: null,
      // delivery 前なので evidence はまだ未取得
      deliveredEvidenceKey: null,
      verificationAcknowledgedAt: null,
    }
    if (state.injectRequests.length >= MAX_INJECTS_KEPT) {
      const intervalMs = goalPatrolIntervalMs(state.settings)
      const dropIndex = state.injectRequests.findIndex((entry) => {
        // 次の期限を待っている巡査の失敗は落とさない。落とすと、その goal の巡査をすぐ作り直すので、
        // 枠が少ないときに、失敗する goal どうしで記録を落とし合って止まらなくなる
        return (
          entry.status === 'injected' ||
          (entry.status === 'failed' &&
            (entry.patrolGoalKey === null ||
              nowMs - (parseIso(entry.updatedAt) ?? 0) >= intervalMs))
        )
      })

      if (dropIndex < 0) {
        return { request: null, skipped: 'queue_full' }
      }

      state.injectRequests.splice(dropIndex, 1)
    }

    state.injectRequests.push(request)

    return { request, skipped: null }
  })
}

// patrol request の delivery 成功時に goal.lastPatrolAt を更新する（finishLoopInject の
// patrol 分岐から呼ぶ）。goal が無ければ黙って no-op（purge 済みの goal の request が残ることがある）。
// 失敗した delivery では更新しない（再 attempt が成功したときが基準時刻になる）
function markGoalPatrolDelivered(state: LoopState, goalKey: string, nowIso: string) {
  const goal = state.goals.find((entry) => {
    return entry.key === goalKey
  })

  if (goal !== undefined) {
    goal.lastPatrolAt = nowIso
  }
}

// pending を 1 件取り出して attempts を 1 増やす。取り出しと実行の間に crash しても
// attempts が MAX_INJECT_ATTEMPTS に達すれば二度と選ばれない（無限再試行をしない）。
// requestId は attempt を含まないまま据え置く: 同じ key での再 submit は Pi durable 側が 1 回に
// 束ねるので、同じ dispatch で main 会話を 2 度走らせない（retry 回数は attempts だけで数える）
export async function takePendingInject(
  dataDir: string,
  nowMs: number,
  // 実行中の request key。取り出した key は lock 内で加える
  running: Set<string> = new Set(),
  limit: number = DEFAULT_MAX_CONCURRENT_WORKERS,
) {
  return await updateLoopState(dataDir, (state) => {
    const candidate = nextQueued(state.injectRequests, running, limit)

    if (candidate === null) {
      return null
    }

    candidate.attempts += 1
    candidate.startedAt = isoUtc(nowMs)
    // 前の試行の停滞は引き継がない
    candidate.stall = null
    candidate.updatedAt = isoUtc(nowMs)
    running.add(candidate.key)

    return { ...candidate } satisfies LoopInjectRequest
  })
}

// 続いている停滞を inject request に残す。null は解消。
// 実行中でない request（人の回答の作業や、終わった試行）の分は残さず false を返す
export async function recordLoopInjectStall(
  dataDir: string,
  requestId: string,
  stall: LoopInjectStall | null,
  nowMs: number,
) {
  return await updateLoopState(dataDir, (state) => {
    const request = state.injectRequests.find((entry) => {
      return entry.requestId === requestId
    })

    if (!request?.startedAt) {
      return false
    }

    request.stall = stall
    request.updatedAt = isoUtc(nowMs)

    return true
  })
}

export type LoopInjectVerificationGate =
  | { status: 'ready'; request: LoopInjectRequest; proposal: LoopProposal }
  | { status: 'awaiting_verification'; request: LoopInjectRequest; proposal: LoopProposal }
  | { status: 'blocked'; request: LoopInjectRequest; proposal: LoopProposal | null }
  | { status: 'not_pending' }

function proposalContextGateStatus(context: LoopProposalContext) {
  if (
    context.questions.some((question) => {
      return (
        question.status === 'resolved' ||
        (question.status === 'stale' && question.statusReasonCode !== 'manual-review') ||
        question.items.some((item) => {
          return item.status === 'stale' && item.verification.status !== 'review_required'
        })
      )
    })
  ) {
    return 'blocked' as const
  }

  if (
    context.questions.some((question) => {
      return (
        question.status === 'stale' ||
        question.items.some((item) => {
          return item.status !== 'resolved' && item.verification.status !== 'verified'
        })
      )
    })
  ) {
    return 'awaiting_verification' as const
  }

  return 'ready' as const
}

// 実行しないと決めた request を保留にする。startedAt は実行中の作業 session がある印なので、取り出し時の値を消す
function holdInject(
  request: LoopInjectRequest,
  status: 'awaiting_verification' | 'blocked',
  nowMs: number,
) {
  request.status = status
  request.startedAt = null
  request.updatedAt = isoUtc(nowMs)
}

export async function gatePendingInjectOnProposalVerification(
  dataDir: string,
  input: {
    key: string
    context: LoopProposalContext
    expectedContext: LoopProposalContext
    nowMs: number
  },
) {
  return await updateLoopState<LoopInjectVerificationGate>(dataDir, (state) => {
    const request = state.injectRequests.find((entry) => {
      return entry.key === input.key
    })
    if (request === undefined || request.status !== 'pending') {
      return { status: 'not_pending' }
    }

    const proposal = approvedProposalOf(state.proposals, request)
    request.attempts = Math.max(0, request.attempts - 1)

    if (proposal === undefined || proposal.status !== 'open') {
      holdInject(request, 'blocked', input.nowMs)
      return {
        status: 'blocked',
        request: { ...request },
        proposal: proposal === undefined ? null : structuredClone(proposal),
      }
    }

    if (JSON.stringify(proposal.context) !== JSON.stringify(input.expectedContext)) {
      holdInject(request, 'awaiting_verification', input.nowMs)
      return {
        status: 'awaiting_verification',
        request: { ...request },
        proposal: structuredClone(proposal),
      }
    }

    proposal.context = input.context
    const status = proposalContextGateStatus(input.context)

    if (status === 'ready') {
      request.attempts += 1
      return {
        status: 'ready',
        request: { ...request },
        proposal: structuredClone(proposal),
      }
    }

    holdInject(request, status, input.nowMs)

    return {
      status,
      request: { ...request },
      proposal: structuredClone(proposal),
    }
  })
}

// ---- 判断待ちへの回答の Main 会話への配送（Issue #239）----

// 配送する回答を 1 件取り出し、lease の間ほかの runner に渡さない。試行回数を使い切ったまま
// lease が切れた回答（配送中の停止）は失敗にする（pending のままだと訂正の配送を止め続けるため）
export async function takePendingProposalAnswer(
  dataDir: string,
  nowMs: number,
  running: ReadonlySet<string> = new Set(),
) {
  return await updateLoopState<LoopProposalAnswer | null>(dataDir, (state) => {
    const answers = state.proposalAnswers ?? []

    settleInterruptedProposalAnswers(answers, nowMs, running)

    const candidate = deliverableProposalAnswersOf(answers, nowMs, running)[0]

    if (candidate === undefined) {
      return null
    }

    candidate.delivery.attempts += 1
    candidate.delivery.lastAttemptAt = isoUtc(nowMs)
    candidate.delivery.nextAttemptAt = isoUtc(nowMs + PROPOSAL_ANSWER_DELIVERY_LEASE_MS)

    return structuredClone(candidate)
  })
}

// 停止で打ち切った配送は失敗に数えず、次の起動ですぐ同じ requestId に繋ぎ直す
export async function releaseProposalAnswerDelivery(dataDir: string, answerId: string) {
  await updateLoopState(dataDir, (state) => {
    const answer = state.proposalAnswers?.find((candidate) => {
      return candidate.id === answerId
    })

    if (answer?.delivery.status === 'pending') {
      answer.delivery.attempts -= 1
      answer.delivery.nextAttemptAt = null
    }
  })
}

// 配送の結末を記録する。失敗は試行回数の上限まで、間隔をあけて同じ requestId で再試行する
export async function finishProposalAnswerDelivery(
  dataDir: string,
  answerId: string,
  result:
    | {
        ok: true
        nowMs: number
        responseItemId: string | null
        workOutcome?: LoopWorkOutcome
      }
    | { ok: false; nowMs: number; error: string },
) {
  return await updateLoopState<LoopProposalAnswer | null>(dataDir, (state) => {
    const answer = state.proposalAnswers?.find((candidate) => {
      return candidate.id === answerId
    })

    if (answer === undefined) {
      return null
    }

    if (answer.delivery.status !== 'pending') {
      return structuredClone(answer)
    }

    if (result.ok) {
      answer.delivery.status = 'delivered'
      answer.delivery.deliveredAt = isoUtc(result.nowMs)
      answer.delivery.nextAttemptAt = null
      answer.delivery.lastError = null
      answer.delivery.responseItemId = result.responseItemId
      answer.delivery.workOutcome = result.workOutcome ?? null
    } else {
      answer.delivery.lastError = result.error.slice(0, MAX_INJECT_ERROR_CHARS)

      if (answer.delivery.attempts >= MAX_PROPOSAL_ANSWER_DELIVERY_ATTEMPTS) {
        answer.delivery.status = 'failed'
        answer.delivery.nextAttemptAt = null
      } else {
        answer.delivery.nextAttemptAt = isoUtc(
          result.nowMs + proposalAnswerRetryDelayMs(answer.delivery.attempts),
        )
      }
    }

    return structuredClone(answer)
  })
}

// inject の結末。delivery が届いた proposal は open のまま残さない（spec の「proposal の auto resolve
// と inject の対応」）。open のまま残すと 再提醒が走り、判断 run に「未完了の pending」として見えて
// WAIT を繰り返し、期限で expired になる。対応は inject request（proposalKey・injectedAt）で追う。
export type LoopInjectFinish = {
  request: LoopInjectRequest
  proposalResolved: boolean
}

export async function finishLoopInject(
  dataDir: string,
  key: string,
  input: {
    ok: boolean
    nowMs: number
    error?: string
    workOutcome?: LoopWorkOutcome
    workEvidence?: LoopWorkEvidencePayload
    modelUsage?: LoopModelUsage | null
  },
) {
  return await updateLoopState<LoopInjectFinish>(dataDir, (state) => {
    const request = state.injectRequests.find((entry) => {
      return entry.key === key
    })

    if (request === undefined) {
      throw loopError('loop_inject_not_found', `inject request ${key} がありません`)
    }

    const nowIso = isoUtc(input.nowMs)
    request.updatedAt = nowIso
    // 停滞は実行中の状態なので、試行が終わったら残さない
    request.stall = null
    request.attempts = Math.max(1, request.attempts)
    let proposalResolved = false

    if (input.ok) {
      request.status = 'injected'
      request.injectedAt = nowIso
      // startedAt を消す前に完了の根拠を作る。worker の結末が無い場合は根拠なし（成功とは言わない）
      const evidencePayload = input.workEvidence ?? {
        target: { kind: 'unknown', reason: 'worker did not provide a target' },
        verification: { status: 'unknown', reason: 'worker did not provide verification' },
        reportRef: null,
      }
      const workOutcome =
        input.workOutcome === 'completed' &&
        (evidencePayload.target.kind === 'unknown' ||
          evidencePayload.verification.status !== 'passed' ||
          evidencePayload.reportRef === null)
          ? evidencePayload.verification.status === 'failed'
            ? 'failed'
            : 'unknown'
          : input.workOutcome
      request.workEvidence =
        input.workOutcome === undefined
          ? null
          : {
              outcome: workOutcome ?? 'unknown',
              startedAt: request.startedAt ?? null,
              finishedAt: nowIso,
              durationMs:
                request.startedAt === null || request.startedAt === undefined
                  ? null
                  : Date.parse(nowIso) - Date.parse(request.startedAt),
              attempts: request.attempts,
              delivery: 'worker',
              ...evidencePayload,
              modelUsage: input.modelUsage ?? null,
            }
      request.startedAt = null
      request.workOutcome = workOutcome ?? null
      request.lastError = null
      // delivery の時点で届いていた最新の観測 occurrence を記録する。以後の snapshot と比較して
      // delivery 後の effect を evidence にする（観測がまだ無い request は null のまま「未取得」）
      request.deliveredEvidenceKey = deliveredEvidenceKeyOf(state, input.nowMs)

      // patrol request は goal の巡査基準時刻を進める（delivery が届いたときに「巡査済み」となる）
      if (request.patrolGoalKey !== null) {
        markGoalPatrolDelivered(state, request.patrolGoalKey, nowIso)
      }

      // 作業中に同じ key で作り直された提案も、同じ案件として閉じる。最新の提案が閉じていれば何もしない。
      // 人間が `loop dispatch` で同じ案件を承認し直すと新しい open proposal としてやり直せる
      const proposal = latestProposalOf(state.proposals, request.proposalKey)

      if (proposal?.status === 'open') {
        proposal.status = 'resolved'
        proposal.updatedAt = nowIso
        proposal.closure = {
          at: nowIso,
          by: 'inject_delivered',
          reason: `inject request ${request.key} が main 会話へ届いた`,
        }
        proposalResolved = true
      }
    } else {
      // attempts が上限に達していれば pending に戻さない（CLI で新しい承認を作り直せる）
      request.status = request.attempts >= MAX_INJECT_ATTEMPTS ? 'failed' : 'pending'
      request.workEvidence = null
      request.startedAt = null
      request.lastError = (input.error ?? 'inject 失敗').slice(0, MAX_INJECT_ERROR_CHARS)
      request.injectedAt = null
    }

    return {
      request: { ...request } satisfies LoopInjectRequest,
      proposalResolved,
    } satisfies LoopInjectFinish
  })
}

// ---- delivery 後の effect evidence（Issue #10 acceptance 5）----
// state.json の inject request と loop.observations だけから決定的に計算する pure function。
// Goal の完結は評価しない（「Goal を自動完結させない」）。delivery 後の open list の変化を事実として出すだけ
// で、title などの external text は扱わない。closed / opened は open list の membership 変化のことで、
// merged や人間による close だと断定しない
function sortedEvidenceNumbers(values: Iterable<string>) {
  const numbers: number[] = []

  for (const value of values) {
    const parsed = Number(value)

    if (!Number.isInteger(parsed) || parsed < 0) {
      continue
    }

    if (!numbers.includes(parsed)) {
      numbers.push(parsed)
    }
  }

  return numbers
    .sort((left, right) => {
      return left - right
    })
    .map((entry) => {
      return String(entry)
    })
}

function closedNumbers(before: readonly string[], after: readonly string[]) {
  const afterSet = new Set(after)

  return sortedEvidenceNumbers(
    before.filter((entry) => {
      return !afterSet.has(entry)
    }),
  )
}

function openedNumbers(before: readonly string[], after: readonly string[]) {
  const beforeSet = new Set(before)

  return sortedEvidenceNumbers(
    after.filter((entry) => {
      return !beforeSet.has(entry)
    }),
  )
}

// 比較の side に使う repo snapshot。観測に gap がある repo（fingerprint null）は比較しない
function snapshotRepoOf(snapshot: LoopObservationSnapshot | undefined, repo: string) {
  if (snapshot === undefined) {
    return undefined
  }

  const found = snapshot.repos.find((entry) => {
    return entry.repo === repo
  })

  return found !== undefined &&
    found.fingerprint !== null &&
    found.openIssues !== null &&
    found.openPrs !== null &&
    found.draftPrs !== null
    ? found
    : undefined
}

// delivery 以前に届いた snapshot（before）と、delivery 以降に観測れた最新の snapshot（after）
function evidenceSidesOf(state: LoopState, delivery: LoopInjectRequest, nowMs: number) {
  const injectedAt = parseIso(delivery.injectedAt) ?? 0
  // before は injectedAt までに届いた snapshot でなければならない。deliveredEvidenceKey が delivery 後の
  // snapshot を指している state（手で直した file など）では before 未取得として、delivery 後同士の差を
  // delivery 前後の差として出さない
  let after: LoopObservationSnapshot | undefined
  let afterAt = Number.NEGATIVE_INFINITY

  for (const snapshot of state.loop.observations) {
    const observedAt = parseIso(snapshot.observedAt)

    // 時刻を読めない snapshot、delivery までに届いた snapshot、観測に repo が無い snapshot は side にしない
    if (
      observedAt === null ||
      observedAt <= injectedAt ||
      observedAt > nowMs ||
      snapshot.repos.length === 0
    ) {
      continue
    }

    // after は delivery 以降で一番新しい観測（delivery 直後の 1 回だけ見て打ち切らない。
    // 修正が数 occurrence 後に効いた場合も goal への効果として見える）。配列順ではなく observedAt の最大で選ぶ
    if (observedAt > afterAt) {
      after = snapshot
      afterAt = observedAt
    }
  }

  return {
    before:
      delivery.deliveredEvidenceKey === null
        ? undefined
        : state.loop.observations.find((entry) => {
            if (entry.occurrenceKey !== delivery.deliveredEvidenceKey) {
              return false
            }

            const observedAt = parseIso(entry.observedAt)

            return observedAt !== null && observedAt <= injectedAt
          }),
    after,
  }
}

function evidenceDeltaOf(
  before: LoopObservationSnapshot | undefined,
  after: LoopObservationSnapshot | undefined,
  repo: string,
) {
  const beforeRepo = snapshotRepoOf(before, repo)
  const afterRepo = snapshotRepoOf(after, repo)

  // どちらかの side でこの repo が観測できていなければ比較できない（key を空にして比較なしと示す）
  if (beforeRepo === undefined || afterRepo === undefined) {
    return {
      repo,
      closedIssues: [],
      closedPrs: [],
      mergedPrs: [],
      unclassifiedPrs: [],
      openedIssues: [],
      openedPrs: [],
      beforeKey: '',
      afterKey: '',
    } satisfies LoopGoalEvidenceDelta
  }

  const closedPrs = closedNumbers(beforeRepo.prNumbers, afterRepo.prNumbers)
  // after snapshot に closed PR list が取れていない（legacy / gap）場合は区別しない
  const mergedPrs =
    afterRepo.mergedPrNumbers === undefined
      ? []
      : closedPrs.filter((number) => {
          return afterRepo.mergedPrNumbers?.includes(number) === true
        })
  return {
    repo,
    closedIssues: closedNumbers(beforeRepo.issueNumbers, afterRepo.issueNumbers),
    closedPrs,
    mergedPrs,
    unclassifiedPrs: closedPrs.filter((number) => {
      return !mergedPrs.includes(number) && afterRepo.closedPrNumbers?.includes(number) !== true
    }),
    openedIssues: openedNumbers(beforeRepo.issueNumbers, afterRepo.issueNumbers),
    openedPrs: openedNumbers(beforeRepo.prNumbers, afterRepo.prNumbers),
    beforeKey: before === undefined ? '' : before.occurrenceKey,
    afterKey: after === undefined ? '' : after.occurrenceKey,
  } satisfies LoopGoalEvidenceDelta
}

function githubReposOfScope(scope: readonly string[]) {
  const repos: string[] = []

  for (const entry of scope) {
    const matched = GITHUB_SCOPE_PATTERN.exec(entry)
    const repo = matched === null ? undefined : matched[1]

    if (typeof repo === 'string' && !repos.includes(repo)) {
      repos.push(repo)
    }
  }

  return repos
}

// goal ごとに delivery（inject）の前後の観測差を並べる。retired goal も出す（retire が妥当だったかを
// delivery 後の open list で確かめるのがこの evidence の目的なので、status で filter しない）
export function goalEvidenceOf(state: LoopState, nowMs: number) {
  const injected = state.injectRequests
    .filter((request) => {
      return request.status === 'injected' && request.injectedAt !== null
    })
    // 「直近の delivery」は injectedAt の新しい順（state の配列は作成順なので、delivery 順とは限らない）
    .slice()
    .sort((left, right) => {
      return (parseIso(left.injectedAt) ?? 0) - (parseIso(right.injectedAt) ?? 0)
    })
  const evidence: LoopGoalEvidence[] = []

  for (const goal of state.goals) {
    const repos = githubReposOfScope(goal.scope)

    if (repos.length === 0) {
      continue
    }

    const deliveries = injected
      .filter((request) => {
        return request.goalKeys.includes(goal.key)
      })
      .slice(-MAX_GOAL_EVIDENCE_DELIVERIES)
      .map((request) => {
        const sides = evidenceSidesOf(state, request, nowMs)
        const delta: LoopGoalEvidenceDelta[] = []

        for (const repo of repos) {
          const entry = evidenceDeltaOf(sides.before, sides.after, repo)

          // 比較できた repo だけ並べる（open list の変化がなければ delta は empty のまま「変化なし」で出る）
          if (entry.beforeKey !== '' && entry.afterKey !== '') {
            delta.push(entry)
          }
        }

        return {
          injectKey: request.key,
          proposalKey: request.proposalKey,
          decision: request.decision,
          injectedAt: request.injectedAt ?? '',
          deliveredEvidenceKey: request.deliveredEvidenceKey,
          delta,
        } satisfies LoopGoalEvidenceDelivery
      })

    if (deliveries.length === 0) {
      continue
    }

    evidence.push({ goalKey: goal.key, deliveries })
  }

  return evidence
}

// delivery の時点で届いていた observation snapshot の occurrence key（無ければ null）
function deliveredEvidenceKeyOf(state: LoopState, nowMs: number) {
  let chosen: { occurrenceKey: string; observedAt: number } | null = null

  for (const snapshot of state.loop.observations) {
    const observedAt = parseIso(snapshot.observedAt)

    if (observedAt === null || observedAt > nowMs) {
      continue
    }

    if (chosen === null || observedAt >= chosen.observedAt) {
      chosen = { occurrenceKey: snapshot.occurrenceKey, observedAt }
    }
  }

  return chosen === null ? null : chosen.occurrenceKey
}

// digest を送った時刻を記録（1 UTC 日 1 回の抑止）
export async function recordLoopDigest(dataDir: string, nowMs: number) {
  return await updateLoopState(dataDir, (state) => {
    state.loop.lastDigestAt = isoUtc(nowMs)

    return utcDayKey(nowMs)
  })
}

function activePreferenceOf(state: LoopState, id: string) {
  const preference = activePreferencesOf(state.preferences).find((candidate) => {
    return candidate.id === id
  })

  if (preference === undefined) {
    throw loopError('loop_preference_not_found', `使っている好みに ${id} はありません`)
  }

  return preference
}

// 保持の上限を超えた分は、早く終わったものから消す。使っている好みは消さない
function keptPreferencesOf(preferences: readonly LoopPreference[]) {
  const dropped = new Set(
    preferences
      .flatMap(({ id, endedAt }) => {
        return endedAt === null ? [] : [{ id, endedAt }]
      })
      .toSorted((left, right) => {
        return left.endedAt.localeCompare(right.endedAt)
      })
      .slice(0, Math.max(0, preferences.length - MAX_PREFERENCES_KEPT))
      .map(({ id }) => {
        return id
      }),
  )

  return preferences.filter(({ id }) => {
    return !dropped.has(id)
  })
}

// 好みを登録する。supersedes を渡すと、その好みを使うのをやめて置き換える
export async function recordPreference(
  dataDir: string,
  input: { text: string; source: string; supersedes: string | null },
  nowMs = Date.now(),
) {
  return await updateLoopState(dataDir, (state) => {
    const preference = {
      id: `pref-${randomBytes(4).toString('hex')}`,
      text: preferenceTextOf('text', input.text),
      source: preferenceTextOf('source', input.source),
      supersedes: input.supersedes,
      createdAt: isoUtc(nowMs),
      endedAt: null,
      retireReason: null,
    } satisfies LoopPreference

    if (input.supersedes !== null) {
      activePreferenceOf(state, input.supersedes).endedAt = preference.createdAt
    }

    if (activePreferencesOf(state.preferences).length >= MAX_ACTIVE_PREFERENCES) {
      throw loopError(
        'loop_preference_limit',
        `使う好みは最大 ${MAX_ACTIVE_PREFERENCES} 件です。使わないものを取り下げてください`,
      )
    }

    state.preferences = keptPreferencesOf([...(state.preferences ?? []), preference])

    return preference
  })
}

export async function retirePreference(
  dataDir: string,
  id: string,
  reason: string,
  nowMs = Date.now(),
) {
  return await updateLoopState(dataDir, (state) => {
    const preference = activePreferenceOf(state, id)
    preference.retireReason = preferenceTextOf('reason', reason)
    preference.endedAt = isoUtc(nowMs)

    return preference
  })
}
