import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'
import { openProjectActionStore } from './project-actions.ts'

type ActionRecord = {
  board: string
  id: string
  key: string
  url: string
  title: string
  revision: string
  state: string
  requestId: string | null
  question: unknown
  sourceRevision: string | null
  answer: { requestId: string; choiceId: string | null; text: string; answeredAt: number } | null
  createdAt: number
  updatedAt: number
  task?: string
}

type ReviewQuestion = {
  id: string
  ask: string
  context: string
  choices: { id: string; label: string; meaning: string }[]
}

type ActionStore = {
  sync(
    board: string,
    items: readonly { id: string; url: string; title: string; revision: string }[],
    nowMs: number,
  ): void
  list(): readonly ActionRecord[]
  get(key: string): ActionRecord | undefined
  claimReview(nowMs: number, key?: string): ActionRecord | null
  finishReview(input: {
    key: string
    requestId: string
    result: 'ready' | 'awaiting_human' | 'completed' | 'failed'
    nowMs: number
    task?: string
    sourceRevision?: string
    question?: Omit<ReviewQuestion, 'id'>
  }): ActionRecord
  releaseReview(key: string, nowMs: number): ActionRecord
  answer(input: {
    key: string
    revision: string
    questionId: string
    requestId: string
    choiceId: string | null
    text: string
    nowMs: number
  }): ActionRecord
  requeueIfSourceChanged(key: string, sourceRevision: string, nowMs: number): ActionRecord
  claimWork(nowMs: number, key?: string): ActionRecord | null
  finishWork(input: {
    key: string
    requestId: string
    result: 'completed' | 'failed' | 'awaiting_human'
    nowMs: number
    question?: Omit<ReviewQuestion, 'id'>
  }): ActionRecord
  releaseWork(key: string, nowMs: number): ActionRecord
  close(): void
}

const ITEM = {
  id: 'PVTI_123',
  url: 'https://github.com/example/repo/issues/42',
  title: '調査する',
  revision: 'rev-a',
}

const QUESTION: Omit<ReviewQuestion, 'id'> = {
  ask: '移行してよいですか',
  context: '設計は完了している',
  choices: [
    { id: 'yes', label: '移行する', meaning: '残作業を新 issue へ移行する' },
    { id: 'no', label: '移行しない', meaning: 'この issue に残す' },
  ],
}

async function withStore(run: (store: ActionStore) => Promise<void> | void) {
  const root = await fs.mkdtemp(
    path.join(process.env.TMPDIR ?? os.tmpdir(), 'araya-project-actions-'),
  )
  const store: ActionStore = openProjectActionStore(path.join(root, 'actions.sqlite'))
  try {
    await run(store)
  } finally {
    store.close()
    await fs.rm(root, { recursive: true, force: true })
  }
}

function requireRecord(record: ActionRecord | undefined): ActionRecord {
  if (record === undefined) throw new Error('expected record')
  return record
}

function requestIdOf(record: ActionRecord | null): string {
  if (record === null || record.requestId === null) throw new Error('expected requestId')
  return record.requestId
}

function isReviewQuestion(value: unknown): value is ReviewQuestion {
  if (typeof value !== 'object' || value === null) return false
  if (!('id' in value && 'ask' in value && 'context' in value && 'choices' in value)) {
    return false
  }
  return (
    typeof value.id === 'string' &&
    typeof value.ask === 'string' &&
    typeof value.context === 'string' &&
    Array.isArray(value.choices)
  )
}

function syncItem(store: ActionStore, nowMs: number, revision = ITEM.revision) {
  store.sync('example/1', [{ ...ITEM, revision }], nowMs)
  return requireRecord(store.list()[0])
}

test('project-action store: 新しいsnapshot itemをqueuedとして永続化する', async () => {
  await withStore(async (store) => {
    syncItem(store, 100)

    assert.deepEqual(store.list(), [
      {
        board: 'example/1',
        id: 'PVTI_123',
        key: JSON.stringify(['example/1', 'PVTI_123']),
        url: 'https://github.com/example/repo/issues/42',
        title: '調査する',
        revision: 'rev-a',
        state: 'queued',
        requestId: null,
        question: null,
        sourceRevision: null,
        answer: null,
        createdAt: 100,
        updatedAt: 100,
      },
    ])
  })
})

test('project-action store: work reviewはreadyになりclaimWorkでin_progress、finishWorkでcompletedになる', async () => {
  await withStore(async (store) => {
    const item = syncItem(store, 100)
    const reviewing = store.claimReview(110)
    assert.equal(reviewing?.state, 'reviewing')
    assert.notEqual(reviewing?.requestId, null)
    assert.equal(store.claimReview(111), null)

    const ready = store.finishReview({
      key: item.key,
      requestId: requestIdOf(reviewing),
      result: 'ready',
      task: 'テストを書く',
      sourceRevision: 'src-1',
      nowMs: 120,
    })
    assert.equal(ready.state, 'ready')
    assert.equal(ready.task, 'テストを書く')
    assert.equal(ready.sourceRevision, 'src-1')

    const working = store.claimWork(130)
    assert.equal(working?.state, 'in_progress')
    assert.notEqual(working?.requestId, null)
    const done = store.finishWork({
      key: item.key,
      requestId: requestIdOf(working),
      result: 'completed',
      nowMs: 140,
    })
    assert.equal(done.state, 'completed')
    assert.equal(done.task, undefined)
  })
})

test('project-action store: ask_humanは回答後にreviewへ戻り、選択肢の検証と冪等な再送を行う', async () => {
  await withStore(async (store) => {
    const item = syncItem(store, 100)
    const reviewing = store.claimReview(110)
    const awaiting = store.finishReview({
      key: item.key,
      requestId: requestIdOf(reviewing),
      result: 'awaiting_human',
      sourceRevision: 'src-1',
      question: QUESTION,
      nowMs: 120,
    })
    assert.equal(awaiting.state, 'awaiting_human')
    assert.equal(isReviewQuestion(awaiting.question), true)
    const question = awaiting.question
    if (!isReviewQuestion(question)) throw new Error('expected review question')

    assert.throws(() => {
      return store.answer({
        key: item.key,
        revision: ITEM.revision,
        questionId: question.id,
        requestId: 'answer-req-1',
        choiceId: 'unknown',
        text: '',
        nowMs: 130,
      })
    }, /project_action_invalid_answer/u)

    const answered = store.answer({
      key: item.key,
      revision: ITEM.revision,
      questionId: question.id,
      requestId: 'answer-req-1',
      choiceId: 'yes',
      text: '移行する',
      nowMs: 131,
    })
    assert.equal(answered.state, 'queued')
    assert.deepEqual(answered.answer, {
      requestId: 'answer-req-1',
      choiceId: 'yes',
      text: '移行する',
      answeredAt: 131,
    })

    const replay = store.answer({
      key: item.key,
      revision: ITEM.revision,
      questionId: question.id,
      requestId: 'answer-req-1',
      choiceId: 'yes',
      text: '移行する',
      nowMs: 132,
    })
    assert.equal(replay.state, 'queued')

    assert.throws(() => {
      return store.answer({
        key: item.key,
        revision: ITEM.revision,
        questionId: question.id,
        requestId: 'answer-req-2',
        choiceId: 'no',
        text: '移行しない',
        nowMs: 133,
      })
    }, /project_action_answer_changed/u)

    assert.equal(store.claimWork(140), null)
    const reviewingAgain = store.claimReview(141)
    assert.notEqual(reviewingAgain?.requestId, reviewing?.requestId)
    assert.equal(reviewingAgain?.answer?.choiceId, 'yes')
  })
})

test('project-action store: claim前のsourceRevision不一致はqueuedへ戻しtaskと回答を落とす', async () => {
  await withStore(async (store) => {
    const item = syncItem(store, 100)
    const reviewing = store.claimReview(110)
    store.finishReview({
      key: item.key,
      requestId: requestIdOf(reviewing),
      result: 'ready',
      task: 'テストを書く',
      sourceRevision: 'src-1',
      nowMs: 120,
    })

    const unchanged = store.requeueIfSourceChanged(item.key, 'src-1', 121)
    assert.equal(unchanged.state, 'ready')
    assert.equal(unchanged.task, 'テストを書く')

    const requeued = store.requeueIfSourceChanged(item.key, 'src-2', 122)
    assert.equal(requeued.state, 'queued')
    assert.equal(requeued.task, undefined)
    assert.equal(requeued.sourceRevision, null)
    assert.equal(requeued.answer, null)
    assert.equal(requeued.requestId, null)
  })
})

test('project-action store: releaseReviewとreleaseWorkは一時失敗を再試行可能な状態に戻す', async () => {
  await withStore(async (store) => {
    const item = syncItem(store, 100)
    assert.equal(store.claimReview(110)?.state, 'reviewing')
    const released = store.releaseReview(item.key, 111)
    assert.equal(released.state, 'queued')
    assert.equal(released.requestId, null)

    const retry = store.claimReview(112)
    store.finishReview({
      key: item.key,
      requestId: requestIdOf(retry),
      result: 'ready',
      task: 'テストを書く',
      sourceRevision: 'src-1',
      nowMs: 120,
    })
    assert.equal(store.claimWork(130)?.state, 'in_progress')
    const backToReady = store.releaseWork(item.key, 131)
    assert.equal(backToReady.state, 'ready')
    assert.equal(backToReady.requestId, null)
    assert.equal(backToReady.task, 'テストを書く')

    const again = store.claimWork(132)
    assert.equal(again?.state, 'in_progress')
    assert.throws(() => {
      return store.releaseReview(item.key, 133)
    }, /project_action_release_invalid/u)
    store.finishWork({
      key: item.key,
      requestId: requestIdOf(again),
      result: 'completed',
      nowMs: 134,
    })
    assert.throws(() => {
      return store.releaseWork(item.key, 135)
    }, /project_action_release_invalid/u)
  })
})

test('project-action store: boardから消えたitemはstaleになり、再表示でqueuedに戻る', async () => {
  await withStore(async (store) => {
    const item = syncItem(store, 100)
    store.sync('example/1', [], 110)
    assert.equal(store.get(item.key)?.state, 'stale')

    syncItem(store, 120)
    assert.equal(store.get(item.key)?.state, 'queued')
    assert.equal(store.get(item.key)?.createdAt, 100)
  })
})

test('project-action store: revisionが変わるとqueuedに戻り、古いtaskと回答を保持しない', async () => {
  await withStore(async (store) => {
    const item = syncItem(store, 100)
    const reviewing = store.claimReview(110)
    store.finishReview({
      key: item.key,
      requestId: requestIdOf(reviewing),
      result: 'ready',
      task: '古いtask',
      sourceRevision: 'src-1',
      nowMs: 120,
    })
    syncItem(store, 130, 'rev-b')
    const updated = store.get(item.key)
    assert.equal(updated?.state, 'queued')
    assert.equal(updated?.revision, 'rev-b')
    assert.equal(updated?.task, undefined)
    assert.equal(updated?.sourceRevision, null)
  })
})

test('project-action store: 実行中のitemがboardから消えたら旧workerの結果は新しいitemへ適用しない', async () => {
  await withStore(async (store) => {
    const item = syncItem(store, 100)
    const reviewing = store.claimReview(110)
    store.finishReview({
      key: item.key,
      requestId: requestIdOf(reviewing),
      result: 'ready',
      task: '旧作業',
      sourceRevision: 'src-1',
      nowMs: 120,
    })
    const working = store.claimWork(130)
    store.sync('example/1', [], 140)
    assert.equal(store.get(item.key)?.state, 'stale')
    syncItem(store, 145)
    assert.equal(store.get(item.key)?.state, 'stale')
    const stale = store.finishWork({
      key: item.key,
      requestId: requestIdOf(working),
      result: 'completed',
      nowMs: 150,
    })
    assert.equal(stale.state, 'stale')
    assert.equal(stale.requestId, null)
    syncItem(store, 160)
    assert.equal(store.get(item.key)?.state, 'queued')
  })
})
