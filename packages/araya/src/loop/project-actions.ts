import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { githubItemUrlOf } from './proposal-context.ts'

export type ProjectActionItem = {
  id: string
  url: string
  title: string
  revision: string
}

export type ProjectActionQuestion = {
  id: string
  ask: string
  context: string
  choices: { id: string; label: string; meaning: string }[]
}

export type ProjectActionRecord = ProjectActionItem & {
  board: string
  key: string
  state:
    | 'queued'
    | 'reviewing'
    | 'ready'
    | 'in_progress'
    | 'awaiting_human'
    | 'completed'
    | 'failed'
    | 'stale'
  requestId: string | null
  question: ProjectActionQuestion | null
  sourceRevision: string | null
  answer: { requestId: string; choiceId: string | null; text: string; answeredAt: number } | null
  createdAt: number
  updatedAt: number
  task?: string
}

type ReviewResult = 'ready' | 'awaiting_human' | 'completed' | 'failed'
type WorkResult = 'completed' | 'failed' | 'awaiting_human'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= max
}

function isActionState(value: unknown): value is ProjectActionRecord['state'] {
  return (
    value === 'queued' ||
    value === 'reviewing' ||
    value === 'ready' ||
    value === 'in_progress' ||
    value === 'awaiting_human' ||
    value === 'completed' ||
    value === 'failed' ||
    value === 'stale'
  )
}

function validAnswer(value: unknown): value is NonNullable<ProjectActionRecord['answer']> {
  return (
    isRecord(value) &&
    text(value.requestId, 128) &&
    (value.choiceId === null || text(value.choiceId, 40)) &&
    typeof value.text === 'string' &&
    value.text.length <= 2000 &&
    typeof value.answeredAt === 'number' &&
    Number.isSafeInteger(value.answeredAt)
  )
}

function validQuestion(value: unknown): value is ProjectActionQuestion {
  if (
    !isRecord(value) ||
    !text(value.id, 100) ||
    !text(value.ask, 500) ||
    !text(value.context, 2000) ||
    !Array.isArray(value.choices) ||
    value.choices.length < 2 ||
    value.choices.length > 3
  )
    return false
  const ids = new Set<string>()
  for (const choice of value.choices) {
    if (
      !isRecord(choice) ||
      typeof choice.id !== 'string' ||
      !/^[a-z0-9_-]{1,40}$/u.test(choice.id) ||
      ids.has(choice.id) ||
      !text(choice.label, 180) ||
      !text(choice.meaning, 500)
    )
      return false
    ids.add(choice.id)
  }
  return true
}

function parseRecord(value: unknown): ProjectActionRecord {
  if (
    !isRecord(value) ||
    !text(value.board, 100) ||
    !text(value.id, 140) ||
    value.key !== JSON.stringify([value.board, value.id]) ||
    !text(value.url, 300) ||
    githubItemUrlOf(value.url) !== value.url ||
    typeof value.title !== 'string' ||
    value.title.length > 160 ||
    !text(value.revision, 128) ||
    !isActionState(value.state) ||
    (value.requestId !== null && !text(value.requestId, 160)) ||
    (value.question !== null && !validQuestion(value.question)) ||
    (value.sourceRevision !== null && !text(value.sourceRevision, 128)) ||
    (value.answer !== null && !validAnswer(value.answer)) ||
    typeof value.createdAt !== 'number' ||
    !Number.isSafeInteger(value.createdAt) ||
    typeof value.updatedAt !== 'number' ||
    !Number.isSafeInteger(value.updatedAt) ||
    (value.task !== undefined && !text(value.task, 1000))
  ) {
    throw new Error('project_action_state_corrupt')
  }
  return {
    board: value.board,
    id: value.id,
    key: value.key,
    url: value.url,
    title: value.title,
    revision: value.revision,
    state: value.state,
    requestId: value.requestId,
    question: value.question,
    sourceRevision: value.sourceRevision,
    answer: value.answer,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    ...(value.task === undefined ? {} : { task: value.task }),
  }
}

function validateItem(item: ProjectActionItem) {
  if (
    !/^PVTI_[A-Za-z0-9_-]{1,128}$/u.test(item.id) ||
    githubItemUrlOf(item.url) !== item.url ||
    !text(item.title, 160) ||
    !text(item.revision, 128)
  )
    throw new Error('project_action_invalid_item')
}

// dataDir 配下の durable record 置き場所。inbox 投影と intake dispatch が共有する。
export function projectActionStorePath(dataDir: string) {
  return path.join(dataDir, 'project-actions.sqlite')
}

function requestKey(prefix: string, record: ProjectActionRecord) {
  return `${prefix}:${createHash('sha256')
    .update(JSON.stringify([record.key, record.revision, record.answer?.requestId ?? null]))
    .digest('hex')
    .slice(0, 24)}`
}

function questionOf(key: string, revision: string, input: Omit<ProjectActionQuestion, 'id'>) {
  const id = createHash('sha256')
    .update(JSON.stringify([key, revision, input]))
    .digest('hex')
    .slice(0, 24)
  const question = { ...input, id }
  if (!validQuestion(question)) throw new Error('project_action_invalid_question')
  return question
}

function transaction<T>(db: DatabaseSync, action: () => T) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = action()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* 元のerrorを残す */
    }
    throw error
  }
}

// work group とは別の item単位の受付状態。永続判断と実行中taskを同じ record に結び付ける。
export function openProjectActionStore(databasePath: string) {
  fs.mkdirSync(path.dirname(databasePath), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(databasePath)
  try {
    fs.chmodSync(databasePath, 0o600)
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec('PRAGMA journal_mode = WAL')
    transaction(db, () => {
      const version = db.prepare('PRAGMA user_version').get()
      if (!isRecord(version) || typeof version.user_version !== 'number') {
        throw new Error('project_action_schema_unreadable')
      }
      if (version.user_version === 0) {
        db.exec(`CREATE TABLE project_actions (
          key TEXT PRIMARY KEY NOT NULL,
          board TEXT NOT NULL,
          item_id TEXT NOT NULL,
          record_json TEXT NOT NULL,
          UNIQUE(board, item_id)
        )`)
        db.exec('PRAGMA user_version = 1')
      } else if (version.user_version !== 1) {
        throw new Error('project_action_schema_unsupported')
      }
    })
  } catch (error) {
    db.close()
    throw error
  }

  function list() {
    return db
      .prepare('SELECT key, record_json FROM project_actions ORDER BY key')
      .all()
      .map((row) => {
        if (!isRecord(row) || typeof row.key !== 'string' || typeof row.record_json !== 'string') {
          throw new Error('project_action_state_corrupt')
        }
        const record: unknown = JSON.parse(row.record_json)
        const parsed = parseRecord(record)
        if (parsed.key !== row.key) throw new Error('project_action_state_corrupt')
        return parsed
      })
  }

  function put(record: ProjectActionRecord) {
    db.prepare(`INSERT INTO project_actions (key, board, item_id, record_json) VALUES (?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET record_json=excluded.record_json`).run(
      record.key,
      record.board,
      record.id,
      JSON.stringify(record),
    )
    return record
  }

  function get(key: string) {
    return list().find((record) => {
      return record.key === key
    })
  }

  function withoutTask(record: ProjectActionRecord) {
    const { task: _task, ...rest } = record
    return rest
  }

  function update(key: string, action: (record: ProjectActionRecord) => ProjectActionRecord) {
    return transaction(db, () => {
      const record = get(key)
      if (record === undefined) throw new Error('project_action_not_found')
      return put(action(record))
    })
  }

  function claim(
    state: 'queued' | 'ready',
    next: 'reviewing' | 'in_progress',
    nowMs: number,
    key?: string,
  ) {
    return transaction(db, () => {
      const record = list().find((candidate) => {
        return candidate.state === state && (key === undefined || candidate.key === key)
      })
      if (record === undefined) return null
      if (next === 'in_progress' && (!text(record.task, 1000) || record.sourceRevision === null)) {
        throw new Error('project_action_work_unprepared')
      }
      return put({ ...record, state: next, requestId: requestKey(next, record), updatedAt: nowMs })
    })
  }

  return {
    list,
    get,
    sync(board: string, items: readonly ProjectActionItem[], nowMs: number) {
      if (
        !/^[A-Za-z0-9_.-]+\/[0-9]{1,12}$/u.test(board) ||
        !Number.isSafeInteger(nowMs) ||
        items.length > 300
      )
        throw new Error('project_action_invalid_snapshot')
      const keys = new Set<string>()
      for (const item of items) {
        validateItem(item)
        if (keys.has(item.id)) throw new Error('project_action_duplicate_item')
        keys.add(item.id)
      }
      transaction(db, () => {
        const previous = new Map(
          list()
            .filter((record) => {
              return record.board === board
            })
            .map((record) => {
              return [record.id, record]
            }),
        )
        for (const item of items) {
          const old = previous.get(item.id)
          const key = JSON.stringify([board, item.id])
          if (old?.state === 'stale' && old.requestId?.startsWith('in_progress:')) {
            // 旧workerの結末が未確定の間は新revisionを二重に実行しない。
            put({ ...old, ...item, updatedAt: nowMs })
          } else if (old === undefined || old.state === 'stale') {
            put({
              ...item,
              board,
              key,
              state: 'queued',
              requestId: null,
              question: null,
              sourceRevision: null,
              answer: null,
              createdAt: old?.createdAt ?? nowMs,
              updatedAt: nowMs,
            })
          } else if (old.revision !== item.revision || old.url !== item.url) {
            put({
              ...withoutTask(old),
              ...item,
              state: old.state === 'in_progress' || old.state === 'reviewing' ? 'stale' : 'queued',
              requestId:
                old.state === 'in_progress' || old.state === 'reviewing' ? old.requestId : null,
              question: null,
              sourceRevision: null,
              answer: null,
              updatedAt: nowMs,
            })
          }
          previous.delete(item.id)
        }
        for (const removed of previous.values()) {
          if (removed.state !== 'stale') {
            put({ ...withoutTask(removed), state: 'stale', updatedAt: nowMs })
          }
        }
      })
    },
    claimReview(nowMs: number, key?: string) {
      return claim('queued', 'reviewing', nowMs, key)
    },
    releaseReview(key: string, nowMs: number) {
      return update(key, (record) => {
        if (record.state !== 'reviewing') throw new Error('project_action_release_invalid')
        return { ...record, state: 'queued', requestId: null, updatedAt: nowMs }
      })
    },
    finishReview(input: {
      key: string
      requestId: string
      result: ReviewResult
      nowMs: number
      task?: string
      sourceRevision?: string
      question?: Omit<ProjectActionQuestion, 'id'>
    }) {
      return update(input.key, (record) => {
        if (record.requestId !== input.requestId || record.state !== 'reviewing') {
          if (record.requestId === input.requestId && record.state === 'stale') return record
          if (
            record.requestId === input.requestId &&
            record.state ===
              {
                ready: 'ready',
                awaiting_human: 'awaiting_human',
                completed: 'completed',
                failed: 'failed',
              }[input.result]
          )
            return record
          throw new Error('project_action_review_changed')
        }
        if (
          (input.result === 'ready' && !text(input.task, 1000)) ||
          ((input.result === 'ready' || input.result === 'awaiting_human') &&
            !text(input.sourceRevision, 128)) ||
          (input.result === 'awaiting_human' && input.question === undefined)
        ) {
          throw new Error('project_action_invalid_review')
        }
        return {
          ...withoutTask(record),
          state: input.result,
          updatedAt: input.nowMs,
          sourceRevision: input.sourceRevision ?? null,
          question:
            input.result === 'awaiting_human' && input.question !== undefined
              ? questionOf(record.key, record.revision, input.question)
              : null,
          ...(input.result === 'ready' && input.task !== undefined ? { task: input.task } : {}),
        }
      })
    },
    answer(input: {
      key: string
      revision: string
      questionId: string
      requestId: string
      choiceId: string | null
      text: string
      nowMs: number
    }) {
      return update(input.key, (record) => {
        if (record.answer?.requestId === input.requestId) {
          if (record.answer.choiceId === input.choiceId && record.answer.text === input.text)
            return record
          throw new Error('project_action_answer_conflict')
        }
        if (
          record.state !== 'awaiting_human' ||
          record.revision !== input.revision ||
          record.question?.id !== input.questionId
        )
          throw new Error('project_action_answer_changed')
        if (
          (input.choiceId === null && input.text.trim() === '') ||
          (input.choiceId !== null &&
            !record.question.choices.some((choice) => {
              return choice.id === input.choiceId
            })) ||
          input.text.length > 2000 ||
          !text(input.requestId, 128)
        ) {
          throw new Error('project_action_invalid_answer')
        }
        return putAnswer(record, input)
      })
    },
    requeueIfSourceChanged(key: string, sourceRevision: string, nowMs: number) {
      return update(key, (record) => {
        if (record.sourceRevision === sourceRevision) return record
        if (
          record.state !== 'ready' &&
          record.state !== 'awaiting_human' &&
          record.state !== 'reviewing'
        ) {
          throw new Error('project_action_source_changed')
        }
        return {
          ...withoutTask(record),
          state: 'queued',
          sourceRevision: null,
          question: null,
          answer: null,
          requestId: null,
          updatedAt: nowMs,
        }
      })
    },
    claimWork(nowMs: number, key?: string) {
      return claim('ready', 'in_progress', nowMs, key)
    },
    releaseWork(key: string, nowMs: number) {
      return update(key, (record) => {
        if (record.state !== 'in_progress') throw new Error('project_action_release_invalid')
        return { ...record, state: 'ready', requestId: null, updatedAt: nowMs }
      })
    },
    finishWork(input: {
      key: string
      requestId: string
      result: WorkResult
      nowMs: number
      question?: Omit<ProjectActionQuestion, 'id'>
    }) {
      return update(input.key, (record) => {
        if (record.requestId !== input.requestId || record.state !== 'in_progress') {
          if (record.requestId === input.requestId && record.state === 'stale') {
            return { ...record, requestId: null, updatedAt: input.nowMs }
          }
          if (record.requestId === input.requestId && record.state === input.result) return record
          throw new Error('project_action_work_changed')
        }
        if (input.result === 'awaiting_human' && input.question === undefined) {
          throw new Error('project_action_invalid_question')
        }
        return {
          ...withoutTask(record),
          state: input.result,
          updatedAt: input.nowMs,
          question:
            input.result === 'awaiting_human' && input.question !== undefined
              ? questionOf(record.key, record.revision, input.question)
              : null,
        }
      })
    },
    close() {
      db.close()
    },
  }
}

function putAnswer(
  record: ProjectActionRecord,
  input: {
    requestId: string
    choiceId: string | null
    text: string
    nowMs: number
  },
) {
  return {
    ...record,
    state: 'queued' as const,
    requestId: null,
    answer: {
      requestId: input.requestId,
      choiceId: input.choiceId,
      text: input.text.trim(),
      answeredAt: input.nowMs,
    },
    updatedAt: input.nowMs,
  }
}
