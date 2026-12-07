import { constants as fsConstants } from 'node:fs'
import fs from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { TextDecoder } from 'node:util'

import {
  formatModel,
  isThinkingLevel,
  MODEL_REFERENCE_RULE,
  parseModelReference,
  THINKING_LEVEL_RULE,
  type ConfigModel,
  type ThinkingLevel,
} from './model.ts'

const MAX_CONFIG_FILE_BYTES = 64 * 1024
const TOP_LEVEL_KEYS = ['agent'] as const
const AGENT_KEYS = ['model', 'thinkingLevel', 'fallbackModels', 'compaction'] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isErrno(error: unknown, code: string) {
  return error instanceof Error && 'code' in error && error.code === code
}

function describeErrno(error: unknown) {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
    return error.code
  }

  return error instanceof Error ? error.message : String(error)
}

function invalidConfig(configPath: string, reason: string) {
  return new Error(`invalid Araya config file ${configPath}: ${reason}`)
}

function findUnknownKeys(value: Record<string, unknown>, allowed: readonly string[]) {
  return Object.keys(value).filter((key) => {
    return !allowed.includes(key)
  })
}

async function readBounded(fileHandle: FileHandle, limit: number) {
  const buffer = Buffer.alloc(limit + 1)
  let length = 0

  while (length < buffer.byteLength) {
    const { bytesRead } = await fileHandle.read(buffer, length, buffer.byteLength - length, length)

    if (bytesRead === 0) {
      break
    }

    length += bytesRead
  }

  return buffer.subarray(0, length)
}

// 何も無ければ undefined を返す。存在するのに読めなければ失敗にする
async function readConfigText(configPath: string) {
  let linkStat

  try {
    linkStat = await fs.lstat(configPath)
  } catch (error) {
    if (isErrno(error, 'ENOENT')) {
      return undefined
    }

    throw invalidConfig(configPath, `could not be inspected (${describeErrno(error)})`)
  }

  let fileHandle: FileHandle

  try {
    // FIFO などで止まらないように non-blocking で開き、開いた file が通常の file かを確かめる
    fileHandle = await fs.open(configPath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK)
  } catch (error) {
    if (linkStat.isSymbolicLink() && (isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR'))) {
      throw invalidConfig(configPath, 'the file is a broken symbolic link')
    }

    throw invalidConfig(configPath, `could not be read (${describeErrno(error)})`)
  }

  try {
    if (!(await fileHandle.stat()).isFile()) {
      throw invalidConfig(configPath, 'not a regular file')
    }

    let content: Buffer

    try {
      content = await readBounded(fileHandle, MAX_CONFIG_FILE_BYTES)
    } catch (error) {
      throw invalidConfig(configPath, `could not be read (${describeErrno(error)})`)
    }

    if (content.byteLength > MAX_CONFIG_FILE_BYTES) {
      throw invalidConfig(configPath, `the file exceeds ${MAX_CONFIG_FILE_BYTES} bytes`)
    }

    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(content)
    } catch {
      throw invalidConfig(configPath, 'the file is not valid UTF-8')
    }
  } finally {
    await fileHandle.close()
  }
}

function parseAgentModel(configPath: string, value: unknown) {
  if (!isRecord(value)) {
    throw invalidConfig(configPath, 'the top level must be a JSON object')
  }

  const unknownTopLevelKeys = findUnknownKeys(value, TOP_LEVEL_KEYS)

  if (unknownTopLevelKeys.length > 0) {
    const migrationHint = unknownTopLevelKeys.includes('development')
      ? '（`development` は撤去されました。`development.model` を使っていたときは `model` と `thinkingLevel` を `agent` に移してください。file 内の設定が不要なら file を消すと Pi の default model を使います）'
      : ''

    throw invalidConfig(
      configPath,
      `unknown key(s): ${unknownTopLevelKeys.join(', ')}${migrationHint}`,
    )
  }

  if (!('agent' in value)) {
    return { agentModel: null, compaction: null }
  }

  const agent = value.agent

  if (!isRecord(agent)) {
    throw invalidConfig(configPath, 'agent must be an object')
  }

  const unknownAgentKeys = findUnknownKeys(agent, AGENT_KEYS)

  if (unknownAgentKeys.length > 0) {
    throw invalidConfig(configPath, `unknown key(s) in agent: ${unknownAgentKeys.join(', ')}`)
  }

  let compaction: { model: ConfigModel } | null = null

  let fallbackModels: ConfigModel[] = []

  if ('fallbackModels' in agent) {
    if (!Array.isArray(agent.fallbackModels) || agent.fallbackModels.length > 8) {
      throw invalidConfig(
        configPath,
        'agent.fallbackModels must be an array of at most 8 model references',
      )
    }

    fallbackModels = agent.fallbackModels.map((value, index) => {
      const reference = parseModelReference(value)

      if (reference === undefined) {
        throw invalidConfig(
          configPath,
          `agent.fallbackModels[${index}] must be ${MODEL_REFERENCE_RULE}`,
        )
      }

      return { ...reference, thinkingLevel: null }
    })

    const seen = new Set<string>()

    for (const fallback of fallbackModels) {
      const reference = `${fallback.provider}/${fallback.id}`

      if (seen.has(reference)) {
        throw invalidConfig(
          configPath,
          `agent.fallbackModels must not contain duplicate model ${reference}`,
        )
      }

      seen.add(reference)
    }
  }

  if ('compaction' in agent) {
    if (!isRecord(agent.compaction)) {
      throw invalidConfig(configPath, 'agent.compaction must be an object')
    }

    const unknownCompactionKeys = findUnknownKeys(agent.compaction, ['model', 'thinkingLevel'])

    if (unknownCompactionKeys.length > 0) {
      throw invalidConfig(
        configPath,
        `unknown key(s) in agent.compaction: ${unknownCompactionKeys.join(', ')}`,
      )
    }

    if (!('model' in agent.compaction)) {
      throw invalidConfig(configPath, 'agent.compaction.model is required')
    }

    const compactionReference = parseModelReference(agent.compaction.model)

    if (compactionReference === undefined) {
      throw invalidConfig(configPath, `agent.compaction.model must be ${MODEL_REFERENCE_RULE}`)
    }

    let compactionThinkingLevel: ThinkingLevel | null = null

    if ('thinkingLevel' in agent.compaction) {
      if (!isThinkingLevel(agent.compaction.thinkingLevel)) {
        throw invalidConfig(
          configPath,
          `agent.compaction.thinkingLevel must be ${THINKING_LEVEL_RULE}`,
        )
      }

      compactionThinkingLevel = agent.compaction.thinkingLevel
    }

    compaction = {
      model: { ...compactionReference, thinkingLevel: compactionThinkingLevel },
    }
  }

  if (!('model' in agent)) {
    if (!('fallbackModels' in agent) || 'thinkingLevel' in agent) {
      throw invalidConfig(configPath, 'agent.model is required')
    }

    return {
      agentModel: null,
      ...(fallbackModels.length > 0 ? { fallbackModels } : {}),
      compaction,
    }
  }

  const reference = parseModelReference(agent.model)

  if (reference === undefined) {
    throw invalidConfig(configPath, `agent.model must be ${MODEL_REFERENCE_RULE}`)
  }

  if (
    fallbackModels.some(
      (fallback) => fallback.provider === reference.provider && fallback.id === reference.id,
    )
  ) {
    throw invalidConfig(configPath, 'agent.fallbackModels must not repeat agent.model')
  }

  if (!('thinkingLevel' in agent)) {
    const model: ConfigModel = { ...reference, thinkingLevel: null }

    return {
      agentModel: model,
      ...(fallbackModels.length > 0 ? { fallbackModels } : {}),
      compaction,
    }
  }

  const thinkingLevel = agent.thinkingLevel

  if (!isThinkingLevel(thinkingLevel)) {
    throw invalidConfig(configPath, `agent.thinkingLevel must be ${THINKING_LEVEL_RULE}`)
  }

  const model: ConfigModel = { ...reference, thinkingLevel }

  return {
    agentModel: model,
    ...(fallbackModels.length > 0 ? { fallbackModels } : {}),
    compaction,
  }
}

// Araya の設定ファイルを読み、検証する。agent session の開始時に呼ぶ
export async function loadConfigFile(configPath: string) {
  const text = await readConfigText(configPath)

  if (text === undefined) {
    return { agentModel: null, compaction: null }
  }

  let parsed: unknown

  try {
    parsed = JSON.parse(text)
  } catch {
    throw invalidConfig(configPath, 'the file is not valid JSON')
  }

  return parseAgentModel(configPath, parsed)
}

// agent.model（と thinkingLevel）を設定ファイルへ書き戻す。/araya model の選択を永続化する
// file の無いところでは { agent: { model } } を作る。既存の key（agent.compaction など）はそのまま保つ。
// 壊れた既存 file は上書きせず拒否する。書き込みは同じ directory の一時 file + rename で原子的に行う
export async function saveAgentModel(configPath: string, model: ConfigModel) {
  const composed = formatModel(model)
  const reparsed = parseModelReference(composed)

  if (
    reparsed === undefined ||
    reparsed.provider !== model.provider ||
    reparsed.id !== model.id
  ) {
    throw invalidConfig(configPath, `agent.model must be ${MODEL_REFERENCE_RULE}`)
  }

  if (model.thinkingLevel !== null && !isThinkingLevel(model.thinkingLevel)) {
    throw invalidConfig(configPath, `agent.thinkingLevel must be ${THINKING_LEVEL_RULE}`)
  }

  const text = await readConfigText(configPath)
  let root: Record<string, unknown> = {}

  if (text !== undefined) {
    let parsed: unknown

    try {
      parsed = JSON.parse(text)
    } catch {
      throw invalidConfig(configPath, 'the file is not valid JSON')
    }

    if (!isRecord(parsed)) {
      throw invalidConfig(configPath, 'the top level must be a JSON object')
    }

    const unknownTopLevelKeys = findUnknownKeys(parsed, TOP_LEVEL_KEYS)

    if (unknownTopLevelKeys.length > 0) {
      throw invalidConfig(configPath, `unknown key(s): ${unknownTopLevelKeys.join(', ')}`)
    }

    root = parsed
  }

  const agent = isRecord(root.agent) ? root.agent : {}
  const unknownAgentKeys = findUnknownKeys(agent, AGENT_KEYS)

  if (unknownAgentKeys.length > 0) {
    throw invalidConfig(configPath, `unknown key(s) in agent: ${unknownAgentKeys.join(', ')}`)
  }

  const nextAgent: Record<string, unknown> = { ...agent, model: composed }

  if (model.thinkingLevel === null) {
    // thinkingLevel の指定が無いときは key 自体を消す（Pi の default へ戻す）
    delete nextAgent.thinkingLevel
  } else {
    nextAgent.thinkingLevel = model.thinkingLevel
  }

  const nextText = `${JSON.stringify({ ...root, agent: nextAgent }, null, 2)}\n`

  if (Buffer.byteLength(nextText, 'utf8') > MAX_CONFIG_FILE_BYTES) {
    throw invalidConfig(configPath, `the file exceeds ${MAX_CONFIG_FILE_BYTES} bytes`)
  }

  // config.json が symlink のときは link 先へ書く（rename だと symlink を通常 file に置き換えてしまう）
  let writePath = configPath

  try {
    if ((await fs.lstat(configPath)).isSymbolicLink()) {
      writePath = await fs.realpath(configPath)
    }
  } catch (error) {
    if (!isErrno(error, 'ENOENT')) {
      throw invalidConfig(configPath, `could not be inspected (${describeErrno(error)})`)
    }
  }

  const tempPath = `${writePath}.tmp-${randomBytes(6).toString('hex')}`

  try {
    await fs.writeFile(tempPath, nextText, { mode: 0o600 })
    await fs.rename(tempPath, writePath)
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined)

    throw invalidConfig(configPath, `could not be written (${describeErrno(error)})`)
  }
}
