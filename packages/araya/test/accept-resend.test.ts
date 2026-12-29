import { spawnSync } from 'node:child_process'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vite-plus/test'

// #83: 受付の直後に process が落ちて応答が呼び出し側へ届かなかった場合の、同じ要求の再送を固定する
const FIXTURE = fileURLToPath(new URL('./fixtures/accept-resend-process.ts', import.meta.url))

test.each([
  ['同じ内容', 'run'],
  ['違う内容', 'changed'],
])(
  '受付直後に強制終了して同じ requestId を%sで再送しても、最初の受付が 1 回だけ実行される',
  async (_label, resent) => {
    const dir = await mkdtemp(join(tmpdir(), 'araya-resend-'))
    function run(mode: 'start' | 'resume', content: string) {
      return spawnSync(process.execPath, [FIXTURE, dir, mode, content], {
        encoding: 'utf8',
        timeout: 30_000,
      })
    }
    const crashed = run('start', 'run')
    expect(crashed.signal, crashed.stderr).toBe('SIGKILL')
    const resumed = run('resume', resent)
    expect(resumed.status, resumed.stderr).toBe(0)
    const result = JSON.parse(resumed.stdout)
    expect(result.resentId).toBe(crashed.stdout)
    expect(result).toMatchObject({ status: 'done', inputs: ['run'] })
  },
)
