import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vite-plus/test'

// #83: Pi Durable の tool 再実行範囲を、実 process の SIGKILL で固定する（upgrade 時の回帰検知）
const FIXTURE = fileURLToPath(new URL('./fixtures/tool-replay-process.ts', import.meta.url))

async function crashAndResume(replay: 'safe' | 'unsafe', crashPoint: string) {
  const dir = await mkdtemp(join(tmpdir(), 'araya-replay-'))
  function run(mode: 'start' | 'resume') {
    return spawnSync(process.execPath, [FIXTURE, dir, mode, replay, crashPoint], {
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
  // unsafe（既定）は中断した呼び出しを再実行せず、error の結果を model へ返す
  ['unsafe', 'before-effect', 0, true],
  ['unsafe', 'after-effect', 1, true],
  ['unsafe', 'after-result', 1, false],
  // safe は中断した呼び出しを再実行するので、記録前の副作用は 2 回起きる
  ['safe', 'before-effect', 1, false],
  ['safe', 'after-effect', 2, false],
  ['safe', 'after-result', 1, false],
] as const)(
  'tool replay=%s / %s で強制終了: 副作用 %i 回',
  async (replay, crashPoint, effects, isError) => {
    expect(await crashAndResume(replay, crashPoint)).toEqual({
      status: 'done',
      toolResults: [{ isError }],
      effects,
    })
  },
)

// 停止は保存されてから各 task に伝わる。その間に落ちても、同じ request ID で繋ぎ直した側は
// 続きを実行しない。通常は再実行される safe の tool も、停止した後は再実行しない。
test.each(['unsafe', 'safe'] as const)(
  'tool replay=%s / 停止の保存直後に強制終了: 再開しても続きを実行しない',
  async (replay) => {
    expect(await crashAndResume(replay, 'after-stop')).toEqual({
      status: 'unanswered',
      reason: 'aborted',
      toolResults: [{ isError: true }],
      effects: 1,
    })
  },
)
