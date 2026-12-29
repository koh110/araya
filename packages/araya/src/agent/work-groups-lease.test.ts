import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'vite-plus/test'

import { openWorkGroupStore } from './work-groups.ts'

const target = {
  repositoryId: '123456',
  repository: 'koh110/araya',
  branch: 'refs/heads/feature/work-groups',
  headSha: '0123456789abcdef0123456789abcdef01234567',
  pullRequestUrl: 'https://github.com/koh110/araya/pull/123',
} as const

async function makeStoreFixture() {
  const root = await fs.mkdtemp(
    path.join(process.env.TMPDIR ?? os.tmpdir(), 'araya-work-group-leases-test-'),
  )
  return { root, databasePath: path.join(root, 'decision-inbox', 'work-groups.sqlite') }
}

// before を先に取得してから、read の結果がそれと同じことを確かめる
async function expectSameAfter<T>(before: T, read: () => T | Promise<T>) {
  assert.deepEqual(await read(), before)
}

test('work-group store: 認可後のexecution leaseを一つに制限し、process再起動後も保持する', async () => {
  const fixture = await makeStoreFixture()
  let store = await openWorkGroupStore(fixture.databasePath)

  try {
    const group = store.begin({
      requestKey: 'coordinator:lease',
      coordinatorId: 'coordinator',
      target: { ...target, branch: 'refs/heads/lease' },
      workerIds: ['worker-1', 'worker-2'],
      now: 1_700_000_000_000,
    })

    assert.throws(() => {
      store.startExecution(group.id, group.revision, 1_700_000_000_001)
    }, /work_group_not_authorized/u)

    store.completeWorker(group.id, 'worker-1', 1_700_000_000_002)
    store.completeWorker(group.id, 'worker-2', 1_700_000_000_003)
    assert.equal(
      store.startExecution(
        group.id,
        store.seal(group.id, group.revision, 1_700_000_000_004).group.revision,
        1_700_000_000_005,
      ).state,
      'in_progress',
    )

    const leaseInput = {
      groupId: group.id,
      ownerId: 'coordinator',
      expectedRevision: group.revision,
      leaseRequestId: 'tool-call-1',
      now: 1_700_000_000_006,
    }
    const lease = store.acquireExecutionLease(leaseInput)
    assert.equal(lease.ownerId, 'coordinator')
    assert.deepEqual(store.acquireExecutionLease(leaseInput), lease)
    assert.throws(() => {
      store.acquireExecutionLease({
        ...leaseInput,
        ownerId: 'worker-1',
        leaseRequestId: 'tool-call-2',
      })
    }, /work_group_writer_busy/u)

    store.close()
    store = await openWorkGroupStore(fixture.databasePath)
    assert.throws(() => {
      store.acquireExecutionLease({
        ...leaseInput,
        ownerId: 'worker-2',
        leaseRequestId: 'tool-call-3',
      })
    }, /work_group_writer_busy/u)
    assert.throws(() => {
      store.releaseExecutionLease({ ...leaseInput, ownerId: 'worker-1' })
    }, /work_group_lease_owner_mismatch/u)

    assert.equal(store.releaseExecutionLease(leaseInput), true)
    assert.throws(() => {
      store.acquireExecutionLease(leaseInput)
    }, /work_group_lease_not_active/u)
    assert.equal(
      store.acquireExecutionLease({
        ...leaseInput,
        ownerId: 'worker-1',
        leaseRequestId: 'tool-call-4',
        now: 1_700_000_000_007,
      }).ownerId,
      'worker-1',
    )
  } finally {
    store.close()
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('work-group store: v1 databaseをlease対応schemaへmigrateしgroup stateを保持する', async () => {
  const fixture = await makeStoreFixture()
  let store = await openWorkGroupStore(fixture.databasePath)
  let storeOpen = true

  try {
    const group = store.begin({
      requestKey: 'coordinator:migrate-v1',
      coordinatorId: 'coordinator',
      target: { ...target, branch: 'refs/heads/migrate-v1' },
      workerIds: ['worker-1'],
      now: 1_700_000_000_000,
    })
    store.completeWorker(group.id, 'worker-1', 1_700_000_000_001)
    const sealed = store.seal(group.id, group.revision, 1_700_000_000_002)
    store.close()
    storeOpen = false

    const legacy = new DatabaseSync(fixture.databasePath)
    legacy.exec(
      'DROP TABLE work_group_execution_lease_requests; DROP TABLE work_group_execution_completions; DROP TABLE work_group_execution_leases; PRAGMA user_version = 1',
    )
    legacy.close()

    store = await openWorkGroupStore(fixture.databasePath)
    storeOpen = true
    assert.deepEqual(
      store.begin({
        requestKey: 'coordinator:migrate-v1',
        coordinatorId: 'coordinator',
        target: { ...target, branch: 'refs/heads/migrate-v1' },
        workerIds: ['worker-1'],
        now: 1_700_000_000_003,
      }),
      sealed.group,
    )
    assert.equal(
      store.startExecution(group.id, sealed.group.revision, 1_700_000_000_004).state,
      'in_progress',
    )
    assert.equal(
      store.acquireExecutionLease({
        groupId: group.id,
        ownerId: 'worker-1',
        expectedRevision: group.revision,
        leaseRequestId: 'migrated-lease',
        now: 1_700_000_000_005,
      }).workGroupId,
      group.id,
    )
  } finally {
    if (storeOpen) store.close()
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('work-group store: v3 migrationはactive leaseをhistoryへ引き継ぐ', async () => {
  const fixture = await makeStoreFixture()
  let store = await openWorkGroupStore(fixture.databasePath)
  let storeOpen = true

  try {
    const group = store.begin({
      requestKey: 'coordinator:migrate-active-lease',
      coordinatorId: 'coordinator',
      target: { ...target, branch: 'refs/heads/migrate-active-lease' },
      workerIds: [],
      now: 1_700_000_000_000,
    })
    store.startExecution(
      group.id,
      store.seal(group.id, group.revision, 1_700_000_000_001).group.revision,
      1_700_000_000_002,
    )
    const leaseInput = {
      groupId: group.id,
      ownerId: 'coordinator',
      expectedRevision: group.revision,
      leaseRequestId: 'active-before-migration',
      now: 1_700_000_000_003,
    }
    await expectSameAfter(store.acquireExecutionLease(leaseInput), async () => {
      store.close()
      storeOpen = false

      const legacy = new DatabaseSync(fixture.databasePath)
      legacy.exec(
        'DROP TABLE work_group_execution_lease_requests; ALTER TABLE work_group_execution_leases DROP COLUMN current_head_sha; PRAGMA user_version = 3',
      )
      legacy.close()

      store = await openWorkGroupStore(fixture.databasePath)
      storeOpen = true
      return store.acquireExecutionLease(leaseInput)
    })
    assert.equal(store.releaseExecutionLease(leaseInput), true)
  } finally {
    if (storeOpen) store.close()
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('work-group store: write authorizationはlease holderだけに認め、release後は拒否する', async () => {
  const fixture = await makeStoreFixture()
  const store = await openWorkGroupStore(fixture.databasePath)

  try {
    const group = store.begin({
      requestKey: 'coordinator:writer-authorization',
      coordinatorId: 'coordinator',
      target: { ...target, branch: 'refs/heads/writer-authorization' },
      workerIds: [],
      now: 1_700_000_000_000,
    })
    assert.equal(store.hasActiveExecutionLease('coordinator'), false)

    store.startExecution(
      group.id,
      store.seal(group.id, group.revision, 1_700_000_000_001).group.revision,
      1_700_000_000_002,
    )
    const leaseInput = {
      groupId: group.id,
      ownerId: 'coordinator',
      expectedRevision: group.revision,
      leaseRequestId: 'writer-authorization-lease',
      now: 1_700_000_000_003,
    }
    store.acquireExecutionLease(leaseInput)
    assert.equal(store.hasActiveExecutionLease('coordinator'), true)
    assert.equal(store.hasActiveExecutionLease('another-conversation'), false)
    assert.deepEqual(store.getActiveExecutionForOwner('coordinator'), {
      group: store.getActiveGroupForCoordinator('coordinator'),
      lease: {
        workGroupId: group.id,
        ownerId: 'coordinator',
        revision: group.revision,
        leaseRequestId: leaseInput.leaseRequestId,
        acquiredAt: leaseInput.now,
        currentHeadSha: target.headSha,
      },
    })
    const committedHead = 'b'.repeat(40)
    assert.equal(
      store.updateExecutionHead({
        ownerId: 'coordinator',
        leaseRequestId: leaseInput.leaseRequestId,
        expectedRevision: group.revision,
        expectedHeadSha: target.headSha,
        nextHeadSha: committedHead,
      }),
      true,
    )
    assert.equal(
      store.getActiveExecutionForOwner('coordinator')?.lease.currentHeadSha,
      committedHead,
    )
    assert.throws(() => {
      store.updateExecutionHead({
        ownerId: 'coordinator',
        leaseRequestId: leaseInput.leaseRequestId,
        expectedRevision: group.revision,
        expectedHeadSha: target.headSha,
        nextHeadSha: 'c'.repeat(40),
      })
    }, /work_group_lease_head_changed/u)

    store.releaseExecutionLease(leaseInput)
    assert.equal(store.hasActiveExecutionLease('coordinator'), false)
    assert.equal(store.getActiveExecutionForOwner('coordinator'), undefined)
  } finally {
    store.close()
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('work-group store: coordinatorのactive groupはruntime bindingとして一意に取得する', async () => {
  const fixture = await makeStoreFixture()
  const store = await openWorkGroupStore(fixture.databasePath)

  try {
    await expectSameAfter(
      store.begin({
        requestKey: 'coordinator:active-binding',
        coordinatorId: 'coordinator',
        target: { ...target, branch: 'refs/heads/active-binding' },
        workerIds: [],
        now: 1_700_000_000_000,
      }),
      () => {
        return store.getActiveGroupForCoordinator('coordinator')
      },
    )
    assert.equal(store.getActiveGroupForCoordinator('another-conversation'), undefined)
    assert.throws(() => {
      store.begin({
        requestKey: 'coordinator:active-binding-second',
        coordinatorId: 'coordinator',
        target: { ...target, branch: 'refs/heads/another-binding' },
        workerIds: [],
        now: 1_700_000_000_001,
      })
    }, /work_group_coordinator_busy/)
  } finally {
    store.close()
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('work-group store: execution完了を冪等に記録し、次のqueued groupへreservationを渡す', async () => {
  const fixture = await makeStoreFixture()
  const store = await openWorkGroupStore(fixture.databasePath)

  try {
    const first = store.begin({
      requestKey: 'coordinator:first',
      coordinatorId: 'coordinator-1',
      target: { ...target, branch: 'refs/heads/completion' },
      workerIds: [],
      now: 1_700_000_000_000,
    })
    const second = store.begin({
      requestKey: 'coordinator:second',
      coordinatorId: 'coordinator-2',
      target: {
        ...target,
        branch: 'refs/heads/completion',
        pullRequestUrl: 'https://github.com/koh110/araya/pull/124',
      },
      workerIds: [],
      now: 1_700_000_000_001,
    })
    assert.equal(
      store.begin({
        requestKey: 'coordinator:third',
        coordinatorId: 'coordinator-3',
        target: {
          ...target,
          branch: 'refs/heads/completion',
          pullRequestUrl: 'https://github.com/koh110/araya/pull/125',
        },
        workerIds: [],
        now: 1_700_000_000_002,
      }).state,
      'queued',
    )
    assert.equal(second.state, 'queued')

    store.startExecution(
      first.id,
      store.seal(first.id, first.revision, 1_700_000_000_003).group.revision,
      1_700_000_000_004,
    )
    const completionInput = {
      groupId: first.id,
      ownerId: 'coordinator-1',
      expectedRevision: first.revision,
      leaseRequestId: 'writer-1',
      now: 1_700_000_000_005,
    }
    store.acquireExecutionLease(completionInput)

    const completed = store.completeExecution(completionInput)
    assert.equal(completed.group.state, 'completed')
    assert.equal(completed.promotedGroupId, second.id)
    assert.deepEqual(store.completeExecution(completionInput), completed)
    assert.equal(
      store.begin({
        requestKey: 'coordinator:second',
        coordinatorId: 'coordinator-2',
        target: {
          ...target,
          branch: 'refs/heads/completion',
          pullRequestUrl: 'https://github.com/koh110/araya/pull/124',
        },
        workerIds: [],
        now: 1_700_000_000_006,
      }).state,
      'collecting',
    )
    assert.equal(
      store.begin({
        requestKey: 'coordinator:fourth',
        coordinatorId: 'coordinator-4',
        target: { ...target, branch: 'refs/heads/completion' },
        workerIds: [],
        now: 1_700_000_000_007,
      }).state,
      'queued',
    )
  } finally {
    store.close()
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})
