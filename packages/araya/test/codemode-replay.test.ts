import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vite-plus/test'

// #83: Code Mode script の途中で process を SIGKILL し、再開の挙動を固定する。
// script は probe(first) → probe(second) を順に呼ぶ。crashPoint は probe の effect 内。
// probe が unsafe のときは script は再開せず、途中の呼び出しは error になり、完了済みの
// 呼び出しは再実行されない。probe が safe のときは journal から script が続きから再開し、
// 完了済みの呼び出しは再実行されず、中断した呼び出しだけが再実行される
// （副作用の後に落ちると、そちらは 2 回起きる）。
const FIXTURE = fileURLToPath(new URL('./fixtures/codemode-replay-process.ts', import.meta.url))

async function crashAndResume(probeReplay: 'safe' | 'unsafe', crashPoint: string) {
  const dir = await mkdtemp(join(tmpdir(), 'araya-codemode-replay-'))
  function run(mode: 'start' | 'resume') {
    return spawnSync(process.execPath, [FIXTURE, dir, mode, probeReplay, crashPoint], {
      encoding: 'utf8',
      timeout: 30_000,
    })
  }
  const crashed = run('start')
  expect(crashed.signal).toBe('SIGKILL')
  const resumed = run('resume')
  expect(resumed.status, resumed.stderr).toBe(0)
  const log = join(dir, 'effects.log')
  return {
    ...JSON.parse(resumed.stdout),
    effects: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [],
  }
}

function expectScriptError(result: Awaited<ReturnType<typeof crashAndResume>>) {
  expect(result.status).toBe('done')
  expect(result.toolResults).toHaveLength(1)
  expect(result.toolResults[0].isError).toBe(true)
  expect(result.toolResults[0].text).toContain('Script failed')
  expect(result.toolResults[0].text).toContain('Tool probe was interrupted')
}

function expectScriptDone(result: Awaited<ReturnType<typeof crashAndResume>>) {
  expect(result.status).toBe('done')
  expect(result.toolResults).toHaveLength(1)
  expect(result.toolResults[0].isError).toBe(false)
  expect(result.toolResults[0].text).toContain('Script completed')
  expect(result.toolResults[0].text).toContain('done probe:first probe:second')
}

test.each([
  // unsafe: script は再開せず、落ちた時点までの副作用だけが残る
  ['unsafe', 'before-first', [], expectScriptError],
  ['unsafe', 'after-first', ['first'], expectScriptError],
  ['unsafe', 'before-second', ['first'], expectScriptError],
  ['unsafe', 'after-second', ['first', 'second'], expectScriptError],
] as const)(
  'probe replay=%s / %s で強制終了: script は error のまま',
  async (probeReplay, crashPoint, effects, assertResult) => {
    const result = await crashAndResume(probeReplay, crashPoint)
    assertResult(result)
    expect(result.effects).toEqual(effects)
  },
)

test.each([
  // safe: script は続きから再開する。完了済みは再実行されず、中断した分だけ再実行される
  ['safe', 'before-first', ['first', 'second']],
  ['safe', 'after-first', ['first', 'first', 'second']],
  ['safe', 'before-second', ['first', 'second']],
  ['safe', 'after-second', ['first', 'second', 'second']],
] as const)(
  'probe replay=%s / %s で強制終了: script は再開し完了する',
  async (probeReplay, crashPoint, effects) => {
    const result = await crashAndResume(probeReplay, crashPoint)
    expectScriptDone(result)
    expect(result.effects).toEqual(effects)
  },
)
