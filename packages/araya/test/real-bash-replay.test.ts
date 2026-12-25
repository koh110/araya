import { spawnSync } from 'node:child_process'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vite-plus/test'

// #83: 実 bash tool の実行中に SIGKILL したときの再実行範囲を固定する（upgrade 時の回帰検知）
// 実 tool には replay 指定がなく既定（unsafe）なので、中断した呼び出しは再実行されず
// error の結果として model へ返る。副作用は中断時点のまま残る。
const FIXTURE = fileURLToPath(new URL('./fixtures/real-bash-replay-process.ts', import.meta.url))

async function crashAndResume(crashPoint: string) {
  const dir = await mkdtemp(join(tmpdir(), 'araya-real-bash-replay-'))
  function run(mode: 'start' | 'resume') {
    return spawnSync(process.execPath, [FIXTURE, dir, mode, crashPoint], {
      encoding: 'utf8',
      timeout: 30_000,
    })
  }
  const crashed = run('start')
  expect(crashed.signal).toBe('SIGKILL')
  const resumed = run('resume')
  expect(resumed.status, resumed.stderr).toBe(0)
  return JSON.parse(resumed.stdout)
}

test.each([
  // 副作用の前に殺されても、再実行されないので effects は 0 のまま
  ['before-effect', 0, true],
  // 副作用の後に殺されても、再実行されないので effects は 1 のまま
  ['after-effect', 1, true],
  // 結果記録後に殺されても再実行されず、結果は正常のまま
  ['after-result', 1, false],
] as const)('実 bash tool / %s で強制終了: 副作用 %i 回', async (crashPoint, effects, isError) => {
  expect(await crashAndResume(crashPoint)).toEqual({
    status: 'done',
    toolResults: [{ isError }],
    effects,
  })
})
