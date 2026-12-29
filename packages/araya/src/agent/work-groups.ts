import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export type WorkGroupTarget = {
  repositoryId: string
  repository: string
  branch: string
  headSha: string
  pullRequestUrl: string | null
}

export type BeginWorkGroupInput = {
  requestKey: string
  coordinatorId: string
  target: WorkGroupTarget
  workerIds: readonly string[]
  now: number
}

type WorkGroupState =
  | 'collecting'
  | 'queued'
  | 'awaiting_human'
  | 'authorized'
  | 'in_progress'
  | 'completed'
  | 'cancelled'
  | 'failed'
  | 'stale'

type WorkGroupQuestionInput = {
  localId: string
  question: string
  context: string
  allowFreeText: boolean
  choices: readonly { id: string; label: string; meaning: string }[]
}

export type WorkGroupQuestion = WorkGroupQuestionInput & {
  questionId: string
  workerId: string
  proposalRequestId: string
  revision: number
}

export type ProposeWorkQuestionsInput = {
  groupId: string
  workerId: string
  expectedRevision: number
  proposalRequestId: string
  questions: readonly WorkGroupQuestionInput[]
  now: number
}

export type WorkGroupAnswer = {
  questionId: string
  choiceId: string | null
  text: string | null
}

type WorkGroupAnswerSet = {
  id: string
  workGroupId: string
  revision: number
  target: WorkGroupTarget
  answers: readonly WorkGroupAnswer[]
  createdAt: number
}

export type SubmitWorkGroupAnswerInput = {
  groupId: string
  expectedRevision: number
  answerRequestId: string
  answers: readonly WorkGroupAnswer[]
  now: number
}

export type WorkGroupSnapshot = {
  id: string
  state: WorkGroupState
  revision: number
  conflictKey: string
  target: WorkGroupTarget
  coordinatorId: string
  workerIds: readonly string[]
  workerStates: Readonly<Record<string, 'pending' | 'completed' | 'failed'>>
  decisionRequired: boolean
  authorizationBasis: 'human_answer_set' | 'no_blocking_questions' | null
  createdAt: number
  updatedAt: number
}

export type SealedWorkGroup = {
  group: WorkGroupSnapshot
  questions: readonly WorkGroupQuestion[]
}

export type WorkGroupDecisionProjection = {
  workGroupId: string
  revision: number
  target: WorkGroupTarget
  questions: readonly Pick<
    WorkGroupQuestion,
    'questionId' | 'question' | 'context' | 'allowFreeText' | 'choices'
  >[]
  createdAt: number
}

export type WorkGroupAnswerResult = {
  group: WorkGroupSnapshot
  answerSet: WorkGroupAnswerSet
  created: boolean
}

export type WorkGroupExecutionLease = {
  workGroupId: string
  ownerId: string
  revision: number
  leaseRequestId: string
  acquiredAt: number
  currentHeadSha: string
}

export type UpdateWorkGroupExecutionHeadInput = {
  ownerId: string
  leaseRequestId: string
  expectedRevision: number
  expectedHeadSha: string
  nextHeadSha: string
}

export type ActiveWorkGroupExecution = {
  group: WorkGroupSnapshot
  lease: WorkGroupExecutionLease
}

export type AcquireWorkGroupExecutionLeaseInput = {
  groupId: string
  ownerId: string
  expectedRevision: number
  leaseRequestId: string
  now: number
}

export type ReleaseWorkGroupExecutionLeaseInput = AcquireWorkGroupExecutionLeaseInput

export type CompleteWorkGroupExecutionInput = ReleaseWorkGroupExecutionLeaseInput

export type CompleteWorkGroupExecutionResult = {
  group: WorkGroupSnapshot
  promotedGroupId: string | null
}

type WorkGroupRow = {
  group_id: string
  request_key: string
  coordinator_id: string
  conflict_key: string
  target_json: string
  worker_ids_json: string
  worker_status_json: string
  questions_json: string
  state: string
  revision: number
  decision_required: number
  authorization_basis: string | null
  created_at: number
  updated_at: number
}

const workGroupStates: readonly WorkGroupState[] = [
  'collecting',
  'queued',
  'awaiting_human',
  'authorized',
  'in_progress',
  'completed',
  'cancelled',
  'failed',
  'stale',
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requiredStoredText(value: unknown) {
  if (typeof value !== 'string') throw new Error('work_group_state_corrupt')
  return value
}

function requiredStoredNumber(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new Error('work_group_state_corrupt')
  }
  return value
}

function parseWorkGroupRow(value: unknown) {
  if (!isRecord(value)) throw new Error('work_group_state_corrupt')
  const authorizationBasis = value.authorization_basis
  if (authorizationBasis !== null && typeof authorizationBasis !== 'string') {
    throw new Error('work_group_state_corrupt')
  }
  return {
    group_id: requiredStoredText(value.group_id),
    request_key: requiredStoredText(value.request_key),
    coordinator_id: requiredStoredText(value.coordinator_id),
    conflict_key: requiredStoredText(value.conflict_key),
    target_json: requiredStoredText(value.target_json),
    worker_ids_json: requiredStoredText(value.worker_ids_json),
    worker_status_json: requiredStoredText(value.worker_status_json),
    questions_json: requiredStoredText(value.questions_json),
    state: requiredStoredText(value.state),
    revision: requiredStoredNumber(value.revision),
    decision_required: requiredStoredNumber(value.decision_required),
    authorization_basis: authorizationBasis,
    created_at: requiredStoredNumber(value.created_at),
    updated_at: requiredStoredNumber(value.updated_at),
  }
}

function optionalWorkGroupRow(value: unknown) {
  return value === undefined ? undefined : parseWorkGroupRow(value)
}

function requiredWorkGroupRow(value: unknown) {
  if (value === undefined) throw new Error('work_group_not_found')
  return parseWorkGroupRow(value)
}

function optionalStoredTextField(value: unknown, field: string) {
  if (value === undefined) return undefined
  if (!isRecord(value)) throw new Error('work_group_state_corrupt')
  return requiredStoredText(value[field])
}

function parseWorkGroupState(value: string) {
  const state = workGroupStates.find((candidate) => {
    return candidate === value
  })
  if (state === undefined) throw new Error('work_group_state_corrupt')
  return state
}

function parseTarget(value: unknown) {
  if (!isRecord(value)) throw new Error('work_group_state_corrupt')
  const pullRequestUrl = value.pullRequestUrl
  if (pullRequestUrl !== null && typeof pullRequestUrl !== 'string') {
    throw new Error('work_group_state_corrupt')
  }
  return {
    repositoryId: requiredStoredText(value.repositoryId),
    repository: requiredStoredText(value.repository),
    branch: requiredStoredText(value.branch),
    headSha: requiredStoredText(value.headSha),
    pullRequestUrl,
  }
}

function parseWorkerIds(value: unknown) {
  if (
    !Array.isArray(value) ||
    !value.every((entry: unknown) => {
      return typeof entry === 'string'
    })
  ) {
    throw new Error('work_group_state_corrupt')
  }
  return value
}

function parseWorkerStates(value: unknown) {
  if (!isRecord(value)) throw new Error('work_group_state_corrupt')
  const result: Record<string, 'pending' | 'completed' | 'failed'> = {}
  for (const [workerId, state] of Object.entries(value)) {
    if (state !== 'pending' && state !== 'completed' && state !== 'failed') {
      throw new Error('work_group_state_corrupt')
    }
    result[workerId] = state
  }
  return result
}

function parseAuthorizationBasis(value: string | null) {
  if (value === null || value === 'human_answer_set' || value === 'no_blocking_questions')
    return value
  throw new Error('work_group_state_corrupt')
}

function parseQuestion(value: unknown) {
  if (!isRecord(value) || !Array.isArray(value.choices)) throw new Error('work_group_state_corrupt')
  if (
    typeof value.allowFreeText !== 'boolean' ||
    typeof value.revision !== 'number' ||
    !Number.isSafeInteger(value.revision)
  ) {
    throw new Error('work_group_state_corrupt')
  }
  return {
    localId: requiredStoredText(value.localId),
    question: requiredStoredText(value.question),
    context: requiredStoredText(value.context),
    allowFreeText: value.allowFreeText,
    choices: value.choices.map((choice) => {
      if (!isRecord(choice)) throw new Error('work_group_state_corrupt')
      return {
        id: requiredStoredText(choice.id),
        label: requiredStoredText(choice.label),
        meaning: requiredStoredText(choice.meaning),
      }
    }),
    questionId: requiredStoredText(value.questionId),
    workerId: requiredStoredText(value.workerId),
    proposalRequestId: requiredStoredText(value.proposalRequestId),
    revision: value.revision,
  }
}

function parseQuestions(value: unknown) {
  if (!Array.isArray(value)) throw new Error('work_group_state_corrupt')
  return value.map(parseQuestion)
}

function parseAnswer(value: unknown) {
  if (!isRecord(value)) throw new Error('work_group_state_corrupt')
  const choiceId = value.choiceId
  const text = value.text
  if (
    (choiceId !== null && typeof choiceId !== 'string') ||
    (text !== null && typeof text !== 'string')
  ) {
    throw new Error('work_group_state_corrupt')
  }
  return {
    questionId: requiredStoredText(value.questionId),
    choiceId,
    text,
  }
}

function parseAnswerSet(value: unknown) {
  if (!isRecord(value) || !Array.isArray(value.answers)) throw new Error('work_group_state_corrupt')
  return {
    id: requiredStoredText(value.id),
    workGroupId: requiredStoredText(value.workGroupId),
    revision: requiredStoredNumber(value.revision),
    target: parseTarget(value.target),
    answers: value.answers.map(parseAnswer),
    createdAt: requiredStoredNumber(value.createdAt),
  }
}

function requiredText(value: string, field: string, maxLength: number) {
  if (typeof value !== 'string' || value.trim() === '' || value.length > maxLength) {
    throw new Error(`work_group_invalid_${field}`)
  }
  return value
}

function validateInput(input: BeginWorkGroupInput) {
  // 引数は左から評価されるので、項目ごとの検証順はそのまま保たれる
  return validatedWorkGroup(
    input,
    requiredText(input.requestKey, 'request_key', 512),
    requiredText(input.coordinatorId, 'coordinator_id', 256),
    requiredText(input.target.repositoryId, 'repository_id', 256),
    requiredText(input.target.repository, 'repository', 512),
    requiredText(input.target.branch, 'branch', 512),
    requiredText(input.target.headSha, 'head_sha', 128),
  )
}

function validatedWorkGroup(
  input: BeginWorkGroupInput,
  requestKey: string,
  coordinatorId: string,
  repositoryId: string,
  repository: string,
  branch: string,
  headSha: string,
) {
  if (!branch.startsWith('refs/heads/') || branch.length === 'refs/heads/'.length) {
    throw new Error('work_group_invalid_branch')
  }
  if (input.target.pullRequestUrl !== null) {
    requiredText(input.target.pullRequestUrl, 'pull_request_url', 2048)
  }
  if (!Number.isSafeInteger(input.now) || input.now < 0) {
    throw new Error('work_group_invalid_timestamp')
  }
  if (!Array.isArray(input.workerIds)) {
    throw new Error('work_group_invalid_worker_ids')
  }

  const workerIds = input.workerIds.map((workerId) => {
    return requiredText(workerId, 'worker_id', 256)
  })
  if (new Set(workerIds).size !== workerIds.length) {
    throw new Error('work_group_duplicate_worker_id')
  }

  return {
    requestKey,
    coordinatorId,
    target: {
      repositoryId,
      repository,
      branch,
      headSha,
      pullRequestUrl: input.target.pullRequestUrl,
    },
    workerIds,
    conflictKey: `github:${repositoryId}:${branch}`,
    now: input.now,
  }
}

function validatedQuestion(
  question: ProposeWorkQuestionsInput['questions'][number],
  localId: string,
  text: string,
  context: string,
) {
  if (typeof question.allowFreeText !== 'boolean' || question.choices.length > 12) {
    throw new Error('work_group_invalid_question')
  }
  const choices = question.choices.map((choice) => {
    return {
      id: requiredText(choice.id, 'choice_id', 80),
      label: requiredText(choice.label, 'choice_label', 180),
      meaning: requiredText(choice.meaning, 'choice_meaning', 2000),
    }
  })
  if (
    new Set(
      choices.map((choice) => {
        return choice.id
      }),
    ).size !== choices.length
  ) {
    throw new Error('work_group_duplicate_choice_id')
  }
  if (choices.length === 0 && !question.allowFreeText) {
    throw new Error('work_group_free_text_required')
  }
  return { localId, question: text, context, allowFreeText: question.allowFreeText, choices }
}

function parseStoredJson(value: string) {
  try {
    return toUnknown(JSON.parse(value))
  } catch {
    throw new Error('work_group_state_corrupt')
  }
}

// JSON.parse の any を呼び出し側へ持ち出さないための受け口
function toUnknown(value: unknown) {
  return value
}

function parseSnapshot(row: WorkGroupRow) {
  // 以下の parse は失敗時の error がすべて work_group_state_corrupt なので、返り値の組み立てで評価する
  if (
    !Number.isSafeInteger(row.revision) ||
    !Number.isSafeInteger(row.created_at) ||
    !Number.isSafeInteger(row.updated_at) ||
    (row.decision_required !== 0 && row.decision_required !== 1)
  ) {
    throw new Error('work_group_state_corrupt')
  }
  const workerIds = parseWorkerIds(parseStoredJson(row.worker_ids_json))
  const workerStates = parseWorkerStates(parseStoredJson(row.worker_status_json))
  parseQuestions(parseStoredJson(row.questions_json))
  if (
    workerIds.length !== Object.keys(workerStates).length ||
    workerIds.some((workerId) => {
      return workerStates[workerId] === undefined
    })
  ) {
    throw new Error('work_group_state_corrupt')
  }
  return {
    id: row.group_id,
    state: parseWorkGroupState(row.state),
    revision: row.revision,
    conflictKey: row.conflict_key,
    target: parseTarget(parseStoredJson(row.target_json)),
    coordinatorId: row.coordinator_id,
    workerIds,
    workerStates,
    decisionRequired: row.decision_required === 1,
    authorizationBasis: parseAuthorizationBasis(row.authorization_basis),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  } satisfies WorkGroupSnapshot
}

function commitWith<T>(database: DatabaseSync, result: T) {
  database.exec('COMMIT')
  return result
}

function transaction<T>(database: DatabaseSync, action: () => T) {
  database.exec('BEGIN IMMEDIATE')
  try {
    return commitWith(database, action())
  } catch (error) {
    try {
      database.exec('ROLLBACK')
    } catch {
      // Preserve the transaction's original error.
    }
    throw error
  }
}

function activeExecutionForOwner(database: DatabaseSync, ownerId: string) {
  const rows = database
    .prepare(`
      SELECT group_id, owner_id, revision, request_id, acquired_at, current_head_sha
      FROM work_group_execution_leases
      WHERE owner_id = ?
    `)
    .all(ownerId)
  if (!Array.isArray(rows)) throw new Error('work_group_state_corrupt')
  if (rows.length === 0) return undefined
  if (rows.length !== 1 || !isRecord(rows[0])) {
    throw new Error('work_group_writer_lease_ambiguous')
  }

  const leaseRow = rows[0]
  return verifiedExecution(
    database,
    ownerId,
    requiredStoredText(leaseRow.group_id),
    requiredStoredText(leaseRow.owner_id),
    requiredStoredNumber(leaseRow.revision),
    requiredStoredText(leaseRow.request_id),
    requiredStoredNumber(leaseRow.acquired_at),
    requiredStoredText(leaseRow.current_head_sha),
  )
}

// lease 行が、保存された group・予約・要求履歴と一致することを確認する
function verifiedExecution(
  database: DatabaseSync,
  ownerId: string,
  groupId: string,
  leaseOwnerId: string,
  revision: number,
  requestId: string,
  acquiredAt: number,
  currentHeadSha: string,
) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu.test(currentHeadSha)) {
    throw new Error('work_group_lease_invalid')
  }
  const groupRow = optionalWorkGroupRow(
    database.prepare('SELECT * FROM work_groups WHERE group_id = ?').get(groupId),
  )
  if (groupRow === undefined) throw new Error('work_group_lease_invalid')
  const group = parseSnapshot(groupRow)
  return leaseWithHistory(
    database,
    ownerId,
    group,
    groupId,
    leaseOwnerId,
    revision,
    requestId,
    acquiredAt,
    currentHeadSha,
    optionalStoredTextField(
      database
        .prepare('SELECT group_id FROM conflict_reservations WHERE conflict_key = ?')
        .get(group.conflictKey),
      'group_id',
    ),
  )
}

function leaseWithHistory(
  database: DatabaseSync,
  ownerId: string,
  group: WorkGroupSnapshot,
  groupId: string,
  leaseOwnerId: string,
  revision: number,
  requestId: string,
  acquiredAt: number,
  currentHeadSha: string,
  reservationGroupId: string | undefined,
) {
  const history = database
    .prepare(
      'SELECT owner_id, revision, acquired_at, state FROM work_group_execution_lease_requests WHERE group_id = ? AND request_id = ?',
    )
    .get(groupId, requestId)

  if (
    leaseOwnerId !== ownerId ||
    group.state !== 'in_progress' ||
    group.revision !== revision ||
    reservationGroupId !== groupId ||
    (ownerId !== group.coordinatorId && !group.workerIds.includes(ownerId)) ||
    !isRecord(history) ||
    requiredStoredText(history.state) !== 'active' ||
    requiredStoredText(history.owner_id) !== ownerId ||
    requiredStoredNumber(history.revision) !== revision ||
    requiredStoredNumber(history.acquired_at) !== acquiredAt
  ) {
    throw new Error('work_group_lease_invalid')
  }

  return {
    group,
    lease: {
      workGroupId: groupId,
      ownerId,
      revision,
      leaseRequestId: requestId,
      acquiredAt,
      currentHeadSha,
    },
  } satisfies ActiveWorkGroupExecution
}

function typed<T>(value: T) {
  return value
}

export async function openWorkGroupStore(databasePath: string) {
  if (databasePath.trim() === '') throw new Error('work_group_invalid_database_path')

  const directory = path.dirname(databasePath)
  await fs.mkdir(directory, { recursive: true, mode: 0o700 })
  await fs.chmod(directory, 0o700)
  const database = new DatabaseSync(databasePath)
  try {
    await fs.chmod(databasePath, 0o600)
    database.exec('PRAGMA busy_timeout = 5000')
    database.exec('PRAGMA journal_mode = WAL')
    database.exec('PRAGMA synchronous = FULL')
    database.exec('PRAGMA foreign_keys = ON')

    const versionRow = database.prepare('PRAGMA user_version').get()
    if (!isRecord(versionRow)) throw new Error('work_group_state_corrupt')
    const schemaVersion = requiredStoredNumber(versionRow.user_version)
    if (schemaVersion === 0) {
      transaction(database, () => {
        database.exec(`
          CREATE TABLE work_groups (
            group_id TEXT PRIMARY KEY NOT NULL,
            request_key TEXT NOT NULL UNIQUE,
            coordinator_id TEXT NOT NULL,
            conflict_key TEXT NOT NULL,
            target_json TEXT NOT NULL,
            worker_ids_json TEXT NOT NULL,
            worker_status_json TEXT NOT NULL,
            questions_json TEXT NOT NULL,
            state TEXT NOT NULL CHECK (state IN (
              'collecting', 'queued', 'awaiting_human', 'authorized', 'in_progress',
              'completed', 'cancelled', 'failed', 'stale'
            )),
            revision INTEGER NOT NULL CHECK (revision > 0),
            decision_required INTEGER NOT NULL CHECK (decision_required IN (0, 1)),
            authorization_basis TEXT CHECK (authorization_basis IN ('human_answer_set', 'no_blocking_questions')),
            answer_set_id TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          ) STRICT;
          CREATE TABLE work_group_proposals (
            group_id TEXT NOT NULL REFERENCES work_groups(group_id) ON DELETE CASCADE,
            worker_id TEXT NOT NULL,
            proposal_request_id TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            questions_json TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (group_id, worker_id, proposal_request_id)
          ) STRICT;
          CREATE TABLE work_group_answer_sets (
            answer_set_id TEXT PRIMARY KEY NOT NULL,
            group_id TEXT NOT NULL REFERENCES work_groups(group_id) ON DELETE RESTRICT,
            revision INTEGER NOT NULL,
            answer_request_id TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            envelope_json TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            UNIQUE (group_id, revision),
            UNIQUE (group_id, answer_request_id)
          ) STRICT;
          CREATE TABLE conflict_reservations (
            conflict_key TEXT PRIMARY KEY NOT NULL,
            group_id TEXT NOT NULL UNIQUE REFERENCES work_groups(group_id) ON DELETE RESTRICT,
            acquired_at INTEGER NOT NULL
          ) STRICT;
          CREATE INDEX work_groups_queue_order
            ON work_groups(state, conflict_key, created_at, group_id);
          PRAGMA user_version = 1;
        `)
      })
    } else if (
      schemaVersion !== 1 &&
      schemaVersion !== 2 &&
      schemaVersion !== 3 &&
      schemaVersion !== 4 &&
      schemaVersion !== 5
    ) {
      throw new Error('work_group_schema_version_unsupported')
    }
    if (schemaVersion < 2) {
      transaction(database, () => {
        database.exec(`
          CREATE TABLE work_group_execution_leases (
            group_id TEXT PRIMARY KEY NOT NULL REFERENCES work_groups(group_id) ON DELETE RESTRICT,
            owner_id TEXT NOT NULL,
            revision INTEGER NOT NULL CHECK (revision > 0),
            request_id TEXT NOT NULL,
            acquired_at INTEGER NOT NULL,
            UNIQUE (group_id, request_id)
          ) STRICT;
          PRAGMA user_version = 2;
        `)
      })
    }
    if (schemaVersion < 3) {
      transaction(database, () => {
        database.exec(`
          CREATE TABLE work_group_execution_completions (
            group_id TEXT NOT NULL REFERENCES work_groups(group_id) ON DELETE RESTRICT,
            request_id TEXT NOT NULL,
            owner_id TEXT NOT NULL,
            revision INTEGER NOT NULL CHECK (revision > 0),
            completed_at INTEGER NOT NULL,
            promoted_group_id TEXT,
            PRIMARY KEY (group_id, request_id)
          ) STRICT;
          PRAGMA user_version = 3;
        `)
      })
    }
    if (schemaVersion < 4) {
      transaction(database, () => {
        database.exec(`
          CREATE TABLE work_group_execution_lease_requests (
            group_id TEXT NOT NULL REFERENCES work_groups(group_id) ON DELETE RESTRICT,
            request_id TEXT NOT NULL,
            owner_id TEXT NOT NULL,
            revision INTEGER NOT NULL CHECK (revision > 0),
            acquired_at INTEGER NOT NULL,
            state TEXT NOT NULL CHECK (state IN ('active', 'released', 'completed')),
            released_at INTEGER,
            PRIMARY KEY (group_id, request_id),
            CHECK (
              (state = 'active' AND released_at IS NULL) OR
              (state IN ('released', 'completed') AND released_at IS NOT NULL)
            )
            ) STRICT;
            INSERT INTO work_group_execution_lease_requests (
              group_id, request_id, owner_id, revision, acquired_at, state, released_at
            )
            SELECT group_id, request_id, owner_id, revision, acquired_at, 'active', NULL
            FROM work_group_execution_leases;
            PRAGMA user_version = 4;
        `)
      })
    }
    if (schemaVersion < 5) {
      transaction(database, () => {
        database.exec('ALTER TABLE work_group_execution_leases ADD COLUMN current_head_sha TEXT')
        const leases = database.prepare('SELECT group_id FROM work_group_execution_leases').all()
        if (!Array.isArray(leases)) throw new Error('work_group_state_corrupt')
        for (const leaseRow of leases) {
          if (!isRecord(leaseRow)) throw new Error('work_group_state_corrupt')
          const groupId = requiredStoredText(leaseRow.group_id)
          database
            .prepare(
              'UPDATE work_group_execution_leases SET current_head_sha = ? WHERE group_id = ?',
            )
            .run(
              parseSnapshot(
                requiredWorkGroupRow(
                  database.prepare('SELECT * FROM work_groups WHERE group_id = ?').get(groupId),
                ),
              ).target.headSha,
              groupId,
            )
        }
        database.exec('PRAGMA user_version = 5')
      })
    }
  } catch (error) {
    database.close()
    throw error
  }

  return typed<{
    begin(input: BeginWorkGroupInput): WorkGroupSnapshot
    getActiveGroupForCoordinator(coordinatorId: string): WorkGroupSnapshot | undefined
    propose(input: ProposeWorkQuestionsInput): readonly WorkGroupQuestion[]
    completeWorker(groupId: string, workerId: string, now: number): WorkGroupSnapshot
    seal(groupId: string, expectedRevision: number, now: number): SealedWorkGroup
    listPendingDecisions(): readonly WorkGroupDecisionProjection[]
    answer(input: SubmitWorkGroupAnswerInput): WorkGroupAnswerResult
    startExecution(groupId: string, expectedRevision: number, now: number): WorkGroupSnapshot
    getActiveExecutionForOwner(ownerId: string): ActiveWorkGroupExecution | undefined
    hasActiveExecutionLease(ownerId: string): boolean
    acquireExecutionLease(input: AcquireWorkGroupExecutionLeaseInput): WorkGroupExecutionLease
    updateExecutionHead(input: UpdateWorkGroupExecutionHeadInput): boolean
    releaseExecutionLease(input: ReleaseWorkGroupExecutionLeaseInput): boolean
    completeExecution(input: CompleteWorkGroupExecutionInput): CompleteWorkGroupExecutionResult
    close(): void
  }>({
    begin(input) {
      const validated = validateInput(input)
      return transaction(database, () => {
        const existing = optionalWorkGroupRow(
          database
            .prepare('SELECT * FROM work_groups WHERE request_key = ?')
            .get(validated.requestKey),
        )
        if (existing !== undefined) {
          const snapshot = parseSnapshot(existing)
          if (
            snapshot.coordinatorId !== validated.coordinatorId ||
            snapshot.conflictKey !== validated.conflictKey ||
            JSON.stringify(snapshot.target) !== JSON.stringify(validated.target) ||
            JSON.stringify(snapshot.workerIds) !== JSON.stringify(validated.workerIds)
          ) {
            throw new Error('work_group_idempotency_conflict')
          }
          return snapshot
        }

        const activeGroups = database
          .prepare(`
            SELECT group_id FROM work_groups
            WHERE coordinator_id = ?
              AND state IN ('collecting', 'queued', 'awaiting_human', 'authorized', 'in_progress')
          `)
          .all(validated.coordinatorId)
        if (!Array.isArray(activeGroups)) throw new Error('work_group_state_corrupt')
        if (activeGroups.length !== 0) throw new Error('work_group_coordinator_busy')

        const state =
          optionalStoredTextField(
            database
              .prepare('SELECT group_id FROM conflict_reservations WHERE conflict_key = ?')
              .get(validated.conflictKey),
            'group_id',
          ) === undefined
            ? 'collecting'
            : 'queued'
        const snapshot: WorkGroupSnapshot = {
          id: randomUUID(),
          state,
          revision: 1,
          conflictKey: validated.conflictKey,
          target: validated.target,
          coordinatorId: validated.coordinatorId,
          workerIds: validated.workerIds,
          workerStates: Object.fromEntries(
            validated.workerIds.map((workerId) => {
              return [workerId, 'pending']
            }),
          ),
          decisionRequired: false,
          authorizationBasis: null,
          createdAt: validated.now,
          updatedAt: validated.now,
        }
        database
          .prepare(`
            INSERT INTO work_groups (
              group_id, request_key, coordinator_id, conflict_key, target_json,
              worker_ids_json, worker_status_json, questions_json, state, revision,
              decision_required, authorization_basis, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            snapshot.id,
            validated.requestKey,
            snapshot.coordinatorId,
            snapshot.conflictKey,
            JSON.stringify(snapshot.target),
            JSON.stringify(snapshot.workerIds),
            JSON.stringify(snapshot.workerStates),
            JSON.stringify([]),
            snapshot.state,
            snapshot.revision,
            0,
            null,
            snapshot.createdAt,
            snapshot.updatedAt,
          )
        if (state === 'collecting') {
          database
            .prepare(
              'INSERT INTO conflict_reservations (conflict_key, group_id, acquired_at) VALUES (?, ?, ?)',
            )
            .run(snapshot.conflictKey, snapshot.id, validated.now)
        }
        return snapshot
      })
    },
    getActiveGroupForCoordinator(coordinatorId) {
      requiredText(coordinatorId, 'coordinator_id', 256)
      const rows = database
        .prepare(`
          SELECT * FROM work_groups
          WHERE coordinator_id = ?
            AND state IN ('collecting', 'queued', 'awaiting_human', 'authorized', 'in_progress')
        `)
        .all(coordinatorId)
      if (!Array.isArray(rows)) throw new Error('work_group_state_corrupt')
      if (rows.length === 0) return undefined
      if (rows.length !== 1) throw new Error('work_group_coordinator_binding_ambiguous')
      return parseSnapshot(requiredWorkGroupRow(rows[0]))
    },
    propose(input) {
      const groupId = requiredText(input.groupId, 'group_id', 128)
      const workerId = requiredText(input.workerId, 'worker_id', 256)
      const proposalRequestId = requiredText(input.proposalRequestId, 'proposal_request_id', 512)
      if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
        throw new Error('work_group_invalid_revision')
      }
      if (!Number.isSafeInteger(input.now) || input.now < 0) {
        throw new Error('work_group_invalid_timestamp')
      }
      if (input.questions.length === 0 || input.questions.length > 12) {
        throw new Error('work_group_invalid_question_count')
      }
      const questions = input.questions.map((question) => {
        return validatedQuestion(
          question,
          requiredText(question.localId, 'local_question_id', 128),
          requiredText(question.question, 'question', 1200),
          requiredText(question.context, 'question_context', 6000),
        )
      })
      if (
        new Set(
          questions.map((question) => {
            return question.localId
          }),
        ).size !== questions.length
      ) {
        throw new Error('work_group_duplicate_local_question_id')
      }
      const payloadJson = JSON.stringify(questions)

      return transaction(database, () => {
        const row = optionalWorkGroupRow(
          database.prepare('SELECT * FROM work_groups WHERE group_id = ?').get(groupId),
        )
        if (row === undefined) throw new Error('work_group_not_found')
        const group = parseSnapshot(row)
        if (group.revision !== input.expectedRevision) throw new Error('work_group_revision_stale')
        const replay = database
          .prepare(
            'SELECT payload_json, questions_json FROM work_group_proposals WHERE group_id = ? AND worker_id = ? AND proposal_request_id = ?',
          )
          .get(groupId, workerId, proposalRequestId)
        if (replay !== undefined) {
          if (!isRecord(replay)) throw new Error('work_group_state_corrupt')
          if (requiredStoredText(replay.payload_json) !== payloadJson) {
            throw new Error('work_group_proposal_conflict')
          }
          return parseQuestions(parseStoredJson(requiredStoredText(replay.questions_json)))
        }
        if (group.state !== 'collecting') throw new Error('work_group_not_collecting')
        if (!group.workerIds.includes(workerId)) throw new Error('work_group_worker_unbound')
        if (group.workerStates[workerId] !== 'pending')
          throw new Error('work_group_worker_not_active')

        const stored = questions.map((question) => {
          return {
            ...question,
            questionId: randomUUID(),
            workerId,
            proposalRequestId,
            revision: group.revision,
          }
        })
        database
          .prepare('UPDATE work_groups SET questions_json = ?, updated_at = ? WHERE group_id = ?')
          .run(
            JSON.stringify([...parseQuestions(parseStoredJson(row.questions_json)), ...stored]),
            input.now,
            groupId,
          )
        database
          .prepare(`
            INSERT INTO work_group_proposals (
              group_id, worker_id, proposal_request_id, payload_json, questions_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?)
          `)
          .run(groupId, workerId, proposalRequestId, payloadJson, JSON.stringify(stored), input.now)
        return stored
      })
    },
    completeWorker(groupId, workerId, now) {
      requiredText(groupId, 'group_id', 128)
      requiredText(workerId, 'worker_id', 256)
      if (!Number.isSafeInteger(now) || now < 0) throw new Error('work_group_invalid_timestamp')
      return transaction(database, () => {
        const row = optionalWorkGroupRow(
          database.prepare('SELECT * FROM work_groups WHERE group_id = ?').get(groupId),
        )
        if (row === undefined) throw new Error('work_group_not_found')
        const group = parseSnapshot(row)
        if (group.state !== 'collecting') throw new Error('work_group_not_collecting')
        const status = group.workerStates[workerId]
        if (status === undefined) throw new Error('work_group_worker_unbound')
        if (status === 'failed') throw new Error('work_group_worker_failed')
        if (status === 'completed') return group
        database
          .prepare(
            'UPDATE work_groups SET worker_status_json = ?, updated_at = ? WHERE group_id = ?',
          )
          .run(
            JSON.stringify({ ...group.workerStates, [workerId]: 'completed' as const }),
            now,
            groupId,
          )
        return parseSnapshot(
          requiredWorkGroupRow(
            database.prepare('SELECT * FROM work_groups WHERE group_id = ?').get(groupId),
          ),
        )
      })
    },
    seal(groupId, expectedRevision, now) {
      requiredText(groupId, 'group_id', 128)
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
        throw new Error('work_group_invalid_revision')
      }
      if (!Number.isSafeInteger(now) || now < 0) throw new Error('work_group_invalid_timestamp')
      return transaction(database, () => {
        const row = optionalWorkGroupRow(
          database.prepare('SELECT * FROM work_groups WHERE group_id = ?').get(groupId),
        )
        if (row === undefined) throw new Error('work_group_not_found')
        const group = parseSnapshot(row)
        if (group.revision !== expectedRevision) throw new Error('work_group_revision_stale')
        const questions = parseQuestions(parseStoredJson(row.questions_json))
        if (group.state === 'awaiting_human' || group.state === 'authorized') {
          return {
            group,
            questions: questions.filter((question) => {
              return question.revision === expectedRevision
            }),
          }
        }
        if (group.state !== 'collecting') throw new Error('work_group_not_collecting')
        if (
          Object.values(group.workerStates).some((status) => {
            return status === 'failed'
          })
        ) {
          throw new Error('work_group_worker_failed')
        }
        if (
          Object.values(group.workerStates).some((status) => {
            return status !== 'completed'
          })
        ) {
          throw new Error('work_group_workers_incomplete')
        }
        const currentQuestions = questions.filter((question) => {
          return question.revision === expectedRevision
        })
        const decisionRequired = currentQuestions.length > 0
        database
          .prepare(`
            UPDATE work_groups
            SET state = ?, decision_required = ?, authorization_basis = ?, updated_at = ?
            WHERE group_id = ?
          `)
          .run(
            decisionRequired ? 'awaiting_human' : 'authorized',
            decisionRequired ? 1 : 0,
            decisionRequired ? null : 'no_blocking_questions',
            now,
            groupId,
          )
        return {
          group: parseSnapshot(
            requiredWorkGroupRow(
              database.prepare('SELECT * FROM work_groups WHERE group_id = ?').get(groupId),
            ),
          ),
          questions: currentQuestions,
        }
      })
    },
    listPendingDecisions() {
      return database
        .prepare(`
      SELECT * FROM work_groups
      WHERE state = 'awaiting_human' AND decision_required = 1
      ORDER BY created_at, group_id
      `)
        .all()
        .map(parseWorkGroupRow)
        .map((row) => {
          const group = parseSnapshot(row)
          const questions = parseQuestions(parseStoredJson(row.questions_json))
            .filter((question) => {
              return question.revision === group.revision
            })
            .map((question) => {
              return {
                questionId: question.questionId,
                question: question.question,
                context: question.context,
                allowFreeText: question.allowFreeText,
                choices: question.choices,
              }
            })
          if (questions.length === 0) throw new Error('work_group_state_corrupt')
          return {
            workGroupId: group.id,
            revision: group.revision,
            target: group.target,
            questions,
            createdAt: group.createdAt,
          }
        })
    },
    answer(input) {
      const groupId = requiredText(input.groupId, 'group_id', 128)
      const answerRequestId = requiredText(input.answerRequestId, 'answer_request_id', 512)
      if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
        throw new Error('work_group_invalid_revision')
      }
      if (!Number.isSafeInteger(input.now) || input.now < 0)
        throw new Error('work_group_invalid_timestamp')
      if (
        !Array.isArray(input.answers) ||
        input.answers.length === 0 ||
        input.answers.length > 12
      ) {
        throw new Error('work_group_invalid_answers')
      }
      const answers = input.answers.map((answer) => {
        return {
          questionId: requiredText(answer.questionId, 'question_id', 128),
          choiceId:
            answer.choiceId === null ? null : requiredText(answer.choiceId, 'choice_id', 80),
          text: answer.text === null ? null : requiredText(answer.text.trim(), 'answer_text', 2000),
        }
      })
      if (
        new Set(
          answers.map((answer) => {
            return answer.questionId
          }),
        ).size !== answers.length
      ) {
        throw new Error('work_group_duplicate_answer')
      }

      return transaction(database, () => {
        const row = optionalWorkGroupRow(
          database.prepare('SELECT * FROM work_groups WHERE group_id = ?').get(groupId),
        )
        if (row === undefined) throw new Error('work_group_not_found')
        const group = parseSnapshot(row)
        const canonicalInput = JSON.stringify({
          revision: input.expectedRevision,
          answers: [...answers].sort((left, right) => {
            return left.questionId.localeCompare(right.questionId)
          }),
        })
        const replay = database
          .prepare(
            'SELECT revision, payload_json, envelope_json FROM work_group_answer_sets WHERE group_id = ? AND answer_request_id = ?',
          )
          .get(groupId, answerRequestId)
        if (replay !== undefined) {
          if (!isRecord(replay)) throw new Error('work_group_state_corrupt')
          if (requiredStoredText(replay.payload_json) !== canonicalInput) {
            throw new Error('work_group_answer_request_conflict')
          }
          return {
            group,
            answerSet: parseAnswerSet(parseStoredJson(requiredStoredText(replay.envelope_json))),
            created: false,
          }
        }
        if (group.revision !== input.expectedRevision) throw new Error('work_group_revision_stale')
        if (group.state !== 'awaiting_human') throw new Error('work_group_not_awaiting_human')
        const questions = parseQuestions(parseStoredJson(row.questions_json)).filter((question) => {
          return question.revision === input.expectedRevision
        })
        if (questions.length !== answers.length) throw new Error('work_group_incomplete_answers')
        const answerByQuestion = new Map(
          answers.map((answer) => {
            return [answer.questionId, answer]
          }),
        )
        const answerSet: WorkGroupAnswerSet = {
          id: randomUUID(),
          workGroupId: groupId,
          revision: group.revision,
          target: group.target,
          answers: questions.map((question) => {
            const answer = answerByQuestion.get(question.questionId)
            if (answer === undefined) throw new Error('work_group_incomplete_answers')
            if (answer.choiceId !== null && answer.text !== null) {
              throw new Error('work_group_invalid_answer_shape')
            }
            if (question.choices.length === 0) {
              if (!question.allowFreeText || answer.choiceId !== null || answer.text === null) {
                throw new Error('work_group_invalid_answer')
              }
            } else if (answer.choiceId !== null) {
              if (
                !question.choices.some((choice) => {
                  return choice.id === answer.choiceId
                })
              ) {
                throw new Error('work_group_invalid_choice')
              }
            } else if (!question.allowFreeText || answer.text === null) {
              throw new Error('work_group_invalid_answer')
            }
            return answer
          }),
          createdAt: input.now,
        }
        database
          .prepare(`
            INSERT INTO work_group_answer_sets (
              answer_set_id, group_id, revision, answer_request_id, payload_json, envelope_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            answerSet.id,
            groupId,
            group.revision,
            answerRequestId,
            canonicalInput,
            JSON.stringify(answerSet),
            input.now,
          )
        database
          .prepare(`
            UPDATE work_groups
            SET state = 'authorized', decision_required = 1,
                authorization_basis = 'human_answer_set', answer_set_id = ?, updated_at = ?
            WHERE group_id = ?
          `)
          .run(answerSet.id, input.now, groupId)
        return {
          group: parseSnapshot(
            requiredWorkGroupRow(
              database.prepare('SELECT * FROM work_groups WHERE group_id = ?').get(groupId),
            ),
          ),
          answerSet,
          created: true,
        }
      })
    },
    startExecution(groupId, expectedRevision, now) {
      requiredText(groupId, 'group_id', 128)
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
        throw new Error('work_group_invalid_revision')
      }
      if (!Number.isSafeInteger(now) || now < 0) {
        throw new Error('work_group_invalid_timestamp')
      }
      return transaction(database, () => {
        const row = optionalWorkGroupRow(
          database.prepare('SELECT * FROM work_groups WHERE group_id = ?').get(groupId),
        )
        if (row === undefined) throw new Error('work_group_not_found')
        const group = parseSnapshot(row)
        if (group.revision !== expectedRevision) throw new Error('work_group_revision_stale')
        if (group.state === 'in_progress') return group
        if (group.state !== 'authorized') throw new Error('work_group_not_authorized')
        if (
          optionalStoredTextField(
            database
              .prepare('SELECT group_id FROM conflict_reservations WHERE conflict_key = ?')
              .get(group.conflictKey),
            'group_id',
          ) !== groupId
        ) {
          throw new Error('work_group_reservation_missing')
        }

        database
          .prepare(
            "UPDATE work_groups SET state = 'in_progress', updated_at = ? WHERE group_id = ?",
          )
          .run(now, groupId)
        return parseSnapshot(
          requiredWorkGroupRow(
            database.prepare('SELECT * FROM work_groups WHERE group_id = ?').get(groupId),
          ),
        )
      })
    },
    getActiveExecutionForOwner(ownerId) {
      requiredText(ownerId, 'lease_owner_id', 256)
      return activeExecutionForOwner(database, ownerId)
    },
    hasActiveExecutionLease(ownerId) {
      requiredText(ownerId, 'lease_owner_id', 256)
      return activeExecutionForOwner(database, ownerId) !== undefined
    },
    acquireExecutionLease(input) {
      const groupId = requiredText(input.groupId, 'group_id', 128)
      const ownerId = requiredText(input.ownerId, 'lease_owner_id', 256)
      const leaseRequestId = requiredText(input.leaseRequestId, 'lease_request_id', 512)
      if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
        throw new Error('work_group_invalid_revision')
      }
      if (!Number.isSafeInteger(input.now) || input.now < 0) {
        throw new Error('work_group_invalid_timestamp')
      }

      return transaction(database, () => {
        const row = optionalWorkGroupRow(
          database.prepare('SELECT * FROM work_groups WHERE group_id = ?').get(groupId),
        )
        if (row === undefined) throw new Error('work_group_not_found')
        const group = parseSnapshot(row)
        if (group.revision !== input.expectedRevision) throw new Error('work_group_revision_stale')
        if (group.state !== 'in_progress') throw new Error('work_group_not_in_progress')
        if (ownerId !== group.coordinatorId && !group.workerIds.includes(ownerId)) {
          throw new Error('work_group_writer_unbound')
        }
        if (
          optionalStoredTextField(
            database
              .prepare('SELECT group_id FROM conflict_reservations WHERE conflict_key = ?')
              .get(group.conflictKey),
            'group_id',
          ) !== groupId
        ) {
          throw new Error('work_group_reservation_missing')
        }

        const requestHistory = database
          .prepare(
            'SELECT owner_id, revision, acquired_at, state FROM work_group_execution_lease_requests WHERE group_id = ? AND request_id = ?',
          )
          .get(groupId, leaseRequestId)
        if (requestHistory !== undefined) {
          if (!isRecord(requestHistory)) throw new Error('work_group_state_corrupt')
          if (
            requiredStoredText(requestHistory.owner_id) !== ownerId ||
            requiredStoredNumber(requestHistory.revision) !== input.expectedRevision
          ) {
            throw new Error('work_group_lease_request_conflict')
          }
          if (requiredStoredText(requestHistory.state) !== 'active') {
            throw new Error('work_group_lease_not_active')
          }
          const activeLease = database
            .prepare(
              'SELECT owner_id, revision, request_id, acquired_at, current_head_sha FROM work_group_execution_leases WHERE group_id = ?',
            )
            .get(groupId)
          if (!isRecord(activeLease)) throw new Error('work_group_state_corrupt')
          const acquiredAt = requiredStoredNumber(requestHistory.acquired_at)
          if (
            requiredStoredText(activeLease.owner_id) !== ownerId ||
            requiredStoredNumber(activeLease.revision) !== input.expectedRevision ||
            requiredStoredText(activeLease.request_id) !== leaseRequestId ||
            requiredStoredNumber(activeLease.acquired_at) !== acquiredAt ||
            !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu.test(
              requiredStoredText(activeLease.current_head_sha),
            )
          ) {
            throw new Error('work_group_state_corrupt')
          }
          return {
            workGroupId: groupId,
            ownerId,
            revision: input.expectedRevision,
            leaseRequestId,
            acquiredAt,
            currentHeadSha: requiredStoredText(activeLease.current_head_sha),
          }
        }

        if (
          database
            .prepare('SELECT group_id FROM work_group_execution_leases WHERE group_id = ?')
            .get(groupId) !== undefined
        ) {
          throw new Error('work_group_writer_busy')
        }

        database
          .prepare(`
            INSERT INTO work_group_execution_leases (
              group_id, owner_id, revision, request_id, acquired_at, current_head_sha
            ) VALUES (?, ?, ?, ?, ?, ?)
          `)
          .run(
            groupId,
            ownerId,
            input.expectedRevision,
            leaseRequestId,
            input.now,
            group.target.headSha,
          )
        database
          .prepare(`
            INSERT INTO work_group_execution_lease_requests (
              group_id, request_id, owner_id, revision, acquired_at, state, released_at
            ) VALUES (?, ?, ?, ?, ?, 'active', NULL)
          `)
          .run(groupId, leaseRequestId, ownerId, input.expectedRevision, input.now)
        return {
          workGroupId: groupId,
          ownerId,
          revision: input.expectedRevision,
          leaseRequestId,
          acquiredAt: input.now,
          currentHeadSha: group.target.headSha,
        }
      })
    },
    updateExecutionHead(input) {
      const ownerId = requiredText(input.ownerId, 'lease_owner_id', 256)
      const leaseRequestId = requiredText(input.leaseRequestId, 'lease_request_id', 512)
      if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
        throw new Error('work_group_invalid_revision')
      }
      if (
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu.test(input.expectedHeadSha) ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu.test(input.nextHeadSha)
      ) {
        throw new Error('work_group_lease_head_invalid')
      }
      return transaction(database, () => {
        const active = activeExecutionForOwner(database, ownerId)
        if (
          active === undefined ||
          active.lease.leaseRequestId !== leaseRequestId ||
          active.lease.revision !== input.expectedRevision
        ) {
          throw new Error('work_group_lease_invalid')
        }
        if (active.lease.currentHeadSha !== input.expectedHeadSha.toLowerCase()) {
          throw new Error('work_group_lease_head_changed')
        }
        if (active.lease.currentHeadSha === input.nextHeadSha.toLowerCase()) return false
        if (
          database
            .prepare(`
            UPDATE work_group_execution_leases
            SET current_head_sha = ?
            WHERE group_id = ? AND owner_id = ? AND request_id = ? AND revision = ? AND current_head_sha = ?
          `)
            .run(
              input.nextHeadSha.toLowerCase(),
              active.group.id,
              ownerId,
              leaseRequestId,
              input.expectedRevision,
              input.expectedHeadSha.toLowerCase(),
            ).changes !== 1
        ) {
          throw new Error('work_group_lease_head_changed')
        }
        return true
      })
    },
    releaseExecutionLease(input) {
      const groupId = requiredText(input.groupId, 'group_id', 128)
      const ownerId = requiredText(input.ownerId, 'lease_owner_id', 256)
      const leaseRequestId = requiredText(input.leaseRequestId, 'lease_request_id', 512)
      if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
        throw new Error('work_group_invalid_revision')
      }
      if (!Number.isSafeInteger(input.now) || input.now < 0) {
        throw new Error('work_group_invalid_timestamp')
      }

      return transaction(database, () => {
        const row = optionalWorkGroupRow(
          database.prepare('SELECT * FROM work_groups WHERE group_id = ?').get(groupId),
        )
        if (row === undefined) throw new Error('work_group_not_found')
        if (parseSnapshot(row).revision !== input.expectedRevision) {
          throw new Error('work_group_revision_stale')
        }
        const history = database
          .prepare(
            'SELECT owner_id, revision, state FROM work_group_execution_lease_requests WHERE group_id = ? AND request_id = ?',
          )
          .get(groupId, leaseRequestId)
        if (history === undefined) return false
        if (!isRecord(history)) throw new Error('work_group_state_corrupt')
        if (requiredStoredText(history.owner_id) !== ownerId) {
          throw new Error('work_group_lease_owner_mismatch')
        }
        if (requiredStoredNumber(history.revision) !== input.expectedRevision) {
          throw new Error('work_group_revision_stale')
        }
        const historyState = requiredStoredText(history.state)
        if (historyState === 'released' || historyState === 'completed') return false
        if (historyState !== 'active') throw new Error('work_group_state_corrupt')

        const existing = database
          .prepare(
            'SELECT owner_id, revision, request_id FROM work_group_execution_leases WHERE group_id = ?',
          )
          .get(groupId)
        if (existing === undefined) throw new Error('work_group_state_corrupt')
        if (!isRecord(existing)) throw new Error('work_group_state_corrupt')
        if (requiredStoredText(existing.owner_id) !== ownerId) {
          throw new Error('work_group_lease_owner_mismatch')
        }
        if (requiredStoredText(existing.request_id) !== leaseRequestId) {
          throw new Error('work_group_lease_request_mismatch')
        }
        if (requiredStoredNumber(existing.revision) !== input.expectedRevision) {
          throw new Error('work_group_revision_stale')
        }
        if (
          database
            .prepare(
              'DELETE FROM work_group_execution_leases WHERE group_id = ? AND owner_id = ? AND request_id = ?',
            )
            .run(groupId, ownerId, leaseRequestId).changes !== 1
        ) {
          throw new Error('work_group_state_corrupt')
        }
        if (
          database
            .prepare(`
            UPDATE work_group_execution_lease_requests
            SET state = 'released', released_at = ?
            WHERE group_id = ? AND request_id = ? AND state = 'active'
          `)
            .run(input.now, groupId, leaseRequestId).changes !== 1
        ) {
          throw new Error('work_group_state_corrupt')
        }
        return true
      })
    },
    completeExecution(input) {
      const groupId = requiredText(input.groupId, 'group_id', 128)
      const ownerId = requiredText(input.ownerId, 'lease_owner_id', 256)
      const leaseRequestId = requiredText(input.leaseRequestId, 'lease_request_id', 512)
      if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
        throw new Error('work_group_invalid_revision')
      }
      if (!Number.isSafeInteger(input.now) || input.now < 0) {
        throw new Error('work_group_invalid_timestamp')
      }

      return transaction(database, () => {
        const replay = database
          .prepare(
            'SELECT owner_id, revision, promoted_group_id FROM work_group_execution_completions WHERE group_id = ? AND request_id = ?',
          )
          .get(groupId, leaseRequestId)
        if (replay !== undefined) {
          if (!isRecord(replay)) throw new Error('work_group_state_corrupt')
          if (
            requiredStoredText(replay.owner_id) !== ownerId ||
            requiredStoredNumber(replay.revision) !== input.expectedRevision
          ) {
            throw new Error('work_group_completion_request_conflict')
          }
          const promotedValue = replay.promoted_group_id
          if (promotedValue !== null && typeof promotedValue !== 'string') {
            throw new Error('work_group_state_corrupt')
          }
          const group = parseSnapshot(
            requiredWorkGroupRow(
              database.prepare('SELECT * FROM work_groups WHERE group_id = ?').get(groupId),
            ),
          )
          if (group.state !== 'completed') throw new Error('work_group_state_corrupt')
          return { group, promotedGroupId: promotedValue }
        }

        const row = optionalWorkGroupRow(
          database.prepare('SELECT * FROM work_groups WHERE group_id = ?').get(groupId),
        )
        if (row === undefined) throw new Error('work_group_not_found')
        const group = parseSnapshot(row)
        if (group.revision !== input.expectedRevision) throw new Error('work_group_revision_stale')
        if (group.state !== 'in_progress') throw new Error('work_group_not_in_progress')

        const history = database
          .prepare(
            'SELECT owner_id, revision, state FROM work_group_execution_lease_requests WHERE group_id = ? AND request_id = ?',
          )
          .get(groupId, leaseRequestId)
        if (history === undefined) throw new Error('work_group_execution_lease_missing')
        if (!isRecord(history)) throw new Error('work_group_state_corrupt')
        if (requiredStoredText(history.owner_id) !== ownerId) {
          throw new Error('work_group_lease_owner_mismatch')
        }
        if (requiredStoredNumber(history.revision) !== input.expectedRevision) {
          throw new Error('work_group_revision_stale')
        }
        if (requiredStoredText(history.state) !== 'active') {
          throw new Error('work_group_lease_not_active')
        }

        const lease = database
          .prepare(
            'SELECT owner_id, revision, request_id FROM work_group_execution_leases WHERE group_id = ?',
          )
          .get(groupId)
        if (lease === undefined) throw new Error('work_group_execution_lease_missing')
        if (!isRecord(lease)) throw new Error('work_group_state_corrupt')
        if (requiredStoredText(lease.owner_id) !== ownerId) {
          throw new Error('work_group_lease_owner_mismatch')
        }
        if (requiredStoredText(lease.request_id) !== leaseRequestId) {
          throw new Error('work_group_lease_request_mismatch')
        }
        if (requiredStoredNumber(lease.revision) !== input.expectedRevision) {
          throw new Error('work_group_revision_stale')
        }
        if (
          optionalStoredTextField(
            database
              .prepare('SELECT group_id FROM conflict_reservations WHERE conflict_key = ?')
              .get(group.conflictKey),
            'group_id',
          ) !== groupId
        ) {
          throw new Error('work_group_reservation_missing')
        }

        database
          .prepare("UPDATE work_groups SET state = 'completed', updated_at = ? WHERE group_id = ?")
          .run(input.now, groupId)
        database.prepare('DELETE FROM work_group_execution_leases WHERE group_id = ?').run(groupId)
        database
          .prepare('DELETE FROM conflict_reservations WHERE conflict_key = ? AND group_id = ?')
          .run(group.conflictKey, groupId)
        if (
          database
            .prepare(`
            UPDATE work_group_execution_lease_requests
            SET state = 'completed', released_at = ?
            WHERE group_id = ? AND request_id = ? AND state = 'active'
          `)
            .run(input.now, groupId, leaseRequestId).changes !== 1
        ) {
          throw new Error('work_group_state_corrupt')
        }

        const queuedRow = optionalWorkGroupRow(
          database
            .prepare(`
              SELECT * FROM work_groups
              WHERE conflict_key = ? AND state = 'queued'
              ORDER BY created_at, group_id
              LIMIT 1
            `)
            .get(group.conflictKey),
        )
        let promotedGroupId: string | null = null
        if (queuedRow !== undefined) {
          const queued = parseSnapshot(queuedRow)
          promotedGroupId = queued.id
          database
            .prepare(
              "UPDATE work_groups SET state = 'collecting', updated_at = ? WHERE group_id = ?",
            )
            .run(input.now, queued.id)
          database
            .prepare(
              'INSERT INTO conflict_reservations (conflict_key, group_id, acquired_at) VALUES (?, ?, ?)',
            )
            .run(group.conflictKey, queued.id, input.now)
        }

        database
          .prepare(`
            INSERT INTO work_group_execution_completions (
              group_id, request_id, owner_id, revision, completed_at, promoted_group_id
            ) VALUES (?, ?, ?, ?, ?, ?)
          `)
          .run(groupId, leaseRequestId, ownerId, input.expectedRevision, input.now, promotedGroupId)
        return {
          group: parseSnapshot(
            requiredWorkGroupRow(
              database.prepare('SELECT * FROM work_groups WHERE group_id = ?').get(groupId),
            ),
          ),
          promotedGroupId,
        }
      })
    },
    close() {
      database.close()
    },
  })
}
