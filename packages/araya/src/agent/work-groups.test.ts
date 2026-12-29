import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { openWorkGroupStore } from './work-groups.ts'

async function makeStoreFixture() {
  const root = await fs.mkdtemp(
    path.join(process.env.TMPDIR ?? os.tmpdir(), 'araya-work-groups-test-'),
  )
  return { root, databasePath: path.join(root, 'decision-inbox', 'work-groups.sqlite') }
}

async function closeAfter(store: { close: () => void }, body: () => Promise<void>) {
  try {
    await body()
  } finally {
    store.close()
  }
}

const target = {
  repositoryId: '123456',
  repository: 'koh110/araya',
  branch: 'refs/heads/feature/work-groups',
  headSha: '0123456789abcdef0123456789abcdef01234567',
  pullRequestUrl: 'https://github.com/koh110/araya/pull/123',
} as const

test('work-group store: 同じtargetのgroupを永続予約し、重複requestとqueue状態を再起動後も復元する', async () => {
  const fixture = await makeStoreFixture()
  let store = await openWorkGroupStore(fixture.databasePath)

  try {
    const first = store.begin({
      requestKey: 'conversation-1:tool-call-1',
      coordinatorId: 'conversation-1',
      target,
      workerIds: ['worker-1'],
      now: 1_700_000_000_000,
    })
    assert.equal(first.state, 'collecting')
    assert.equal(first.conflictKey, 'github:123456:refs/heads/feature/work-groups')

    assert.deepEqual(
      store.begin({
        requestKey: 'conversation-1:tool-call-1',
        coordinatorId: 'conversation-1',
        target,
        workerIds: ['worker-1'],
        now: 1_700_000_000_001,
      }),
      first,
    )

    const queued = store.begin({
      requestKey: 'conversation-2:tool-call-1',
      coordinatorId: 'conversation-2',
      target: { ...target, pullRequestUrl: 'https://github.com/koh110/araya/pull/124' },
      workerIds: ['worker-2'],
      now: 1_700_000_000_002,
    })
    assert.equal(queued.state, 'queued')
    assert.equal(queued.conflictKey, first.conflictKey)
    assert.notEqual(queued.id, first.id)

    assert.equal(
      store.begin({
        requestKey: 'conversation-3:tool-call-1',
        coordinatorId: 'conversation-3',
        target: { ...target, branch: 'refs/heads/feature/other' },
        workerIds: [],
        now: 1_700_000_000_003,
      }).state,
      'collecting',
    )

    store.close()
    store = await openWorkGroupStore(fixture.databasePath)
    assert.deepEqual(
      store.begin({
        requestKey: 'conversation-2:tool-call-1',
        coordinatorId: 'conversation-2',
        target: { ...target, pullRequestUrl: 'https://github.com/koh110/araya/pull/124' },
        workerIds: ['worker-2'],
        now: 1_700_000_000_004,
      }),
      queued,
    )
  } finally {
    store.close()
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('work-group store: 同じidempotency keyを異なるtargetで再利用しない', async () => {
  const fixture = await makeStoreFixture()
  const store = await openWorkGroupStore(fixture.databasePath)

  try {
    store.begin({
      requestKey: 'conversation-1:tool-call-1',
      coordinatorId: 'conversation-1',
      target,
      workerIds: [],
      now: 1_700_000_000_000,
    })

    assert.throws(() => {
      store.begin({
        requestKey: 'conversation-1:tool-call-1',
        coordinatorId: 'conversation-1',
        target: { ...target, branch: 'refs/heads/other' },
        workerIds: [],
        now: 1_700_000_000_001,
      })
    }, /work_group_idempotency_conflict/u)
  } finally {
    store.close()
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('work-group store: directoryとdatabaseのpermissionをprivateにする', async () => {
  const fixture = await makeStoreFixture()

  try {
    await closeAfter(await openWorkGroupStore(fixture.databasePath), async () => {
      assert.equal((await fs.stat(path.dirname(fixture.databasePath))).mode & 0o777, 0o700)
      assert.equal((await fs.stat(fixture.databasePath)).mode & 0o777, 0o600)
    })
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('work-group store: 全worker完了後に質問セットを確定し、回答セットをrevision単位で保存する', async () => {
  const fixture = await makeStoreFixture()
  const store = await openWorkGroupStore(fixture.databasePath)

  try {
    const group = store.begin({
      requestKey: 'coordinator:begin-1',
      coordinatorId: 'coordinator',
      target,
      workerIds: ['worker-1', 'worker-2'],
      now: 1_700_000_000_000,
    })
    assert.equal(
      store.propose({
        groupId: group.id,
        workerId: 'worker-1',
        expectedRevision: group.revision,
        proposalRequestId: 'worker-1:proposal-1',
        now: 1_700_000_000_010,
        questions: [
          {
            localId: 'q-1',
            question: '既存設定を維持しますか？',
            context: '変更すると既存利用者へ影響します。',
            allowFreeText: false,
            choices: [
              { id: 'keep', label: '維持する', meaning: '既存設定を変更しない' },
              { id: 'change', label: '変更する', meaning: '指定した新設定へ変更する' },
            ],
          },
        ],
      }).length,
      1,
    )
    assert.equal(
      store.propose({
        groupId: group.id,
        workerId: 'worker-2',
        expectedRevision: group.revision,
        proposalRequestId: 'worker-2:proposal-1',
        now: 1_700_000_000_011,
        questions: [
          {
            localId: 'q-2',
            question: '追加変更も同じ作業へ含めますか？',
            context: 'この判断は別の設定に影響します。',
            allowFreeText: true,
            choices: [],
          },
        ],
      }).length,
      1,
    )
    assert.throws(() => {
      return store.seal(group.id, group.revision, 1_700_000_000_012)
    }, /work_group_workers_incomplete/u)
    store.completeWorker(group.id, 'worker-1', 1_700_000_000_013)
    store.completeWorker(group.id, 'worker-2', 1_700_000_000_014)

    const sealed = store.seal(group.id, group.revision, 1_700_000_000_015)
    assert.equal(sealed.group.state, 'awaiting_human')
    assert.equal(sealed.group.decisionRequired, true)
    assert.equal(sealed.questions.length, 2)
    const pending = store.listPendingDecisions()
    assert.equal(pending.length, 1)
    assert.equal(pending[0]?.workGroupId, group.id)
    assert.equal(pending[0]?.revision, group.revision)
    assert.equal(pending[0]?.questions.length, 2)
    assert.deepEqual(pending[0]?.questions[0], {
      questionId: sealed.questions[0]!.questionId,
      question: '既存設定を維持しますか？',
      context: '変更すると既存利用者へ影響します。',
      allowFreeText: false,
      choices: [
        { id: 'keep', label: '維持する', meaning: '既存設定を変更しない' },
        { id: 'change', label: '変更する', meaning: '指定した新設定へ変更する' },
      ],
    })

    const answerInput = {
      groupId: group.id,
      expectedRevision: group.revision,
      answerRequestId: 'ui-submit-1',
      answers: [
        { questionId: sealed.questions[0]!.questionId, choiceId: 'keep', text: null },
        {
          questionId: sealed.questions[1]!.questionId,
          choiceId: null,
          text: '別作業として扱ってください',
        },
      ],
      now: 1_700_000_000_016,
    }
    const answered = store.answer(answerInput)
    assert.equal(answered.created, true)
    assert.equal(answered.group.state, 'authorized')
    assert.equal(answered.group.authorizationBasis, 'human_answer_set')
    assert.equal(answered.answerSet.answers.length, 2)

    const replay = store.answer({ ...answerInput, now: 1_700_000_000_017 })
    assert.equal(replay.created, false)
    assert.deepEqual(replay.answerSet, answered.answerSet)
    assert.throws(() => {
      return store.answer({ ...answerInput, answerRequestId: 'ui-submit-old', expectedRevision: 2 })
    }, /work_group_revision_stale/u)
  } finally {
    store.close()
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('work-group store: 質問なしは全worker報告後だけoriginal scopeで認可する', async () => {
  const fixture = await makeStoreFixture()
  const store = await openWorkGroupStore(fixture.databasePath)

  try {
    const group = store.begin({
      requestKey: 'coordinator:begin-no-question',
      coordinatorId: 'coordinator',
      target: { ...target, branch: 'refs/heads/no-question' },
      workerIds: ['worker-1'],
      now: 1_700_000_000_000,
    })
    assert.throws(() => {
      return store.seal(group.id, group.revision, 1_700_000_000_001)
    }, /work_group_workers_incomplete/u)
    store.completeWorker(group.id, 'worker-1', 1_700_000_000_002)

    const sealed = store.seal(group.id, group.revision, 1_700_000_000_003)
    assert.equal(sealed.group.state, 'authorized')
    assert.equal(sealed.group.decisionRequired, false)
    assert.equal(sealed.group.authorizationBasis, 'no_blocking_questions')
    assert.equal(sealed.questions.length, 0)
  } finally {
    store.close()
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})
