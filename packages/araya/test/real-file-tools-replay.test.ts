import { spawnSync } from 'node:child_process'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vite-plus/test'

// #83: 実 read/write/edit tool の実行中に SIGKILL したときの再実行範囲を固定する
// （upgrade 時の回帰検知）。実 tool には replay 指定がなく既定（unsafe）なので、
// 中断した呼び出しは再実行されず error の結果として model へ返る。
// 副作用は中断時点のまま残る。read は副作用を持たないため during-read / after-result のみ。
const FIXTURE = fileURLToPath(
  new URL('./fixtures/real-file-tools-replay-process.ts', import.meta.url),
)

async function crashAndResume(tool: string, crashPoint: string) {
  const dir = await mkdtemp(join(tmpdir(), 'araya-real-file-tools-replay-'))
  function run(mode: 'start' | 'resume') {
    return spawnSync(process.execPath, [FIXTURE, dir, mode, tool, crashPoint], {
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
  // 副作用の前に殺されても、再実行されないのでファイルは作られない
  ['write', 'before-effect', null, true],
  // 副作用の後に殺されても、再実行されないので内容は 1 回の書き込みのまま
  ['write', 'after-effect', 'written\n', true],
  // 結果記録後に殺されても再実行されず、結果は正常のまま
  ['write', 'after-result', 'written\n', false],
  // edit も write と同じく writeFile を経由するため、同じ再実行範囲になる
  ['edit', 'before-effect', 'hello\n', true],
  ['edit', 'after-effect', 'edited\n', true],
  ['edit', 'after-result', 'edited\n', false],
  // read は副作用を持たない。読み出し中に殺されても再実行されず error になる
  ['read', 'during-read', 'hello\n', true],
  ['read', 'after-result', 'hello\n', false],
] as const)(
  '実 %s tool / %s で強制終了: file=%j, isError=%s',
  async (tool, crashPoint, file, isError) => {
    expect(await crashAndResume(tool, crashPoint)).toEqual({
      status: 'done',
      toolResults: [{ isError }],
      file,
    })
  },
)
