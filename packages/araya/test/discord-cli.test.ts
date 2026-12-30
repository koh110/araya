import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, test, vi } from 'vite-plus/test'

import { runCli } from '../src/cli/main.ts'
import { dataDirHash, serviceUnitName, type CommandResult } from '../src/infrastructure/systemd.ts'
import type { DiscordCommandDependencies } from '../src/cli/discord-commands.ts'
import { RESTART_STOPPING_TEXT } from '../src/discord/restart-notice.ts'
import { LOOP_STATE_VERSION, defaultState, type LoopProposal } from '../src/loop/model.ts'
import { loopStateFilePath, readLoopState, writeLoopState } from '../src/loop/store.ts'
import {
  DISCORD_CONFIG_KEYS,
  OP_SERVICE_ACCOUNT_TOKEN_ENV_NAME,
  discordEnvFilePath,
} from '../src/discord/config.ts'
import {
  discordStateFilePath,
  newState,
  readDiscordBotState,
  writeDiscordBotState,
} from '../src/discord/state.ts'
import { commandResult, createFakeSystemd } from './support/fake-systemd.ts'

afterEach(() => {
  vi.restoreAllMocks()
})

const BOT_TOKEN = 'discord-b…alue'
const APPLICATION_ID = '123456789012345678'
const GUILD_ID = '12345678901234567'
const CHANNEL_ID = '12345678901234568'
const USER_ID = '12345678901234569'
const NODE_PATH = '/usr/bin/node'
const SERVICE_ACCOUNT_TOKEN = 'synthetic-service-account-token'
const ENCRYPTED_SERVICE_ACCOUNT_CREDENTIAL = 'Y2lwaGVydGV4dA==\n'
const UID = process.getuid?.() ?? 1000

type InstallEnv = Awaited<ReturnType<typeof makeInstallEnv>>

async function makeInstallEnv() {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-discord-cli-test-')),
  )
  const dataDir = path.join(root, 'data')
  const devRoot = path.join(root, 'dev')
  const home = path.join(root, 'home')
  const configHome = path.join(root, 'xdg')
  const piAgentDir = path.join(dataDir, 'pi')
  const entrypoint = path.join(root, 'package', 'bin', 'araya-resident.ts')
  const envRunnerEntrypoint = path.join(root, 'package', 'bin', 'discord-env-runner.ts')
  const opRunnerEntrypoint = path.join(root, 'package', 'bin', 'discord-op-runner.ts')
  const opPath = path.join(root, 'bin', 'op')
  await fs.mkdir(home, { mode: 0o700 })
  await fs.mkdir(dataDir, { mode: 0o700 })
  await fs.mkdir(piAgentDir)
  await fs.mkdir(path.dirname(entrypoint), { recursive: true })
  await fs.mkdir(path.dirname(opPath), { recursive: true })
  await fs.writeFile(
    path.join(piAgentDir, 'settings.json'),
    JSON.stringify({
      defaultProvider: 'faux',
      defaultModel: 'test-model',
    }),
    'utf8',
  )
  await fs.writeFile(entrypoint, '', 'utf8')
  await fs.writeFile(envRunnerEntrypoint, '', 'utf8')
  await fs.writeFile(opRunnerEntrypoint, '', 'utf8')
  await fs.writeFile(opPath, '', { mode: 0o700 })
  return {
    root,
    dataDir,
    devRoot,
    home,
    configHome,
    piAgentDir,
    entrypoint,
    envRunnerEntrypoint,
    opRunnerEntrypoint,
    opPath,
    opTokenFile: path.join(home, '.araya', 'op-service-account-token.cred'),
    legacyOpTokenFile: path.join(configHome, 'araya', 'op-service-account-token'),
    env: asProcessEnv({
      PATH: '/usr/bin:/bin',
      HOME: home,
      XDG_CONFIG_HOME: configHome,
      ARAYA_DATA_DIR: dataDir,
      ARAYA_DEV_ROOT: devRoot,
      ARAYA_DISCORD_BOT_TOKEN: BOT_TOKEN,
      ARAYA_DISCORD_APPLICATION_ID: APPLICATION_ID,
      ARAYA_DISCORD_GUILD_ID: GUILD_ID,
      ARAYA_DISCORD_CHANNEL_ID: CHANNEL_ID,
      ARAYA_DISCORD_ALLOWED_USER_IDS: USER_ID,
      [OP_SERVICE_ACCOUNT_TOKEN_ENV_NAME]: SERVICE_ACCOUNT_TOKEN,
      ARAYA_CODING_AGENT_DIR: piAgentDir,
    }),
  }
}

// test が env の項目を削除・書き換えできるように、ProcessEnv 型にする
function asProcessEnv(env: NodeJS.ProcessEnv) {
  return env
}

function unitOf(dataDirReal: string) {
  return serviceUnitName(dataDirHash(dataDirReal))
}

function unitPathOf(installEnv: InstallEnv, unit: string) {
  return path.join(installEnv.configHome, 'systemd', 'user', unit)
}

// .env を mode 0600 で書く（通常の設定形式）
async function writePlainDiscordEnv(installEnv: InstallEnv, mode = 0o600) {
  const settings: Record<string, string> = {
    ARAYA_DISCORD_BOT_TOKEN: BOT_TOKEN,
    ARAYA_DISCORD_APPLICATION_ID: APPLICATION_ID,
    ARAYA_DISCORD_GUILD_ID: GUILD_ID,
    ARAYA_DISCORD_CHANNEL_ID: CHANNEL_ID,
    ARAYA_DISCORD_ALLOWED_USER_IDS: USER_ID,
  }
  await fs.writeFile(
    discordEnvFilePath(installEnv.dataDir),
    `${DISCORD_CONFIG_KEYS.map((key) => {
      return `${key}=${settings[key]}`
    }).join('\n')}\n`,
    { mode },
  )
}

// .env を mode 0600 で書く（1Password mode の設定）
async function writeDiscordEnv(installEnv: InstallEnv, mode = 0o600) {
  await fs.writeFile(
    discordEnvFilePath(installEnv.dataDir),
    `${DISCORD_CONFIG_KEYS.map((key) => {
      return `${key}=${onePasswordModeValue(key)}`
    }).join('\n')}\n`,
    { mode },
  )
}

// 1Password mode の .env に書く値。bot token だけ参照にする
function onePasswordModeValue(key: string) {
  if (key === 'ARAYA_DISCORD_BOT_TOKEN') return 'op://vault/item/bot-token'
  if (key === 'ARAYA_DISCORD_APPLICATION_ID') return APPLICATION_ID
  if (key === 'ARAYA_DISCORD_GUILD_ID') return GUILD_ID
  if (key === 'ARAYA_DISCORD_ALLOWED_USER_IDS') return USER_ID

  return CHANNEL_ID
}

async function writeDiscordEnvReferences(installEnv: InstallEnv) {
  await fs.writeFile(
    discordEnvFilePath(installEnv.dataDir),
    `${DISCORD_CONFIG_KEYS.map((key) => {
      return `${key}=op://vault/item/${key.toLowerCase()}`
    }).join('\n')}\n`,
    { mode: 0o600 },
  )
}

function defaultSystemctl(
  installEnv: InstallEnv,
  overrides: Partial<Record<string, (args: readonly string[]) => CommandResult>> = {},
) {
  return async (args: readonly string[]) => {
    const command = args[1] ?? ''
    const override = overrides[command]

    if (override !== undefined) {
      return override(args)
    }

    const unit = args.at(-1) ?? ''

    if (command === 'is-system-running') {
      return commandResult('running\n')
    }

    if (command === 'show' && args.includes('--property=Version')) {
      return commandResult('259.9-0ubuntu0.1\n')
    }

    if (command === 'show' && args.includes('--property=FragmentPath')) {
      return commandResult(`${unitPathOf(installEnv, unit)}\n`)
    }

    if (command === 'restart') {
      // restart が state.json を ready にする（unit process の ready 記録の代わり）
      writeDiscordBotState(installEnv.dataDir, {
        ...newState(),
        unit,
        readyId: 'ready-after-restart',
        lastReadyAt: '2026-10-31T00:00:00.000Z',
      })
    }

    return commandResult()
  }
}

async function runDiscord(
  installEnv: InstallEnv,
  args: string[],
  fake: ReturnType<typeof createFakeSystemd>,
  deps: Partial<DiscordCommandDependencies> = {},
) {
  const stdout: string[] = []
  const stderr: string[] = []
  let clock = Date.parse('2026-10-31T00:00:00.000Z')
  const sleeps: number[] = []
  await runCli(
    [args[0] === 'init' ? 'discord' : 'service', ...args],
    async () => {
      throw new Error('Pi を起動しない')
    },
    installEnv.env,
    {
      platform: 'linux',
      stdout: (text) => {
        return stdout.push(text)
      },
      stderr: (text) => {
        return stderr.push(text)
      },
      nowMs: () => {
        return clock
      },
      createSystemdOps: async () => {
        return fake.ops
      },
      nodePath: NODE_PATH,
      resolveDiscordEnvRunnerEntrypoint: async () => {
        return installEnv.envRunnerEntrypoint
      },
      resolveDiscordOpRunnerEntrypoint: async () => {
        return installEnv.opRunnerEntrypoint
      },
      resolveOpCliPath: async () => {
        return installEnv.opPath
      },
      encryptSystemdCredential: async () => {
        return ENCRYPTED_SERVICE_ACCOUNT_CREDENTIAL
      },
      homeDir: installEnv.home,
      uid: UID,
      // 停止通知の REST POST。test では常に stub（network へ行かない）
      fetch: async () => {
        return { ok: true }
      },
      sleep: async (ms) => {
        sleeps.push(ms)
        clock += ms
      },
      ...deps,
    },
  )

  return { output: parseOutput(stdout), stderr: stderr.join('\n'), sleeps }
}

// stdout が無ければ undefined。parse の結果は unknown として扱う
function parseOutput(lines: string[], parse: (text: string) => unknown = JSON.parse) {
  return lines.length === 0 ? undefined : parse(lines.join('\n'))
}

function readField(value: unknown, ...keys: string[]) {
  let current = value

  for (const key of keys) {
    if (typeof current !== 'object' || current === null) {
      return undefined
    }

    current = Reflect.get(current, key)
  }

  return current
}

function errorWithCode(code: string) {
  return (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.ok('code' in error)
    assert.equal(error.code, code, error.message)
    assert.ok(error.message.startsWith(`${code}: `), error.message)

    return true
  }
}

async function exists(target: string) {
  try {
    await fs.lstat(target)
    return true
  } catch {
    return false
  }
}

function systemdCalls(fake: ReturnType<typeof createFakeSystemd>) {
  return fake.records().flatMap((entry) => {
    return entry.type === 'systemctl' || entry.type === 'loginctl'
      ? [[entry.type, ...entry.args, String(entry.timeoutMs)]]
      : []
  })
}

test('discord CLI: 知らない subcommand は invalid_arguments', async () => {
  const installEnv = await makeInstallEnv()

  try {
    const fake = createFakeSystemd({})

    const argumentSets: string[][] = [
      ['unknown'],
      [],
      ['install', 'extra'],
      ['install', '--auth-mode', 'unsupported'],
      ['run', '--auth-mode', '1password'],
    ]

    for (const args of argumentSets) {
      await assert.rejects(
        runDiscord(installEnv, args, fake),
        errorWithCode('invalid_arguments'),
        JSON.stringify(args),
      )
    }
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: .env が無ければ env file required。環境変数だけでは systemd 設定に使わない', async () => {
  const installEnv = await makeInstallEnv()

  try {
    const fake = createFakeSystemd({ systemctl: defaultSystemctl(installEnv) })

    for (const key of DISCORD_CONFIG_KEYS) {
      delete installEnv.env[key]
    }

    // 環境変数だけ
    installEnv.env.ARAYA_DISCORD_BOT_TOKEN = BOT_TOKEN
    installEnv.env.ARAYA_DISCORD_APPLICATION_ID = APPLICATION_ID
    installEnv.env.ARAYA_DISCORD_GUILD_ID = GUILD_ID
    installEnv.env.ARAYA_DISCORD_CHANNEL_ID = CHANNEL_ID
    installEnv.env.ARAYA_DISCORD_ALLOWED_USER_IDS = USER_ID
    await assert.rejects(
      runDiscord(installEnv, ['install'], fake),
      errorWithCode('discord_env_file_required'),
    )

    // .env の mode が緩い
    await writeDiscordEnv(installEnv, 0o640)
    await assert.rejects(
      runDiscord(installEnv, ['install'], fake),
      errorWithCode('discord_env_file_permissions'),
    )
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: OP_SERVICE_ACCOUNT_TOKEN から credential を用意し、不足時は unit を変更しない', async () => {
  const installEnv = await makeInstallEnv()

  await writeDiscordEnv(installEnv)
  const fake = createFakeSystemd({
    systemctl: defaultSystemctl(installEnv),
  })

  try {
    delete installEnv.env[OP_SERVICE_ACCOUNT_TOKEN_ENV_NAME]
    await assert.rejects(
      runDiscord(installEnv, ['install', '--auth-mode', '1password'], fake),
      (error) => {
        // 既存の暗号化 credential も無いときの message。credential file の path を含める
        assert.ok(error instanceof Error)
        assert.equal('code' in error ? error.code : undefined, 'op_service_account_token_missing')
        assert.ok(error.message.startsWith('op_service_account_token_missing: '), error.message)
        assert.ok(error.message.includes(installEnv.opTokenFile), error.message)

        return true
      },
    )

    installEnv.env[OP_SERVICE_ACCOUNT_TOKEN_ENV_NAME] = SERVICE_ACCOUNT_TOKEN
    await fs.mkdir(path.dirname(installEnv.opTokenFile), { recursive: true, mode: 0o700 })
    await fs.writeFile(installEnv.opTokenFile, 'synthetic-existing-token\n', {
      mode: 0o640,
    })
    await assert.rejects(
      runDiscord(installEnv, ['install', '--auth-mode', '1password'], fake),
      errorWithCode('op_service_account_credential_permissions'),
    )

    await fs.rm(installEnv.opTokenFile)
    const invalidToken = `${SERVICE_ACCOUNT_TOKEN}\n`
    installEnv.env[OP_SERVICE_ACCOUNT_TOKEN_ENV_NAME] = invalidToken
    await assert.rejects(
      runDiscord(installEnv, ['install', '--auth-mode', '1password'], fake),
      (error) => {
        assert.ok(error instanceof Error)
        assert.equal('code' in error ? error.code : undefined, 'op_service_account_token_invalid')
        assert.equal(error.message.includes(invalidToken), false)

        return true
      },
    )

    await assert.rejects(
      fs.access(unitPathOf(installEnv, unitOf(await fs.realpath(installEnv.dataDir)))),
    )
    assert.deepEqual(
      systemdCalls(fake).filter((call) => {
        return ['daemon-reload', 'enable', 'restart'].includes(call[2] ?? '')
      }),
      [],
    )
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: user manager が v258 未満なら credential 作成前に拒否する', async () => {
  const installEnv = await makeInstallEnv()

  await writeDiscordEnv(installEnv)
  const defaultHandler = defaultSystemctl(installEnv)
  let encryptionAttempted = false

  try {
    await assert.rejects(
      runDiscord(
        installEnv,
        ['install', '--auth-mode', '1password'],
        createFakeSystemd({
          systemctl: async (args) => {
            if (args[1] === 'show' && args.includes('--property=Version')) {
              return commandResult('257.9\n')
            }

            return defaultHandler(args)
          },
        }),
        {
          encryptSystemdCredential: async () => {
            encryptionAttempted = true
            return ENCRYPTED_SERVICE_ACCOUNT_CREDENTIAL
          },
        },
      ),
      errorWithCode('systemd_encrypted_credentials_unsupported'),
    )

    assert.equal(encryptionAttempted, false)
    assert.equal(await exists(installEnv.opTokenFile), false)
    assert.equal(await exists(path.join(installEnv.home, '.araya')), false)
    assert.equal(await exists(unitPathOf(installEnv, unitOf(installEnv.dataDir))), false)
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: multiline manager version は malformed として credential 作成前に拒否する', async () => {
  const installEnv = await makeInstallEnv()

  await writeDiscordEnv(installEnv)
  const defaultHandler = defaultSystemctl(installEnv)
  let encryptionAttempted = false

  try {
    await assert.rejects(
      runDiscord(
        installEnv,
        ['install', '--auth-mode', '1password'],
        createFakeSystemd({
          systemctl: async (args) => {
            if (args[1] === 'show' && args.includes('--property=Version')) {
              return commandResult('258.\ninvalid\n')
            }

            return defaultHandler(args)
          },
        }),
        {
          encryptSystemdCredential: async () => {
            encryptionAttempted = true
            return ENCRYPTED_SERVICE_ACCOUNT_CREDENTIAL
          },
        },
      ),
      errorWithCode('systemd_encrypted_credentials_unsupported'),
    )

    assert.equal(encryptionAttempted, false)
    assert.equal(await exists(installEnv.opTokenFile), false)
    assert.equal(await exists(path.join(installEnv.home, '.araya')), false)
    assert.equal(await exists(unitPathOf(installEnv, unitOf(installEnv.dataDir))), false)
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: systemd-creds が失敗したら token を漏らさず persistent state を変更しない', async () => {
  const installEnv = await makeInstallEnv()

  await writeDiscordEnv(installEnv)
  const fake = createFakeSystemd({
    systemctl: defaultSystemctl(installEnv),
  })

  try {
    await assert.rejects(
      runDiscord(installEnv, ['install', '--auth-mode', '1password'], fake, {
        encryptSystemdCredential: async (token) => {
          throw new Error(`synthetic failure ${token}`)
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.equal(
          'code' in error ? error.code : undefined,
          'op_service_account_credential_encryption_failed',
        )
        assert.equal(error.message.includes(SERVICE_ACCOUNT_TOKEN), false)
        return true
      },
    )

    assert.equal(await exists(installEnv.opTokenFile), false)
    assert.equal(await exists(unitPathOf(installEnv, unitOf(installEnv.dataDir))), false)
    assert.equal(
      systemdCalls(fake).some((call) => {
        return ['daemon-reload', 'enable', 'restart'].includes(call[2] ?? '')
      }),
      false,
    )
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: encryptor が誤って平文を返したら保存せず unit も変更しない', async () => {
  const installEnv = await makeInstallEnv()

  await writeDiscordEnv(installEnv)

  try {
    await assert.rejects(
      runDiscord(
        installEnv,
        ['install', '--auth-mode', '1password'],
        createFakeSystemd({ systemctl: defaultSystemctl(installEnv) }),
        {
          encryptSystemdCredential: async () => {
            return SERVICE_ACCOUNT_TOKEN
          },
        },
      ),
      errorWithCode('op_service_account_credential_encryption_failed'),
    )

    assert.equal(await exists(installEnv.opTokenFile), false)
    assert.equal(await exists(unitPathOf(installEnv, unitOf(installEnv.dataDir))), false)
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: 旧 credential が公開 permission なら切替・削除せず停止する', async () => {
  const installEnv = await makeInstallEnv()

  await writeDiscordEnv(installEnv)
  await fs.mkdir(path.dirname(installEnv.legacyOpTokenFile), { recursive: true, mode: 0o700 })
  await fs.writeFile(installEnv.legacyOpTokenFile, 'legacy-token', { mode: 0o640 })
  let encryptionAttempted = false

  try {
    await assert.rejects(
      runDiscord(
        installEnv,
        ['install', '--auth-mode', '1password'],
        createFakeSystemd({ systemctl: defaultSystemctl(installEnv) }),
        {
          encryptSystemdCredential: async () => {
            encryptionAttempted = true
            return ENCRYPTED_SERVICE_ACCOUNT_CREDENTIAL
          },
        },
      ),
      errorWithCode('op_service_account_legacy_credential_unsafe'),
    )

    assert.equal(encryptionAttempted, false)
    assert.equal(await fs.readFile(installEnv.legacyOpTokenFile, 'utf8'), 'legacy-token')
    assert.equal(await exists(installEnv.opTokenFile), false)
    assert.equal(await exists(unitPathOf(installEnv, unitOf(installEnv.dataDir))), false)
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: dangling symlink の legacy parent を credential なし扱いしない', async () => {
  const installEnv = await makeInstallEnv()

  await writeDiscordEnv(installEnv)
  await fs.mkdir(installEnv.configHome, { mode: 0o700 })
  await fs.symlink(
    path.join(installEnv.root, 'missing-legacy-target'),
    path.dirname(installEnv.legacyOpTokenFile),
  )
  let encryptionAttempted = false

  try {
    await assert.rejects(
      runDiscord(
        installEnv,
        ['install', '--auth-mode', '1password'],
        createFakeSystemd({ systemctl: defaultSystemctl(installEnv) }),
        {
          encryptSystemdCredential: async () => {
            encryptionAttempted = true
            return ENCRYPTED_SERVICE_ACCOUNT_CREDENTIAL
          },
        },
      ),
      errorWithCode('op_service_account_credential_directory_invalid'),
    )

    assert.equal(encryptionAttempted, false)
    assert.equal(await exists(installEnv.opTokenFile), false)
    assert.equal(await exists(unitPathOf(installEnv, unitOf(installEnv.dataDir))), false)
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: world-writable legacy parent では移行せず停止する', async () => {
  const installEnv = await makeInstallEnv()

  await writeDiscordEnv(installEnv)
  const legacyDirectory = path.dirname(installEnv.legacyOpTokenFile)
  await fs.mkdir(legacyDirectory, { recursive: true, mode: 0o700 })
  await fs.chmod(legacyDirectory, 0o777)
  await fs.writeFile(installEnv.legacyOpTokenFile, 'legacy-token', { mode: 0o600 })
  let encryptionAttempted = false

  try {
    await assert.rejects(
      runDiscord(
        installEnv,
        ['install', '--auth-mode', '1password'],
        createFakeSystemd({ systemctl: defaultSystemctl(installEnv) }),
        {
          encryptSystemdCredential: async () => {
            encryptionAttempted = true
            return ENCRYPTED_SERVICE_ACCOUNT_CREDENTIAL
          },
        },
      ),
      errorWithCode('op_service_account_credential_directory_unsafe'),
    )

    assert.equal(encryptionAttempted, false)
    assert.equal(await fs.readFile(installEnv.legacyOpTokenFile, 'utf8'), 'legacy-token')
    assert.equal(await exists(installEnv.opTokenFile), false)
    assert.equal(await exists(unitPathOf(installEnv, unitOf(installEnv.dataDir))), false)
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: ~/.araya の置換可能な ancestor を拒否して unit を変更しない', async () => {
  const installEnv = await makeInstallEnv()

  await writeDiscordEnv(installEnv)
  const unsafeAncestor = path.join(installEnv.root, 'unsafe-ancestor')
  const unsafeHome = path.join(unsafeAncestor, 'home')
  await fs.mkdir(unsafeHome, { recursive: true, mode: 0o700 })
  await fs.chmod(unsafeAncestor, 0o777)
  installEnv.home = unsafeHome
  installEnv.env.HOME = unsafeHome
  const fake = createFakeSystemd({
    systemctl: defaultSystemctl(installEnv),
  })

  try {
    await assert.rejects(
      runDiscord(installEnv, ['install', '--auth-mode', '1password'], fake),
      errorWithCode('op_service_account_credential_directory_unsafe'),
    )

    await assert.rejects(fs.access(path.join(unsafeHome, '.araya')))
    await assert.rejects(
      fs.access(unitPathOf(installEnv, unitOf(await fs.realpath(installEnv.dataDir)))),
    )
    assert.deepEqual(
      systemdCalls(fake).filter((call) => {
        return ['daemon-reload', 'enable', 'restart'].includes(call[2] ?? '')
      }),
      [],
    )
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: 所有者が service user 以外の mode 0755 ~/.araya ancestor を拒否して unit を変更しない', async () => {
  const installEnv = await makeInstallEnv()

  await writeDiscordEnv(installEnv)
  const unsafeAncestor = path.join(installEnv.root, 'untrusted-owner')
  const unsafeHome = path.join(unsafeAncestor, 'home')
  await fs.mkdir(unsafeHome, { recursive: true, mode: 0o700 })
  await fs.chmod(unsafeAncestor, 0o755)
  installEnv.home = unsafeHome
  installEnv.env.HOME = unsafeHome

  const originalLstat = fs.lstat.bind(fs)
  vi.spyOn(fs, 'lstat').mockImplementation(async (filePath: Parameters<typeof fs.lstat>[0]) => {
    const stat = await originalLstat(filePath)

    if (path.resolve(String(filePath)) !== unsafeAncestor) {
      return stat
    }

    const untrustedStat: typeof stat = Object.create(stat)
    Object.defineProperty(untrustedStat, 'uid', { value: UID + 1 })
    return untrustedStat
  })

  const fake = createFakeSystemd({
    systemctl: defaultSystemctl(installEnv),
  })

  try {
    await assert.rejects(
      runDiscord(installEnv, ['install', '--auth-mode', '1password'], fake),
      errorWithCode('op_service_account_credential_directory_unsafe'),
    )

    await assert.rejects(fs.access(path.join(unsafeHome, '.araya')))
    await assert.rejects(
      fs.access(unitPathOf(installEnv, unitOf(await fs.realpath(installEnv.dataDir)))),
    )
    assert.deepEqual(
      systemdCalls(fake).filter((call) => {
        return ['daemon-reload', 'enable', 'restart'].includes(call[2] ?? '')
      }),
      [],
    )
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: 暗号化 credential と LoadCredentialEncrypted を使い、resolved token は保存物に出さない', async () => {
  const installEnv = await makeInstallEnv()

  await writeDiscordEnv(installEnv)
  await fs.mkdir(path.dirname(installEnv.opTokenFile), { recursive: true, mode: 0o700 })
  await fs.chmod(path.dirname(installEnv.opTokenFile), 0o775)
  await fs.mkdir(path.dirname(installEnv.legacyOpTokenFile), { recursive: true, mode: 0o700 })
  await fs.writeFile(installEnv.legacyOpTokenFile, 'legacy-plaintext-token', { mode: 0o600 })
  const fake = createFakeSystemd({
    systemctl: defaultSystemctl(installEnv),
    loginctl: async () => {
      return commandResult('yes\n')
    },
  })

  try {
    let systemdEnvironment: Readonly<Record<string, string | undefined>> | undefined
    const { output, stderr, sleeps } = await runDiscord(
      installEnv,
      ['install', '--auth-mode', '1password'],
      fake,
      {
        createSystemdOps: async (environment) => {
          systemdEnvironment = environment
          return fake.ops
        },
      },
    )
    const dataDirReal = await fs.realpath(installEnv.dataDir)
    const unit = unitOf(dataDirReal)
    const unitPath = unitPathOf(installEnv, unit)

    assert.equal(readField(output, 'unit'), unit)
    assert.equal(readField(output, 'unitPath'), unitPath)
    assert.equal(readField(output, 'envFile'), discordEnvFilePath(dataDirReal))
    assert.equal(readField(output, 'authMode'), '1password')
    assert.equal(readField(output, 'opCredentialFile'), installEnv.opTokenFile)
    // token 指定時は暗号化して保存するので opCredentialReused は出さない
    assert.equal(readField(output, 'opCredentialReused'), undefined)
    assert.equal(readField(output, 'ready'), true)
    assert.equal(readField(output, 'linger'), true)
    assert.equal(stderr, '')
    assert.equal(systemdEnvironment?.[OP_SERVICE_ACCOUNT_TOKEN_ENV_NAME], undefined)
    assert.equal(JSON.stringify(output).includes(SERVICE_ACCOUNT_TOKEN), false)
    assert.equal(stderr.includes(SERVICE_ACCOUNT_TOKEN), false)
    assert.deepEqual(sleeps, [])

    // unit file は LoadCredentialEncrypted で認証し、.env は op run のみが読む。Environment= に Discord 設定を出さない
    assert.equal(
      await fs.readFile(unitPath, 'utf8'),
      [
        '[Unit]',
        `Description=araya ${dataDirReal}`,
        'StartLimitIntervalSec=0',
        '',
        '[Service]',
        'Type=exec',
        `ExecStart=${NODE_PATH} ${installEnv.opRunnerEntrypoint} --data-dir ${dataDirReal} --op-path ${installEnv.opPath}`,
        `LoadCredentialEncrypted=op-service-account-token:${installEnv.opTokenFile}`,
        `WorkingDirectory=${dataDirReal}`,
        `Environment=ARAYA_CODING_AGENT_DIR=${installEnv.piAgentDir}`,
        `Environment=ARAYA_DATA_DIR=${dataDirReal}`,
        `Environment=ARAYA_DEV_ROOT=${installEnv.devRoot}`,
        'Environment=PATH=/usr/bin:/bin',
        'KillMode=control-group',
        'Restart=always',
        'RestartSec=1s',
        'RestartSteps=5',
        'RestartMaxDelaySec=1min',
        'TimeoutStopSec=30',
        'StandardInput=null',
        'StandardOutput=null',
        `StandardError=append:${path.join(dataDirReal, 'logs', 'araya-launcher.log')}`,
        '',
        '[Install]',
        'WantedBy=default.target',
        '',
      ].join('\n'),
    )
    const unitText = await fs.readFile(unitPath, 'utf8')
    assert.ok(!unitText.includes('EnvironmentFile='))
    assert.ok(!unitText.includes('OP_SERVICE_ACCOUNT_TOKEN'))
    assert.ok(!unitText.includes(BOT_TOKEN))
    assert.ok(!unitText.includes(SERVICE_ACCOUNT_TOKEN))
    const credentialStat = await fs.stat(installEnv.opTokenFile)
    assert.equal(credentialStat.uid, UID)
    assert.equal(credentialStat.mode & 0o777, 0o600)
    assert.equal((await fs.stat(path.dirname(installEnv.opTokenFile))).mode & 0o777, 0o700)
    assert.equal(
      await fs.readFile(installEnv.opTokenFile, 'utf8'),
      ENCRYPTED_SERVICE_ACCOUNT_CREDENTIAL,
    )
    assert.notEqual(await fs.readFile(installEnv.opTokenFile, 'utf8'), SERVICE_ACCOUNT_TOKEN)
    assert.equal(await exists(installEnv.legacyOpTokenFile), false)
    assert.equal((await fs.stat(unitPath)).mode & 0o777, 0o600)
    assert.equal((await fs.stat(path.join(installEnv.dataDir, 'logs'))).mode & 0o777, 0o700)
    // launcher log は systemd の StandardError=append: が書くが、install が unit を書く前に 0600 で用意する
    // （#13 の受け入れ検証で 0664 だった。unit の restart 前に作るので、unit 作成・enable より前の state になる）
    const launcherLogPath = path.join(installEnv.dataDir, 'logs', 'araya-launcher.log')

    assert.equal((await fs.stat(launcherLogPath)).isFile(), true)
    assert.equal((await fs.stat(launcherLogPath)).mode & 0o777, 0o600)
    assert.equal(await fs.readFile(launcherLogPath, 'utf8'), '')

    assert.deepEqual(systemdCalls(fake), [
      ['systemctl', '--user', 'is-system-running', '10000'],
      [
        'systemctl',
        '--user',
        'list-unit-files',
        'araya-runner-*.service',
        '--no-legend',
        '--full',
        '30000',
      ],
      ['systemctl', '--user', 'show', '--property=Version', '--value', '10000'],
      ['systemctl', '--user', 'daemon-reload', '30000'],
      ['systemctl', '--user', 'show', '--property=FragmentPath', '--value', unit, '30000'],
      ['systemctl', '--user', 'enable', unit, '30000'],
      ['systemctl', '--user', 'stop', unit, '30000'],
      ['systemctl', '--user', 'restart', unit, '90000'],
      ['loginctl', 'show-user', String(UID), '--property=Linger', '--value', '30000'],
    ])
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: unit 停止後に直前の loop state を現行形式へ移行してから起動する', async () => {
  const installEnv = await makeInstallEnv()
  await writePlainDiscordEnv(installEnv)
  const stateFile = loopStateFilePath(installEnv.dataDir)
  await fs.mkdir(path.dirname(stateFile), { recursive: true })
  await fs.writeFile(
    stateFile,
    JSON.stringify({ ...defaultState(), version: LOOP_STATE_VERSION - 1 }),
    'utf8',
  )
  const fake = createFakeSystemd({ systemctl: defaultSystemctl(installEnv) })

  try {
    await runDiscord(installEnv, ['install'], fake)

    assert.equal((await readLoopState(installEnv.dataDir)).version, LOOP_STATE_VERSION)
    const calls = systemdCalls(fake)
    const stopIndex = calls.findIndex((call) => {
      return call[2] === 'stop'
    })
    assert.ok(stopIndex >= 0)
    assert.ok(
      calls.findIndex((call) => {
        return call[2] === 'restart'
      }) > stopIndex,
    )
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: OP_SERVICE_ACCOUNT_TOKEN なしでも有効な既存の暗号化 credential を書き換えずに再利用する', async () => {
  const installEnv = await makeInstallEnv()

  await writeDiscordEnv(installEnv)
  await fs.mkdir(path.dirname(installEnv.opTokenFile), { recursive: true, mode: 0o700 })
  await fs.writeFile(installEnv.opTokenFile, ENCRYPTED_SERVICE_ACCOUNT_CREDENTIAL, {
    mode: 0o600,
  })
  // mtime で「書き換えていないこと」を確かめるための古い時刻
  const fixedTime = new Date('2026-01-01T00:00:00.000Z')
  await fs.utimes(installEnv.opTokenFile, fixedTime, fixedTime)
  let encryptionAttempts = 0

  try {
    delete installEnv.env[OP_SERVICE_ACCOUNT_TOKEN_ENV_NAME]

    const { output, stderr, sleeps } = await runDiscord(
      installEnv,
      ['install', '--auth-mode', '1password'],
      createFakeSystemd({ systemctl: defaultSystemctl(installEnv) }),
      {
        encryptSystemdCredential: async () => {
          encryptionAttempts += 1

          return ENCRYPTED_SERVICE_ACCOUNT_CREDENTIAL
        },
      },
    )
    const unit = unitOf(await fs.realpath(installEnv.dataDir))

    assert.equal(readField(output, 'unit'), unit)
    assert.equal(readField(output, 'authMode'), '1password')
    assert.equal(readField(output, 'opCredentialFile'), installEnv.opTokenFile)
    assert.equal(readField(output, 'opCredentialReused'), true)
    assert.equal(readField(output, 'ready'), true)
    assert.equal(stderr, '')
    assert.deepEqual(sleeps, [])
    // encrypt・保存をしないので、既存 credential の内容と mtime は変わらない
    assert.equal(encryptionAttempts, 0)
    assert.equal(
      await fs.readFile(installEnv.opTokenFile, 'utf8'),
      ENCRYPTED_SERVICE_ACCOUNT_CREDENTIAL,
    )
    assert.equal((await fs.stat(installEnv.opTokenFile)).mtime.getTime(), fixedTime.getTime())

    // unit file は通常どおり LoadCredentialEncrypted でcredential を渡し、OP_SERVICE_ACCOUNT_TOKEN は出さない
    const unitText = await fs.readFile(unitPathOf(installEnv, unit), 'utf8')
    assert.ok(
      unitText.includes(
        `LoadCredentialEncrypted=op-service-account-token:${installEnv.opTokenFile}`,
      ),
      unitText,
    )
    assert.equal(unitText.includes('OP_SERVICE_ACCOUNT_TOKEN'), false)
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: OP_SERVICE_ACCOUNT_TOKEN なしで既存 credential の permission が不正なら再利用せず止まる', async () => {
  const installEnv = await makeInstallEnv()

  await writeDiscordEnv(installEnv)
  await fs.mkdir(path.dirname(installEnv.opTokenFile), { recursive: true, mode: 0o700 })
  await fs.writeFile(installEnv.opTokenFile, ENCRYPTED_SERVICE_ACCOUNT_CREDENTIAL, {
    mode: 0o640,
  })
  const fake = createFakeSystemd({ systemctl: defaultSystemctl(installEnv) })

  try {
    delete installEnv.env[OP_SERVICE_ACCOUNT_TOKEN_ENV_NAME]

    await assert.rejects(
      runDiscord(installEnv, ['install', '--auth-mode', '1password'], fake),
      errorWithCode('op_service_account_credential_permissions'),
    )

    await assert.rejects(fs.access(unitPathOf(installEnv, unitOf(installEnv.dataDir))))
    assert.deepEqual(
      systemdCalls(fake).filter((call) => {
        return ['daemon-reload', 'enable', 'restart'].includes(call[2] ?? '')
      }),
      [],
    )
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: --auth-mode 1password で op run の解決値を使い launcher を選ぶ', async () => {
  const installEnv = await makeInstallEnv()

  await writeDiscordEnvReferences(installEnv)

  try {
    const { output, stderr } = await runDiscord(
      installEnv,
      ['install', '--auth-mode', '1password'],
      createFakeSystemd({
        systemctl: defaultSystemctl(installEnv),
      }),
    )
    const unitText = await fs.readFile(
      unitPathOf(installEnv, unitOf(await fs.realpath(installEnv.dataDir))),
      'utf8',
    )

    assert.equal(readField(output, 'authMode'), '1password')
    assert.equal(readField(output, 'ready'), true)
    assert.equal(stderr, '')
    assert.ok(unitText.includes(installEnv.opRunnerEntrypoint), unitText)
    assert.ok(!unitText.includes('Environment=ARAYA_DISCORD_'), unitText)
    assert.ok(!unitText.includes(BOT_TOKEN), unitText)
    assert.ok(!unitText.includes(APPLICATION_ID), unitText)
    assert.ok(!unitText.includes(GUILD_ID), unitText)
    assert.ok(!unitText.includes(CHANNEL_ID), unitText)
    assert.ok(!unitText.includes(USER_ID), unitText)
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: --auth-mode 1password は平文 .env でも指定できる', async () => {
  const installEnv = await makeInstallEnv()

  await writePlainDiscordEnv(installEnv)

  try {
    const { output } = await runDiscord(
      installEnv,
      ['install', '--auth-mode', '1password'],
      createFakeSystemd({
        systemctl: defaultSystemctl(installEnv),
      }),
    )
    const unitText = await fs.readFile(
      unitPathOf(installEnv, unitOf(await fs.realpath(installEnv.dataDir))),
      'utf8',
    )

    assert.equal(readField(output, 'authMode'), '1password')
    assert.ok(unitText.includes(installEnv.opRunnerEntrypoint), unitText)
    assert.ok(!unitText.includes(BOT_TOKEN), unitText)
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: --auth-mode 省略時は installed 1password unit の mode を保つ', async () => {
  const installEnv = await makeInstallEnv()
  const unitPath = unitPathOf(installEnv, unitOf(await fs.realpath(installEnv.dataDir)))

  await writeDiscordEnvReferences(installEnv)
  await fs.mkdir(path.dirname(unitPath), { recursive: true, mode: 0o700 })
  // umask に左右されず、legacy credential 検査が通る私有 directory にする
  await fs.chmod(installEnv.configHome, 0o700)
  await fs.writeFile(
    unitPath,
    `[Unit]\nDescription=araya Discord bot\n[Service]\nExecStart=/bin/sh ${installEnv.opRunnerEntrypoint}\n`,
    { mode: 0o600 },
  )

  try {
    const { output } = await runDiscord(
      installEnv,
      ['install'],
      createFakeSystemd({
        systemctl: defaultSystemctl(installEnv),
      }),
    )
    const unitText = await fs.readFile(unitPath, 'utf8')

    assert.equal(readField(output, 'authMode'), '1password')
    assert.equal(readField(output, 'ready'), true)
    assert.ok(unitText.includes(installEnv.opRunnerEntrypoint), unitText)
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: 撤去した runner 機構の残存 unit を止めて消し、env-file mode を保つ', async () => {
  const installEnv = await makeInstallEnv()
  const unitPath = unitPathOf(installEnv, unitOf(await fs.realpath(installEnv.dataDir)))
  const legacyUnit = 'araya-runner-0123456789ab.service'
  const legacyUnitPath = unitPathOf(installEnv, legacyUnit)

  await writePlainDiscordEnv(installEnv)
  await fs.mkdir(path.dirname(unitPath), { recursive: true })
  await fs.writeFile(
    unitPath,
    `[Unit]\nDescription=araya Discord bot\n[Service]\nExecStart=/bin/sh ${installEnv.envRunnerEntrypoint}\n`,
    { mode: 0o600 },
  )
  await fs.writeFile(
    legacyUnitPath,
    '[Unit]\nDescription=araya task runner\n[Service]\nExecStart=/bin/sh /old/bin/task-runner\n',
    { mode: 0o600 },
  )

  try {
    const fake = createFakeSystemd({
      systemctl: defaultSystemctl(installEnv, {
        'list-unit-files': () => {
          return commandResult(`${legacyUnit}\tenabled\n`)
        },
      }),
    })
    const { output } = await runDiscord(installEnv, ['install'], fake)
    const unitText = await fs.readFile(unitPath, 'utf8')

    assert.equal(readField(output, 'authMode'), 'env-file')
    assert.deepEqual(readField(output, 'removedLegacyRunnerUnits'), [legacyUnit])
    assert.ok(unitText.includes(installEnv.envRunnerEntrypoint), unitText)
    assert.equal(await exists(legacyUnitPath), false)
    assert.ok(
      systemdCalls(fake).some((call) => {
        return call[2] === 'disable' && call[3] === '--now' && call[4] === legacyUnit
      }),
      JSON.stringify(systemdCalls(fake)),
    )
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: 1password mode は option で選び、.env の値から推測しない', async () => {
  const installEnv = await makeInstallEnv()

  await writeDiscordEnvReferences(installEnv)
  const fake = createFakeSystemd({
    systemctl: defaultSystemctl(installEnv),
  })

  try {
    await assert.rejects(
      runDiscord(installEnv, ['install'], fake, {
        resolveOpCliPath: async () => {
          throw new Error('既定 mode では op CLI を探さない')
        },
        resolveDiscordOpRunnerEntrypoint: async () => {
          throw new Error('既定 mode では1Password launcherを探さない')
        },
      }),
      errorWithCode('discord_env_file_conflict'),
    )
    assert.equal(await exists(unitPathOf(installEnv, unitOf(installEnv.dataDir))), false)
    assert.deepEqual(
      systemdCalls(fake).filter((call) => {
        return ['daemon-reload', 'enable', 'restart'].includes(call[2] ?? '')
      }),
      [],
    )
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: .env を1password modeで使う場合も op run の解決値が必要', async () => {
  const installEnv = await makeInstallEnv()

  await writeDiscordEnvReferences(installEnv)
  for (const key of DISCORD_CONFIG_KEYS) {
    delete installEnv.env[key]
  }
  const fake = createFakeSystemd({
    systemctl: defaultSystemctl(installEnv),
  })

  try {
    await assert.rejects(
      runDiscord(installEnv, ['install', '--auth-mode', '1password'], fake),
      (error: unknown) => {
        if (!(error instanceof Error)) {
          return false
        }

        assert.ok(errorWithCode('discord_config_invalid')(error))
        assert.ok(!error.message.includes('op://'))
        return true
      },
    )
    assert.equal(await exists(unitPathOf(installEnv, unitOf(installEnv.dataDir))), false)
    assert.deepEqual(
      systemdCalls(fake).filter((call) => {
        return ['daemon-reload', 'enable', 'restart'].includes(call[2] ?? '')
      }),
      [],
    )
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: resolved environment cannot fill a missing saved setting', async () => {
  const installEnv = await makeInstallEnv()

  await writePlainDiscordEnv(installEnv)
  const envFilePath = discordEnvFilePath(installEnv.dataDir)
  await fs.writeFile(
    envFilePath,
    (await fs.readFile(envFilePath, 'utf8')).replace(
      /^ARAYA_DISCORD_ALLOWED_USER_IDS=.*(?:\r?\n|$)/mu,
      '',
    ),
    { mode: 0o600 },
  )

  const fake = createFakeSystemd({
    systemctl: defaultSystemctl(installEnv),
  })

  try {
    await assert.rejects(
      runDiscord(installEnv, ['install'], fake),
      errorWithCode('discord_env_file_incomplete'),
    )
    assert.equal(await exists(unitPathOf(installEnv, unitOf(installEnv.dataDir))), false)
    assert.deepEqual(
      systemdCalls(fake).filter((call) => {
        return ['daemon-reload', 'enable', 'restart'].includes(call[2] ?? '')
      }),
      [],
    )
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: environment override cannot mask an invalid saved setting', async () => {
  const installEnv = await makeInstallEnv()

  await writePlainDiscordEnv(installEnv)
  const envFilePath = discordEnvFilePath(installEnv.dataDir)
  await fs.writeFile(
    envFilePath,
    (await fs.readFile(envFilePath, 'utf8')).replace(
      `ARAYA_DISCORD_APPLICATION_ID=${APPLICATION_ID}`,
      'ARAYA_DISCORD_APPLICATION_ID=synthetic-invalid-id',
    ),
    { mode: 0o600 },
  )

  const fake = createFakeSystemd({
    systemctl: defaultSystemctl(installEnv),
  })

  try {
    await assert.rejects(runDiscord(installEnv, ['install'], fake), (error: unknown) => {
      if (!(error instanceof Error)) {
        return false
      }

      assert.ok(errorWithCode('discord_env_file_conflict')(error))
      assert.ok(!error.message.includes('synthetic-invalid-id'))
      return true
    })
    assert.equal(await exists(unitPathOf(installEnv, unitOf(installEnv.dataDir))), false)
    assert.deepEqual(
      systemdCalls(fake).filter((call) => {
        return ['daemon-reload', 'enable', 'restart'].includes(call[2] ?? '')
      }),
      [],
    )
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: 平文 .env は1Passwordなしで systemd LoadCredential から起動する', async () => {
  const installEnv = await makeInstallEnv()

  for (const key of DISCORD_CONFIG_KEYS) {
    delete installEnv.env[key]
  }
  await writePlainDiscordEnv(installEnv)
  await fs.rm(installEnv.opTokenFile, { force: true })
  // systemd が先に書いていた状態（実測 0664・trace 済み）を再現する。install は mode だけ整えて本文は消さない
  const launcherLogPath = path.join(installEnv.dataDir, 'logs', 'araya-launcher.log')

  await fs.mkdir(path.dirname(launcherLogPath), { recursive: true, mode: 0o700 })
  await fs.writeFile(launcherLogPath, 'previous launcher trace\n', 'utf8')
  await fs.chmod(launcherLogPath, 0o664)
  const fake = createFakeSystemd({
    systemctl: defaultSystemctl(installEnv),
  })

  try {
    const { output, stderr } = await runDiscord(installEnv, ['install'], fake, {
      resolveOpCliPath: async () => {
        throw new Error('plain .env mode は op CLI を探さない')
      },
      resolveDiscordOpRunnerEntrypoint: async () => {
        throw new Error('plain .env mode は1Password launcherを探さない')
      },
    })
    const dataDirReal = await fs.realpath(installEnv.dataDir)
    const unitText = await fs.readFile(unitPathOf(installEnv, unitOf(dataDirReal)), 'utf8')

    assert.equal(readField(output, 'authMode'), 'env-file')
    assert.equal(readField(output, 'envFile'), discordEnvFilePath(dataDirReal))
    assert.equal(readField(output, 'opCredentialFile'), undefined)
    assert.equal(readField(output, 'ready'), true)
    assert.equal(stderr, '')
    assert.ok(
      unitText.includes(
        `ExecStart=${NODE_PATH} ${installEnv.envRunnerEntrypoint} --data-dir ${dataDirReal}`,
      ),
      unitText,
    )
    assert.ok(
      unitText.includes(`LoadCredential=discord-env:${discordEnvFilePath(dataDirReal)}`),
      unitText,
    )
    assert.ok(!unitText.includes('op-service-account-token'), unitText)
    assert.ok(!unitText.includes('OP_SERVICE_ACCOUNT_TOKEN'), unitText)
    assert.ok(!unitText.includes(BOT_TOKEN), unitText)
    assert.ok(!unitText.includes('Environment=ARAYA_DISCORD_'), unitText)
    assert.ok(!stderr.includes(BOT_TOKEN), stderr)
    assert.deepEqual(
      systemdCalls(fake)
        .filter((call) => {
          return ['daemon-reload', 'enable', 'restart'].includes(call[2] ?? '')
        })
        .map((call) => {
          return call[2]
        }),
      ['daemon-reload', 'enable', 'restart'],
    )
    // 0664 の既存 launcher log を 0600 に整え、本文はそのまま（warning も出ない）
    assert.equal((await fs.stat(launcherLogPath)).mode & 0o777, 0o600)
    assert.equal(await fs.readFile(launcherLogPath, 'utf8'), 'previous launcher trace\n')
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: launcher log を 0600 に整えられなくても warning だけ出して unit・restart を続ける', async () => {
  const installEnv = await makeInstallEnv()

  await writePlainDiscordEnv(installEnv)
  const dataDirReal = await fs.realpath(installEnv.dataDir)
  // append: の先に directory が有る状態（file にできない）。mode を整える処理は失敗しても install を止めない
  const launcherLogPath = path.join(dataDirReal, 'logs', 'araya-launcher.log')

  await fs.mkdir(launcherLogPath, { recursive: true, mode: 0o700 })
  const fake = createFakeSystemd({
    systemctl: defaultSystemctl(installEnv),
  })

  try {
    const { output, stderr } = await runDiscord(installEnv, ['install'], fake, {
      resolveOpCliPath: async () => {
        throw new Error('plain .env mode は op CLI を探さない')
      },
      resolveDiscordOpRunnerEntrypoint: async () => {
        throw new Error('plain .env mode は1Password launcherを探さない')
      },
    })

    assert.equal(readField(output, 'authMode'), 'env-file')
    assert.equal(readField(output, 'ready'), true)
    assert.ok(stderr.includes('warning: launcher log を mode 0600 にできませんでした'), stderr)
    assert.ok(await exists(unitPathOf(installEnv, unitOf(dataDirReal))), 'unit file は残る')
    // directory の mode を log file の約束（0600）で潰さない
    assert.equal((await fs.stat(launcherLogPath)).mode & 0o777, 0o700)
    assert.deepEqual(
      systemdCalls(fake)
        .filter((call) => {
          return ['daemon-reload', 'enable', 'restart'].includes(call[2] ?? '')
        })
        .map((call) => {
          return call[2]
        }),
      ['daemon-reload', 'enable', 'restart'],
    )
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: restart 前の readyId を今回の ready として扱わない', async () => {
  const installEnv = await makeInstallEnv()

  await writePlainDiscordEnv(installEnv)
  writeDiscordBotState(installEnv.dataDir, {
    ...newState(),
    unit: unitOf(await fs.realpath(installEnv.dataDir)),
    readyId: 'ready-before-restart',
    lastReadyAt: '2026-10-30T23:59:59.000Z',
  })

  try {
    const { output, stderr } = await runDiscord(
      installEnv,
      ['install'],
      createFakeSystemd({
        systemctl: defaultSystemctl(installEnv, {
          restart: () => {
            return commandResult()
          },
        }),
      }),
    )

    assert.equal(readField(output, 'ready'), false)
    assert.ok(stderr.includes('起動が確認できませんでした'), stderr)
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: 旧形式で残ったarchive sourceをrestart前に終端化する', async () => {
  const installEnv = await makeInstallEnv()
  await writePlainDiscordEnv(installEnv)
  const createdAt = '2026-10-30T08:00:00.000Z'
  const key = 'legacy-archived-proposal'
  const proposal = {
    key,
    decision: 'request_human' as const,
    goalKeys: [],
    reason: '以前の判断項目',
    createdAt,
    updatedAt: createdAt,
    lastReminderAt: null,
    reminders: 0,
    expiresAt: '2026-11-02T08:00:00.000Z',
    status: 'open' as const,
    evidenceOccurrenceKeys: ['loop:2026-10-30T08:00:00.000Z'],
    context: {
      observedAt: createdAt,
      checkedAt: createdAt,
      questions: [
        {
          question: '以前の判断項目',
          items: [
            {
              label: '対象',
              url: 'https://github.com/koh110/araya/issues/1',
              observedState: 'OPEN',
              currentState: 'OPEN',
              baselineKey: null,
              checkedAt: createdAt,
              status: 'stale' as const,
              verification: {
                status: 'review_required' as const,
                lastAttemptAt: createdAt,
                lastVerifiedAt: null,
                failureCode: null,
              },
            },
          ],
          choices: [
            { id: 'a', meaning: '進める' },
            { id: 'b', meaning: '見送る' },
          ],
          ask: '以前の判断項目',
          recommendation: null,
          status: 'stale' as const,
          statusReason: '以前の判断は無効です',
          statusReasonCode: 'manual-review' as const,
          manuallyReviewedAt: null,
        },
      ],
    },
  } satisfies LoopProposal
  await writeLoopState(installEnv.dataDir, {
    ...defaultState(),
    proposals: [proposal],
  })

  const itemId = `loop-proposal:${key}:${createdAt}`
  const archiveDirectory = path.join(
    installEnv.dataDir,
    'plugin-data',
    'session-monitor',
    'decision-inbox-archive',
  )
  await fs.mkdir(archiveDirectory, { recursive: true })
  await fs.writeFile(
    path.join(
      archiveDirectory,
      `${createHash('sha256').update(itemId, 'utf8').digest('hex')}.json`,
    ),
    JSON.stringify({
      version: 1,
      archivedAt: '2026-10-30T09:00:00.000Z',
      item: {
        id: itemId,
        source: 'loop-proposal',
        sourceKey: key,
        owner: null,
        status: 'stale',
        title: 'Loop proposal: request_human',
        question: '以前の判断項目',
        context: '',
        choices: [],
        createdAt,
        updatedAt: createdAt,
        dueAt: proposal.expiresAt,
        goalKeys: proposal.goalKeys,
        evidenceOccurrenceKeys: proposal.evidenceOccurrenceKeys,
      },
    }),
  )

  const fake = createFakeSystemd({ systemctl: defaultSystemctl(installEnv) })
  try {
    await runDiscord(installEnv, ['install'], fake)

    assert.equal((await readLoopState(installEnv.dataDir)).proposals[0]?.status, 'archived')
    assert.deepEqual(
      systemdCalls(fake)
        .filter((call) => {
          return ['stop', 'restart'].includes(call[2] ?? '')
        })
        .map((call) => {
          return call[2]
        }),
      ['stop', 'restart'],
    )
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: archive migrationを検証できない場合はserviceをrestartしない', async () => {
  const installEnv = await makeInstallEnv()
  await writePlainDiscordEnv(installEnv)
  const archiveDirectory = path.join(
    installEnv.dataDir,
    'plugin-data',
    'session-monitor',
    'decision-inbox-archive',
  )
  await fs.mkdir(archiveDirectory, { recursive: true })
  await fs.writeFile(path.join(archiveDirectory, 'corrupt.json'), '{broken')

  const fake = createFakeSystemd({ systemctl: defaultSystemctl(installEnv) })
  try {
    await assert.rejects(
      runDiscord(installEnv, ['install'], fake),
      errorWithCode('decision_inbox_archive_migration_failed'),
    )
    assert.deepEqual(
      systemdCalls(fake)
        .filter((call) => {
          return ['stop', 'restart'].includes(call[2] ?? '')
        })
        .map((call) => {
          return call[2]
        }),
      ['stop'],
    )
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: ready にならなければ warning を出して、そのときの値で終わる', async () => {
  const installEnv = await makeInstallEnv()

  await writePlainDiscordEnv(installEnv)

  try {
    const { output, stderr, sleeps } = await runDiscord(
      installEnv,
      ['install'],
      createFakeSystemd({
        systemctl: defaultSystemctl(installEnv, {
          restart: () => {
            return commandResult()
          },
        }),
        loginctl: async () => {
          return commandResult('no\n')
        },
      }),
    )
    const unit = unitOf(await fs.realpath(installEnv.dataDir))

    assert.equal(readField(output, 'unit'), unit)
    assert.equal(readField(output, 'ready'), false)
    assert.equal(readField(output, 'linger'), false)
    assert.ok(stderr.includes(`warning: ${unit} の起動が確認できませんでした`), stderr)
    assert.ok(stderr.includes('logout すると Araya が止まります'), stderr)
    assert.equal(sleeps.length, 50, '10 秒を 200ms 刻みで待つ')
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: user manager に接続できなければ systemd_unavailable で unit file を残さない', async () => {
  const installEnv = await makeInstallEnv()

  await writePlainDiscordEnv(installEnv)

  try {
    await assert.rejects(
      runDiscord(
        installEnv,
        ['install'],
        createFakeSystemd({
          systemctl: async () => {
            return commandResult('offline\n')
          },
        }),
      ),
      errorWithCode('systemd_unavailable'),
    )
    assert.equal(await exists(unitPathOf(installEnv, unitOf(installEnv.dataDir))), false)
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord init: .env を mode 0600 で作り、内容を表示せず path を返す', async () => {
  const installEnv = await makeInstallEnv()
  const fake = createFakeSystemd({})

  try {
    const { output } = await runDiscord(installEnv, ['init'], fake)
    const envFile = discordEnvFilePath(installEnv.dataDir)
    const content = await fs.readFile(envFile, 'utf8')

    assert.deepEqual(output, { created: true, envFilePath: envFile, mode: '0600' })
    assert.equal((await fs.stat(envFile)).mode & 0o777, 0o600)
    assert.ok(content.includes('ARAYA_DISCORD_BOT_TOKEN='))
    assert.ok(!content.includes('op://'))
    assert.deepEqual(systemdCalls(fake), [])
    await assert.rejects(
      runDiscord(installEnv, ['init'], fake),
      errorWithCode('discord_env_file_exists'),
    )
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord run: foreground では unit 稼働を確かめずに bot を動かし、code 1 は service_run_failed', async () => {
  const installEnv = await makeInstallEnv()
  const fake = createFakeSystemd({})

  try {
    let captured: Record<string, unknown> | null = null
    const { output } = await runDiscord(installEnv, ['run'], fake, {
      runBot: async (deps) => {
        captured = { dataDir: deps.dataDir, verifyUnit: deps.discord?.verifyUnit }

        return 0
      },
    })

    assert.deepEqual(output, { ok: true })
    assert.deepEqual(captured, { dataDir: installEnv.dataDir, verifyUnit: false })

    await assert.rejects(
      runDiscord(installEnv, ['run'], fake, {
        runBot: async () => {
          return 1
        },
      }),
      errorWithCode('service_run_failed'),
    )

    for (const key of DISCORD_CONFIG_KEYS) {
      delete installEnv.env[key]
    }
    // Discord の設定が無くても Paseo bridge だけで起動する
    assert.deepEqual(
      (
        await runDiscord(installEnv, ['run'], fake, {
          runBot: async () => {
            return 0
          },
        })
      ).output,
      { ok: true },
    )
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord uninstall: unit file を消して daemon-reload。state.json は残す', async () => {
  const installEnv = await makeInstallEnv()
  const unit = unitOf(await fs.realpath(installEnv.dataDir))
  const unitPath = unitPathOf(installEnv, unit)

  await fs.mkdir(path.dirname(unitPath), { recursive: true, mode: 0o700 })
  await fs.writeFile(unitPath, '[Unit]\n', { mode: 0o600 })
  writeDiscordBotState(installEnv.dataDir, {
    ...newState(),
    unit,
    readyId: 'ready-before-uninstall',
    lastReadyAt: '2026-10-31T00:00:00.000Z',
  })

  const fake = createFakeSystemd({ systemctl: defaultSystemctl(installEnv) })

  try {
    const { output } = await runDiscord(installEnv, ['uninstall'], fake)

    assert.equal(readField(output, 'unit'), unit)
    assert.equal(readField(output, 'removed'), true)
    assert.equal(readField(output, 'stateFile'), discordStateFilePath(installEnv.dataDir))
    assert.equal(await exists(unitPath), false)
    assert.equal(
      readField(readDiscordBotState(installEnv.dataDir), 'lastReadyAt'),
      '2026-10-31T00:00:00.000Z',
    )
    assert.ok(
      systemdCalls(fake).some((entry) => {
        return entry[0] === 'systemctl' && entry[1] === '--user' && entry[2] === 'disable'
      }),
    )
    assert.ok(
      systemdCalls(fake).some((entry) => {
        return entry[0] === 'systemctl' && entry.includes('daemon-reload')
      }),
    )

    // unit file が無いときも removed: false で通す
    assert.equal(
      readField((await runDiscord(installEnv, ['uninstall'], fake)).output, 'removed'),
      false,
    )
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord uninstall: unit が無いことの systemctl の失敗だけ無視する', async () => {
  const installEnv = await makeInstallEnv()
  const fake = createFakeSystemd({
    systemctl: async (args) => {
      if (args[1] === 'disable') {
        return commandResult('', 5, `Failed to disable unit: Unit ${args.at(-1)} does not exist.`)
      }

      if (args[1] === 'stop') {
        return commandResult('', 5, 'Unit not loaded.')
      }

      return commandResult()
    },
  })

  try {
    const { output } = await runDiscord(installEnv, ['uninstall'], fake)

    assert.equal(readField(output, 'removed'), false)
    assert.ok(
      systemdCalls(fake).some((entry) => {
        return entry[1] === '--user' && entry[2] === 'stop'
      }),
      'disable 失敗の後 stop。not loaded は無視',
    )
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

// #36: 常駐の再起動は約67秒 message を受信できない時間を作る。restart 前に停止通知を送る
test('discord install: 常駐を再起動する前に停止通知を channel へ投稿する', async () => {
  const installEnv = await makeInstallEnv()

  await writePlainDiscordEnv(installEnv)
  writeDiscordBotState(installEnv.dataDir, {
    ...newState(),
    unit: unitOf(await fs.realpath(installEnv.dataDir)),
    readyId: 'ready-before-notice',
    lastReadyAt: '2026-10-30T23:59:59.000Z',
  })
  const sequence: string[] = []
  const notices: { url: string; init: Record<string, unknown> }[] = []

  try {
    const { output } = await runDiscord(
      installEnv,
      ['install'],
      createFakeSystemd({
        systemctl: defaultSystemctl(installEnv, {
          restart: (args) => {
            sequence.push('restart')
            writeDiscordBotState(installEnv.dataDir, {
              ...newState(),
              unit: args.at(-1) ?? '',
              readyId: 'ready-after-restart',
              lastReadyAt: '2026-10-31T00:00:00.000Z',
            })

            return commandResult()
          },
        }),
      }),
      {
        fetch: async (url, init) => {
          sequence.push('notice')
          notices.push({ url, init: { ...init } })

          return { ok: true }
        },
      },
    )

    assert.deepEqual(sequence, ['notice', 'restart'])
    assert.equal(notices.length, 1)
    assert.equal(notices[0]?.url, `https://discord.com/api/v10/channels/${CHANNEL_ID}/messages`)
    assert.equal(JSON.parse(String(notices[0]?.init.body ?? '{}')).content, RESTART_STOPPING_TEXT)
    assert.ok(!String(notices[0]?.init.body).includes(BOT_TOKEN))
    assert.equal(readField(output, 'ready'), true)
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: 前回の ready が無い初めての install では停止通知を送らない', async () => {
  const installEnv = await makeInstallEnv()

  await writePlainDiscordEnv(installEnv)
  const noticeCount = { value: 0 }

  try {
    const { output } = await runDiscord(
      installEnv,
      ['install'],
      createFakeSystemd({ systemctl: defaultSystemctl(installEnv) }),
      {
        fetch: async () => {
          noticeCount.value += 1

          return { ok: true }
        },
      },
    )

    assert.equal(noticeCount.value, 0)
    assert.equal(readField(output, 'ready'), true)
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('discord install: 停止通知の投稿に失敗しても restart を続行し warning を出す', async () => {
  const installEnv = await makeInstallEnv()

  await writePlainDiscordEnv(installEnv)
  writeDiscordBotState(installEnv.dataDir, {
    ...newState(),
    unit: unitOf(await fs.realpath(installEnv.dataDir)),
    readyId: 'ready-before-notice-fail',
    lastReadyAt: '2026-10-30T23:59:59.000Z',
  })

  try {
    const { output, stderr } = await runDiscord(
      installEnv,
      ['install'],
      createFakeSystemd({ systemctl: defaultSystemctl(installEnv) }),
      {
        fetch: async () => {
          return { ok: false }
        },
      },
    )

    assert.ok(stderr.includes('warning: 再起動通知の投稿に失敗しました'), stderr)
    assert.ok(!stderr.includes(BOT_TOKEN), stderr)
    assert.equal(readField(output, 'ready'), true)
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})

test('service install: Discord の設定が無ければ Paseo bridge だけの unit を入れ、旧 unit を止めて消す', async () => {
  const installEnv = await makeInstallEnv()

  try {
    for (const key of DISCORD_CONFIG_KEYS) {
      delete installEnv.env[key]
    }
    const unit = unitOf(installEnv.dataDir)
    const legacy = unit.replace('araya-', 'araya-discord-')
    await fs.mkdir(path.dirname(unitPathOf(installEnv, legacy)), { recursive: true })
    await fs.writeFile(unitPathOf(installEnv, legacy), '[Unit]\n')

    await runDiscord(
      installEnv,
      ['install'],
      createFakeSystemd({ systemctl: defaultSystemctl(installEnv) }),
    )

    const text = await fs.readFile(unitPathOf(installEnv, unit), 'utf8')
    assert.match(text, /ExecStart=.*araya-resident\.ts --data-dir/u)
    assert.doesNotMatch(text, /LoadCredential|ARAYA_DISCORD_/u)
    assert.equal(await exists(unitPathOf(installEnv, legacy)), false)
  } finally {
    await fs.rm(installEnv.root, { recursive: true, force: true })
  }
})
