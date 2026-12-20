import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test, vi } from 'vite-plus/test'

import {
  TRANSIENT_REMOVAL_ERROR_CODES,
  fixtureRootExists,
  removeTempFixture,
  type TempRemovalFailure,
} from './support/temp-fixture-removal.ts'

async function makeRemovalFixture() {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-temp-fixture-removal-test-')),
  )

  for (const dir of ['data', 'pi', 'dev']) {
    await fs.mkdir(path.join(root, dir), { recursive: true })
  }

  return { root }
}

async function expectEnoent(root: string) {
  let code: string | undefined

  try {
    await fs.stat(root)
  } catch (error) {
    if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
      code = error.code
    }
  }

  assert.equal(code, 'ENOENT')
}

// host.test.ts / loop-agent.test.ts の teardown と同じ helper を、race を差し込んで決定的に検証する。
test('temp fixture removal: late recreate が出た ENOTEMPTY を retry で越えて root を消し、retry 回数を返す', async () => {
  const fixture = await makeRemovalFixture()
  const failures: TempRemovalFailure[] = []
  let attemptsSeen = 0

  try {
    const result = await removeTempFixture(fixture, {
      onRetry: (failure) => {
        failures.push(failure)
      },
      removeImpl: async (root) => {
        attemptsSeen += 1

        if (attemptsSeen === 1) {
          // Node の fs.rm と同じ手順 (readdir した children を消す -> rmdir) で、
          // children を消し終えた直後に late recreate が挟まる窓を再現する。
          for (const entry of await fs.readdir(root)) {
            await fs.rm(path.join(root, entry), { recursive: true, force: true })
          }

          await fs.mkdir(path.join(root, 'late-recreate'), { recursive: true })
          // ここで実際の ENOTEMPTY: directory not empty, rmdir '<root>' が出る
          await fs.rmdir(root)

          return
        }

        // 2 回目以降は素の削除。helper 自身の retry が late recreate をスイープする
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      },
    })

    assert.equal(result.removed, true)
    assert.equal(result.attempts, 2)
    assert.equal(result.retries, 1)
    assert.deepEqual(
      result.failures.map((failure) => {
        return [failure.attempt, failure.code]
      }),
      [[1, 'ENOTEMPTY']],
    )
    assert.deepEqual(
      failures.map((failure) => {
        return failure.code
      }),
      ['ENOTEMPTY'],
    )
    assert.match(failures[0]?.message ?? '', /ENOTEMPTY: directory not empty, rmdir/u)
    assert.deepEqual(result.failures, failures)
  } finally {
    await removeTempFixture(fixture)
  }

  await expectEnoent(fixture.root)
})

test('temp fixture removal: transient が続くと timeout 後に失敗し、retry 回数が記録される', async () => {
  const fixture = await makeRemovalFixture()
  const failures: TempRemovalFailure[] = []

  try {
    await assert.rejects(
      () => {
        return removeTempFixture(fixture, {
          timeoutMs: 400,
          retryDelayMs: 50,
          onRetry: (failure) => {
            failures.push(failure)
          },
          // 各試行で必ず late recreate が挟まり、rmdir が ENOTEMPTY で失敗し続ける
          removeImpl: async (root) => {
            await fs.mkdir(path.join(root, 'late-recreate'), { recursive: true })
            await fs.rmdir(root)
          },
        })
      },
      (error: unknown) => {
        assert.ok(error instanceof Error && 'code' in error)
        const code = error.code
        const message = error.message

        assert.equal(code, 'ENOTEMPTY')
        assert.match(message, /ENOTEMPTY: directory not empty, rmdir/u)
        assert.match(
          message,
          new RegExp(fixture.root.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'),
        )
        assert.match(message, /elapsed=\d+ms/u)
        assert.match(message, /attempts=\d+/u)
        assert.match(message, /transient failures \(\d+\):/u)
        assert.match(message, /code=ENOTEMPTY/u)
        assert.match(message, /remaining tree:\n/u)
        assert.match(message, /late-recreate\//u)

        return true
      },
    )

    // 1 試行で諦めずに timeout まで繰り返している (最低 2 試行 = 1 回以上の retry)
    assert.ok(failures.length >= 2, `retry 記録: ${failures.length}`)
    assert.deepEqual(
      failures.map((failure) => {
        return failure.attempt
      }),
      failures.map((_, index) => {
        return index + 1
      }),
    )
    assert.ok(
      failures.every((failure) => {
        return failure.code === undefined || TRANSIENT_REMOVAL_ERROR_CODES.has(failure.code)
      }),
    )
  } finally {
    await removeTempFixture(fixture)
  }

  await expectEnoent(fixture.root)
})

test('temp fixture removal: 削除後に root が復活したまま timeout になると 残 entry 入りの message で失敗する', async () => {
  const fixture = await makeRemovalFixture()

  try {
    await assert.rejects(
      () => {
        return removeTempFixture(fixture, {
          timeoutMs: 0,
          removeImpl: async (root) => {
            // 削除は成功するが、直後に host 側の mkdir 相当で root と子 dir が復活する窓
            await fs.rm(root, { recursive: true, force: true })
            await fs.mkdir(path.join(root, 'late-recreate'), { recursive: true })
          },
        })
      },
      (error: unknown) => {
        assert.ok(error instanceof Error)
        const message = error.message

        assert.match(message, /agent fixture の teardown が 0ms 以内に/u)
        assert.match(message, /を削除できませんでした \(残 entry: late-recreate\)/u)

        return true
      },
    )
  } finally {
    await removeTempFixture(fixture)
  }

  await expectEnoent(fixture.root)
})

test('temp fixture removal: 消えたと観測した直後に root が復活しても、期限内なら timeout にしない', async () => {
  const fixture = await makeRemovalFixture()
  const stat = fs.stat
  let recreated = false
  const statSpy = vi.spyOn(fs, 'stat').mockImplementation(async (target) => {
    try {
      return await stat(target)
    } catch (error) {
      // 削除後の確認が ENOENT になった直後に、host 側の mkdir 相当が割り込む
      if (!recreated && target === fixture.root) {
        recreated = true
        await fs.mkdir(path.join(fixture.root, 'data'), { recursive: true })
      }

      throw error
    }
  })

  try {
    const result = await removeTempFixture(fixture)

    assert.equal(recreated, true)
    assert.equal(result.removed, true)
    assert.equal(result.attempts, 1)
  } finally {
    statSpy.mockRestore()
    await removeTempFixture(fixture)
  }

  await expectEnoent(fixture.root)
})

test('temp fixture removal: transient でない error は retry せずにそのまま throw する', async () => {
  const fixture = await makeRemovalFixture()
  const failures: TempRemovalFailure[] = []

  try {
    await assert.rejects(
      () => {
        return removeTempFixture(fixture, {
          onRetry: (failure) => {
            failures.push(failure)
          },
          removeImpl: async () => {
            throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
          },
        })
      },
      (error: unknown) => {
        assert.ok(error instanceof Error && 'code' in error)
        assert.equal(error.code, 'EACCES')

        return true
      },
    )

    assert.deepEqual(failures, [])
    assert.equal(await fixtureRootExists(fixture.root), true)
  } finally {
    await removeTempFixture(fixture)
  }

  await expectEnoent(fixture.root)
})
