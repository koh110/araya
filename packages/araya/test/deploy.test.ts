import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

import { shellQuote } from '../src/infrastructure/systemd.ts'
import { readProcessEnvironment } from './config.ts'

// scripts/deploy.sh（npm run deploy）の test。npm と、npm が入れる araya を偽物にする。本物の npm を使う test と、
// 本物の araya の CLI を使う test もある。どの test も、利用者の prefix・dataDir・systemd には触れない

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const DEPLOY_SCRIPT = path.join(REPO_ROOT, 'scripts', 'deploy.sh')
const CLI_PATH = fileURLToPath(new URL('../bin/cli.ts', import.meta.url))
// npm 11 の npm run が PATH に足す node-gyp-bin の場所（「技術調査結果」）
const NODE_GYP_BIN =
  '/usr/local/lib/node_modules/npm/node_modules/@npmcli/run-script/lib/node-gyp-bin'
const esbuildPackageDirectory = path.dirname(
  path.dirname(createRequire(import.meta.url).resolve('esbuild')),
)

// 偽物の npm。呼ばれ方を記録し、pack では tarball を、install では DEPLOY_TEST_ARAYA を <prefix>/bin/araya に置く
const FAKE_NPM = `#!/bin/sh
printf '%s\\t%s\\t%s\\t%s\\n' npm "$*" "$0" "$PATH" >> "$DEPLOY_TEST_LOG"
command=$1
args="$*"
destination=''
prefix=''
while [ "$#" -gt 0 ]; do
  case $1 in
    --pack-destination) destination=$2; shift ;;
    --prefix) prefix=$2; shift ;;
  esac
  shift
done
case $command in
  pack)
    case "$args" in
      *@araya/shared*) : > "$destination/araya-shared-0.0.1.tgz" ;;
      *) : > "$destination/araya-0.0.1.tgz" ;;
    esac
    ;;
  install)
    if [ "\${DEPLOY_TEST_NPM_INSTALL:-}" = 'fail' ]; then
      echo 'npm error: install failed' >&2
      exit 1
    fi
    mkdir -p "$prefix/bin"
    cp "$DEPLOY_TEST_ARAYA" "$prefix/bin/araya"
    chmod 755 "$prefix/bin/araya"
    ;;
esac
`

// 偽物の araya。呼ばれ方を記録し、DEPLOY_TEST_ARAYA_RESULT の結果で終わる（ok 以外は、その値を誤りの code にして stderr に出し、
// DEPLOY_TEST_ARAYA_EXIT の終了 code（無ければ 1）で終わる）
const FAKE_ARAYA = `#!/bin/sh
printf '%s\\t%s\\t%s\\t%s\\n' araya "$*" "$0" "$PATH" >> "$DEPLOY_TEST_LOG"
result=\${DEPLOY_TEST_ARAYA_RESULT:-ok}
if [ "$result" = 'ok' ]; then
  echo '{"unit":"araya-discord-test.service"}'
  echo 'logout すると Discord bot が止まります（test）' >&2
  exit 0
fi
echo "$result: test の失敗" >&2
exit \${DEPLOY_TEST_ARAYA_EXIT:-1}
`

// 偽物の op。呼ばれ方を記録し、-- の後ろの command をそのまま実行する（op run の代わり。参照は解決しない）
const FAKE_OP = `#!/bin/sh
printf '%s\\t%s\\t%s\\t%s\\n' op "$*" "$0" "$PATH" >> "$DEPLOY_TEST_LOG"
while [ "$#" -gt 0 ]; do
  if [ "$1" = '--' ]; then
    shift
    break
  fi
  shift
done
exec "$@"
`

type Call = { command: string; args: string; self: string; path: string }

type DeployFixture = Awaited<ReturnType<typeof makeDeployFixture>>

async function makeDeployFixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'araya-deploy-test-')))
  const binDir = path.join(root, 'bin')
  const prefix = path.join(root, 'prefix')
  const logPath = path.join(root, 'calls.log')
  const fakeAraya = path.join(root, 'fake-araya')
  await fs.mkdir(binDir)
  await fs.mkdir(path.join(root, 'home'))
  await fs.mkdir(path.join(root, 'tmp'))
  await fs.writeFile(path.join(binDir, 'npm'), FAKE_NPM, { mode: 0o755 })
  await fs.writeFile(fakeAraya, FAKE_ARAYA, { mode: 0o755 })
  const dataDir = path.join(root, 'data')
  await fs.mkdir(dataDir, { mode: 0o700 })
  await fs.writeFile(
    path.join(dataDir, '.env'),
    [
      'ARAYA_DISCORD_BOT_TOKEN=deploy-test-token',
      'ARAYA_DISCORD_APPLICATION_ID=12345678901234567',
      'ARAYA_DISCORD_GUILD_ID=22345678901234567',
      'ARAYA_DISCORD_CHANNEL_ID=32345678901234567',
      'ARAYA_DISCORD_ALLOWED_USER_IDS=42345678901234567',
    ].join('\n'),
    { mode: 0o600 },
  )
  const env: NodeJS.ProcessEnv = {
    HOME: path.join(root, 'home'),
    TMPDIR: path.join(root, 'tmp'),
    ARAYA_INSTALL_PREFIX: prefix,
    ARAYA_DATA_DIR: dataDir,
    DEPLOY_TEST_LOG: logPath,
    DEPLOY_TEST_ARAYA: fakeAraya,
  }

  // 元の PATH（npm run deploy を実行した shell の PATH の代わり）。偽物の npm はここにある
  return {
    root,
    binDir,
    prefix,
    dataDir,
    logPath,
    env,
    originalPath: [binDir, '/usr/bin', '/bin'].join(':'),
  }
}

// npm run が PATH の先頭に足す entry。package の directory から / までの node_modules/.bin と、npm の node-gyp-bin
function npmRunEntries(packageDir: string) {
  const entries: string[] = []
  let directory = packageDir
  let parent = path.dirname(directory)
  entries.push(path.join(directory, 'node_modules', '.bin'))

  while (parent !== directory) {
    directory = parent
    parent = path.dirname(directory)
    entries.push(path.join(directory, 'node_modules', '.bin'))
  }

  return [...entries, NODE_GYP_BIN]
}

async function runProcess(command: string, args: string[], env: NodeJS.ProcessEnv, cwd: string) {
  const child = spawn(command, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] })
  const stdout: string[] = []
  const stderr: string[] = []
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout.push(chunk)
  })
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr.push(chunk)
  })
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => {
        resolve({ code, signal })
      })
    },
  )

  return { exit, stdout: stdout.join(''), stderr: stderr.join('') }
}

async function runProviderBuildFixture(specifier: string) {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-provider-build-test-')),
  )
  const pluginDirectory = path.join(root, 'packages', 'pi-durable-paseo-provider')
  const scriptsDirectory = path.join(pluginDirectory, 'scripts')
  const serverDirectory = path.join(pluginDirectory, 'server')
  const buildScript = path.join(scriptsDirectory, 'build.mjs')
  const outputPath = path.join(serverDirectory, 'dist', 'index.server.js')

  await fs.mkdir(scriptsDirectory, { recursive: true })
  await fs.mkdir(serverDirectory, { recursive: true })
  await fs.mkdir(path.join(root, 'node_modules'), { recursive: true })
  await fs.symlink(esbuildPackageDirectory, path.join(root, 'node_modules', 'esbuild'), 'dir')
  await fs.copyFile(
    path.join(REPO_ROOT, 'packages', 'pi-durable-paseo-provider', 'scripts', 'build.mjs'),
    buildScript,
  )
  await fs.writeFile(
    path.join(serverDirectory, 'contribute.ts'),
    `import '${specifier}'\nexport function contribute() { return () => {} }\n`,
  )

  const result = await runProcess('node', [buildScript], testProcessEnvironment(), root)

  return { root, outputPath, result }
}

function testProcessEnvironment(): NodeJS.ProcessEnv {
  return {
    HOME: readProcessEnvironment('HOME'),
    PATH: readProcessEnvironment('PATH'),
    TMPDIR: readProcessEnvironment('TMPDIR'),
  }
}

function runDeployScript(
  fixture: DeployFixture,
  pathValue: string,
  extraEnv: NodeJS.ProcessEnv = {},
) {
  return runProcess(
    '/bin/sh',
    [DEPLOY_SCRIPT],
    { ...fixture.env, ...extraEnv, PATH: pathValue },
    REPO_ROOT,
  )
}

async function readCalls(logPath: string) {
  let text = ''

  try {
    text = await fs.readFile(logPath, 'utf8')
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      throw error
    }
  }

  return text
    .split('\n')
    .filter((line) => {
      return line !== ''
    })
    .map((line) => {
      const [command = '', args = '', self = '', pathValue = ''] = line.split('\t')
      const call: Call = { command, args, self, path: pathValue }

      return call
    })
}

function commandsOf(calls: Call[]) {
  return calls.map((call) => {
    return `${call.command} ${call.args.split(' ')[0] ?? ''}`
  })
}

// 全項目を 1Password の参照（op://）で書いた .env にする
async function writeOpReferenceEnvFile(fixture: DeployFixture) {
  await fs.writeFile(
    path.join(fixture.dataDir, '.env'),
    [
      'ARAYA_DISCORD_BOT_TOKEN=op://deploy-test/discord/token',
      'ARAYA_DISCORD_APPLICATION_ID=op://deploy-test/discord/application_id',
      'ARAYA_DISCORD_GUILD_ID=op://deploy-test/discord/guild_id',
      'ARAYA_DISCORD_CHANNEL_ID=op://deploy-test/discord/channel_id',
      'ARAYA_DISCORD_ALLOWED_USER_IDS=op://deploy-test/discord/allowed_user_ids',
    ].join('\n'),
    { mode: 0o600 },
  )
}

// /usr/bin か /bin にある command の path。host の op が見えない PATH を作るときに使う
async function findSystemCommand(name: string) {
  for (const directory of ['/usr/bin', '/bin']) {
    const candidate = path.join(directory, name)

    try {
      await fs.access(candidate, fs.constants.X_OK)

      return candidate
    } catch {
      continue
    }
  }

  throw new Error(`${name} が見つかりません`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((entry) => {
      return typeof entry === 'string'
    })
  )
}

function dependencyVersion(manifest: unknown, name: string) {
  if (!isRecord(manifest) || !isRecord(manifest.dependencies)) {
    return undefined
  }

  const version = manifest.dependencies[name]

  return typeof version === 'string' ? version : undefined
}

// test を動かしている npm の npm-cli.js。npm test から動かせば npm_execpath にある
async function findNpmCli() {
  const execPath = readProcessEnvironment('npm_execpath')

  if (execPath !== undefined && execPath.endsWith('.js')) {
    return execPath
  }

  for (const directory of (readProcessEnvironment('PATH') ?? '').split(':')) {
    if (directory === '') {
      continue
    }

    try {
      const resolved = await fs.realpath(path.join(directory, 'npm'))

      if (resolved.endsWith('.js')) {
        return resolved
      }
    } catch {
      continue
    }
  }

  return null
}

test('deploy: npm install の後に、入れた araya で discord install を、npm run が足した PATH の entry を外して実行する', async () => {
  const fixture = await makeDeployFixture()

  try {
    const result = await runDeployScript(
      fixture,
      [...npmRunEntries(REPO_ROOT), fixture.originalPath].join(':'),
    )

    assert.deepEqual(result.exit, { code: 0, signal: null }, result.stderr)
    const calls = await readCalls(fixture.logPath)
    assert.deepEqual(commandsOf(calls), [
      'npm run',
      'npm pack',
      'npm pack',
      'npm install',
      'araya discord',
    ])
    const discordInstall = calls[4]
    assert.ok(discordInstall)
    assert.equal(discordInstall.args, 'discord install')
    assert.equal(discordInstall.self, path.join(fixture.prefix, 'bin', 'araya'))
    assert.equal(discordInstall.path, fixture.originalPath)
    // discord install の stdout と stderr（linger の注意など）は、そのまま利用者に見える
    assert.match(result.stdout, /araya-discord-test\.service/u)
    assert.match(result.stderr, /logout すると Discord bot が止まります（test）/u)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('deploy: npm run を入れ子で実行したときは、重ねて足された entry もすべて外し、元の PATH の node_modules/.bin は残す', async () => {
  const fixture = await makeDeployFixture()

  try {
    const originalPath = ['/home/user/project/node_modules/.bin', fixture.originalPath].join(':')
    const result = await runDeployScript(
      fixture,
      [...npmRunEntries(REPO_ROOT), ...npmRunEntries(REPO_ROOT), originalPath].join(':'),
    )

    assert.deepEqual(result.exit, { code: 0, signal: null }, result.stderr)
    const discordInstall = (await readCalls(fixture.logPath)).at(-1)
    assert.equal(discordInstall?.command, 'araya')
    assert.equal(discordInstall?.args, 'discord install')
    assert.equal(discordInstall?.path, originalPath)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('deploy: npm run を通さずに実行したときは、PATH を変えずに discord install を実行する', async () => {
  const fixture = await makeDeployFixture()

  try {
    // node-gyp-bin が無ければ、先頭の node_modules/.bin も外さない
    const pathValue = ['/home/user/project/node_modules/.bin', fixture.originalPath].join(':')
    const result = await runDeployScript(fixture, pathValue)

    assert.deepEqual(result.exit, { code: 0, signal: null }, result.stderr)
    const discordInstall = (await readCalls(fixture.logPath)).at(-1)
    assert.equal(discordInstall?.command, 'araya')
    assert.equal(discordInstall?.args, 'discord install')
    assert.equal(discordInstall?.path, pathValue)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('deploy: discord install が終了 code 69（この環境では Discord bot を使えない）で終わったときは、注意を出して終了 code 0 で終わる', async () => {
  for (const code of ['unsupported_platform', 'systemd_unavailable']) {
    const fixture = await makeDeployFixture()

    try {
      const result = await runDeployScript(fixture, fixture.originalPath, {
        DEPLOY_TEST_ARAYA_RESULT: code,
        DEPLOY_TEST_ARAYA_EXIT: '69',
      })

      assert.deepEqual(result.exit, { code: 0, signal: null }, `${code}: ${result.stderr}`)
      assert.match(result.stderr, new RegExp(`^${code}: test の失敗$`, 'mu'))
      assert.match(result.stderr, /unit を入れずに終わります/u)
      assert.doesNotMatch(result.stderr, /unit を入れられませんでした/u)
    } finally {
      await fs.rm(fixture.root, { recursive: true, force: true })
    }
  }
})

test('deploy: discord install がほかの終了 code で終わったときは、stderr の文によらず、araya を入れたまま終了 code 1 で終わる', async () => {
  // stderr の行が systemd_unavailable などの形でも、終了 code が 69 でなければ deploy の失敗にする
  const cases = [
    { code: 'systemctl_failed', exit: '1' },
    { code: 'unsupported_path', exit: '1' },
    { code: 'systemd_unavailable', exit: '1' },
    { code: 'unsupported_platform', exit: '3' },
  ]

  for (const item of cases) {
    const fixture = await makeDeployFixture()

    try {
      const result = await runDeployScript(fixture, fixture.originalPath, {
        DEPLOY_TEST_ARAYA_RESULT: item.code,
        DEPLOY_TEST_ARAYA_EXIT: item.exit,
      })

      assert.deepEqual(result.exit, { code: 1, signal: null }, `${item.code}: ${result.stderr}`)
      assert.match(result.stderr, new RegExp(`^${item.code}: test の失敗$`, 'mu'))
      assert.match(result.stderr, /unit を入れられませんでした/u)
      assert.doesNotMatch(result.stderr, /unit を入れずに終わります/u)
      await fs.access(path.join(fixture.prefix, 'bin', 'araya'))
    } finally {
      await fs.rm(fixture.root, { recursive: true, force: true })
    }
  }
})

test('deploy: npm install が失敗したときは、discord install を実行しない', async () => {
  const fixture = await makeDeployFixture()

  try {
    const result = await runDeployScript(fixture, fixture.originalPath, {
      DEPLOY_TEST_NPM_INSTALL: 'fail',
    })

    assert.notEqual(result.exit.code, 0)
    assert.deepEqual(commandsOf(await readCalls(fixture.logPath)), [
      'npm run',
      'npm pack',
      'npm pack',
      'npm install',
    ])
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

const npmCli = await findNpmCli()

test.skipIf(npmCli === null)(
  'deploy: 本物の npm で npm run deploy を実行しても、npm run が足した PATH の entry を外して discord install を実行する',
  async () => {
    assert.ok(npmCli)
    const fixture = await makeDeployFixture()

    try {
      // npm run deploy を実行する package。npm run が PATH の先頭に足す node_modules/.bin に偽物の npm を置くので、deploy.sh の中の npm はその偽物になる
      const packageDir = path.join(fixture.root, 'package')
      await fs.mkdir(path.join(packageDir, 'node_modules', '.bin'), { recursive: true })
      await fs.writeFile(path.join(packageDir, 'node_modules', '.bin', 'npm'), FAKE_NPM, {
        mode: 0o755,
      })
      await fs.writeFile(
        path.join(packageDir, 'package.json'),
        JSON.stringify({
          private: true,
          name: 'araya-deploy-test',
          version: '0.0.0',
          scripts: { deploy: `sh ${shellQuote(DEPLOY_SCRIPT)}` },
        }),
        'utf8',
      )
      const outerPath = '/usr/bin:/bin'
      const result = await runProcess(
        process.execPath,
        [npmCli, 'run', 'deploy'],
        {
          ...fixture.env,
          PATH: outerPath,
          npm_config_cache: path.join(fixture.root, 'npm-cache'),
          npm_config_update_notifier: 'false',
        },
        packageDir,
      )

      assert.deepEqual(result.exit, { code: 0, signal: null }, result.stderr)
      const calls = await readCalls(fixture.logPath)
      assert.deepEqual(commandsOf(calls), [
        'npm run',
        'npm pack',
        'npm pack',
        'npm install',
        'araya discord',
      ])
      // deploy.sh の中の npm は、npm run が足した entry の付いた PATH で動いた
      const pack = calls[1]
      assert.ok(pack)
      assert.ok(
        pack.path.startsWith(`${path.join(packageDir, 'node_modules', '.bin')}:`),
        pack.path,
      )
      assert.ok(pack.path.endsWith(`/node-gyp-bin:${outerPath}`), pack.path)
      assert.equal(calls[4]?.path, outerPath)
    } finally {
      await fs.rm(fixture.root, { recursive: true, force: true })
    }
  },
)

// npm が入れる araya の代わりに checkout の araya の CLI を置いて、deploy.sh を実行する。
// systemctl・loginctl は、呼ばれたら記録する偽物。systemdMode 'offline' は終了 code 1（user manager に接続できない環境）、
// 'online' は is-system-running だけ running で返し、ほかの command は終了 code 1。validEnv は .env の形を壊す
async function runDeployWithRealAraya(
  fixture: DeployFixture,
  cliPath: string | null,
  options: { systemdMode?: 'offline' | 'online'; validEnv?: boolean } = {},
) {
  const systemdMode = options.systemdMode ?? 'offline'
  const systemdDir = path.join(fixture.root, 'systemd-bin')
  const systemdLog = path.join(fixture.root, 'systemd.log')
  await fs.mkdir(systemdDir, { recursive: true })

  for (const name of ['systemctl', 'loginctl']) {
    const onlineBranch =
      systemdMode === 'online'
        ? `if [ "$2" = 'is-system-running' ]; then printf 'running\\n'; exit 0; fi\n`
        : ''
    await fs.writeFile(
      path.join(systemdDir, name),
      `#!/bin/sh\nprintf '%s\\n' "$0 $*" >> ${shellQuote(systemdLog)}\n${onlineBranch}exit 1\n`,
      { mode: 0o755 },
    )
  }

  const realAraya = path.join(fixture.root, 'real-araya')
  const setPath = cliPath === null ? '' : `PATH=${shellQuote(cliPath)}\nexport PATH\n`
  await fs.writeFile(
    realAraya,
    `#!/bin/sh\n${setPath}exec ${shellQuote(process.execPath)} ${shellQuote(CLI_PATH)} "$@"\n`,
    { mode: 0o755 },
  )
  const dataDir = path.join(fixture.root, 'data')
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 })
  await fs.writeFile(
    path.join(dataDir, '.env'),
    options.validEnv === false
      ? ['not a key=value line', 'ARAYA_DISCORD_BOT_TOKEN=deploy-test-token'].join('\n')
      : [
          'ARAYA_DISCORD_BOT_TOKEN=deploy-test-token',
          'ARAYA_DISCORD_APPLICATION_ID=12345678901234567',
          'ARAYA_DISCORD_GUILD_ID=22345678901234567',
          'ARAYA_DISCORD_CHANNEL_ID=32345678901234567',
          'ARAYA_DISCORD_ALLOWED_USER_IDS=42345678901234567',
        ].join('\n'),
    { mode: 0o600 },
  )
  const configHome = path.join(fixture.root, 'xdg-config')
  const runtimeDir = path.join(fixture.root, 'xdg-runtime')
  await fs.mkdir(runtimeDir, { mode: 0o700 })
  const result = await runProcess(
    '/bin/sh',
    [DEPLOY_SCRIPT],
    {
      ...fixture.env,
      PATH: [systemdDir, fixture.originalPath].join(':'),
      DEPLOY_TEST_ARAYA: realAraya,
      ARAYA_DATA_DIR: dataDir,
      ARAYA_CODING_AGENT_DIR: path.join(fixture.root, 'pi-agent'),
      XDG_CONFIG_HOME: configHome,
      XDG_RUNTIME_DIR: runtimeDir,
    },
    REPO_ROOT,
  )

  return { result, systemdDir, systemdLog, configHome }
}

test('deploy: 本物の araya の CLI が、systemd の user manager に接続できずに systemd_unavailable で失敗したときも、注意を出して終了 code 0 で終わり、unit file を書かない', async () => {
  const fixture = await makeDeployFixture()

  try {
    const { result, systemdDir, systemdLog, configHome } = await runDeployWithRealAraya(
      fixture,
      null,
    )

    assert.deepEqual(result.exit, { code: 0, signal: null }, result.stderr)
    assert.match(
      result.stderr,
      /^systemd_unavailable: systemd の user manager に接続できません（応答なし）$/mu,
    )
    assert.match(result.stderr, /unit を入れずに終わります/u)
    assert.deepEqual((await fs.readFile(systemdLog, 'utf8')).trim().split('\n'), [
      `${path.join(systemdDir, 'systemctl')} --user is-system-running`,
    ])
    await assert.rejects(fs.access(path.join(configHome, 'systemd')), { code: 'ENOENT' })
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('deploy: 本物の araya の CLI が、PATH に systemctl が無くて systemd_unavailable で失敗したときも、注意を出して終了 code 0 で終わり、unit file を書かない', async () => {
  const fixture = await makeDeployFixture()

  try {
    const emptyDir = path.join(fixture.root, 'empty-bin')
    await fs.mkdir(emptyDir)
    const { result, systemdLog, configHome } = await runDeployWithRealAraya(fixture, emptyDir)

    assert.deepEqual(result.exit, { code: 0, signal: null }, result.stderr)
    assert.match(result.stderr, /^systemd_unavailable: PATH に systemctl がありません$/mu)
    assert.match(result.stderr, /unit を入れずに終わります/u)
    await assert.rejects(fs.access(systemdLog), { code: 'ENOENT' })
    await assert.rejects(fs.access(path.join(configHome, 'systemd')), { code: 'ENOENT' })
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('deploy: 本物の araya の CLI が .env の誤りで discord install に失敗したときは、終了 code 1 で終わり、unit file を書かない', async () => {
  const fixture = await makeDeployFixture()

  try {
    const { result, systemdDir, systemdLog, configHome } = await runDeployWithRealAraya(
      fixture,
      null,
      { systemdMode: 'online', validEnv: false },
    )

    assert.deepEqual(result.exit, { code: 1, signal: null }, result.stderr)
    assert.match(result.stderr, /^discord_env_file_invalid: /mu)
    assert.match(result.stderr, /unit を入れられませんでした/u)
    assert.doesNotMatch(result.stderr, /unit を入れずに終わります/u)
    assert.deepEqual((await fs.readFile(systemdLog, 'utf8')).trim().split('\n'), [
      `${path.join(systemdDir, 'systemctl')} --user is-system-running`,
      `${path.join(systemdDir, 'systemctl')} --user list-unit-files araya-runner-*.service --no-legend --full`,
    ])
    await assert.rejects(fs.access(path.join(configHome, 'systemd')), { code: 'ENOENT' })
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('deploy: .env が無いときは araya を入れたまま、unit を入れずに init 案内を出して終了 code 0 で終わる', async () => {
  const fixture = await makeDeployFixture()
  await fs.rm(path.join(fixture.env.ARAYA_DATA_DIR ?? '', '.env'))

  try {
    const result = await runDeployScript(fixture, fixture.originalPath)

    assert.deepEqual(result.exit, { code: 0, signal: null }, result.stderr)
    assert.match(result.stderr, /araya discord init → araya discord install/u)
    const calls = await readCalls(fixture.logPath)
    assert.deepEqual(commandsOf(calls), ['npm run', 'npm pack', 'npm pack', 'npm install'])
    await fs.access(path.join(fixture.prefix, 'bin', 'araya'))
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('deploy: .env に 1Password の参照（op://）があるときは、npm install の後に、op run 経由で discord install --auth-mode 1password を、npm run が足した PATH の entry を外して実行する', async () => {
  const fixture = await makeDeployFixture()

  try {
    await writeOpReferenceEnvFile(fixture)
    await fs.writeFile(path.join(fixture.binDir, 'op'), FAKE_OP, { mode: 0o755 })
    const result = await runDeployScript(
      fixture,
      [...npmRunEntries(REPO_ROOT), fixture.originalPath].join(':'),
      { OP_SERVICE_ACCOUNT_TOKEN: 'ops_deploy_test' },
    )

    assert.deepEqual(result.exit, { code: 0, signal: null }, result.stderr)
    const calls = await readCalls(fixture.logPath)
    assert.deepEqual(commandsOf(calls), [
      'npm run',
      'npm pack',
      'npm pack',
      'npm install',
      'op run',
      'araya discord',
    ])
    const araya = path.join(fixture.prefix, 'bin', 'araya')
    const opRun = calls[4]
    assert.ok(opRun)
    assert.equal(
      opRun.args,
      `run --env-file=${path.join(fixture.dataDir, '.env')} -- ${araya} discord install --auth-mode 1password`,
    )
    assert.equal(opRun.self, path.join(fixture.binDir, 'op'))
    assert.equal(opRun.path, fixture.originalPath)
    const discordInstall = calls[5]
    assert.ok(discordInstall)
    assert.equal(discordInstall.args, 'discord install --auth-mode 1password')
    assert.equal(discordInstall.self, araya)
    assert.equal(discordInstall.path, fixture.originalPath)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('deploy: op run 経由の discord install が 69 以外で失敗したときは、op run の形で実行し直す案内を出して終了 code 1 で終わる', async () => {
  const fixture = await makeDeployFixture()

  try {
    await writeOpReferenceEnvFile(fixture)
    await fs.writeFile(path.join(fixture.binDir, 'op'), FAKE_OP, { mode: 0o755 })
    const result = await runDeployScript(fixture, fixture.originalPath, {
      OP_SERVICE_ACCOUNT_TOKEN: 'ops_deploy_test',
      DEPLOY_TEST_ARAYA_RESULT: 'systemctl_failed',
      DEPLOY_TEST_ARAYA_EXIT: '1',
    })

    assert.deepEqual(result.exit, { code: 1, signal: null }, result.stderr)
    assert.match(result.stderr, /^systemctl_failed: test の失敗$/mu)
    assert.ok(
      result.stderr.includes(
        `op run --env-file=${path.join(fixture.dataDir, '.env')} -- araya discord install --auth-mode 1password を実行してください`,
      ),
      result.stderr,
    )
    await fs.access(path.join(fixture.prefix, 'bin', 'araya'))
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('deploy: .env に 1Password の参照（op://）があり、OP_SERVICE_ACCOUNT_TOKEN も既存の暗号化 credential も無いときは、npm も op も実行せずに終了 code 1 で終わる', async () => {
  const fixture = await makeDeployFixture()

  try {
    await writeOpReferenceEnvFile(fixture)
    await fs.writeFile(path.join(fixture.binDir, 'op'), FAKE_OP, { mode: 0o755 })
    const result = await runDeployScript(fixture, fixture.originalPath)

    assert.deepEqual(result.exit, { code: 1, signal: null }, result.stderr)
    assert.match(result.stderr, /OP_SERVICE_ACCOUNT_TOKEN を設定するか/u)
    assert.match(result.stderr, /既存の暗号化 credential/u)
    assert.match(result.stderr, /araya は入れ替えていません/u)
    assert.deepEqual(await readCalls(fixture.logPath), [])
    await assert.rejects(fs.access(path.join(fixture.prefix, 'bin', 'araya')))
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('deploy: .env に 1Password の参照（op://）があり、OP_SERVICE_ACCOUNT_TOKEN が無くても既存の暗号化 credential があれば、op run を経由せずに install して credential を再利用する', async () => {
  const fixture = await makeDeployFixture()
  const credentialFile = path.join(
    fixture.env.HOME ?? '',
    '.araya',
    'op-service-account-token.cred',
  )

  try {
    await writeOpReferenceEnvFile(fixture)
    await fs.writeFile(path.join(fixture.binDir, 'op'), FAKE_OP, { mode: 0o755 })
    await fs.mkdir(path.dirname(credentialFile), { recursive: true, mode: 0o700 })
    // test のダミー（本物の credential ではない）
    await fs.writeFile(credentialFile, 'Y2lwaGVydGV4dA==\n', { mode: 0o600 })
    const credentialBefore = await fs.stat(credentialFile)
    const result = await runDeployScript(fixture, fixture.originalPath)

    assert.deepEqual(result.exit, { code: 0, signal: null }, result.stderr)
    assert.match(result.stdout, /既存の暗号化 credential/u)
    const calls = await readCalls(fixture.logPath)
    // op run を経由しないので、op は呼ばれない
    assert.deepEqual(commandsOf(calls), [
      'npm run',
      'npm pack',
      'npm pack',
      'npm install',
      'araya discord',
    ])
    const discordInstall = calls[4]
    assert.ok(discordInstall)
    assert.equal(discordInstall.args, 'discord install --auth-mode 1password')
    assert.equal(discordInstall.self, path.join(fixture.prefix, 'bin', 'araya'))
    assert.equal(discordInstall.path, fixture.originalPath)
    // deploy は credential file に触れない
    const credentialAfter = await fs.stat(credentialFile)
    assert.equal(credentialAfter.mtimeMs, credentialBefore.mtimeMs)
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('deploy: .env に 1Password の参照（op://）があり、PATH に op が無いときは、npm を実行せずに終了 code 1 で終わる', async () => {
  const fixture = await makeDeployFixture()

  try {
    await writeOpReferenceEnvFile(fixture)
    // host の /usr/bin などに op があっても見えないよう、deploy.sh が npm pack より前に使う command だけを置いた PATH にする
    const toolsDir = path.join(fixture.root, 'tools')
    await fs.mkdir(toolsDir)

    for (const name of ['dirname', 'mktemp', 'grep', 'rm']) {
      await fs.symlink(await findSystemCommand(name), path.join(toolsDir, name))
    }

    const result = await runDeployScript(fixture, [fixture.binDir, toolsDir].join(':'), {
      OP_SERVICE_ACCOUNT_TOKEN: 'ops_deploy_test',
    })

    assert.deepEqual(result.exit, { code: 1, signal: null }, result.stderr)
    assert.match(result.stderr, /PATH に 1Password CLI（op）がありません/u)
    assert.deepEqual(await readCalls(fixture.logPath), [])
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('deploy: .env の op:// がコメント行にしか無いときは、op を使わずに discord install を実行する', async () => {
  const fixture = await makeDeployFixture()

  try {
    const envPath = path.join(fixture.dataDir, '.env')
    const plain = await fs.readFile(envPath, 'utf8')
    await fs.writeFile(
      envPath,
      ['# ARAYA_DISCORD_BOT_TOKEN=op://deploy-test/discord/token', plain].join('\n'),
    )
    await fs.writeFile(path.join(fixture.binDir, 'op'), FAKE_OP, { mode: 0o755 })
    const result = await runDeployScript(fixture, fixture.originalPath)

    assert.deepEqual(result.exit, { code: 0, signal: null }, result.stderr)
    const calls = await readCalls(fixture.logPath)
    assert.deepEqual(commandsOf(calls), [
      'npm run',
      'npm pack',
      'npm pack',
      'npm install',
      'araya discord',
    ])
    assert.equal(calls[4]?.args, 'discord install')
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('deploy: root の npm pack 用 manifest が Discord bot の runtime dependency を宣言する', async () => {
  const rootManifest: unknown = JSON.parse(
    await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'),
  )
  const workspaceManifest: unknown = JSON.parse(
    await fs.readFile(path.join(REPO_ROOT, 'packages', 'araya', 'package.json'), 'utf8'),
  )

  assert.equal(dependencyVersion(rootManifest, 'discord.js'), '^14.28.1')
  assert.equal(dependencyVersion(workspaceManifest, 'discord.js'), '^14.28.1')
  assert.equal(dependencyVersion(rootManifest, 'proper-lockfile'), '4.1.2')
  assert.equal(dependencyVersion(workspaceManifest, 'proper-lockfile'), '4.1.2')

  assert.ok(isRecord(rootManifest))
  const rootFiles = rootManifest.files
  assert.ok(isStringArray(rootFiles))
  const rootFilePaths = rootFiles
  assert.ok(rootFilePaths.includes('packages/pi-durable-paseo-provider/paseo-plugin.json'))
  assert.ok(rootFilePaths.includes('packages/pi-durable-paseo-provider/server'))
  assert.ok(rootFilePaths.includes('packages/araya-main-paseo-provider/paseo-plugin.json'))
  assert.ok(rootFilePaths.includes('packages/araya-main-paseo-provider/README.md'))
  assert.ok(rootFilePaths.includes('packages/araya-main-paseo-provider/index.client.tsx'))
  assert.ok(rootFilePaths.includes('packages/araya-main-paseo-provider/index.server.ts'))
  assert.ok(rootFilePaths.includes('packages/araya-main-paseo-provider/package.json'))
  assert.ok(rootFilePaths.includes('packages/araya-main-paseo-provider/package-lock.json'))
  assert.ok(rootFilePaths.includes('packages/araya-main-paseo-provider/tsconfig.json'))
  assert.ok(rootFilePaths.includes('packages/araya-main-paseo-provider/server'))
})

test('deploy: Pi Durable Paseo provider は型依存を含まない事前bundleを同梱する', async () => {
  const rootManifest: unknown = JSON.parse(
    await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'),
  )
  assert.ok(isRecord(rootManifest))
  const rootFilePaths = rootManifest.files
  assert.ok(isStringArray(rootFilePaths))
  const rootFilePathList = rootFilePaths
  assert.ok(rootFilePathList.includes('packages/pi-durable-paseo-provider/server'))
  const rootScripts = rootManifest.scripts
  assert.ok(isRecord(rootScripts))
  assert.ok(typeof rootScripts.postbuild === 'string')
  assert.match(rootScripts.postbuild, /packages\/pi-durable-paseo-provider\/scripts\/build\.mjs/)

  const bundle = await fs.readFile(
    path.join(
      REPO_ROOT,
      'packages',
      'pi-durable-paseo-provider',
      'server',
      'dist',
      'index.server.js',
    ),
    'utf8',
  )
  assert.doesNotMatch(bundle, /(?:from\s*|import\s*\(|require\s*\()\s*['"]@earendil-works\//)
})

test('provider build: double-prefixed Node builtin を拒否する', async () => {
  const fixture = await runProviderBuildFixture('node:node:test')

  try {
    assert.notEqual(fixture.result.exit.code, 0)
    assert.match(
      fixture.result.stderr,
      /Provider bundle left non-Node imports external: node:node:test/u,
    )
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('provider build: external import 検査に失敗したらbundleを残さない', async () => {
  const fixture = await runProviderBuildFixture('node:node:test')

  try {
    assert.notEqual(fixture.result.exit.code, 0)
    assert.match(
      fixture.result.stderr,
      /Provider bundle left non-Node imports external: node:node:test/u,
    )
    await assert.rejects(fs.access(fixture.outputPath), { code: 'ENOENT' })
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true })
  }
})

test('deploy: 実際のnpm pack archiveにPi Durable Providerのruntime filesを含み、nested node_modulesを含まない', async () => {
  const packDirectory = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'araya-pack-test-')),
  )

  try {
    // npm test は先に clean build を実行する。並列test中の再buildで生成物を消さないようscriptを抑止する
    const result = await runProcess(
      'npm',
      ['pack', '--json', '--ignore-scripts', '--pack-destination', packDirectory],
      testProcessEnvironment(),
      REPO_ROOT,
    )

    assert.deepEqual(result.exit, { code: 0, signal: null }, result.stderr)
    const metadata: unknown = JSON.parse(result.stdout)
    if (!Array.isArray(metadata)) {
      throw new Error('npm pack did not return archive metadata')
    }
    const packedPackage = metadata[0]
    assert.ok(isRecord(packedPackage))
    const packedFilename = packedPackage.filename
    if (typeof packedFilename !== 'string') {
      throw new Error('npm pack did not return an archive filename')
    }
    const archivePath = path.join(packDirectory, packedFilename)
    assert.ok((await fs.stat(archivePath)).size > 0)
    const packedFiles = packedPackage.files
    if (!Array.isArray(packedFiles)) {
      throw new Error('npm pack did not return its file list')
    }
    const packedPaths: string[] = []
    for (const entry of packedFiles) {
      if (!isRecord(entry)) {
        throw new Error('npm pack returned an invalid file entry')
      }
      const entryPath = entry.path
      if (typeof entryPath !== 'string') {
        throw new Error('npm pack returned a file without a path')
      }

      packedPaths.push(entryPath)
    }
    for (const requiredPath of [
      'packages/pi-durable-paseo-provider/paseo-plugin.json',
      'packages/pi-durable-paseo-provider/index.server.ts',
      'packages/pi-durable-paseo-provider/server/contribute.ts',
      'packages/pi-durable-paseo-provider/server/dist/index.server.js',
      'packages/pi-durable-paseo-provider/server/dist/index.server.d.ts',
      'packages/araya-main-paseo-provider/paseo-plugin.json',
      'packages/araya-main-paseo-provider/README.md',
      'packages/araya-main-paseo-provider/index.client.tsx',
      'packages/araya-main-paseo-provider/index.server.ts',
      'packages/araya-main-paseo-provider/package.json',
      'packages/araya-main-paseo-provider/package-lock.json',
      'packages/araya-main-paseo-provider/tsconfig.json',
      'packages/araya-main-paseo-provider/server/provider.ts',
      'scripts/migrate-loop-state-v11.mjs',
      'scripts/migrate-archived-loop-proposals.mjs',
    ]) {
      assert.ok(
        packedPaths.includes(requiredPath),
        `${requiredPath} is missing from npm pack archive`,
      )
    }
    assert.equal(
      packedPaths.some((entry) => {
        return (
          (entry.startsWith('packages/pi-durable-paseo-provider/') ||
            entry.startsWith('packages/araya-main-paseo-provider/')) &&
          entry.split('/').includes('node_modules')
        )
      }),
      false,
    )
  } finally {
    await fs.rm(packDirectory, { recursive: true, force: true })
  }
})
