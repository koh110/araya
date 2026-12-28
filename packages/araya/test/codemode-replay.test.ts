import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vite-plus/test'

// #83: Code Mode script の途中で process を SIGKILL し、再開の挙動を固定する。
// script は probe(first) → probe(second) を順に呼ぶ。crashPoint は probe の effect 内。
// 再開すると script は最初から動き直し、完了済みの呼び出しには保存済みの結果が返る。
// 中断した呼び出しの扱いは probe の replay で決まる。
// - safe: 再実行する（副作用の後に落ちると、その副作用は 2 回起きる）。
// - unsafe: 再実行せず、script へ error を返す。捕まえない script はそこで失敗し、
//   捕まえる script は続きの呼び出しを実行する。
const FIXTURE = fileURLToPath(new URL('./fixtures/codemode-replay-process.ts', import.meta.url))
const CAUGHT = 'caught(Tool probe was interrupted and may have partially run)'

async function crashAndResume(
  probeReplay: 'safe' | 'unsafe',
  crashPoint: string,
  onError: 'throw' | 'catch' = 'throw',
) {
  const dir = await mkdtemp(join(tmpdir(), 'araya-codemode-replay-'))
  function run(mode: 'start' | 'resume') {
    return spawnSync(process.execPath, [FIXTURE, dir, mode, probeReplay, crashPoint, onError], {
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

function expectScriptDone(result: Awaited<ReturnType<typeof crashAndResume>>, returned: string) {
  expect(result.status).toBe('done')
  expect(result.toolResults).toHaveLength(1)
  expect(result.toolResults[0].isError).toBe(false)
  expect(result.toolResults[0].text).toContain('Script completed')
  expect(result.toolResults[0].text).toContain(returned)
}

test.each([
  // unsafe: 中断した呼び出しは再実行されない。error を捕まえない script はそこで失敗する
  ['unsafe', 'before-first', [], expectScriptError],
  ['unsafe', 'after-first', ['first'], expectScriptError],
  ['unsafe', 'before-second', ['first'], expectScriptError],
  ['unsafe', 'after-second', ['first', 'second'], expectScriptError],
] as const)(
  'probe replay=%s / %s で強制終了: error を捕まえない script は失敗する',
  async (probeReplay, crashPoint, effects, assertResult) => {
    const result = await crashAndResume(probeReplay, crashPoint)
    assertResult(result)
    expect(result.effects).toEqual(effects)
  },
)

test.each([
  // unsafe: error を捕まえる script は、再起動の後に続きの呼び出しを実行する
  ['before-first', ['second'], `done ${CAUGHT} probe:second`],
  ['after-first', ['first', 'second'], `done ${CAUGHT} probe:second`],
  ['before-second', ['first'], `done probe:first ${CAUGHT}`],
  ['after-second', ['first', 'second'], `done probe:first ${CAUGHT}`],
] as const)(
  'probe replay=unsafe / %s で強制終了: error を捕まえる script は続きを実行して完了する',
  async (crashPoint, effects, returned) => {
    const result = await crashAndResume('unsafe', crashPoint, 'catch')
    expectScriptDone(result, returned)
    expect(result.effects).toEqual(effects)
  },
)

test.each([
  // safe: 完了済みの呼び出しは再実行されず、中断した呼び出しだけが再実行される
  ['safe', 'before-first', ['first', 'second']],
  ['safe', 'after-first', ['first', 'first', 'second']],
  ['safe', 'before-second', ['first', 'second']],
  ['safe', 'after-second', ['first', 'second', 'second']],
] as const)(
  'probe replay=%s / %s で強制終了: script は中断した呼び出しを再実行して完了する',
  async (probeReplay, crashPoint, effects) => {
    const result = await crashAndResume(probeReplay, crashPoint)
    expectScriptDone(result, 'done probe:first probe:second')
    expect(result.effects).toEqual(effects)
  },
)
