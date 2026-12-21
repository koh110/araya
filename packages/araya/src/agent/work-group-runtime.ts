import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { obj, str } from '@earendil-works/pi-schema'
import {
  defineTool,
  type ToolExecutionResult,
  type ToolRegistration,
} from '@earendil-works/pi-durable'

import type {
  ActiveWorkGroupExecution,
  BeginWorkGroupInput,
  CompleteWorkGroupExecutionInput,
  ProposeWorkQuestionsInput,
  SealedWorkGroup,
  WorkGroupExecutionLease,
  WorkGroupSnapshot,
  WorkGroupTarget,
} from './work-groups.ts'

export type WorkGroupRuntimeStore = {
  begin(input: BeginWorkGroupInput): WorkGroupSnapshot
  getActiveGroupForCoordinator(coordinatorId: string): WorkGroupSnapshot | undefined
  propose(input: ProposeWorkQuestionsInput): readonly unknown[]
  seal(groupId: string, expectedRevision: number, now: number): SealedWorkGroup
  startExecution(groupId: string, expectedRevision: number, now: number): WorkGroupSnapshot
  acquireExecutionLease(input: {
    groupId: string
    ownerId: string
    expectedRevision: number
    leaseRequestId: string
    now: number
  }): WorkGroupExecutionLease
  getActiveExecutionForOwner(ownerId: string): ActiveWorkGroupExecution | undefined
  updateExecutionHead(input: {
    ownerId: string
    leaseRequestId: string
    expectedRevision: number
    expectedHeadSha: string
    nextHeadSha: string
  }): boolean
  completeExecution(input: CompleteWorkGroupExecutionInput): {
    group: WorkGroupSnapshot
    promotedGroupId: string | null
  }
}

export type WorkGroupTargetResolver = (cwd: string) => Promise<WorkGroupTarget>

function textResult(text: string, isError = false): ToolExecutionResult {
  return {
    output: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  } satisfies ToolExecutionResult
}

function currentGroup(store: WorkGroupRuntimeStore, coordinatorId: string) {
  const group = store.getActiveGroupForCoordinator(coordinatorId)
  if (group === undefined) throw new Error('work_group_not_started')
  return group
}

// lease が無くても実行してよい read-only な bash コマンドだけを許可する。
// 書き込み・外部送信・複合コマンド（pipe・リダイレクト・置換）は fail-closed で拒否する。
// Loop の判断待ちへの回答のような read-only 確認は work group を作らずに済むため、
// lease 必須にすると回答が宙に浮く（2026-12-21 の 3 件の回答が lease 拒否で未実施になった）。
export function isReadOnlyBashCommand(command: unknown): boolean {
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
    if (['status', 'log', 'diff', 'show', 'ls-files', 'describe', 'rev-parse'].includes(subcommand ?? '')) {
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
  store: Pick<WorkGroupRuntimeStore, 'getActiveExecutionForOwner' | 'updateExecutionHead'>,
  cwd: string,
  resolveTarget: WorkGroupTargetResolver = resolveCheckoutWorkGroupTarget,
): ToolRegistration[] {
  return tools.map((tool) => {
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

        const result = await tool.execute(args, api, context)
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
      },
    }
  })
}

function sameWorkGroupCheckout(left: WorkGroupTarget, right: WorkGroupTarget) {
  return (
    left.repositoryId === right.repositoryId &&
    left.repository === right.repository &&
    left.branch === right.branch &&
    left.pullRequestUrl === right.pullRequestUrl
  )
}

export function createWorkGroupTools(
  store: WorkGroupRuntimeStore,
  cwd: string,
  resolveTarget: WorkGroupTargetResolver = resolveCheckoutWorkGroupTarget,
) {
  const coordinator = (conversationId: number) => {
    return String(conversationId)
  }

  return [
    defineTool({
      name: 'begin_work_group',
      description:
        '現在のGitHub checkoutをruntimeが解決し、この会話のwork groupを永続作成する。コード変更前に必ず実行する。',
      parameters: obj({}),
      executionMode: 'sequential',
      async execute(_args, api) {
        try {
          const coordinatorId = coordinator(api.conversationId)
          const target = await resolveTarget(cwd)
          const group = store.begin({
            requestKey: `${coordinatorId}:${api.callId}`,
            coordinatorId,
            target,
            workerIds: [],
            now: api.now(),
          })
          return textResult(
            `work_group=${group.id} state=${group.state} target=${target.repository}@${target.branch} head=${target.headSha}`,
          )
        } catch (error) {
          const reason = error instanceof Error ? error.message : 'work_group_begin_failed'
          return textResult(`work_group_begin_failed: ${reason}`, true)
        }
      },
    }),
    defineTool({
      name: 'propose_work_group_question',
      description:
        '現在のwork groupに人間の判断が必要な質問を追加する。複数の質問は個別に登録してからsealする。',
      parameters: obj({
        question: str({ description: '人間に確認したい具体的な質問' }),
        context: str({ description: '判断に必要な前提と選択肢が持つ意味' }),
      }),
      executionMode: 'sequential',
      async execute(args, api) {
        try {
          const coordinatorId = coordinator(api.conversationId)
          const group = currentGroup(store, coordinatorId)
          const questions = store.propose({
            groupId: group.id,
            workerId: coordinatorId,
            expectedRevision: group.revision,
            proposalRequestId: api.callId,
            questions: [
              {
                localId: api.callId,
                question: args.question,
                context: args.context,
                allowFreeText: true,
                choices: [],
              },
            ],
            now: api.now(),
          })
          return textResult(
            `登録した質問数=${questions.length}。他の質問も登録した後、seal_work_groupを実行してください。`,
          )
        } catch (error) {
          const reason = error instanceof Error ? error.message : 'work_group_question_failed'
          return textResult(`work_group_question_failed: ${reason}`, true)
        }
      },
    }),
    defineTool({
      name: 'seal_work_group',
      description:
        '質問収集を閉じる。未回答の判断があれば人間回答待ちとなり、全回答後にstart_work_groupできる。',
      parameters: obj({}),
      executionMode: 'sequential',
      async execute(_args, api) {
        try {
          const group = currentGroup(store, coordinator(api.conversationId))
          const sealed = store.seal(group.id, group.revision, api.now())
          return textResult(
            `work_group state=${sealed.group.state} revision=${sealed.group.revision} questions=${sealed.questions.length}`,
          )
        } catch (error) {
          const reason = error instanceof Error ? error.message : 'work_group_seal_failed'
          return textResult(`work_group_seal_failed: ${reason}`, true)
        }
      },
    }),
    defineTool({
      name: 'work_group_status',
      description: 'この会話にruntime bindingされたwork groupの状態を取得する。',
      parameters: obj({}),
      async execute(_args, api) {
        try {
          const group = currentGroup(store, coordinator(api.conversationId))
          return textResult(
            `work_group state=${group.state} revision=${group.revision} target=${group.target.repository}@${group.target.branch} head=${group.target.headSha}`,
          )
        } catch (error) {
          const reason = error instanceof Error ? error.message : 'work_group_status_failed'
          return textResult(`work_group_status_failed: ${reason}`, true)
        }
      },
    }),
    defineTool({
      name: 'start_work_group',
      description:
        '人間判断が完了したwork groupのtargetを再検証し、この会話だけにwriter leaseを取得する。',
      parameters: obj({}),
      executionMode: 'sequential',
      async execute(_args, api) {
        try {
          const ownerId = coordinator(api.conversationId)
          const group = currentGroup(store, ownerId)
          const actualTarget = await resolveTarget(cwd)
          if (!sameWorkGroupTarget(group.target, actualTarget)) {
            return textResult(
              'work_group_stale_target: checkout changed; do not write under this authorization',
              true,
            )
          }
          const active = store.getActiveExecutionForOwner(ownerId)
          if (active !== undefined) {
            if (active.group.id !== group.id) throw new Error('work_group_writer_busy')
            return textResult(`writer lease already active for work_group=${group.id}`)
          }
          const started = store.startExecution(group.id, group.revision, api.now())
          const lease = store.acquireExecutionLease({
            groupId: started.id,
            ownerId,
            expectedRevision: started.revision,
            leaseRequestId: api.callId,
            now: api.now(),
          })
          return textResult(
            `writer lease acquired for work_group=${group.id} lease=${lease.leaseRequestId}`,
          )
        } catch (error) {
          const reason = error instanceof Error ? error.message : 'work_group_start_failed'
          return textResult(`work_group_start_failed: ${reason}`, true)
        }
      },
    }),
    defineTool({
      name: 'complete_work_group',
      description: 'コード変更と検証を終えた後、writer leaseを解放してwork groupを完了する。',
      parameters: obj({}),
      executionMode: 'sequential',
      async execute(_args, api) {
        try {
          const ownerId = coordinator(api.conversationId)
          const active = store.getActiveExecutionForOwner(ownerId)
          if (active === undefined) throw new Error('work_group_writer_lease_missing')
          const completed = store.completeExecution({
            groupId: active.group.id,
            ownerId,
            expectedRevision: active.lease.revision,
            leaseRequestId: active.lease.leaseRequestId,
            now: api.now(),
          })
          return textResult(
            `work_group completed=${completed.group.id} promoted=${completed.promotedGroupId ?? 'none'}`,
          )
        } catch (error) {
          const reason = error instanceof Error ? error.message : 'work_group_complete_failed'
          return textResult(`work_group_complete_failed: ${reason}`, true)
        }
      },
    }),
  ]
}

export type GitCommandRunner = (args: readonly string[], cwd: string) => Promise<string>

const execFileAsync = promisify(execFile)

const runGit: GitCommandRunner = async (args, cwd) => {
  try {
    const result = await execFileAsync('git', [...args], {
      cwd,
      encoding: 'utf8',
      timeout: 10_000,
      maxBuffer: 8_192,
      windowsHide: true,
    })
    return result.stdout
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
  const pathWithoutSuffix = repositoryPath.replace(/\.git$/i, '')
  const segments = pathWithoutSuffix.split('/')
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

export function parseWorkGroupTargetFromGitInfo(
  remoteUrl: string,
  branchName: string,
  headSha: string,
): WorkGroupTarget {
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
  return {
    repositoryId,
    repository,
    branch: `refs/heads/${branch}`,
    headSha: headSha.trim().toLowerCase(),
    pullRequestUrl: null,
  }
}

export async function resolveCheckoutWorkGroupTarget(
  cwd: string,
  run: GitCommandRunner = runGit,
): Promise<WorkGroupTarget> {
  if (cwd.trim() === '') throw new Error('work_group_target_cwd_invalid')
  const commands = [
    ['rev-parse', '--show-toplevel'],
    ['remote', 'get-url', 'origin'],
    ['branch', '--show-current'],
    ['rev-parse', 'HEAD'],
  ] as const
  let values: string[]
  try {
    values = await Promise.all(
      commands.map((args) => {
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

function sameWorkGroupTarget(left: WorkGroupTarget, right: WorkGroupTarget) {
  return (
    left.repositoryId === right.repositoryId &&
    left.repository === right.repository &&
    left.branch === right.branch &&
    left.headSha === right.headSha &&
    left.pullRequestUrl === right.pullRequestUrl
  )
}
