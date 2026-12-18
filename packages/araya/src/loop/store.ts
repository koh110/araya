// loop の durable な state（<dataDir>/loop/state.json）の read / write。
// 旧 `hoot/` directory の state file（version 7 以前）は新 path が無い時に読み、
// loop host 起動時の migrateLegacyLoopState が新 path へ永続化する。
// 書くのは Discord bot process と `araya loop` CLI。両者が同時に動くので proper-lockfile で
// read-modify-write を直列化する。壊れた JSON は復旧せず誤り（人間が直す）。

import { createRequire } from 'node:module'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

import {
  DEFAULT_NOTIFY_DECISIONS,
  DIGEST_HOUR_UTC_MAX,
  DIGEST_HOUR_UTC_MIN,
  GOAL_PATROL_MINUTES_MAX,
  GOAL_PATROL_MINUTES_MIN,
  GOAL_REVIEW_DAYS_MAX,
  GOAL_REVIEW_DAYS_MIN,
  LOOP_DECISIONS,
  LOOP_STATE_VERSION,
  LOOP_STATE_VERSION_GOAL_PATROL_HOURS,
  LOOP_STATE_VERSION_INJECT,
  LOOP_STATE_VERSION_PRE_GOAL_PATROL,
  LOOP_STATE_VERSION_PRE_LOOP_KEY_PREFIX,
  LOOP_STATE_VERSION_PRE_PROPOSAL_CONTEXT,
  GITHUB_SCOPE_PATTERN,
  LOOP_STATE_VERSION_PRE_CONVERSATION_READ,
  LOOP_STATE_VERSION_PRE_OBSERVATION_EVIDENCE,
  INJECTABLE_DECISIONS,
  INJECT_COOLDOWN_MINUTES_MAX,
  INJECT_COOLDOWN_MINUTES_MIN,
  MAX_GOALS,
  MAX_GOAL_EVIDENCE_DELIVERIES,
  MAX_INJECTS_KEPT,
  MAX_INJECTS_PER_DAY_MAX,
  MAX_INJECTS_PER_DAY_MIN,
  MAX_INJECT_ATTEMPTS,
  MAX_INJECT_ERROR_CHARS,
  MAX_OPEN_PROPOSALS,
  MAX_PROPOSALS_KEPT,
  MAX_PROPOSAL_EVIDENCE_KEYS,
  MAX_PROPOSAL_CONTEXT_TEXT_CHARS,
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
  goalPatrolKeyOf,
  loopError,
  injectKeyOf,
  isLoopStateShape,
  isLoopStateShapeV1,
  isLoopStateShapeV2,
  isLoopStateShapeV3,
  isLoopStateShapeV4,
  isLoopStateShapeV5,
  isLoopStateShapeV6,
  isLoopStateShapeV7,
  isLoopStateShapeV8,
  isLoopStateShapeV9,
  isLoopProposalExpired,
  isLoopProposalPending,
  isObservationsShape,
  isOccurrenceKey,
  isSettingsShapeV1,
  reviewPassed,
  utcDayKey,
  EMPTY_CONVERSATION_READS,
  type LoopDecision,
  type LoopGoal,
  type LoopGoalEvidence,
  type LoopGoalEvidenceDelta,
  type LoopGoalEvidenceDelivery,
  type LoopGoalInput,
  type LoopObservationSnapshot,
  type LoopInjectAuthorizer,
  type LoopInjectRequest,
  type LoopProposal,
  type LoopProposalContext,
  type LoopProposalV8,
  type LoopRun,
  type LoopSettings,
  type LoopState,
  type LoopStateV1,
  type LoopStateV2,
  type LoopStateV3,
  type LoopStateV4,
  type LoopStateV5,
  type LoopStateV6,
  type LoopStateV7,
  type LoopStateV8,
  defaultSettings,
  defaultState,
  isoUtc,
  normalizeGoalInput,
  parseIso,
} from './model.ts'

type Lockfile = {
  lock: (target: string, options: Record<string, unknown>) => Promise<() => Promise<void>>
}

const properLockfile: Lockfile = createRequire(import.meta.url)('proper-lockfile')

const LOOP_LOCK_STALE_MS = 30_000

export function loopDirectory(dataDir: string) {
  return path.join(dataDir, 'loop')
}

export function loopStateFilePath(dataDir: string) {
  return path.join(loopDirectory(dataDir), 'state.json')
}

// 旧 `hoot/` directory の state file（version 7 以前）。新 path が無い時に readLoopState が
// 読み、loop host 起動時の migrateLegacyLoopState が新 path へ永続化する
function legacyLoopStateFilePath(dataDir: string) {
  return path.join(dataDir, 'hoot', 'state.json')
}

function isEnoent(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

export async function readLoopState(dataDir: string): Promise<LoopState> {
  const filePath = loopStateFilePath(dataDir)
  let text: string

  try {
    text = await fs.readFile(filePath, 'utf8')
  } catch (error) {
    if (!isEnoent(error)) {
      throw error
    }

    // 新 path に file が無い時だけ旧 `hoot/` path を読む。どちらも無ければ defaultState()
    try {
      text = await fs.readFile(legacyLoopStateFilePath(dataDir), 'utf8')
    } catch (legacyError) {
      if (isEnoent(legacyError)) {
        return defaultState()
      }

      throw legacyError
    }
  }

  let value: unknown

  try {
    value = JSON.parse(text)
  } catch {
    throw loopError('loop_state_invalid', `${filePath} は有効な JSON ではありません`)
  }

  return migrateStateValue(value, filePath)
}

const MAX_LOOP_STATE_JSON_BYTES = 5 * 1024 * 1024

export type LoopStateJsonSnapshot = { json: string; revision: string }

function serializeLoopStateJson(state: LoopState): string {
  return `${JSON.stringify(state, null, 2)}\n`
}

function loopStateJsonRevision(json: string): string {
  return createHash('sha256').update(json, 'utf8').digest('hex')
}

export async function readLoopStateJson(dataDir: string): Promise<LoopStateJsonSnapshot> {
  const json = serializeLoopStateJson(await readLoopState(dataDir))
  if (Buffer.byteLength(json, 'utf8') > MAX_LOOP_STATE_JSON_BYTES) {
    throw loopError('loop_state_invalid', 'Loop state JSON が5 MiBを超えています')
  }
  return { json, revision: loopStateJsonRevision(json) }
}

export async function replaceLoopStateJson(
  dataDir: string,
  json: string,
  expectedRevision: string,
): Promise<LoopStateJsonSnapshot> {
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
    const currentJson = serializeLoopStateJson(state)
    if (loopStateJsonRevision(currentJson) !== expectedRevision) {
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
    return { json: savedJson, revision: loopStateJsonRevision(savedJson) }
  })
}

// 読み上げた state を現行 version 10 へ寄せる（書かない）。次の updateLoopState で v10 で保存される。
// 旧 `hoot/` path からの読みも同じ chain を通る（v7 の `hoot:` prefix key を `loop:` へ正規化する）
function migrateStateValue(value: unknown, filePath: string): LoopState {
  if (isLoopStateShape(value)) {
    return normalizeExpiredProposalStatuses(value)
  }

  if (isLoopStateShapeV9(value)) {
    return normalizeExpiredProposalStatuses({ ...value, version: LOOP_STATE_VERSION })
  }

  if (isLoopStateShapeV8(value)) {
    return migrateStateV8(value)
  }

  // version 7 の file は v8・v9・v10 へ寄せる（書かない）。次の updateLoopState で v10 で保存される
  if (isLoopStateShapeV7(value)) {
    return migrateStateV8(migrateStateV7(value))
  }

  // version 6 の file は v7・v8・v9・v10 へ寄せる（書かない）。
  if (isLoopStateShapeV6(value)) {
    return migrateStateV8(migrateStateV7(migrateStateV6(value)))
  }

  // version 5 の file は v6・v7・v8・v9・v10 へ寄せる（書かない）。
  if (isLoopStateShapeV5(value)) {
    return migrateStateV8(migrateStateV7(migrateStateV6(migrateStateV5(value))))
  }

  // version 4 の file は v5・v6・v7・v8・v9・v10 へ寄せる（書かない）。
  if (isLoopStateShapeV4(value)) {
    return migrateStateV8(migrateStateV7(migrateStateV6(migrateStateV5(migrateStateV4(value)))))
  }

  // version 3 の file は v4・v5・v6・v7・v8・v9・v10 に寄せる（書かない）。
  if (isLoopStateShapeV3(value)) {
    return migrateStateV8(
      migrateStateV7(migrateStateV6(migrateStateV5(migrateStateV4(migrateStateV3(value))))),
    )
  }

  // version 2 の file は v3・v4・v5・v6・v7・v8・v9・v10 に寄せる
  if (isLoopStateShapeV2(value)) {
    return migrateStateV8(
      migrateStateV7(
        migrateStateV6(migrateStateV5(migrateStateV4(migrateStateV3(migrateStateV2(value))))),
      ),
    )
  }

  // version 1 は v2・v3・v4・v5・v6・v7・v8・v9・v10 に寄せる
  if (isLoopStateShapeV1(value) && isSettingsShapeV1(value.settings)) {
    return migrateStateV8(
      migrateStateV7(
        migrateStateV6(
          migrateStateV5(
            migrateStateV4(migrateStateV3(migrateStateV2(migrateStateV1(value, Date.now())))),
          ),
        ),
      ),
    )
  }

  throw loopError('loop_state_invalid', `${filePath} が loop state の形ではありません`)
}

function synchronizeProposalStatuses(state: LoopState): void {
  // 人間が state JSON の編集で全質問を stale にした場合、親 proposal も open のまま残さない。
  // 通常の Loop read では再導出せず、upsert が明示的な再提案を作れる余地を保つ。
  for (const proposal of state.proposals) {
    const questions = proposal.context.questions
    if (
      proposal.status !== 'open' ||
      questions.length === 0 ||
      questions.some((question) => question.status === 'active')
    ) {
      continue
    }

    proposal.status = questions.every((question) => question.status === 'resolved')
      ? 'resolved'
      : 'archived'
  }
}

// version 3 -> 4。conversationRead の settings と run の参照記録が無くても読めるようにする
// loop.observations と inject の deliveredEvidenceKey は migrateStateV4 で埋める
function normalizeExpiredProposalStatuses(state: LoopState): LoopState {
  let changed = false
  const proposals = state.proposals.map((proposal) => {
    const status: unknown = proposal.status
    if (status !== 'expired') return proposal
    changed = true
    return { ...proposal, status: 'open' as const }
  })
  return changed ? { ...state, proposals } : state
}

function migrateStateV3(state: LoopStateV3): LoopStateV4 {
  const conversationRead: unknown = Reflect.get(state.settings, 'conversationRead')

  return {
    version: LOOP_STATE_VERSION_PRE_OBSERVATION_EVIDENCE,
    settings: {
      ...state.settings,
      conversationRead:
        typeof conversationRead === 'boolean'
          ? conversationRead
          : defaultSettings().conversationRead,
    },
    goals: state.goals,
    loop: state.loop,
    runs: state.runs.map((run) => {
      return { ...run, conversationReads: { ...EMPTY_CONVERSATION_READS } }
    }),
    proposals: state.proposals,
    injectRequests: state.injectRequests,
  }
}

// version 4 -> 5。observation snapshot の list と inject の evidence key を埋める。
// 無い field は empty / null で埋めるが、値が壊れている field（observations に array 以外や
// 形が合わない snapshot が入っている file など）は migration で直さず loop_state_invalid にする
function migrateStateV4(state: LoopStateV4): LoopStateV5 {
  const rawObservations: unknown = Reflect.get(state.loop, 'observations')
  // まだ無い file は empty。入っている file は形の検査を通るものだけ使う
  const observations = rawObservations === undefined ? [] : rawObservations

  if (!isObservationsShape(observations)) {
    throw loopError(
      'loop_state_invalid',
      'loop.observations が observation snapshot の形ではありません（state file を直してください）',
    )
  }

  return {
    ...state,
    version: LOOP_STATE_VERSION_PRE_GOAL_PATROL,
    loop: {
      ...state.loop,
      observations,
    },
    injectRequests: state.injectRequests.map((request) => {
      const evidenceKey: unknown = Reflect.get(request, 'deliveredEvidenceKey')

      if (evidenceKey !== undefined && evidenceKey !== null && !isOccurrenceKey(evidenceKey)) {
        throw loopError(
          'loop_state_invalid',
          `inject request ${request.key} の deliveredEvidenceKey が壊れています`,
        )
      }

      return {
        ...request,
        deliveredEvidenceKey: typeof evidenceKey === 'string' ? evidenceKey : null,
      }
    }),
  } satisfies LoopStateV5
}

// version 5 -> 6。goal の定期巡査（goal.lastPatrolAt）と inject request の patrolGoalKey を追加する。
// 既存の request は proposal 経由なので patrolGoalKey は null。一度も巡査していない goal の
// lastPatrolAt は null のまま（巡査の基準は updatedAt から数えるため、migration 時点で時刻を埋めない）
function migrateStateV5(state: LoopStateV5): LoopStateV6 {
  return {
    ...state,
    version: LOOP_STATE_VERSION_GOAL_PATROL_HOURS,
    settings: {
      ...state.settings,
      goalPatrolHours: DEFAULT_GOAL_PATROL_HOURS_V6,
    },
    goals: state.goals.map((goal) => {
      return { ...goal, lastPatrolAt: null }
    }),
    injectRequests: state.injectRequests.map((request) => {
      return { ...request, patrolGoalKey: null }
    }),
  }
}

// version 7 -> 8。occurrence key の prefix を旧 `hoot:` から `loop:` へ正規化する。
// inject request の key（`hoot-inject:` / `hoot-patrol:`）は書き換えない——restart をまたぐ
// dedupe の連続性を壊さないため。旧 file は migration 後も旧 path に残る（rollback 用の backup）
function loopOccurrenceKeyOf(key: string) {
  return key.startsWith('hoot:') ? `loop:${key.slice('hoot:'.length)}` : key
}

function migrateProposalV8(proposal: LoopProposalV8): LoopProposal {
  if (proposal.context !== undefined) {
    return { ...proposal, context: proposal.context }
  }

  const createdAtMs = parseIso(proposal.createdAt)
  if (createdAtMs === null) {
    throw loopError(
      'loop_state_invalid',
      `proposal ${proposal.key} の createdAt が migration に使える時刻ではありません`,
    )
  }

  const observedAt = isoUtc(createdAtMs)
  const question =
    proposal.reason.trim().slice(0, MAX_PROPOSAL_CONTEXT_TEXT_CHARS) || '旧形式の proposal'

  return {
    ...proposal,
    status: proposal.status === 'resolved' ? 'resolved' : 'open',
    context: {
      observedAt,
      checkedAt: observedAt,
      questions: [
        {
          question,
          items: [],
          choices: [],
          ask: '旧形式の proposal に判断情報がありません。現在の状態を確認した新しい proposal を作成してください。',
          recommendation: null,
          status: 'stale',
          statusReason: '旧形式の state に構造化された判断文脈がないため stale としました',
        },
      ],
    },
  }
}

// version 8 -> 10。旧 proposal を stale な判断文脈へ移し、open のまま再提醒しない。
function migrateStateV8(state: LoopStateV8): LoopState {
  return {
    ...state,
    version: LOOP_STATE_VERSION,
    proposals: state.proposals.map(migrateProposalV8),
  }
}

function migrateStateV7(state: LoopStateV7): LoopStateV8 {
  return {
    ...state,
    version: LOOP_STATE_VERSION_PRE_PROPOSAL_CONTEXT,
    runs: state.runs.map((run) => {
      return {
        ...run,
        occurrenceKey: loopOccurrenceKeyOf(run.occurrenceKey),
      }
    }),
    proposals: state.proposals.map((proposal) => {
      return {
        ...proposal,
        evidenceOccurrenceKeys: proposal.evidenceOccurrenceKeys.map(loopOccurrenceKeyOf),
      }
    }),
    loop: {
      ...state.loop,
      observations: state.loop.observations.map((entry) => {
        return {
          ...entry,
          occurrenceKey: loopOccurrenceKeyOf(entry.occurrenceKey),
        }
      }),
    },
    injectRequests: state.injectRequests.map((request) => {
      return {
        ...request,
        deliveredEvidenceKey:
          request.deliveredEvidenceKey === null
            ? null
            : loopOccurrenceKeyOf(request.deliveredEvidenceKey),
      }
    }),
  }
}

// version 6 -> 7。goalPatrolHours（整数時間）を goalPatrolMinutes（整数分）に分単位へ寄せる。
// 巡査間隔の単位を tickMinutes と揃えるため。値の数は同じ（1h = 60 分）なので意味は変わらない
function migrateStateV6(state: LoopStateV6): LoopStateV7 {
  const { goalPatrolHours, ...settings } = state.settings
  return {
    ...state,
    version: LOOP_STATE_VERSION_PRE_LOOP_KEY_PREFIX,
    settings: {
      ...settings,
      goalPatrolMinutes: goalPatrolHours * 60,
    },
  }
}

// version 2 -> 3。inject 用の settings が無ければ既定を埋める。時刻から値を作らないので read ごとに動かない
// 返す型は v3 の形（conversationRead と conversationReads は migrateStateV3 で埋める）
function migrateStateV2(state: LoopStateV2): LoopStateV3 {
  const defaults = defaultSettings()
  const autoDispatch: unknown = Reflect.get(state.settings, 'autoDispatch')
  const maxInjectsPerDay: unknown = Reflect.get(state.settings, 'maxInjectsPerDay')
  const injectCooldownMinutes: unknown = Reflect.get(state.settings, 'injectCooldownMinutes')

  return {
    version: LOOP_STATE_VERSION_PRE_CONVERSATION_READ,
    settings: {
      ...defaults,
      ...state.settings,
      autoDispatch: typeof autoDispatch === 'boolean' ? autoDispatch : defaults.autoDispatch,
      maxInjectsPerDay:
        typeof maxInjectsPerDay === 'number' && Number.isInteger(maxInjectsPerDay)
          ? maxInjectsPerDay
          : defaults.maxInjectsPerDay,
      injectCooldownMinutes:
        typeof injectCooldownMinutes === 'number' && Number.isInteger(injectCooldownMinutes)
          ? injectCooldownMinutes
          : defaults.injectCooldownMinutes,
    },
    goals: state.goals,
    loop: state.loop,
    runs: state.runs,
    proposals: state.proposals,
    injectRequests: [],
  }
}

function migrateStateV1(state: LoopStateV1, nowMs: number): LoopStateV2 {
  // v1 の run には conversationReads が無い。isRunShapeV3 で通る（v4 への埋めは migrateStateV3）
  const settings = defaultSettings()
  settings.enabled = state.settings.enabled
  settings.mode = state.settings.mode
  settings.tickMinutes = state.settings.tickMinutes
  settings.maxRunsPerDay = state.settings.maxRunsPerDay

  // v1 の notifyNoop は notifyDecisions の noop 1 本として引き継ぐ（無い場合は既定のまま）
  settings.notifyDecisions =
    state.settings.notifyNoop === true
      ? [...DEFAULT_NOTIFY_DECISIONS, 'noop' satisfies LoopDecision]
      : [...DEFAULT_NOTIFY_DECISIONS]

  return {
    version: LOOP_STATE_VERSION_INJECT,
    settings,
    goals: state.goals.map((goal) => {
      return { ...goal, reviewAt: migratedReviewAt(state, goal, settings.goalReviewDays, nowMs) }
    }),
    loop: {
      ...state.loop,
      lastModelRunAt: state.loop.lastRunAt,
      lastDigestAt: null,
      conversationRuns: 0,
      goalFingerprints: {},
    },
    runs: state.runs.map((run) => {
      return { ...run, source: 'model' as const }
    }),
    proposals: [],
  }
}

// review 期限の無い version からの migration。基準は file 内容から決める（read のたびに期限が前進しないため）
// v1 の loop.lastRunAt と goal.updatedAt の新しい方 + goalReviewDays。どちらも読めなければ read 時点の now
function migratedReviewAt(
  state: LoopStateV1,
  goal: Omit<LoopGoal, 'reviewAt' | 'lastPatrolAt'>,
  defaultDays: number,
  nowMs: number,
) {
  if (defaultDays === 0) {
    return null
  }

  const anchors = [parseIso(state.loop.lastRunAt), parseIso(goal.updatedAt)].filter((entry) => {
    return entry !== null
  })
  const anchorMs = anchors.length === 0 ? nowMs : Math.max(...anchors)

  return isoUtc(anchorMs + defaultDays * 86_400_000)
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

export async function updateLoopState<T>(
  dataDir: string,
  mutate: (state: LoopState) => T | Promise<T>,
): Promise<T> {
  const directory = loopDirectory(dataDir)
  await fs.mkdir(directory, { recursive: true, mode: 0o700 })
  const release = await properLockfile.lock(directory, {
    lockfilePath: path.join(directory, '.state.lock'),
    stale: LOOP_LOCK_STALE_MS,
    retries: { retries: 20, factor: 1.6, minTimeout: 40, maxTimeout: 1000 },
  })

  try {
    const state = await readLoopState(dataDir)
    const result = await mutate(state)
    await writeLoopState(dataDir, state)

    return result
  } finally {
    await release()
  }
}

// 旧 `hoot/` directory の state file を新 `loop/` path へ一度だけ移行する。loop host 起動時
// （bot startup）に呼ぶ。新 path が既に有れば何もしない（冪等）。旧 file は残す（rollback 用）。
// session monitor は新 path を直接読むため、migration 後にだけ新 path の state が見える
export async function migrateLegacyLoopState(dataDir: string) {
  const directory = loopDirectory(dataDir)
  await fs.mkdir(directory, { recursive: true, mode: 0o700 })
  const release = await properLockfile.lock(directory, {
    lockfilePath: path.join(directory, '.state.lock'),
    stale: LOOP_LOCK_STALE_MS,
    retries: { retries: 20, factor: 1.6, minTimeout: 40, maxTimeout: 1000 },
  })

  try {
    const filePath = loopStateFilePath(dataDir)

    try {
      await fs.readFile(filePath, 'utf8')
      // 新 path が既に有る（migration 済みか別の process が先に書いた）
      return false
    } catch (error) {
      if (!isEnoent(error)) {
        throw error
      }
    }

    let text: string

    try {
      text = await fs.readFile(legacyLoopStateFilePath(dataDir), 'utf8')
    } catch (error) {
      if (isEnoent(error)) {
        return false
      }

      throw error
    }

    let value: unknown

    try {
      value = JSON.parse(text)
    } catch {
      // 旧 file が壊れていても新 path を作って妨げない。readLoopState が legacy 読みで
      // 同じ error を投げる（single error path に揃える）
      return false
    }

    await writeLoopState(dataDir, migrateStateValue(value, legacyLoopStateFilePath(dataDir)))

    return true
  } finally {
    await release()
  }
}

export function mergeSettings(current: LoopSettings, patch: Partial<LoopSettings>): LoopSettings {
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

// v6 migration が埋める goalPatrolHours の既定（1 時間）。v7 で goalPatrolMinutes になる前の値
const DEFAULT_GOAL_PATROL_HOURS_V6 = 1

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

    const nowMs = Date.now()
    const reviewDefaultDays = state.settings.goalReviewDays
    const goal = normalizeGoalInput(
      {
        ...input,
        // 省略時は新規 goal に既定期限を適用し、既存 goal は保存済み期限を後段でそのまま保つ
        reviewAt: input.reviewAt,
      },
      nowMs,
      reviewDefaultDays,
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
}

export async function updateGoal(dataDir: string, key: string, patch: LoopGoalUpdatePatch) {
  if (
    patch.objective === undefined &&
    patch.scope === undefined &&
    patch.constraints === undefined &&
    patch.reviewAt === undefined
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

    const nowMs = Date.now()
    const goal = normalizeGoalInput(
      {
        key: previous.key,
        objective: patch.objective !== undefined ? patch.objective : previous.objective,
        scope: patch.scope !== undefined ? patch.scope : previous.scope,
        constraints: patch.constraints !== undefined ? patch.constraints : previous.constraints,
        reviewAt: patch.reviewAt,
      },
      nowMs,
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
    state.goals[index] = updated

    return { goal: updated, created: false }
  })
}

export type LoopGoalDeletionExpectation = { identity: string; revision: string }
export type LoopGoalDeletionPreview = { goal: LoopGoal; revision: string }

function loopGoalDeletionRevision(goal: LoopGoal): string {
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
        lastPatrolAt: goal.lastPatrolAt,
      }),
      'utf8',
    )
    .digest('hex')
}

export async function prepareGoalDeletion(
  dataDir: string,
  key: string,
): Promise<LoopGoalDeletionPreview> {
  const wanted = key.trim()
  const current = (await readLoopState(dataDir)).goals.find((goal) => {
    return goal.key === wanted
  })
  if (current === undefined) {
    throw loopError('loop_goal_not_found', `goal key ${wanted} がありません`)
  }
  if (current.identity !== undefined) {
    return { goal: structuredClone(current), revision: loopGoalDeletionRevision(current) }
  }

  return await updateLoopState(dataDir, (state) => {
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
  expected?: LoopGoalDeletionExpectation,
) {
  return await updateLoopState(dataDir, (state) => {
    const goal = state.goals.find((entry) => {
      return entry.key === key.trim()
    })

    if (goal === undefined) {
      throw loopError('loop_goal_not_found', `goal key ${key} がありません`)
    }
    if (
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

  return await updateLoopState(dataDir, (state): LoopGoalPurge => {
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

    const goalsBefore = state.goals.length
    state.goals.splice(index, 1)
    state.loop.goalFingerprints = Object.fromEntries(
      Object.entries(state.loop.goalFingerprints).filter(([fingerKey]) => {
        return fingerKey !== wanted
      }),
    )

    const referencesGoal = (goalKeys: readonly string[]) => {
      return goalKeys.includes(wanted)
    }

    return {
      key: wanted,
      status: goal.status,
      goalsBefore,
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
    } satisfies LoopGoalPurge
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
  return proposals.reduce<LoopProposal | undefined>((latest, proposal) => {
    const reusable =
      proposal.key === input.key &&
      proposal.status === 'open' &&
      !isLoopProposalExpired(proposal, input.nowMs)
    if (!reusable) return latest
    return latest === undefined || proposal.createdAt >= latest.createdAt ? proposal : latest
  }, undefined)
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
    const expiresAt = isoUtc(input.nowMs + state.settings.proposalTtlHours * 3_600_000)
    const statusFromContext = (context: LoopProposalContext): LoopProposal['status'] => {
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

      return { proposal: existing, created: false }
    }

    const openCount = state.proposals.filter((proposal) => {
      return isLoopProposalPending(proposal, input.nowMs)
    }).length

    if (proposalStatus === 'open' && openCount >= MAX_OPEN_PROPOSALS) {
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
      expiresAt,
      status: proposalStatus,
      evidenceOccurrenceKeys: [input.occurrenceKey],
      context: input.context,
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
    const nowIso = isoUtc(input.nowMs)

    if (state.settings.maxProposalReminders === 0) {
      return null
    }

    // main 会話へ渡す列に入っている案件（pending inject）を人間に再提醒しない。delivery は bot process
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
    due.lastReminderAt = nowIso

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

    return proposal
  })
}

// ---- メイン会話への inject request（Issue #31）----
// ここに tool は無い。pending を作るのは承認（人間の CLI か mode=active + autoDispatch）で、
// 実行（main 会話への submit）は bot process だけが行う

export type LoopInjectSkip =
  | 'cooldown'
  | 'daily_limit'
  | 'auto_dispatch_off'
  | 'already_pending'
  // patrol 対象の goal が active でない（paused / retired）
  | 'goal_not_active'

export type LoopInjectEnqueue = {
  request: LoopInjectRequest | null
  skipped: LoopInjectSkip | null
}

export async function enqueueLoopInject(
  dataDir: string,
  input: { proposalKey: string; authorizedBy: LoopInjectAuthorizer; nowMs: number },
): Promise<LoopInjectEnqueue> {
  return await updateLoopState(dataDir, (state): LoopInjectEnqueue => {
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
    const openProposal = state.proposals.find((entry) => {
      return entry.key === key && isLoopProposalPending(entry, input.nowMs)
    })
    const closedProposal = state.proposals.find((entry) => {
      return entry.key === key && entry.status === 'resolved'
    })
    const proposal = openProposal ?? closedProposal

    if (proposal === undefined) {
      const any = state.proposals.find((entry) => {
        return entry.key === key
      })
      const reason =
        any === undefined
          ? 'ありません'
          : `は open ではありません（status: ${
              any.status === 'open' && isLoopProposalExpired(any, input.nowMs)
                ? 'expired'
                : any.status
            }）`

      throw loopError('loop_proposal_not_found', `proposal key ${key} ${reason}`)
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

    if (input.authorizedBy === 'mode_active' && !state.settings.autoDispatch) {
      return { request: null, skipped: 'auto_dispatch_off' }
    }

    const sameProposal = state.injectRequests.filter((entry) => {
      return entry.proposalKey === proposal.key
    })

    // 同じ proposal への submit が未完了のうちに重ねて流さない
    if (
      sameProposal.some((entry) => {
        return entry.status === 'pending'
      })
    ) {
      return { request: null, skipped: 'already_pending' }
    }

    const nowIso = isoUtc(input.nowMs)
    const cooldownMinutes = state.settings.injectCooldownMinutes

    if (cooldownMinutes > 0) {
      const createdAts = state.injectRequests
        .map((entry) => {
          return parseIso(entry.createdAt)
        })
        .filter((entry) => {
          return entry !== null
        })

      if (createdAts.length > 0) {
        const lastAt = Math.max(...createdAts)

        if (lastAt + cooldownMinutes * 60_000 > input.nowMs) {
          return { request: null, skipped: 'cooldown' }
        }
      }
    }

    const day = utcDayKey(input.nowMs)
    const todayCount = state.injectRequests.filter((entry) => {
      const createdAt = parseIso(entry.createdAt)

      return createdAt !== null && utcDayKey(createdAt) === day
    }).length

    // maxInjectsPerDay = 0 は無制限（daily limit を使わない）
    if (state.settings.maxInjectsPerDay > 0 && todayCount >= state.settings.maxInjectsPerDay) {
      return { request: null, skipped: 'daily_limit' }
    }

    const request: LoopInjectRequest = {
      key: injectKeyOf(proposal.key, sameProposal.length + 1),
      proposalKey: proposal.key,
      goalKeys: [...proposal.goalKeys],
      // proposal 経由の inject は patrol ではない
      patrolGoalKey: null,
      decision: proposal.decision,
      authorizedBy: input.authorizedBy,
      authorizedAt: nowIso,
      status: 'pending',
      requestId: injectKeyOf(proposal.key, sameProposal.length + 1),
      createdAt: nowIso,
      updatedAt: nowIso,
      attempts: 0,
      injectedAt: null,
      lastError: null,
      // delivery 前なので evidence はまだ未取得
      deliveredEvidenceKey: null,
    }
    state.injectRequests.push(request)

    if (state.injectRequests.length > MAX_INJECTS_KEPT) {
      // pending を残して terminal（injected / failed）を古い順に落とす
      const dropIndex = state.injectRequests.findIndex((entry) => {
        return entry.status !== 'pending'
      })
      state.injectRequests.splice(dropIndex < 0 ? 0 : dropIndex, 1)
    }

    return { request, skipped: null }
  })
}

// goal の定期巡査（patrol）の inject request を作る。proposal を経由しないので autoDispatch /
// proposal の decision / INJECTABLE_DECISIONS の制約はここでは検査しない。ただし mode=dry_run では
// 一切 request を作らない（patrol も autoDispatch の対象にしない：tick 側で settings.enabled / mode の
// gate を通る）。同じ goal の pending request があれば重ねない。cooldown / maxInjectsPerDay は
// proposal 経由と同じ枠を共有する（1 UTC 日の inject 量を人間の承認と巡査で取り分ける）
export async function enqueueGoalPatrolInject(
  dataDir: string,
  goalKey: string,
  nowMs: number,
): Promise<LoopInjectEnqueue> {
  return await updateLoopState(dataDir, (state): LoopInjectEnqueue => {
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
      const createdAts = state.injectRequests
        .map((entry) => {
          return parseIso(entry.createdAt)
        })
        .filter((entry) => {
          return entry !== null
        })

      if (createdAts.length > 0) {
        const lastAt = Math.max(...createdAts)

        if (lastAt + cooldownMinutes * 60_000 > nowMs) {
          return { request: null, skipped: 'cooldown' }
        }
      }
    }

    const day = utcDayKey(nowMs)
    const todayCount = state.injectRequests.filter((entry) => {
      const createdAt = parseIso(entry.createdAt)

      return createdAt !== null && utcDayKey(createdAt) === day
    }).length

    // maxInjectsPerDay = 0 は無制限（daily limit を使わない）
    if (state.settings.maxInjectsPerDay > 0 && todayCount >= state.settings.maxInjectsPerDay) {
      return { request: null, skipped: 'daily_limit' }
    }

    // patrol request は proposal を持たない（proposalKey は empty）。patrolGoalKey が対象 goal
    const index = sameGoal.length + 1
    const request: LoopInjectRequest = {
      key: goalPatrolKeyOf(goal.key, index),
      proposalKey: '',
      patrolGoalKey: goal.key,
      goalKeys: [goal.key],
      decision: 'noop',
      // 巡査は人間の review 期限と違って判断 run の提案ではなく schedule 由来。mode=active が
      // 承認したことになる（authorizedBy の既存の値だけで表す）
      authorizedBy: 'mode_active',
      authorizedAt: nowIso,
      status: 'pending',
      requestId: goalPatrolKeyOf(goal.key, index),
      createdAt: nowIso,
      updatedAt: nowIso,
      attempts: 0,
      injectedAt: null,
      lastError: null,
      // delivery 前なので evidence はまだ未取得
      deliveredEvidenceKey: null,
    }
    state.injectRequests.push(request)

    if (state.injectRequests.length > MAX_INJECTS_KEPT) {
      // pending を残して terminal（injected / failed）を古い順に落とす
      const dropIndex = state.injectRequests.findIndex((entry) => {
        return entry.status !== 'pending'
      })
      state.injectRequests.splice(dropIndex < 0 ? 0 : dropIndex, 1)
    }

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
export async function takePendingInject(dataDir: string, nowMs: number) {
  return await updateLoopState(dataDir, (state) => {
    const candidates = state.injectRequests
      .filter((entry) => {
        return entry.status === 'pending' && entry.attempts < MAX_INJECT_ATTEMPTS
      })
      .sort((left, right) => {
        return (parseIso(left.createdAt) ?? 0) - (parseIso(right.createdAt) ?? 0)
      })
    const candidate = candidates[0]

    if (candidate === undefined) {
      return null
    }

    candidate.attempts += 1
    candidate.updatedAt = isoUtc(nowMs)

    return { ...candidate } satisfies LoopInjectRequest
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
  input: { ok: boolean; nowMs: number; error?: string },
): Promise<LoopInjectFinish> {
  return await updateLoopState(dataDir, (state): LoopInjectFinish => {
    const request = state.injectRequests.find((entry) => {
      return entry.key === key
    })

    if (request === undefined) {
      throw loopError('loop_inject_not_found', `inject request ${key} がありません`)
    }

    const nowIso = isoUtc(input.nowMs)
    request.updatedAt = nowIso
    request.attempts = Math.max(1, request.attempts)
    let proposalResolved = false

    if (input.ok) {
      request.status = 'injected'
      request.injectedAt = nowIso
      request.lastError = null
      // delivery の時点で届いていた最新の観測 occurrence を記録する。以後の snapshot と比較して
      // delivery 後の effect を evidence にする（観測がまだ無い request は null のまま「未取得」）
      request.deliveredEvidenceKey = deliveredEvidenceKeyOf(state, input.nowMs)

      // patrol request は goal の巡査基準時刻を進める（delivery が届いたときに「巡査済み」となる）
      if (request.patrolGoalKey !== null) {
        markGoalPatrolDelivered(state, request.patrolGoalKey, nowIso)
      }

      // 同じ key に open があっても closed（resolved / expired）しか無い場合は何もしない。
      // 人間が `loop dispatch` で同じ案件を承認し直すと新しい open proposal としてやり直せる
      const proposal = state.proposals.find((entry) => {
        return entry.key === request.proposalKey && entry.status === 'open'
      })

      if (proposal !== undefined) {
        proposal.status = 'resolved'
        proposal.updatedAt = nowIso
        proposalResolved = true
      }
    } else {
      // attempts が上限に達していれば pending に戻さない（CLI で新しい承認を作り直せる）
      request.status = request.attempts >= MAX_INJECT_ATTEMPTS ? 'failed' : 'pending'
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
  const before =
    delivery.deliveredEvidenceKey === null
      ? undefined
      : state.loop.observations.find((entry) => {
          if (entry.occurrenceKey !== delivery.deliveredEvidenceKey) {
            return false
          }

          const observedAt = parseIso(entry.observedAt)

          return observedAt !== null && observedAt <= injectedAt
        })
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

  return { before, after }
}

function evidenceDeltaOf(
  before: LoopObservationSnapshot | undefined,
  after: LoopObservationSnapshot | undefined,
  repo: string,
): LoopGoalEvidenceDelta {
  const beforeRepo = snapshotRepoOf(before, repo)
  const afterRepo = snapshotRepoOf(after, repo)

  // どちらかの side でこの repo が観測できていなければ比較できない（key を空にして比較なしと示す）
  if (beforeRepo === undefined || afterRepo === undefined) {
    return {
      repo,
      closedIssues: [],
      closedPrs: [],
      openedIssues: [],
      openedPrs: [],
      beforeKey: '',
      afterKey: '',
    }
  }

  return {
    repo,
    closedIssues: closedNumbers(beforeRepo.issueNumbers, afterRepo.issueNumbers),
    closedPrs: closedNumbers(beforeRepo.prNumbers, afterRepo.prNumbers),
    openedIssues: openedNumbers(beforeRepo.issueNumbers, afterRepo.issueNumbers),
    openedPrs: openedNumbers(beforeRepo.prNumbers, afterRepo.prNumbers),
    beforeKey: before === undefined ? '' : before.occurrenceKey,
    afterKey: after === undefined ? '' : after.occurrenceKey,
  }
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
export function goalEvidenceOf(state: LoopState, nowMs: number): LoopGoalEvidence[] {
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
