import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import type { ToolExecutionResult, ToolRegistration } from '@earendil-works/pi-durable'

import type { ActiveWorkGroupExecution, WorkGroupTarget } from './work-groups.ts'

export type WorkGroupRuntimeStore = {
  getActiveExecutionForOwner(ownerId: string): ActiveWorkGroupExecution | undefined
  updateExecutionHead(input: {
    ownerId: string
    leaseRequestId: string
    expectedRevision: number
    expectedHeadSha: string
    nextHeadSha: string
  }): boolean
}

export type WorkGroupTargetResolver = (cwd: string) => Promise<WorkGroupTarget>

function textResult(text: string, isError = false) {
  return {
    output: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  } satisfies ToolExecutionResult
}

// lease が無くても実行してよい read-only な bash コマンドだけを許可する。
// 書き込み・外部送信・複合コマンド（pipe・リダイレクト・置換）は fail-closed で拒否する。
// Loop の判断待ちへの回答のような read-only 確認は work group を作らずに済むため、
// lease 必須にすると回答が宙に浮く（2026-12-21 の 3 件の回答が lease 拒否で未実施になった）。
export function isReadOnlyBashCommand(command: unknown) {
  if (typeof command !== 'string' || command.trim() === '') return false
  if (/[;&|<>`$\n\r]/.test(command)) return false
  const tokens = command.trim().split(/\s+/)
  const [program, subcommand, subSubcommand] = tokens
  if (program === 'gh') {
    if (subcommand === 'pr' && ['view', 'list', 'checks', 'status'].includes(subSubcommand ?? '')) {
      return true
    }
    if (subcommand === 'issue' && ['view', 'list'].includes(subSubcommand ?? '')) return true
    if (subcommand === 'repo' && subSubcommand === 'view') return true
    if (subcommand === 'api') {
      // gh api は既定 GET。明示的な非 GET・body 指定があれば書き込みの可能性があるため拒否する。
      return !tokens.some((token, index) => {
        return (
          token === '-X' ||
          token === '--method' ||
          token.startsWith('--method=') ||
          token === '-f' ||
          token === '-F' ||
          token === '--field' ||
          token === '--raw-field' ||
          token === '--input' ||
          (index > 0 && tokens[index - 1] === '-X' && token.toUpperCase() !== 'GET')
        )
      })
    }
    return false
  }
  if (program === 'git') {
    if (
      ['status', 'log', 'diff', 'show', 'ls-files', 'describe', 'rev-parse'].includes(
        subcommand ?? '',
      )
    ) {
      return true
    }
    if (subcommand === 'branch') return tokens.includes('--show-current') || tokens.includes('-l')
    if (subcommand === 'remote') return subSubcommand === 'get-url' || subSubcommand === '-v'
    return false
  }
  return program === 'ls' || program === 'pwd'
}

export function gateWriterTools(
  tools: readonly ToolRegistration[],
  store: WorkGroupRuntimeStore,
  cwd: string,
  resolveTarget: WorkGroupTargetResolver = resolveCheckoutWorkGroupTarget,
) {
  return tools.map<ToolRegistration>((tool) => {
    return {
      ...tool,
      async execute(args, api, context) {
        // read-only な bash は lease を要求しない。書き込み系は従来どおり lease 必須。
        if (
          tool.name === 'bash' &&
          typeof args === 'object' &&
          args !== null &&
          isReadOnlyBashCommand(Reflect.get(args, 'command'))
        ) {
          return tool.execute(args, api, context)
        }
        const ownerId = String(api.conversationId)
        let execution: ActiveWorkGroupExecution
        let before: WorkGroupTarget
        try {
          const active = store.getActiveExecutionForOwner(ownerId)
          if (active === undefined) {
            return textResult(
              'work_group_write_denied: this conversation has no active execution lease',
              true,
            )
          }
          execution = active
          before = await resolveTarget(cwd)
          if (
            !sameWorkGroupCheckout(execution.group.target, before) ||
            execution.lease.currentHeadSha !== before.headSha
          ) {
            return textResult(
              'work_group_write_denied: checkout target changed after authorization',
              true,
            )
          }
        } catch {
          return textResult('work_group_write_denied: lease or checkout validation failed', true)
        }

        return recordExecutionHead(
          await tool.execute(args, api, context),
          ownerId,
          execution,
          before,
        )
      },
    }
  })

  // tool の実行後に checkout を再確認し、lease の head を進める
  async function recordExecutionHead(
    result: Awaited<ReturnType<ToolRegistration['execute']>>,
    ownerId: string,
    execution: ActiveWorkGroupExecution,
    before: WorkGroupTarget,
  ) {
    try {
      const after = await resolveTarget(cwd)
      if (!sameWorkGroupCheckout(execution.group.target, after)) {
        return textResult(
          'work_group_write_state_uncertain: checkout identity changed during the tool call',
          true,
        )
      }
      store.updateExecutionHead({
        ownerId,
        leaseRequestId: execution.lease.leaseRequestId,
        expectedRevision: execution.lease.revision,
        expectedHeadSha: before.headSha,
        nextHeadSha: after.headSha,
      })
    } catch {
      return textResult(
        'work_group_write_state_uncertain: side effect may have occurred; checkout validation failed',
        true,
      )
    }
    return result
  }
}

function sameWorkGroupCheckout(left: WorkGroupTarget, right: WorkGroupTarget) {
  return (
    left.repositoryId === right.repositoryId &&
    left.repository === right.repository &&
    left.branch === right.branch &&
    left.pullRequestUrl === right.pullRequestUrl
  )
}

export type GitCommandRunner = (args: readonly string[], cwd: string) => Promise<string>

const execFileAsync = promisify(execFile)

async function runGit(args: readonly string[], cwd: string) {
  try {
    return (
      await execFileAsync('git', [...args], {
        cwd,
        encoding: 'utf8',
        timeout: 10_000,
        maxBuffer: 8_192,
        windowsHide: true,
      })
    ).stdout
  } catch {
    // stderr can contain user-controlled remote values; expose only a stable failure code.
    throw new Error('work_group_target_git_query_failed')
  }
}

function parseRepository(remoteUrl: string) {
  const remote = remoteUrl.trim()
  let host: string
  let repositoryPath: string

  const scpRemote = remote.includes('://') ? null : /^(?:[^@/:]+@)?([^/:]+):([^:]+)$/.exec(remote)
  if (scpRemote !== null) {
    host = scpRemote[1] ?? ''
    repositoryPath = scpRemote[2] ?? ''
  } else {
    let url: URL
    try {
      url = new URL(remote)
    } catch {
      throw new Error('work_group_target_remote_unsupported')
    }
    if (url.protocol !== 'https:' && url.protocol !== 'ssh:') {
      throw new Error('work_group_target_remote_unsupported')
    }
    host = url.hostname
    repositoryPath = url.pathname.replace(/^\//, '')
  }

  if (host.toLowerCase() !== 'github.com') {
    throw new Error('work_group_target_remote_unsupported')
  }
  const segments = repositoryPath.replace(/\.git$/i, '').split('/')
  if (
    segments.length !== 2 ||
    segments.some((segment) => {
      return !/^[A-Za-z0-9_.-]+$/.test(segment)
    })
  ) {
    throw new Error('work_group_target_repository_invalid')
  }
  const repository = `${segments[0]}/${segments[1]}`
  return { repository, repositoryId: repository.toLowerCase() }
}

// satisfies では pullRequestUrl が null 型に絞られるため、引数の型で WorkGroupTarget に揃える
function toWorkGroupTarget(target: WorkGroupTarget) {
  return target
}

export function parseWorkGroupTargetFromGitInfo(
  remoteUrl: string,
  branchName: string,
  headSha: string,
) {
  const branchOutput = branchName.replace(/\r?\n$/, '')
  const branch = branchOutput.trim()
  if (branch === '') throw new Error('work_group_target_detached_head')
  if (
    branch !== branchOutput ||
    branch.startsWith('-') ||
    branch.includes('..') ||
    branch.includes('@{')
  ) {
    throw new Error('work_group_target_branch_invalid')
  }
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(headSha.trim())) {
    throw new Error('work_group_target_head_invalid')
  }
  const { repository, repositoryId } = parseRepository(remoteUrl)
  return toWorkGroupTarget({
    repositoryId,
    repository,
    branch: `refs/heads/${branch}`,
    headSha: headSha.trim().toLowerCase(),
    pullRequestUrl: null,
  })
}

const CHECKOUT_TARGET_GIT_COMMANDS = [
  ['rev-parse', '--show-toplevel'],
  ['remote', 'get-url', 'origin'],
  ['branch', '--show-current'],
  ['rev-parse', 'HEAD'],
] as const

export async function resolveCheckoutWorkGroupTarget(cwd: string, run: GitCommandRunner = runGit) {
  if (cwd.trim() === '') throw new Error('work_group_target_cwd_invalid')
  let values: string[]
  try {
    values = await Promise.all(
      CHECKOUT_TARGET_GIT_COMMANDS.map((args) => {
        return run(args, cwd)
      }),
    )
  } catch {
    throw new Error('work_group_target_resolution_failed')
  }
  const [root, remote, branch, headSha] = values
  if (root?.trim() === '' || root === undefined) {
    throw new Error('work_group_target_repository_root_missing')
  }
  return parseWorkGroupTargetFromGitInfo(remote ?? '', branch ?? '', headSha ?? '')
}
