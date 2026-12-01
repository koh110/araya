import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import {
  DISCORD_BOT_RUNTIME_ENVIRONMENT_NAMES,
  DISCORD_CONFIG_KEYS,
  MAX_DISCORD_ENV_FILE_BYTES,
  createDiscordEnvFile,
  discordBotEnvironment,
  discordEnvFilePath,
  isFrontendBridgeEnabled,
  loadDiscordConfig,
  parseDiscordEnvFile,
  readDiscordEnvFile,
  validateDiscordSettings,
} from './config.ts'

const BOT_TOKEN = 'discord-b…alue'
const APPLICATION_ID = '123456789012345678'
const GUILD_ID = '12345678901234567'
const CHANNEL_ID = '12345678901234568'
const USER_ID_A = '12345678901234569'
const USER_ID_B = '12345678901234570'

const SETTINGS: Record<string, string> = {
  ARAYA_DISCORD_BOT_TOKEN: BOT_TOKEN,
  ARAYA_DISCORD_APPLICATION_ID: APPLICATION_ID,
  ARAYA_DISCORD_GUILD_ID: GUILD_ID,
  ARAYA_DISCORD_CHANNEL_ID: CHANNEL_ID,
  ARAYA_DISCORD_ALLOWED_USER_IDS: `${USER_ID_A},${USER_ID_B}`,
}

function errorWithCode(code: string) {
  return (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.ok('code' in error)
    assert.equal(error.code, code, error.message)

    return true
  }
}

async function makeDataDir() {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'araya-discord-config-test-')))
}

test('discord-config: .env の本文は comment と空行を無視して NAME=value を読む', () => {
  const settings = parseDiscordEnvFile(
    [
      '# setup',
      '',
      `ARAYA_DISCORD_BOT_TOKEN =  ${BOT_TOKEN} `,
      'ARAYA_DISCORD_ALLOWED_USER_IDS=12345678901234569, 12345678901234570',
      '   # 末尾の comment',
      '',
    ].join('\n'),
  )

  assert.deepEqual(settings, {
    ARAYA_DISCORD_BOT_TOKEN: BOT_TOKEN,
    ARAYA_DISCORD_ALLOWED_USER_IDS: '12345678901234569, 12345678901234570',
  })

  assert.throws(() => {
    return parseDiscordEnvFile('not a setting line')
  }, errorWithCode('discord_env_file_invalid'))
  assert.throws(() => {
    return parseDiscordEnvFile('lower_name=value')
  }, errorWithCode('discord_env_file_invalid'))
  assert.throws(
    () => {
      return parseDiscordEnvFile('AWS_SECRET_ACCESS_KEY=do-not-leak-this-value')
    },
    (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.ok(errorWithCode('discord_env_file_invalid')(error))
      assert.ok(!error.message.includes('do-not-leak-this-value'))

      return true
    },
  )
  assert.throws(() => {
    return parseDiscordEnvFile('A=1\nA=2')
  }, errorWithCode('discord_env_file_invalid'))
})

test('discord-config: 設定の検証。値はエラー消息に出さず、欠けた名前だけを列挙する', () => {
  const config = validateDiscordSettings(SETTINGS)

  assert.deepEqual(config, {
    botToken: BOT_TOKEN,
    applicationId: APPLICATION_ID,
    guildId: GUILD_ID,
    channelId: CHANNEL_ID,
    allowedUserIds: [USER_ID_A, USER_ID_B],
  })

  const missing = { ...SETTINGS }

  delete missing.ARAYA_DISCORD_GUILD_ID

  try {
    validateDiscordSettings(missing)
    assert.fail('到達しない')
  } catch (error: unknown) {
    assert.ok(error instanceof Error)
    assert.ok(errorWithCode('discord_config_incomplete')(error))
    assert.ok(error.message.includes('ARAYA_DISCORD_GUILD_ID'))
    assert.ok(!error.message.includes(BOT_TOKEN), '値を消息に出さない')
  }

  assert.throws(() => {
    return validateDiscordSettings({ ...SETTINGS, ARAYA_DISCORD_ALLOWED_USER_IDS: '' })
  }, errorWithCode('discord_config_incomplete'))

  const invalidOverrides: Record<string, string>[] = [
    { ARAYA_DISCORD_GUILD_ID: '12345' },
    { ARAYA_DISCORD_APPLICATION_ID: 'abc' },
    { ARAYA_DISCORD_ALLOWED_USER_IDS: `${USER_ID_A}, ${USER_ID_A}` },
    { ARAYA_DISCORD_ALLOWED_USER_IDS: USER_ID_A + 'abc' },
    { ARAYA_DISCORD_BOT_TOKEN: 'x'.repeat(MAX_DISCORD_ENV_FILE_BYTES * 2) },
  ]

  for (const override of invalidOverrides) {
    assert.throws(
      () => {
        return validateDiscordSettings({ ...SETTINGS, ...override })
      },
      errorWithCode('discord_config_invalid'),
      JSON.stringify(override),
    )
  }
})

test('discord-config: NUL byte を含む bot token は値を出さず拒否する', () => {
  const token = 'synthetic-discord-token\u0000'

  assert.throws(
    () => {
      return validateDiscordSettings({ ...SETTINGS, ARAYA_DISCORD_BOT_TOKEN: token })
    },
    (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.ok(errorWithCode('discord_config_invalid')(error))
      assert.ok(!error.message.includes('synthetic-discord-token'))

      return true
    },
  )
})

test('discord-config: .env は mode 0600 の通常の file だけ読む', async () => {
  const dataDir = await makeDataDir()

  try {
    const filePath = discordEnvFilePath(dataDir)

    assert.equal(await readDiscordEnvFile(filePath), null)

    await fs.writeFile(
      filePath,
      DISCORD_CONFIG_KEYS.map((key) => {
        return `${key}=${SETTINGS[key]}`
      }).join('\n') + '\n',
      { mode: 0o600 },
    )
    assert.deepEqual(await readDiscordEnvFile(filePath), SETTINGS)

    await fs.chmod(filePath, 0o640)
    await assert.rejects(
      readDiscordEnvFile(filePath),
      errorWithCode('discord_env_file_permissions'),
    )

    await fs.chmod(filePath, 0o600)
    await fs.rm(filePath)
    await fs.mkdir(filePath)
    await assert.rejects(readDiscordEnvFile(filePath), errorWithCode('discord_env_file_invalid'))
    await fs.rmdir(filePath)

    await fs.writeFile(filePath, 'x'.repeat(MAX_DISCORD_ENV_FILE_BYTES + 1), { mode: 0o600 })
    await assert.rejects(readDiscordEnvFile(filePath), errorWithCode('discord_env_file_invalid'))

    await fs.writeFile(filePath, Buffer.from([0xff, 0xfe, 0x00, 0x41]), { mode: 0o600 })
    await assert.rejects(readDiscordEnvFile(filePath), errorWithCode('discord_env_file_invalid'))
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('discord-config: init は ARAYA_DATA_DIR/.env を mode 0600 で作成し、既存 file を上書きしない', async () => {
  const root = await makeDataDir()
  const dataDir = path.join(root, 'new-data')

  try {
    const created = await createDiscordEnvFile(dataDir)
    const envFilePath = path.join(dataDir, '.env')
    const content = await fs.readFile(envFilePath, 'utf8')

    assert.deepEqual(created, { created: true, envFilePath, mode: '0600' })
    assert.equal((await fs.stat(envFilePath)).mode & 0o777, 0o600)
    for (const key of DISCORD_CONFIG_KEYS) {
      assert.ok(content.includes(`${key}=`), key)
    }
    assert.ok(!content.includes('op://'))

    await fs.writeFile(envFilePath, 'keep-this-file\n', { mode: 0o600 })
    await assert.rejects(createDiscordEnvFile(dataDir), errorWithCode('discord_env_file_exists'))
    assert.equal(await fs.readFile(envFilePath, 'utf8'), 'keep-this-file\n')
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('discord-config: 1Password が解決した環境変数は .env の参照より優先する', async () => {
  const dataDir = await makeDataDir()
  const reference = 'op://vault/item/bot-token'
  const fileSettings: Record<string, string> = { ...SETTINGS, ARAYA_DISCORD_BOT_TOKEN: reference }

  try {
    await fs.writeFile(
      discordEnvFilePath(dataDir),
      DISCORD_CONFIG_KEYS.map((key) => {
        return `${key}=${fileSettings[key]}`
      }).join('\n'),
      { mode: 0o600 },
    )

    const source = await loadDiscordConfig(dataDir, { ...SETTINGS })

    assert.equal(source.enabled, true)
    assert.equal(source.fromFile, true)
    if (!source.enabled) {
      assert.fail('到達しない')
    }
    assert.deepEqual(source.config, validateDiscordSettings(SETTINGS))
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('discord-config: op:// は独自解釈せず、解決済み環境変数があれば優先する', async () => {
  const dataDir = await makeDataDir()
  const reference = 'op://vault/item/bot-token'
  const fileSettings: Record<string, string> = { ...SETTINGS, ARAYA_DISCORD_BOT_TOKEN: reference }

  try {
    await fs.writeFile(
      discordEnvFilePath(dataDir),
      DISCORD_CONFIG_KEYS.map((key) => {
        return `${key}=${fileSettings[key]}`
      }).join('\n'),
      { mode: 0o600 },
    )

    const raw = await loadDiscordConfig(dataDir, {})
    assert.equal(raw.enabled, true)
    if (raw.enabled) {
      assert.equal(raw.config.botToken, reference)
    }

    const resolved = await loadDiscordConfig(dataDir, { ...SETTINGS })
    assert.equal(resolved.enabled, true)
    if (resolved.enabled) {
      assert.equal(resolved.config.botToken, BOT_TOKEN)
    }
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('discord-config: .env は平文 token と任意の1Password参照の両方を扱う', async () => {
  const dataDir = await makeDataDir()

  try {
    await fs.writeFile(
      discordEnvFilePath(dataDir),
      DISCORD_CONFIG_KEYS.map((key) => {
        return `${key}=${SETTINGS[key]}`
      }).join('\n'),
      { mode: 0o600 },
    )
    const plain = await loadDiscordConfig(dataDir, {})
    assert.equal(plain.enabled, true)
    if (plain.enabled) {
      assert.equal(plain.config.botToken, BOT_TOKEN)
    }

    const reference = 'op://vault/item/bot-token'
    const referencedSettings: Record<string, string> = {
      ...SETTINGS,
      ARAYA_DISCORD_BOT_TOKEN: reference,
    }
    await fs.writeFile(
      discordEnvFilePath(dataDir),
      DISCORD_CONFIG_KEYS.map((key) => {
        return `${key}=${referencedSettings[key]}`
      }).join('\n'),
      { mode: 0o600 },
    )
    const raw = await loadDiscordConfig(dataDir, {})
    assert.equal(raw.enabled, true)
    if (raw.enabled) {
      assert.equal(raw.config.botToken, reference)
    }
    const resolved = await loadDiscordConfig(dataDir, SETTINGS)
    assert.equal(resolved.enabled, true)
    if (resolved.enabled) {
      assert.equal(resolved.config.botToken, BOT_TOKEN)
    }
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('discord-config: file がある場合は解決済み環境変数を優先する。無ければ環境変数だけを見る', async () => {
  const dataDir = await makeDataDir()

  try {
    const off = await loadDiscordConfig(dataDir, { ARAYA_DATA_DIR: dataDir })

    assert.deepEqual(off, {
      enabled: false,
      reason: 'not_configured',
      envFilePath: discordEnvFilePath(dataDir),
    })

    // 環境変数だけ（service を入れる前の initial setup）
    const fromEnv = await loadDiscordConfig(dataDir, { ...SETTINGS })

    assert.equal(fromEnv.enabled, true)
    assert.equal(fromEnv.fromFile, false)
    if (!fromEnv.enabled) {
      assert.fail('到達しない')
    }
    assert.deepEqual(fromEnv.config, validateDiscordSettings(SETTINGS))

    // 一部だけの環境変数は設定不備
    await assert.rejects(
      loadDiscordConfig(dataDir, { ARAYA_DISCORD_BOT_TOKEN: BOT_TOKEN }),
      errorWithCode('discord_config_incomplete'),
    )

    // resolved 1Password environment values override file references and literals
    const fileSettings: Record<string, string> = {
      ...SETTINGS,
      ARAYA_DISCORD_BOT_TOKEN: 'op://vault/item/bot-token',
    }
    const partialEnv: Record<string, string> = {
      ...SETTINGS,
      ARAYA_DISCORD_CHANNEL_ID: '99999999999999999',
    }

    await fs.writeFile(
      discordEnvFilePath(dataDir),
      DISCORD_CONFIG_KEYS.map((key) => {
        return `${key}=${fileSettings[key]}`
      }).join('\n'),
      { mode: 0o600 },
    )
    const fromFile = await loadDiscordConfig(dataDir, partialEnv)

    assert.equal(fromFile.enabled, true)
    assert.equal(fromFile.fromFile, true)
    if (fromFile.enabled !== true) {
      assert.fail('到達しない')
    }
    assert.equal(fromFile.config.channelId, partialEnv.ARAYA_DISCORD_CHANNEL_ID)
    assert.equal(fromFile.config.botToken, partialEnv.ARAYA_DISCORD_BOT_TOKEN)

    // mode が緩い file は startup を fail させる
    await fs.chmod(discordEnvFilePath(dataDir), 0o604)
    await assert.rejects(
      loadDiscordConfig(dataDir, { ...SETTINGS }),
      errorWithCode('discord_env_file_permissions'),
    )
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true })
  }
})

test('discord-config: bot process へ渡す runtime env は allowlist だけ。#69 の drain 基準はここで渡る', () => {
  const env = discordBotEnvironment(
    {
      botToken: BOT_TOKEN,
      applicationId: APPLICATION_ID,
      guildId: GUILD_ID,
      channelId: CHANNEL_ID,
      allowedUserIds: [USER_ID_A],
    },
    {
      HOME: '/home/synthetic',
      PATH: '/usr/bin',
      ARAYA_DISCORD_SHUTDOWN_GIVE_UP_MS: '15000',
      ARAYA_FRONTEND_BRIDGE_ENABLED: '1',
      ARAYA_DATA_DIR: '/home/synthetic/.araya',
      OP_SERVICE_ACCOUNT_TOKEN: 'ops_synthetic_secret',
    },
  )

  assert.ok(
    DISCORD_BOT_RUNTIME_ENVIRONMENT_NAMES.includes('ARAYA_DISCORD_SHUTDOWN_GIVE_UP_MS'),
    'unit の drop-in で足した drain 基準は runner の allowlist を通らなければ bot に届かない',
  )
  assert.equal(env.ARAYA_DISCORD_SHUTDOWN_GIVE_UP_MS, '15000')
  assert.equal(env.ARAYA_FRONTEND_BRIDGE_ENABLED, '1')
  assert.equal(env.HOME, '/home/synthetic')
  assert.equal(env.ARAYA_DATA_DIR, undefined, 'allowlist 外は runner が別途渡す')
  assert.equal(env.OP_SERVICE_ACCOUNT_TOKEN, undefined, 'secret は bot child へ渡さない')
})

test('discord-config: frontend bridge は値が厳密に 1 のときだけ有効', () => {
  assert.equal(isFrontendBridgeEnabled({}), false)
  assert.equal(isFrontendBridgeEnabled({ ARAYA_FRONTEND_BRIDGE_ENABLED: '0' }), false)
  assert.equal(isFrontendBridgeEnabled({ ARAYA_FRONTEND_BRIDGE_ENABLED: 'true' }), false)
  assert.equal(isFrontendBridgeEnabled({ ARAYA_FRONTEND_BRIDGE_ENABLED: '1' }), true)
})
