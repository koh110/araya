import {
  FRONTEND_BRIDGE_ENABLED_ENV_NAME,
  isFrontendBridgeEnabled,
} from '../infrastructure/service-contract.ts'
import { frontendBridgeSocketPath } from '../frontend/bridge.ts'
// araya discord <init|install|uninstall|run|status>。
// init: 標準の設定 file（<dataDir>/.env）を作る（既存 file は上書きしない）。
// install: 平文 .env を既定にし、明示 option で1Password launcherを選ぶ。
// uninstall: unit を止めて file を消す。state.json・agent session の SQLite は残す。
// run: foreground で 1 度動かす（unit 稼働の確かめなし）。
// status: unit の稼働状態を読むだけ（ActiveState・SubState・restart 回数・last ready）。token は読まない。
// unit の file 作成・enable・restart は人間の実行（discord install が restart まで行う）

import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { collectSecretValues, createRedactor, type Redactor } from '../infrastructure/redaction.ts'
import { ensurePrivateLogFile } from '../infrastructure/private-file-mode.ts'
import {
  buildServiceUnitFile,
  commandSucceeded,
  dataDirHash,
  discordOpServiceAccountTokenFilePath,
  LAUNCHER_LOG_NAME,
  encryptSystemdCredential,
  legacyDiscordOpServiceAccountTokenFilePath,
  serviceUnitName,
  resolveDiscordEnvRunnerEntrypoint,
  resolveDiscordOpRunnerEntrypoint,
  resolveOpCliPath,
  selectUnitEnvironment,
  unitFilePath,
  legacyServiceUnitName,
  resolveResidentEntrypoint,
  type SystemdCredentialEncryptor,
  type SystemdOps,
} from '../infrastructure/systemd.ts'
import {
  createDiscordEnvFile,
  discordEnvFilePath,
  loadDiscordConfig,
  OP_SERVICE_ACCOUNT_CREDENTIAL_NAME,
  OP_SERVICE_ACCOUNT_TOKEN_ENV_NAME,
  type DiscordAuthMode,
} from '../discord/config.ts'
import { discordStateFilePath, readDiscordBotState } from '../discord/state.ts'
import type { DiscordChatMessage } from '../app/chat.ts'
import { formatDiscordStatusReport, readDiscordUnitStatus } from './discord-status.ts'
import {
  RESTART_STOPPING_TEXT,
  postDiscordRestartNotice,
  type RestartNoticeFetch,
} from '../discord/restart-notice.ts'
import { main, type MainDependencies } from '../main.ts'
import {
  commandError,
  parseCommandArgs,
  readLinger,
  realpathOrResolved,
  runSystemctl,
  systemdCommandError,
  writeUnitFile,
  type CliCommandConfig,
  type CliCommandDependencies,
} from './command-support.ts'

const SYSTEMCTL_TIMEOUT_MS = 30_000
const SYSTEMCTL_RESTART_TIMEOUT_MS = 90_000
const LOOP_STATE_MIGRATION_SCRIPT = fileURLToPath(
  new URL(
    import.meta.url.endsWith('.ts')
      ? '../../../../scripts/migrate-loop-state-v11.mjs'
      : '../../../../../scripts/migrate-loop-state-v11.mjs',
    import.meta.url,
  ),
)
const ARCHIVED_PROPOSAL_MIGRATION_SCRIPT = fileURLToPath(
  new URL(
    import.meta.url.endsWith('.ts')
      ? '../../../../scripts/migrate-archived-loop-proposals.mjs'
      : '../../../../../scripts/migrate-archived-loop-proposals.mjs',
    import.meta.url,
  ),
)
const execFileAsync = promisify(execFile)
const SYSTEMD_CONNECT_TIMEOUT_MS = 10_000
const UNIT_START_WAIT_MS = 10_000
const UNIT_START_POLL_MS = 200
const MAX_OP_SERVICE_ACCOUNT_TOKEN_BYTES = 16 * 1024
const MAX_OP_SERVICE_ACCOUNT_CREDENTIAL_BYTES = 64 * 1024
const SYSTEMD_ENCRYPTED_CREDENTIAL_MIN_VERSION = 258
const REACHABLE_MANAGER_STATES = [
  'initializing',
  'starting',
  'running',
  'degraded',
  'maintenance',
  'stopping',
]
const UNIT_MISSING_PATTERN = /does not exist|not loaded|not found/iu
const UNIT_NOT_LOADED_PATTERN = /not loaded/iu
// 撤去した runner 機構が残した unit 名（旧 version の install が入れたもの。discord install で掃除する）
const LEGACY_RUNNER_UNIT_NAME_PATTERN = /^araya-runner-[0-9a-f]{12}\.service$/
const LEGACY_RUNNER_UNIT_LIST_ARG = 'araya-runner-*.service'

// araya discord は Discord の設定だけ。常駐 process の操作は araya service
const SUBCOMMANDS = {
  discord: ['init'],
  service: ['install', 'uninstall', 'run', 'status'],
} as const

type DiscordInstallSettings = { botToken: string; channelId: string }

export type DiscordCommandDependencies = CliCommandDependencies & {
  // test 用に差し替える。既定は実際の bot 実行（composition root の main を直接呼ぶ）
  runBot?: (deps: MainDependencies) => Promise<number>
  resolveDiscordEnvRunnerEntrypoint?: () => Promise<string>
  resolveDiscordOpRunnerEntrypoint?: () => Promise<string>
  resolveOpCliPath?: (searchPath: string | undefined) => Promise<string>
  // systemd-creds を使う暗号化処理。test では秘密を含まないciphertextに差し替える
  encryptSystemdCredential?: SystemdCredentialEncryptor
  // 停止通知の REST POST を test で差し替える。既定は global fetch
  fetch?: RestartNoticeFetch
}

function notConfiguredMessage(envFilePath: string) {
  return `Discord の設定がありません。araya discord init で ${envFilePath}（mode 0600）を作成し、Bot token と Discord ID を設定してください。1Password の op:// 参照は任意です（README参照）`
}

async function loadConfiguredOrThrow(config: CliCommandConfig, deps: DiscordCommandDependencies) {
  const source = await loadDiscordConfig(config.dataDir, deps.env)

  if (!source.enabled) {
    throw commandError('discord_not_configured', notConfiguredMessage(source.envFilePath))
  }

  return source
}

async function runLoopStateMigrationScript(dataDir: string, redactor: Redactor) {
  try {
    await execFileAsync(process.execPath, [LOOP_STATE_MIGRATION_SCRIPT, dataDir], {
      timeout: SYSTEMCTL_RESTART_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
    })
  } catch (error) {
    const stderr =
      typeof error === 'object' &&
      error !== null &&
      'stderr' in error &&
      typeof error.stderr === 'string'
        ? error.stderr.trim()
        : ''
    const message = error instanceof Error ? error.message : String(error)
    throw commandError(
      'loop_state_migration_failed',
      redactor.redact(stderr || message).slice(0, 500),
    )
  }
}

async function runArchivedProposalMigrationScript(dataDir: string, redactor: Redactor) {
  try {
    await execFileAsync(process.execPath, [ARCHIVED_PROPOSAL_MIGRATION_SCRIPT, dataDir], {
      timeout: SYSTEMCTL_RESTART_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
    })
  } catch (error) {
    const stderr =
      typeof error === 'object' &&
      error !== null &&
      'stderr' in error &&
      typeof error.stderr === 'string'
        ? error.stderr.trim()
        : ''
    const message = error instanceof Error ? error.message : String(error)
    throw commandError(
      'decision_inbox_archive_migration_failed',
      redactor.redact(stderr || message).slice(0, 500),
    )
  }
}

async function initDiscord(config: CliCommandConfig) {
  return await createDiscordEnvFile(config.dataDir)
}

async function validateOpServiceAccountCredential(
  filePath: string,
  uid: number,
  allowMissing = false,
) {
  let stat

  try {
    stat = await fs.lstat(filePath)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      if (allowMissing) {
        return false
      }

      throw commandError(
        'op_service_account_credential_missing',
        `1Password Service Account credential がありません: ${filePath}`,
      )
    }

    throw error
  }

  if (!stat.isFile() || stat.uid !== uid) {
    throw commandError(
      'op_service_account_credential_invalid',
      `1Password Service Account credential は service user が所有する通常の file にしてください: ${filePath}`,
    )
  }

  const mode = stat.mode & 0o777

  if (mode !== 0o400 && mode !== 0o600) {
    throw commandError(
      'op_service_account_credential_permissions',
      `1Password Service Account credential は owner のみ読める mode 0400 または 0600 にしてください: ${filePath}`,
    )
  }

  if (stat.size === 0 || stat.size > MAX_OP_SERVICE_ACCOUNT_CREDENTIAL_BYTES) {
    throw commandError(
      'op_service_account_credential_invalid',
      `1Password Service Account credential の size が不正です: ${filePath}`,
    )
  }

  return true
}

function hasControlCharacter(value: string) {
  for (const character of value) {
    const codePoint = character.codePointAt(0)

    if (codePoint !== undefined && (codePoint <= 0x1f || codePoint === 0x7f)) {
      return true
    }
  }

  return false
}

function validateOpServiceAccountToken(token: string) {
  if (
    token === '' ||
    Buffer.byteLength(token, 'utf8') > MAX_OP_SERVICE_ACCOUNT_TOKEN_BYTES ||
    hasControlCharacter(token)
  ) {
    throw commandError(
      'op_service_account_token_invalid',
      `${OP_SERVICE_ACCOUNT_TOKEN_ENV_NAME} の内容が不正です`,
    )
  }
}

function parseSystemdManagerMajorVersion(stdout: string) {
  const version = stdout.endsWith('\r\n')
    ? stdout.slice(0, -2)
    : stdout.endsWith('\n')
      ? stdout.slice(0, -1)
      : stdout

  if (
    version === '' ||
    version.trim() !== version ||
    version.includes('\r') ||
    version.includes('\n')
  ) {
    return undefined
  }

  const match = /^(\d+)(?:\.\d+)*(?:[-+~][A-Za-z0-9][A-Za-z0-9.+_~-]*)?$/u.exec(version)
  const majorVersion = match?.[1] === undefined ? undefined : Number(match[1])

  return majorVersion !== undefined && Number.isSafeInteger(majorVersion) ? majorVersion : undefined
}

async function requireEncryptedUserCredentialSupport(
  ops: Awaited<ReturnType<CliCommandDependencies['createSystemdOps']>>,
  redactor: Redactor,
) {
  const result = await runSystemctl(
    ops,
    ['--user', 'show', '--property=Version', '--value'],
    SYSTEMD_CONNECT_TIMEOUT_MS,
    redactor,
  )
  const majorVersion = parseSystemdManagerMajorVersion(result.stdout)

  if (majorVersion === undefined || majorVersion < SYSTEMD_ENCRYPTED_CREDENTIAL_MIN_VERSION) {
    throw commandError(
      'systemd_encrypted_credentials_unsupported',
      `1Password mode には systemd user manager v${SYSTEMD_ENCRYPTED_CREDENTIAL_MIN_VERSION} 以降が必要です`,
    )
  }
}

async function validateCredentialDirectoryAncestors(directoryPath: string, uid: number) {
  let current = directoryPath

  while (true) {
    const stat = await fs.lstat(current)
    const mode = stat.mode & 0o7777

    if (
      !stat.isDirectory() ||
      (stat.uid !== 0 && stat.uid !== uid) ||
      ((mode & 0o022) !== 0 && (mode & 0o1000) === 0)
    ) {
      throw commandError(
        'op_service_account_credential_directory_unsafe',
        `1Password Service Account credential の path に置換可能な ancestor があります: ${current}`,
      )
    }

    const parent = path.dirname(current)

    if (parent === current) {
      return
    }

    current = parent
  }
}

async function validateExistingCredentialDirectoryPath(
  directoryPath: string,
  uid: number,
  options: { allowWritableTargetDirectory?: boolean } = {},
) {
  let current = directoryPath

  while (true) {
    let stat

    try {
      stat = await fs.lstat(current)
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        const parent = path.dirname(current)

        if (parent === current) {
          throw commandError(
            'op_service_account_credential_directory_invalid',
            '1Password Service Account credential の保存先を確認できません',
          )
        }

        current = parent
        continue
      }

      throw commandError(
        'op_service_account_credential_directory_invalid',
        '1Password Service Account credential の保存先を確認できません',
      )
    }

    let resolvedPath

    try {
      resolvedPath = await fs.realpath(current)
    } catch {
      throw commandError(
        'op_service_account_credential_directory_invalid',
        '1Password Service Account credential の保存先を確認できません',
      )
    }

    if (!stat.isDirectory() || resolvedPath !== current) {
      throw commandError(
        'op_service_account_credential_directory_invalid',
        '1Password Service Account credential の保存先は通常の directory にしてください',
      )
    }

    const mode = stat.mode & 0o7777
    if (
      (mode & 0o022) !== 0 &&
      (mode & 0o1000) === 0 &&
      !(
        options.allowWritableTargetDirectory === true &&
        current === directoryPath &&
        stat.uid === uid
      )
    ) {
      throw commandError(
        'op_service_account_credential_directory_unsafe',
        `1Password Service Account credential の path に置換可能な directory があります: ${current}`,
      )
    }

    if (current === directoryPath) {
      if (stat.uid !== uid) {
        throw commandError(
          'op_service_account_credential_directory_invalid',
          '1Password Service Account credential の保存先は service user 所有の directory にしてください',
        )
      }

      await validateCredentialDirectoryAncestors(path.dirname(current), uid)
    } else {
      await validateCredentialDirectoryAncestors(current, uid)
    }

    return
  }
}

async function ensurePrivateCredentialDirectory(directoryPath: string, uid: number) {
  await validateExistingCredentialDirectoryPath(directoryPath, uid, {
    allowWritableTargetDirectory: true,
  })
  await fs.mkdir(directoryPath, { recursive: true, mode: 0o700 })

  let directoryStat
  let resolvedDirectory

  try {
    directoryStat = await fs.lstat(directoryPath)
    resolvedDirectory = await fs.realpath(directoryPath)
  } catch {
    throw commandError(
      'op_service_account_credential_directory_invalid',
      '1Password Service Account credential の保存先を確認できません',
    )
  }

  if (
    !directoryStat.isDirectory() ||
    directoryStat.uid !== uid ||
    resolvedDirectory !== directoryPath
  ) {
    throw commandError(
      'op_service_account_credential_directory_invalid',
      '1Password Service Account credential の保存先は service user 所有の通常の directory にしてください',
    )
  }

  await validateCredentialDirectoryAncestors(path.dirname(directoryPath), uid)

  if ((directoryStat.mode & 0o777) !== 0o700) {
    try {
      await fs.chmod(directoryPath, 0o700)
    } catch {
      throw commandError(
        'op_service_account_credential_directory_permissions',
        `1Password Service Account credential の保存先を mode 0700 にできません: ${directoryPath}`,
      )
    }
  }

  await validateCredentialDirectoryAncestors(directoryPath, uid)
}

type LegacyOpCredentialIdentity = {
  filePath: string
  dev: number
  ino: number
}

async function findLegacyOpServiceAccountCredential(filePath: string, uid: number) {
  await validateExistingCredentialDirectoryPath(path.dirname(filePath), uid)
  let stat

  try {
    stat = await fs.lstat(filePath)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      await validateExistingCredentialDirectoryPath(path.dirname(filePath), uid)
      return null
    }

    throw commandError(
      'op_service_account_legacy_credential_unsafe',
      '旧形式の1Password credential を安全に確認できません',
    )
  }

  const mode = stat.mode & 0o777

  if (
    !stat.isFile() ||
    stat.uid !== uid ||
    (mode !== 0o400 && mode !== 0o600) ||
    stat.size === 0 ||
    stat.size > MAX_OP_SERVICE_ACCOUNT_TOKEN_BYTES
  ) {
    throw commandError(
      'op_service_account_legacy_credential_unsafe',
      '旧形式の1Password credential の所有者・権限・size が不正です。安全に切替できません',
    )
  }

  await validateExistingCredentialDirectoryPath(path.dirname(filePath), uid)

  return { filePath, dev: stat.dev, ino: stat.ino } satisfies LegacyOpCredentialIdentity
}

async function removeLegacyOpServiceAccountCredential(
  legacy: LegacyOpCredentialIdentity,
  uid: number,
) {
  try {
    await validateExistingCredentialDirectoryPath(path.dirname(legacy.filePath), uid)
    const stat = await fs.lstat(legacy.filePath)
    const mode = stat.mode & 0o777

    if (
      !stat.isFile() ||
      stat.uid !== uid ||
      stat.dev !== legacy.dev ||
      stat.ino !== legacy.ino ||
      (mode !== 0o400 && mode !== 0o600) ||
      stat.size === 0 ||
      stat.size > MAX_OP_SERVICE_ACCOUNT_TOKEN_BYTES
    ) {
      return false
    }

    await fs.unlink(legacy.filePath)
    return true
  } catch {
    return false
  }
}

async function writeEncryptedOpServiceAccountCredential(
  filePath: string,
  encryptedCredential: string,
  token: string,
  uid: number,
) {
  validateOpServiceAccountToken(token)

  if (
    encryptedCredential.trim() === '' ||
    Buffer.byteLength(encryptedCredential, 'utf8') > MAX_OP_SERVICE_ACCOUNT_CREDENTIAL_BYTES ||
    encryptedCredential.includes(token)
  ) {
    throw commandError(
      'op_service_account_credential_encryption_failed',
      '暗号化 credential の結果が不正です。token は保存しませんでした',
    )
  }

  const directoryPath = path.dirname(filePath)

  if (!path.isAbsolute(directoryPath) || path.resolve(directoryPath) !== directoryPath) {
    throw commandError(
      'op_service_account_credential_directory_invalid',
      '1Password Service Account credential の保存先が不正です',
    )
  }

  await ensurePrivateCredentialDirectory(directoryPath, uid)

  // 既存 file が symlink・別 user 所有・公開 permission なら、置き換えずに停止する。
  await validateOpServiceAccountCredential(filePath, uid, true)

  const temporaryPath = path.join(
    directoryPath,
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`,
  )
  let temporaryCreated = false

  try {
    const handle = await fs.open(temporaryPath, 'wx', 0o600)
    temporaryCreated = true

    try {
      await handle.writeFile(encryptedCredential, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }

    await fs.chmod(temporaryPath, 0o600)
    await fs.rename(temporaryPath, filePath)
    temporaryCreated = false
  } finally {
    if (temporaryCreated) {
      await fs.rm(temporaryPath, { force: true })
    }
  }

  await validateOpServiceAccountCredential(filePath, uid)
  const savedCredential = await fs.readFile(filePath, 'utf8')

  if (savedCredential !== encryptedCredential || savedCredential.includes(token)) {
    throw commandError(
      'op_service_account_credential_write_failed',
      '暗号化 credential の保存を確認できませんでした',
    )
  }
}

async function installService(
  config: CliCommandConfig,
  deps: DiscordCommandDependencies,
  redactor: Redactor,
  authMode: DiscordAuthMode | 'none',
) {
  const systemdEnvironment = { ...deps.env }
  delete systemdEnvironment[OP_SERVICE_ACCOUNT_TOKEN_ENV_NAME]
  const ops = await deps.createSystemdOps(systemdEnvironment)

  // 1. user manager に接続できることを確かめる
  const managerState = await ops.systemctl(
    ['--user', 'is-system-running'],
    SYSTEMD_CONNECT_TIMEOUT_MS,
  )
  const state = managerState.stdout.split('\n')[0]?.trim() ?? ''

  if (!REACHABLE_MANAGER_STATES.includes(state)) {
    const stderr = redactor.redact(managerState.stderr.trim()).slice(0, 500)
    throw commandError(
      'systemd_unavailable',
      `systemd の user manager に接続できません（${state === '' ? stderr || '応答なし' : state}）`,
    )
  }

  // 1b. 旧 version が install した runner unit を止めて消す（task 機構は撤去済み）
  const removedLegacyRunnerUnits = await removeLegacyRunnerUnits(ops, deps, redactor)

  // 1password mode は user manager の v258+ で LoadCredentialEncrypted が必要
  if (authMode === '1password') {
    await requireEncryptedUserCredentialSupport(ops, redactor)
  }

  // 2. dataDir・logs を用意し、設定 file（.env）を確かめる
  await fs.mkdir(config.dataDir, { recursive: true, mode: 0o700 })
  await fs.mkdir(path.join(config.dataDir, 'logs'), { recursive: true, mode: 0o700 })
  const dataDirReal = await fs.realpath(config.dataDir)
  const envFile = discordEnvFilePath(dataDirReal)
  let discord: DiscordInstallSettings | null = null

  if (authMode !== 'none') {
    const source = await loadDiscordConfig(dataDirReal, deps.env, {
      forPersistentService: true,
      authMode,
    })

    if (source.enabled !== true || !source.fromFile) {
      throw commandError(
        'discord_env_file_required',
        `常駐の service は設定を ${envFile} から読みます。araya discord init で作成してください（mode 0600）`,
      )
    }

    discord = source.config
  }

  const unit = serviceUnitName(dataDirHash(dataDirReal))
  const unitPath = unitFilePath(deps.env, deps.homeDir, unit)
  // Discord なしの接続口は Paseo bridge だけなので有効にする
  const unitEnv =
    authMode === 'none' ? { ...deps.env, [FRONTEND_BRIDGE_ENABLED_ENV_NAME]: '1' } : deps.env
  const environment = selectUnitEnvironment(unitEnv, {
    dataDir: config.dataDir,
    devRoot: config.devRoot,
    piAgentDir: config.piAgentDir,
  })
  let content: string
  let opCredentialFile: string | undefined
  let legacyOpCredential: LegacyOpCredentialIdentity | null = null
  let opCredentialReused = false

  if (authMode === 'none') {
    content = buildServiceUnitFile({
      authMode,
      dataDir: dataDirReal,
      nodePath: deps.nodePath,
      botEntrypoint: resolveResidentEntrypoint(),
      environment,
    })
  } else if (authMode === '1password') {
    // 3a. install の環境変数を systemd-creds に渡し、ciphertext だけを ~/.araya に保存する
    opCredentialFile = discordOpServiceAccountTokenFilePath(deps.env, deps.homeDir)
    const legacyPath = legacyDiscordOpServiceAccountTokenFilePath(deps.env, deps.homeDir)
    const [opPath, opRunnerEntrypoint] = await Promise.all([
      (deps.resolveOpCliPath ?? resolveOpCliPath)(deps.env.PATH),
      (deps.resolveDiscordOpRunnerEntrypoint ?? resolveDiscordOpRunnerEntrypoint)(),
    ])
    const serviceAccountToken = deps.env[OP_SERVICE_ACCOUNT_TOKEN_ENV_NAME]

    if (serviceAccountToken === undefined) {
      // token 非指定時: 有効な既存の暗号化 credential があればそれを再利用する（file は書き換えない）。
      // 無ければ op_service_account_token_missing。不正（mode・uid・symlink 等）なら validate が理由を投げる
      const reusable = await validateOpServiceAccountCredential(opCredentialFile, deps.uid, true)

      if (!reusable) {
        throw commandError(
          'op_service_account_token_missing',
          `${OP_SERVICE_ACCOUNT_TOKEN_ENV_NAME} を環境変数に設定してください（既存の暗号化 credential ${opCredentialFile} もありません）`,
        )
      }

      opCredentialReused = true
    } else {
      validateOpServiceAccountToken(serviceAccountToken)
    }

    legacyOpCredential = await findLegacyOpServiceAccountCredential(legacyPath, deps.uid)

    content = buildServiceUnitFile({
      authMode: '1password',
      dataDir: dataDirReal,
      nodePath: deps.nodePath,
      botEntrypoint: opRunnerEntrypoint,
      opPath,
      opCredentialFile,
      environment,
    })

    // 既存 credential を再利用するときは encrypt・保存をせず、既存 file に触れないようにする
    if (serviceAccountToken !== undefined) {
      let encryptedCredential: string

      try {
        encryptedCredential = await (deps.encryptSystemdCredential ?? encryptSystemdCredential)(
          serviceAccountToken,
          OP_SERVICE_ACCOUNT_CREDENTIAL_NAME,
        )
      } catch (error) {
        if (
          error instanceof Error &&
          'code' in error &&
          error.code === 'systemd_creds_unavailable'
        ) {
          throw commandError(
            'systemd_creds_unavailable',
            '信頼できる system directory に systemd-creds がありません',
          )
        }

        throw commandError(
          'op_service_account_credential_encryption_failed',
          'systemd-creds で credential を暗号化できませんでした。unit は変更していません',
        )
      }

      await writeEncryptedOpServiceAccountCredential(
        opCredentialFile,
        encryptedCredential,
        serviceAccountToken,
        deps.uid,
      )
    }
  } else {
    // 3b. 通常の .env mode は systemd LoadCredential で file を launcher に渡す
    const envRunnerEntrypoint = await (
      deps.resolveDiscordEnvRunnerEntrypoint ?? resolveDiscordEnvRunnerEntrypoint
    )()
    content = buildServiceUnitFile({
      authMode: 'env-file',
      dataDir: dataDirReal,
      nodePath: deps.nodePath,
      botEntrypoint: envRunnerEntrypoint,
      envFilePath: envFile,
      environment,
    })
  }

  // 4. unit file を書いて reader に読ませ、有効にして起動し直す
  // launcher log は bot ではなく systemd の StandardError=append:（生成は src/infrastructure/systemd.ts）が書く。
  // systemd は file が無いとき process の umask を引いた mode で作り（実測 0664）、既に有る file の mode は変えない
  // ので、unit を書いて bot を起動し直す前に install 側で 0600 に整える（unit の path と同一の file を狙うため
  // dataDirReal を使う）。整えられなくても install は止めず warning だけ出す
  const launcherLog = await ensurePrivateLogFile(path.join(dataDirReal, 'logs', LAUNCHER_LOG_NAME))

  if (!launcherLog.ok) {
    deps.stderr(
      `warning: launcher log を mode 0600 にできませんでした（${redactor.redact(launcherLog.message)}）。service の restart は続行します`,
    )
  }

  // 名前を変える前の unit を止めて消してから入れる（同じ dataDir で 2 つ動かさない）
  const legacyUnit = legacyServiceUnitName(dataDirHash(dataDirReal))
  const removedLegacyUnit =
    (await isUnitInstalled(deps, legacyUnit)) && (await removeUnit(ops, deps, redactor, legacyUnit))

  await writeUnitFile(unitPath, content)
  await runSystemctl(ops, ['--user', 'daemon-reload'], SYSTEMCTL_TIMEOUT_MS, redactor)
  const fragmentPath = (
    await runSystemctl(
      ops,
      ['--user', 'show', '--property=FragmentPath', '--value', unit],
      SYSTEMCTL_TIMEOUT_MS,
      redactor,
    )
  ).stdout.trim()

  if (fragmentPath !== unitPath) {
    throw commandError(
      'unit_not_loaded',
      `user manager が ${unitPath} ではなく ${fragmentPath === '' ? '（なし）' : fragmentPath} を読んでいます`,
    )
  }

  await runSystemctl(ops, ['--user', 'enable', unit], SYSTEMCTL_TIMEOUT_MS, redactor)

  let previousReadyId: string | null = null

  try {
    const previousState = readDiscordBotState(config.dataDir)

    if (previousState?.unit === unit || previousState?.unit === legacyUnit) {
      previousReadyId = previousState.readyId ?? null
    }
  } catch {
    // 古い state が無効なら、起動後に読み直せた state の ready だけを使う
  }

  // #36: 常駐の再起動前に停止通知を出す（再起動の間 message を受信できないことをユーザーへ可視化）。
  // 前回の ready が無い初めての install では送らない。投稿失敗で restart は止めない
  if (discord !== null && previousReadyId !== null) {
    const noticeSent = await postDiscordRestartNotice({
      botToken: discord.botToken,
      channelId: discord.channelId,
      text: RESTART_STOPPING_TEXT,
      fetchImpl: deps.fetch,
    })

    if (!noticeSent) {
      deps.stderr('warning: 再起動通知の投稿に失敗しました。service の restart は続行します')
    }
  }

  await runSystemctl(ops, ['--user', 'stop', unit], SYSTEMCTL_TIMEOUT_MS, redactor)
  await runLoopStateMigrationScript(dataDirReal, redactor)
  await runArchivedProposalMigrationScript(dataDirReal, redactor)

  await runSystemctl(ops, ['--user', 'restart', unit], SYSTEMCTL_RESTART_TIMEOUT_MS, redactor)

  if (
    legacyOpCredential !== null &&
    !(await removeLegacyOpServiceAccountCredential(legacyOpCredential, deps.uid))
  ) {
    deps.stderr(
      `warning: 切替前の平文 credential を削除できませんでした。token を確認せず、必要なら手動で削除してください: ${legacyOpCredential.filePath}`,
    )
  }

  // restart 前の ready 識別子を再利用せず、新しい process の readyId が現れるのを待つ
  const deadline = deps.nowMs() + UNIT_START_WAIT_MS
  let ready = false

  for (;;) {
    // Discord なしは ready の記録が無いので、unit と Bridge の socket で確かめる
    if (authMode === 'none' && (await isServiceServing(ops, unit, dataDirReal))) {
      ready = true
      break
    }

    let state

    try {
      state = readDiscordBotState(config.dataDir)
    } catch {
      state = null
    }

    if (
      state !== null &&
      state.unit === unit &&
      typeof state.readyId === 'string' &&
      state.readyId !== previousReadyId &&
      state.lastReadyAt !== null
    ) {
      ready = true
      break
    }

    if (deps.nowMs() >= deadline) {
      break
    }

    await deps.sleep(UNIT_START_POLL_MS)
  }

  // 6. linger は変えずに読むだけ
  const linger = await readLinger(ops, deps.uid)

  if (linger === false) {
    deps.stderr(
      'logout すると Araya が止まります。logout の後も動かすには、loginctl enable-linger で linger を有効にしてください',
    )
  }

  if (!ready) {
    deps.stderr(
      `warning: ${unit} の起動が確認できませんでした。${path.join(config.dataDir, 'logs', 'araya.log')}、${path.join(config.dataDir, 'logs', LAUNCHER_LOG_NAME)} と systemctl --user status ${unit} を確認してください`,
    )
  }

  return {
    unit,
    unitPath,
    ...(authMode === 'none' ? {} : { envFile }),
    authMode,
    ...(removedLegacyUnit ? { removedLegacyUnit: legacyUnit } : {}),
    ...(opCredentialFile === undefined ? {} : { opCredentialFile }),
    ...(opCredentialReused ? { opCredentialReused: true } : {}),
    ...(removedLegacyRunnerUnits.length === 0 ? {} : { removedLegacyRunnerUnits }),
    ready,
    linger,
  }
}

// --auth-mode 省略時、既存 unit の mode を保つ（ExecStart の launcher 名で判別）。unit が無いときは null
async function detectInstalledAuthMode(
  config: CliCommandConfig,
  deps: DiscordCommandDependencies,
): Promise<DiscordAuthMode | null> {
  const hash = dataDirHash(await realpathOrResolved(config.dataDir))

  return (
    (await authModeOfUnit(deps, serviceUnitName(hash))) ??
    (await authModeOfUnit(deps, legacyServiceUnitName(hash)))
  )
}

async function authModeOfUnit(
  deps: DiscordCommandDependencies,
  unit: string,
): Promise<DiscordAuthMode | null> {
  const unitPath = unitFilePath(deps.env, deps.homeDir, unit)
  let content: string

  try {
    content = await fs.readFile(unitPath, 'utf8')
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return null
    }

    throw error
  }

  if (content.includes('discord-op-runner')) {
    return '1password'
  }

  if (content.includes('discord-env-runner')) {
    return 'env-file'
  }

  return null
}

async function isUnitInstalled(deps: DiscordCommandDependencies, unit: string) {
  try {
    await fs.lstat(unitFilePath(deps.env, deps.homeDir, unit))

    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return false
    }

    throw error
  }
}

async function isServiceServing(ops: SystemdOps, unit: string, dataDir: string) {
  const active = await ops.systemctl(['--user', 'is-active', unit], SYSTEMCTL_TIMEOUT_MS)

  if (active.stdout.trim() !== 'active') {
    return false
  }

  try {
    await fs.stat(frontendBridgeSocketPath(dataDir))

    return true
  } catch {
    return false
  }
}

// 旧 version の install が残した runner unit を止め・無効化して、unit file を消す。
// 名前が araya-runner-<hash>.service のものだけを扱い、他の unit には触れない
async function removeLegacyRunnerUnits(
  ops: SystemdOps,
  deps: DiscordCommandDependencies,
  redactor: Redactor,
): Promise<string[]> {
  const listed = await ops.systemctl(
    ['--user', 'list-unit-files', LEGACY_RUNNER_UNIT_LIST_ARG, '--no-legend', '--full'],
    SYSTEMCTL_TIMEOUT_MS,
  )

  if (!commandSucceeded(listed)) {
    // list 失敗は install を止めない。確認できた分だけを掃除する
    return []
  }

  const units = listed.stdout
    .split('\n')
    .map((line) => {
      return line.trim().split(/\s+/)[0] ?? ''
    })
    .filter((unit) => {
      return LEGACY_RUNNER_UNIT_NAME_PATTERN.test(unit)
    })

  const removed: string[] = []

  for (const unit of units) {
    const disableArgs = ['--user', 'disable', '--now', unit]
    const disabled = await ops.systemctl(disableArgs, SYSTEMCTL_RESTART_TIMEOUT_MS)

    if (!commandSucceeded(disabled)) {
      if (disabled.timedOut || !UNIT_MISSING_PATTERN.test(disabled.stderr)) {
        throw systemdCommandError('systemctl', disableArgs, disabled, redactor)
      }
    }

    const unitPath = unitFilePath(deps.env, deps.homeDir, unit)

    try {
      await fs.unlink(unitPath)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        throw error
      }
    }

    removed.push(unit)
  }

  if (removed.length > 0) {
    await runSystemctl(ops, ['--user', 'daemon-reload'], SYSTEMCTL_TIMEOUT_MS, redactor)
  }

  return removed
}

// unit を止めて無効にし、unit file を消す。unit が無ければ何もせず false
async function removeUnit(
  ops: SystemdOps,
  deps: DiscordCommandDependencies,
  redactor: Redactor,
  unit: string,
) {
  const unitPath = unitFilePath(deps.env, deps.homeDir, unit)
  const disableArgs = ['--user', 'disable', '--now', unit]
  const disabled = await ops.systemctl(disableArgs, SYSTEMCTL_RESTART_TIMEOUT_MS)

  // unit file の有無にかかわらず、unit が無いための失敗だけを無視する
  if (!commandSucceeded(disabled)) {
    if (disabled.timedOut || !UNIT_MISSING_PATTERN.test(disabled.stderr)) {
      throw systemdCommandError('systemctl', disableArgs, disabled, redactor)
    }

    const stopArgs = ['--user', 'stop', unit]
    const stopped = await ops.systemctl(stopArgs, SYSTEMCTL_RESTART_TIMEOUT_MS)

    if (
      !commandSucceeded(stopped) &&
      (stopped.timedOut || !UNIT_NOT_LOADED_PATTERN.test(stopped.stderr))
    ) {
      throw systemdCommandError('systemctl', stopArgs, stopped, redactor)
    }
  }

  let removed = false

  try {
    await fs.unlink(unitPath)
    removed = true
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      throw error
    }
  }

  await runSystemctl(ops, ['--user', 'daemon-reload'], SYSTEMCTL_TIMEOUT_MS, redactor)

  return removed
}

async function uninstallService(
  config: CliCommandConfig,
  deps: DiscordCommandDependencies,
  redactor: Redactor,
) {
  const ops = await deps.createSystemdOps(deps.env)
  const hash = dataDirHash(await realpathOrResolved(config.dataDir))
  const unit = serviceUnitName(hash)
  const unitPath = unitFilePath(deps.env, deps.homeDir, unit)
  const removedLegacyUnit = await removeUnit(ops, deps, redactor, legacyServiceUnitName(hash))
  const removed = await removeUnit(ops, deps, redactor, unit)

  // state.json と台帳は残す（入れ直すと続きから進む）
  return { unit, removed, stateFile: discordStateFilePath(config.dataDir) }
}

// .env か ARAYA_DISCORD_* があれば Discord を使う意図とみなす
async function wantsDiscord(dataDir: string, env: Readonly<Record<string, string | undefined>>) {
  const fromEnv = Object.entries(env).some(([name, value]) => {
    return name.startsWith('ARAYA_DISCORD_') && value !== undefined && value !== ''
  })

  return fromEnv || (await hasEnvFile(dataDir))
}

async function hasEnvFile(dataDir: string) {
  try {
    await fs.lstat(discordEnvFilePath(dataDir))

    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return false
    }

    throw error
  }
}

async function runForeground(config: CliCommandConfig, deps: DiscordCommandDependencies) {
  // Paseo bridge が有効なら Discord の設定は無くてよい
  if (!isFrontendBridgeEnabled(deps.env)) {
    await loadConfiguredOrThrow(config, deps)
  }

  const controller = new AbortController()
  function onSignal() {
    controller.abort()
  }

  process.once('SIGTERM', onSignal)
  process.once('SIGINT', onSignal)

  try {
    const code = await (deps.runBot ?? main)({
      dataDir: config.dataDir,
      env: deps.env,
      stopSignal: controller.signal,
      discord: { verifyUnit: false },
    })

    if (code !== 0) {
      throw commandError(
        'service_run_failed',
        `Araya の foreground 実行は終了 code ${code} で終わりました`,
      )
    }
  } finally {
    process.off('SIGTERM', onSignal)
    process.off('SIGINT', onSignal)
  }

  return { ok: true }
}

export async function runDiscordCommand(
  group: keyof typeof SUBCOMMANDS,
  args: string[],
  config: CliCommandConfig,
  deps: DiscordCommandDependencies,
) {
  const parsed = parseCommandArgs(() => {
    return parseArgs({
      args,
      options: { 'auth-mode': { type: 'string' } },
      allowPositionals: true,
      strict: true,
    })
  })
  const { positionals } = parsed
  const subcommand = SUBCOMMANDS[group].find((candidate) => {
    return candidate === positionals[0]
  })

  if (subcommand === undefined || positionals.length !== 1) {
    throw commandError(
      'invalid_arguments',
      `不明な ${group} の command: ${positionals.join(' ') || '（なし）'}。${SUBCOMMANDS[group].join('・')} のどれかを指定してください`,
    )
  }

  const requestedAuthMode = parsed.values['auth-mode']

  if (
    requestedAuthMode !== undefined &&
    requestedAuthMode !== 'env-file' &&
    requestedAuthMode !== '1password'
  ) {
    throw commandError(
      'invalid_arguments',
      '--auth-mode は env-file または 1password を指定してください',
    )
  }

  if (subcommand !== 'install' && requestedAuthMode !== undefined) {
    throw commandError('invalid_arguments', '--auth-mode は service install でのみ指定できます')
  }

  const redactor = createRedactor(collectSecretValues(deps.env))
  let body: Record<string, unknown>

  switch (subcommand) {
    case 'init':
      body = await initDiscord(config)
      break
    case 'install':
      // 既存 unit の mode を保つ。unit が無いときは、.env があれば env-file、無ければ Discord なし
      body = await installService(
        config,
        deps,
        redactor,
        requestedAuthMode ??
          (await detectInstalledAuthMode(config, deps)) ??
          ((await wantsDiscord(config.dataDir, deps.env)) ? 'env-file' : 'none'),
      )
      break
    case 'uninstall':
      body = await uninstallService(config, deps, redactor)
      break
    case 'run':
      body = await runForeground(config, deps)
      break
    case 'status': {
      // 読-only なので unit が無くても失敗しない（install 前でも状態がわかる）
      const ops = await deps.createSystemdOps(deps.env)
      const report = await readDiscordUnitStatus(ops, config.dataDir, deps.homeDir, deps.env)
      deps.stdout(formatDiscordStatusReport(report))

      return
    }
    default:
      throw commandError('invalid_arguments', '上記の command を指定してください')
  }

  deps.stdout(JSON.stringify(body, null, 2))
}
