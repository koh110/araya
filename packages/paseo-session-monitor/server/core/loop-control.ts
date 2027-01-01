import { randomUUID } from 'node:crypto'
import { createConnection } from 'node:net'
import { isAbsolute } from 'node:path'
import {
  loopGoalDeletionPreviewSchema,
  loopGoalDeletePurgeRpc,
  loopGoalDeleteRetireRpc,
  type LoopGoalDeleteExpectation,
  type LoopGoalSwitchInput,
  type LoopGoalSwitchStatus,
  type LoopGoalUpdateInput,
} from '../../shared/monitor.ts'
import { redactSecrets } from '@araya/shared/redaction'

const BRIDGE_PROTOCOL_VERSION = 1
const LOOP_GOAL_UPDATE_RECEIPT_CAPABILITY = 'loop.goal.update.receipt.v1'
const LOOP_GOAL_DELETE_RECEIPT_CAPABILITY = 'loop.goal.delete.receipt.v1'
const MAX_BRIDGE_REQUEST_BYTES = 32 * 1024
const MAX_BRIDGE_OPTION_BYTES = 16 * 1024
const MAX_BRIDGE_RESPONSE_BYTES = 64 * 1024
const MAX_BRIDGE_SOCKET_PATH_BYTES = 100
const BRIDGE_TIMEOUT_MS = 15_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export async function updateLoopGoalThroughBridge(socketPath: string, input: LoopGoalUpdateInput) {
  if (
    !isAbsolute(socketPath) ||
    Buffer.byteLength(socketPath, 'utf8') > MAX_BRIDGE_SOCKET_PATH_BYTES
  ) {
    throw new Error('Araya Bridge の socket path が不正です')
  }

  const requestId = randomUUID()
  const options: Record<string, string> = { key: input.key }
  if (input.objective !== undefined) {
    options.objective = input.objective
  }
  if (input.scope !== undefined) {
    options.scope = JSON.stringify(input.scope)
  }
  if (input.constraints !== undefined) {
    options.constraint = JSON.stringify(input.constraints)
  }
  if (input.reviewAt !== undefined) {
    options['review-at'] = input.reviewAt ?? 'none'
  }
  if (Object.keys(options).length === 1) {
    throw new Error('更新する Loop goal 項目がありません')
  }
  for (const [name, value] of Object.entries(options)) {
    if (Buffer.byteLength(value, 'utf8') > MAX_BRIDGE_OPTION_BYTES) {
      throw new Error(`Loop goal の ${name} option が Araya Bridge の16 KiB上限を超えています`)
    }
  }
  const frame = `${JSON.stringify({
    version: BRIDGE_PROTOCOL_VERSION,
    id: requestId,
    op: 'control.execute',
    requestId,
    commandName: 'loop',
    subcommandGroup: 'goal',
    subcommand: 'update',
    // Legacy Bridges reject this unknown field during validation, before dispatching the CLI.
    requiredCapability: LOOP_GOAL_UPDATE_RECEIPT_CAPABILITY,
    options,
  })}\n`
  if (Buffer.byteLength(frame, 'utf8') > MAX_BRIDGE_REQUEST_BYTES) {
    throw new Error('Loop goal の更新内容が Araya Bridge の上限を超えています')
  }

  await new Promise<void>((resolve, reject) => {
    const socket = createConnection(socketPath)
    const chunks: Buffer[] = []
    let responseBytes = 0
    let settled = false

    function fail(message: string) {
      if (settled) {
        return
      }
      settled = true
      socket.destroy()
      reject(new Error(message))
    }

    socket.setTimeout(BRIDGE_TIMEOUT_MS, () => {
      fail('Araya Bridge の応答がタイムアウトしました')
    })
    socket.once('connect', () => {
      socket.write(frame)
    })
    socket.on('data', (chunk: Buffer) => {
      responseBytes += chunk.byteLength
      if (responseBytes > MAX_BRIDGE_RESPONSE_BYTES) {
        fail('Araya Bridge の応答が上限を超えています')
        return
      }
      chunks.push(chunk)
    })
    socket.once('end', () => {
      if (settled) {
        return
      }

      let response: unknown
      try {
        response = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        fail('Araya Bridge の応答を読み取れませんでした')
        return
      }

      if (
        !isRecord(response) ||
        response.version !== BRIDGE_PROTOCOL_VERSION ||
        response.id !== requestId ||
        typeof response.ok !== 'boolean'
      ) {
        fail('Araya Bridge の応答形式が不正です')
        return
      }

      if (!response.ok) {
        const error = isRecord(response.error) ? response.error : {}
        fail(
          redactSecrets(
            typeof error.message === 'string'
              ? error.message
              : typeof error.code === 'string'
                ? error.code
                : 'Loop goal を更新できませんでした',
          ).slice(0, 1_000),
        )
        return
      }

      if (!isRecord(response.result) || typeof response.result.text !== 'string') {
        fail('Araya Bridge の応答形式が不正です')
        return
      }

      if (response.result.goalUpdatePersisted !== true) {
        fail('Araya Bridge は Loop goal の永続化確認に対応していません')
        return
      }

      settled = true
      resolve()
    })
    socket.once('error', () => {
      fail('Araya Bridge に接続できませんでした')
    })
    socket.once('close', () => {
      fail('Araya Bridge が応答前に接続を閉じました')
    })
  })
}

const LOOP_GOAL_OPERATIONS = [
  'loop.goal.pause',
  'loop.goal.resume',
  'loop.goal.delete.prepare',
  'loop.goal.delete.retire',
  'loop.goal.delete.purge',
] as const
type LoopGoalOperation = (typeof LOOP_GOAL_OPERATIONS)[number]

async function requestLoopGoalBridge(
  socketPath: string,
  operation: LoopGoalOperation,
  fields: Record<string, string>,
) {
  if (
    !isAbsolute(socketPath) ||
    Buffer.byteLength(socketPath, 'utf8') > MAX_BRIDGE_SOCKET_PATH_BYTES
  ) {
    throw new Error('Araya Bridge の socket path が不正です')
  }
  const requestId = randomUUID()
  const frame = `${JSON.stringify({
    version: BRIDGE_PROTOCOL_VERSION,
    id: requestId,
    op: operation,
    ...fields,
  })}\n`
  if (Buffer.byteLength(frame, 'utf8') > MAX_BRIDGE_REQUEST_BYTES) {
    throw new Error('Loop goal の操作の要求が Araya Bridge の上限を超えています')
  }

  return await new Promise<Record<string, unknown>>((resolve, reject) => {
    const socket = createConnection(socketPath)
    const chunks: Buffer[] = []
    let responseBytes = 0
    let settled = false
    function fail(message: string) {
      if (settled) return
      settled = true
      socket.destroy()
      reject(new Error(message))
    }
    socket.setTimeout(BRIDGE_TIMEOUT_MS, () => {
      return fail('Araya Bridge の応答がタイムアウトしました')
    })
    socket.once('connect', () => {
      return socket.write(frame)
    })
    socket.on('data', (chunk: Buffer) => {
      responseBytes += chunk.byteLength
      if (responseBytes > MAX_BRIDGE_RESPONSE_BYTES) {
        fail('Araya Bridge の応答が上限を超えています')
        return
      }
      chunks.push(chunk)
    })
    socket.once('error', () => {
      return fail('Araya Bridge に接続できませんでした')
    })
    socket.once('close', () => {
      return fail('Araya Bridge が応答前に接続を閉じました')
    })
    socket.once('end', () => {
      if (settled) return
      let response: unknown
      try {
        response = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        fail('Araya Bridge の応答を読み取れませんでした')
        return
      }
      if (
        !isRecord(response) ||
        response.version !== BRIDGE_PROTOCOL_VERSION ||
        response.id !== requestId ||
        typeof response.ok !== 'boolean'
      ) {
        fail('Araya Bridge の応答形式が不正です')
        return
      }
      if (!response.ok) {
        const error = isRecord(response.error) ? response.error : {}
        fail(
          redactSecrets(
            typeof error.message === 'string'
              ? error.message
              : error.code === 'unsupported_operation'
                ? '動いている Araya がこの操作に対応していません。Araya を更新してください'
                : typeof error.code === 'string'
                  ? error.code
                  : 'Loop goal の操作に失敗しました',
          ).slice(0, 1_000),
        )
        return
      }
      if (!isRecord(response.result)) {
        fail('Araya Bridge の応答形式が不正です')
        return
      }
      settled = true
      resolve(response.result)
    })
  })
}

const LOOP_GOAL_STATUS_AFTER = {
  pause: 'paused',
  resume: 'active',
} as const satisfies Record<LoopGoalSwitchInput['action'], LoopGoalSwitchStatus>

export async function switchLoopGoalThroughBridge(socketPath: string, input: LoopGoalSwitchInput) {
  const result = await requestLoopGoalBridge(socketPath, `loop.goal.${input.action}`, {
    key: input.key,
  })
  const status = LOOP_GOAL_STATUS_AFTER[input.action]
  if (result.goalStatusPersisted !== true || result.key !== input.key || result.status !== status) {
    throw new Error('Araya Bridge の応答から、Goal の切り替えを確認できませんでした')
  }
  return { status }
}

export async function prepareLoopGoalDeletionThroughBridge(socketPath: string, key: string) {
  const parsed = loopGoalDeletionPreviewSchema.parse(
    await requestLoopGoalBridge(socketPath, 'loop.goal.delete.prepare', {
      key,
      requiredCapability: LOOP_GOAL_DELETE_RECEIPT_CAPABILITY,
    }),
  )
  // 削除の確認画面に出る Goal の文だけを伏せる。key・identity・revision は識別子なのでそのまま残す
  return {
    ...parsed,
    goal: {
      ...parsed.goal,
      objective: redactSecrets(parsed.goal.objective),
      scope: parsed.goal.scope.map(redactSecrets),
      constraints: parsed.goal.constraints.map(redactSecrets),
    },
  }
}

export async function retireLoopGoalThroughBridge(
  socketPath: string,
  input: LoopGoalDeleteExpectation,
) {
  const result = await requestLoopGoalBridge(socketPath, 'loop.goal.delete.retire', {
    ...input,
    requiredCapability: LOOP_GOAL_DELETE_RECEIPT_CAPABILITY,
  })
  if (
    result.goalRetiredPersisted !== true ||
    result.key !== input.key ||
    result.identity !== input.identity
  ) {
    throw new Error('Araya Bridge は Loop goal の退役確認に対応していません')
  }
  return loopGoalDeleteRetireRpc.output.parse({ retired: true })
}

export async function purgeLoopGoalThroughBridge(
  socketPath: string,
  input: LoopGoalDeleteExpectation,
) {
  const result = await requestLoopGoalBridge(socketPath, 'loop.goal.delete.purge', {
    ...input,
    requiredCapability: LOOP_GOAL_DELETE_RECEIPT_CAPABILITY,
  })
  if (
    result.goalPurgedPersisted !== true ||
    result.key !== input.key ||
    result.identity !== input.identity ||
    !isRecord(result.purge)
  ) {
    throw new Error('Araya Bridge は Loop goal の削除確認に対応していません')
  }
  return loopGoalDeletePurgeRpc.output.parse({
    purged: true,
    references: result.purge.references,
  })
}
