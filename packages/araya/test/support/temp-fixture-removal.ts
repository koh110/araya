import fs from 'node:fs/promises'
import path from 'node:path'

// teardown 中の late recreate に対するガード (issue #70 → issue #87)。
// host.close() は await 済みでも、durable storage の sqlite (-wal / -shm) や
// pi-coding-agent の models / auth store (FileAuthStorageBackend.ensureParentDir + ensureFileExists +
// proper-lockfile の `<file>.lock` dir)、pi-durable の NodeExecutionEnv.writeFile / mkdir
// (mkdir({recursive:true}) で devRoot や dataDir を再生成) が fixture 直下の data / pi / dev を
// 削除中に recreate する窓が残る。Node の fs.rm は readdir できた children を消し終えてから rmdir するので、
// その間に recreate が入ると ENOTEMPTY: directory not empty, rmdir '<fixture root>' になる。
// root が無くなるまで削除をやり直し、late recreate をまとめてスイープする。
//
// 置き場は test 用 helper dir (packages/araya/test/support)。tsconfig.build.json の include は
// packages/araya/bin と packages/araya/src の *.ts (test file は除く) だけなので、ここは dist に出ず
// production code から import されない。

const FIXTURE_REMOVAL_TIMEOUT_MS = 10_000
const FIXTURE_REMOVAL_RETRY_DELAY_MS = 100
export const TRANSIENT_REMOVAL_ERROR_CODES = new Set(['ENOTEMPTY', 'EBUSY', 'EAGAIN', 'EPERM'])

function errorCode(error: unknown) {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  return typeof error.code === 'string' ? error.code : undefined
}

/** 削除を試行して transient error で失敗した 1 試行の記録 (1 始まり)。 */
export type TempRemovalFailure = {
  attempt: number
  code: string | undefined
  message: string
}

export type RemoveTempFixtureOptions = {
  timeoutMs?: number
  retryDelayMs?: number
  /** retry になった各試行を順に受け取る callback。test 側で retry 回数を assert できるようにする。 */
  onRetry?: (failure: TempRemovalFailure) => void
  /** test で late recreate の race を決定的に再現するための差し替え。既定は Node の fs.rm。 */
  removeImpl?: (root: string, retryDelayMs: number) => Promise<void>
}

export type TempRemovalResult = {
  /** root が無いことを観測して帰る (期限内に観測できなければ throw)。 */
  removed: boolean
  /** 削除を試行した回数。 */
  attempts: number
  /** 失敗後にやり直した回数 (attempts - 1)。 */
  retries: number
  /** transient error で失敗した試行の一覧。onRetry が受け取ったものと同じ順。 */
  failures: TempRemovalFailure[]
}

async function defaultRemoveImpl(root: string, retryDelayMs: number) {
  await fs.rm(root, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: retryDelayMs,
  })
}

export async function fixtureRootExists(root: string) {
  try {
    await fs.stat(root)

    return true
  } catch (error) {
    return errorCode(error) !== 'ENOENT'
  }
}

const MAX_REMAINING_TREE_ENTRIES = 100
const MAX_REMAINING_TREE_DEPTH = 4
const MAX_FAILURE_MESSAGE_LENGTH = 300
const MAX_REPORTED_FAILURES = 20

async function remainingTree(root: string) {
  const lines: string[] = []
  let visited = 0

  async function visit(directory: string, prefix: string, depth: number) {
    let entries: import('node:fs').Dirent[]

    try {
      entries = await fs.readdir(directory, { withFileTypes: true })
    } catch (error) {
      lines.push(`${prefix}<unreadable: ${errorCode(error) ?? 'unknown'}>`)
      return
    }

    for (const entry of entries) {
      if (visited >= MAX_REMAINING_TREE_ENTRIES) {
        lines.push(`${prefix}… (tree truncated at ${MAX_REMAINING_TREE_ENTRIES} entries)`)
        return
      }

      visited += 1
      lines.push(`${prefix}${entry.name}${entry.isDirectory() ? '/' : ''}`)

      if (entry.isDirectory() && depth < MAX_REMAINING_TREE_DEPTH) {
        await visit(path.join(directory, entry.name), `${prefix}  `, depth + 1)
      }
    }
  }

  await visit(root, '', 0)
  return lines.join('\n') || '<empty or removed during inspection>'
}

function failureSummary(failures: TempRemovalFailure[]) {
  const recent = failures.slice(-MAX_REPORTED_FAILURES)
  const omitted = failures.length - recent.length
  const lines = recent.map((failure) => {
    return `#${failure.attempt} code=${failure.code ?? 'none'} ${failure.message.slice(
      0,
      MAX_FAILURE_MESSAGE_LENGTH,
    )}${failure.message.length > MAX_FAILURE_MESSAGE_LENGTH ? '…' : ''}`
  })

  if (omitted > 0) lines.unshift(`… ${omitted} earlier failure(s) omitted`)
  return lines.join('\n') || '<no transient removal errors>'
}

// timeout を観測した時点の状態。残 entry、経過時間、残 tree の順に取る
async function inspectTimedOutRoot(root: string, startedAt: number) {
  return {
    remaining: await fs.readdir(root).catch(() => {
      return ['<unreadable>']
    }),
    elapsedMs: Date.now() - startedAt,
    tree: await remainingTree(root),
  }
}

/**
 * agent host fixture (mkdtemp した tmp dir) を root が無くなるまで削除する。
 * 戻り値の attempts / retries / failures で retry 回数を test から観測できる。
 * timeout 以内に消えなければ最後の transient error、又は残 entry を添えた Error を throw する。
 */
export async function removeTempFixture(
  fixture: { root: string },
  options: RemoveTempFixtureOptions = {},
) {
  const timeoutMs = options.timeoutMs ?? FIXTURE_REMOVAL_TIMEOUT_MS
  const retryDelayMs = options.retryDelayMs ?? FIXTURE_REMOVAL_RETRY_DELAY_MS
  const removeImpl = options.removeImpl ?? defaultRemoveImpl
  const startedAt = Date.now()
  const deadline = startedAt + timeoutMs
  const failures: TempRemovalFailure[] = []
  let attempts = 0
  let lastError: unknown
  let timedOut = false

  while (await fixtureRootExists(fixture.root)) {
    attempts += 1
    lastError = undefined

    try {
      await removeImpl(fixture.root, retryDelayMs)
    } catch (error) {
      const code = errorCode(error)

      if (code !== undefined && !TRANSIENT_REMOVAL_ERROR_CODES.has(code)) {
        throw error
      }

      lastError = error

      const failure: TempRemovalFailure = {
        attempt: attempts,
        code,
        message: error instanceof Error ? error.message : String(error),
      }

      failures.push(failure)
      options.onRetry?.(failure)
    }

    if (!(await fixtureRootExists(fixture.root))) {
      break
    }

    if (Date.now() >= deadline) {
      timedOut = true
      break
    }

    await new Promise((resolve) => {
      setTimeout(resolve, retryDelayMs)
    })
  }

  // ここで root を stat し直さない。消えたと観測した直後の late recreate を、期限内でも timeout にしてしまう
  if (timedOut) {
    const { remaining, elapsedMs, tree } = await inspectTimedOutRoot(fixture.root, startedAt)
    const diagnostics = [
      `elapsed=${elapsedMs}ms`,
      `attempts=${attempts}`,
      `transient failures (${failures.length}):\n${failureSummary(failures)}`,
      `remaining tree:\n${tree}`,
    ].join('\n')

    if (lastError !== undefined) {
      const wrapped = new Error(
        `agent fixture の teardown が ${timeoutMs}ms 以内に ${fixture.root} を削除できませんでした\n${diagnostics}`,
        { cause: lastError },
      )
      const code = errorCode(lastError)
      if (code !== undefined) Object.assign(wrapped, { code })
      throw wrapped
    }

    throw new Error(
      `agent fixture の teardown が ${timeoutMs}ms 以内に ${fixture.root} を削除できませんでした (残 entry: ${remaining.join(', ')})\n${diagnostics}`,
    )
  }

  // ここまで来たら root が無いことを観測している (観測できないまま期限が切れた場合は上で throw している)。
  // 観測後の書き戻しは拾えない
  return {
    removed: true,
    attempts,
    retries: Math.max(0, attempts - 1),
    failures,
  } satisfies TempRemovalResult
}
