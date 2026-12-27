import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vite-plus/test'

// #83: 入れ子 tool 呼び出し（executeTool）の再実行範囲を、実 process の SIGKILL で固定する。
// 外側（outer）の replay が再実行の前提になる。outer が unsafe なら inner の safe でも再実行されない。
// outer が safe でも inner が unsafe なら、inner は再実行されず error のまま outer は終わる。
// 両方 safe のときだけ inner が再実行され、記録前の副作用は 2 回起きる。
const FIXTURE = fileURLToPath(new URL('./fixtures/nested-tool-replay-process.ts', import.meta.url))

async function crashAndResume(
  innerReplay: 'safe' | 'unsafe',
  outerReplay: 'safe' | 'unsafe',
  crashPoint: string,
) {
  const dir = await mkdtemp(join(tmpdir(), 'araya-nested-replay-'))
  function run(mode: 'start' | 'resume') {
    return spawnSync(process.execPath, [FIXTURE, dir, mode, innerReplay, outerReplay, crashPoint], {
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
    effects: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').length : 0,
  }
}

test.each([
  // outer unsafe: outer も inner も再実行されず、model には outer の中断 error が返る
  ['unsafe', 'unsafe', 'before-effect', 0, true],
  ['unsafe', 'unsafe', 'after-effect', 1, true],
  ['safe', 'unsafe', 'before-effect', 0, true],
  ['safe', 'unsafe', 'after-effect', 1, true],
  // outer safe + inner unsafe: outer は再実行されるが inner は error のまま（副作用は起きた分だけ残る）
  ['unsafe', 'safe', 'before-effect', 0, 'isError=true'],
  ['unsafe', 'safe', 'after-effect', 1, 'isError=true'],
  // outer safe + inner safe: inner も再実行される。記録前の副作用は 2 回起きる
  ['safe', 'safe', 'before-effect', 1, 'isError=false'],
  ['safe', 'safe', 'after-effect', 2, 'isError=false'],
] as const)(
  'nested inner replay=%s outer replay=%s / %s で強制終了: 副作用 %i 回',
  async (innerReplay, outerReplay, crashPoint, effects, outerOutcome) => {
    const result = await crashAndResume(innerReplay, outerReplay, crashPoint)
    expect(result.status).toBe('done')
    expect(result.effects).toBe(effects)
    expect(result.toolResults).toHaveLength(1)
    if (outerOutcome === true) {
      expect(result.toolResults[0].isError).toBe(true)
    } else {
      expect(result.toolResults[0].isError).toBe(false)
      expect(result.toolResults[0].text).toContain(outerOutcome)
    }
  },
)
