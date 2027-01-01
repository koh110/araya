import { runBoundedCommand } from '../infrastructure/process.ts'

type Target = { repo: string; number: number; expectedHead: string; cwd: string }
type Dependencies = {
  runCommand?: typeof runBoundedCommand
  env?: Readonly<Record<string, string | undefined>>
}

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u
const SHA = /^[a-f0-9]{40}$/u
const LOGIN = /^[A-Za-z0-9_.-]+$/u
const PR_FIELDS = 'state,author,headRefOid,headRefName,headRepositoryOwner,headRepository'

function object(value: unknown) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('ci_repair_invalid_response: GitHub の値が object ではありません')
  }
  const record: Record<string, unknown> = Object.fromEntries(Object.entries(value))
  return record
}

function login(value: unknown) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('ci_repair_author_unknown: PR author / head repository owner を確認できません')
  }
  const name = object(value).login
  if (
    typeof name !== 'string' ||
    name.length > 80 ||
    !(LOGIN.test(name) || name === 'app/dependabot' || name === 'dependabot[bot]')
  ) {
    throw new Error('ci_repair_author_unknown: PR author / head repository owner を確認できません')
  }
  return name
}

function headRef(value: unknown) {
  if (typeof value !== 'string' || value === '' || value.length > 200) {
    throw new Error('ci_repair_ref_invalid: PR の head ref が不正です')
  }
  return value
}

export async function runCiRepairPush(target: Target, deps: Dependencies = {}) {
  if (
    !REPO.test(target.repo) ||
    !Number.isSafeInteger(target.number) ||
    target.number <= 0 ||
    !SHA.test(target.expectedHead) ||
    typeof target.cwd !== 'string' ||
    target.cwd.trim() === ''
  ) {
    throw new Error(
      'ci_repair_invalid_argument: repo / number / expected-head / cwd を確認してください',
    )
  }
  const command = async (program: string, args: string[]) => {
    const result = await (deps.runCommand ?? runBoundedCommand)(program, args, {
      cwd: target.cwd,
      env: deps.env,
      timeoutMs: 60_000,
      stdout: { mode: 'strict', limitBytes: 128 * 1024 },
      stderr: { mode: 'strict', limitBytes: 16 * 1024 },
    })
    if (
      result.exitCode !== 0 ||
      result.terminationReason !== undefined ||
      !result.terminationConfirmed
    ) {
      // stderr は資格情報を含む可能性があるので、agent の出力へ転送しない
      throw new Error(
        `ci_repair_command_failed: ${program} ${args[0]} (exit ${result.exitCode ?? 'null'})`,
      )
    }
    return result.stdout.trim()
  }
  const actor = await command('gh', ['api', 'user', '--hostname', 'github.com', '--jq', '.login'])
  if (!LOGIN.test(actor) || actor.length > 80) {
    throw new Error('ci_repair_identity_unknown: GitHub の本人アカウントを確認できません')
  }
  const prUrl = `https://github.com/${target.repo}/pull/${target.number}`
  const readPr = async () => {
    const raw = await command('gh', [
      'pr',
      'view',
      String(target.number),
      '--repo',
      target.repo,
      '--json',
      PR_FIELDS,
    ])
    try {
      return object(JSON.parse(raw))
    } catch {
      throw new Error('ci_repair_invalid_response: PR の metadata を読めません')
    }
  }
  const before = await readPr()
  const author = login(before.author)
  const isOwnPr = author.toLowerCase() === actor.toLowerCase()
  if (!isOwnPr && author !== 'app/dependabot' && author !== 'dependabot[bot]') {
    throw new Error('ci_repair_author_denied: PR author に commit/push 権限がありません')
  }
  const repoOwner = login(before.headRepositoryOwner)
  const repoName = object(before.headRepository).name
  const headRepo = `${repoOwner}/${repoName}`
  if (
    before.state !== 'OPEN' ||
    before.headRefOid !== target.expectedHead ||
    typeof repoName !== 'string' ||
    !REPO.test(headRepo) ||
    (headRepo.toLowerCase() !== target.repo.toLowerCase() &&
      (!isOwnPr || repoOwner.toLowerCase() !== actor.toLowerCase()))
  ) {
    throw new Error('ci_repair_target_changed: PR の head / repository / state が一致しません')
  }
  const branch = headRef(before.headRefName)

  await command('git', ['check-ref-format', `refs/heads/${branch}`])
  const status = await command('git', ['status', '--porcelain=v1', '--untracked-files=all'])
  if (status !== '') throw new Error('ci_repair_checkout_dirty: checkout に未保存の変更があります')
  const localHead = await command('git', ['rev-parse', '--verify', 'HEAD'])
  if (!SHA.test(localHead) || localHead === target.expectedHead) {
    throw new Error('ci_repair_commit_missing: 修正 commit がありません')
  }
  await command('git', ['merge-base', '--is-ancestor', target.expectedHead, localHead])
  const remote = `https://github.com/${headRepo}.git`
  const ref = `refs/heads/${branch}`
  const remoteHead = async () => {
    const output = await command('git', ['ls-remote', '--heads', remote, ref])
    const match = /^([a-f0-9]{40})\t(refs\/heads\/[^\s]+)$/u.exec(output)
    if (match === null || match[2] !== ref)
      throw new Error('ci_repair_remote_unknown: head ref を確認できません')
    return match[1]
  }
  if ((await remoteHead()) !== target.expectedHead) {
    throw new Error('ci_repair_remote_moved: push 前に PR head が移動しました')
  }
  // 通常 push は remote の競合時に non-fast-forward で拒否される。force option は付けない
  try {
    await command('git', ['push', remote, `${localHead}:${ref}`])
  } catch {
    throw new Error(
      `ci_repair_push_uncertain: ${prUrl} の push 結果不明。PR head を読み直してください`,
    )
  }
  try {
    const after = await readPr()
    if (
      after.state !== 'OPEN' ||
      after.headRefOid !== localHead ||
      login(after.author) !== author ||
      headRef(after.headRefName) !== branch ||
      login(after.headRepositoryOwner) !== repoOwner ||
      object(after.headRepository).name !== repoName ||
      (await remoteHead()) !== localHead
    ) {
      throw new Error('head changed')
    }
  } catch {
    throw new Error(
      `ci_repair_read_back_uncertain: ${prUrl} は push 済みの可能性があり結果不明です`,
    )
  }
  return { url: prUrl, headRefOid: localHead }
}
