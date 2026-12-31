import { readFileSync } from 'node:fs'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai'
import { createModels } from '@earendil-works/pi-ai/models'
import { createRegistry, defineExtension, Harness } from '@earendil-works/pi-durable'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { MemoryStorage } from '@earendil-works/pi-durable/storage/memory'
import { createBashTool } from '@earendil-works/pi-durable/tools'
import { expect, onTestFinished, test, vi } from 'vite-plus/test'

// #83: 「待つのをやめる」と「作業を止める」は別の操作である、という境界を実 bash tool で固定する
// （upgrade 時の回帰検知）。

// 1 行書いて動き続け、release ができたら次の 1 行を書いて終わる（最長 10 秒で諦める）
const COMMAND = [
  'echo $$ > pid',
  "printf 'started\\n' >> effects.log",
  "for i in $(seq 200); do if [ -e release ]; then printf 'finished\\n' >> effects.log; break; fi; sleep 0.05; done",
].join('; ')

// ready を待ってから value を返す
async function returnAfter<T>(value: T, ready: () => Promise<unknown>) {
  await ready()
  return value
}

// pending を開始した後に act を実行して、pending の結果を返す
async function pendingAfter<T>(pending: Promise<T>, act: () => unknown) {
  await act()
  return await pending
}

async function startCommand() {
  const dir = await mkdtemp(join(tmpdir(), 'araya-run-stop-'))
  const bashTool = createBashTool()
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] })
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('bash', { command: COMMAND }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('finished'),
  ])
  const models = createModels()
  models.setProvider(faux.provider)
  const extension = defineExtension({ name: 'probe', tools: [bashTool] })
  const registry = createRegistry()
  registry.install(extension)
  const harness = await Harness.open(
    new MemoryStorage(),
    {
      models,
      registry,
      env: () => {
        return new NodeExecutionEnv({ cwd: dir })
      },
    },
    BACKGROUND_CONTEXT,
  )
  onTestFinished(async () => {
    await harness.close(BACKGROUND_CONTEXT)
  })
  const conversation = await harness.root(BACKGROUND_CONTEXT, {
    agent: {
      model: { provider: faux.models[0].provider, modelId: 'faux-1' },
      extensions: [extension],
      tools: [bashTool],
      modelTools: [bashTool],
      cwd: dir,
    },
  })
  function effects() {
    return readFileSync(join(dir, 'effects.log'), 'utf8')
  }
  return {
    conversation,
    submission: await returnAfter(
      await conversation.submit(
        { type: 'input', content: 'run', requestId: 'req-1' },
        BACKGROUND_CONTEXT,
      ),
      () => {
        return vi.waitFor(
          () => {
            expect(effects()).toBe('started\n')
          },
          { timeout: 10_000 },
        )
      },
    ),
    effects,
    pid: Number(readFileSync(join(dir, 'pid'), 'utf8')),
    release: async () => {
      await writeFile(join(dir, 'release'), '')
    },
  }
}

test('待つのをやめても実行中の作業は続き、同じ受付をもう一度待てる', async () => {
  const { submission, effects, release } = await startCommand()
  const waiter = new AbortController()
  await expect(
    pendingAfter(submission.wait(withAbortSignal(waiter.signal, BACKGROUND_CONTEXT)), () => {
      waiter.abort()
    }),
  ).rejects.toThrow()
  // 受付の取り消しも、実行が始まった後には効かない
  expect(await submission.abort(BACKGROUND_CONTEXT)).toBe('already_placed')

  await release()
  expect(await submission.wait(BACKGROUND_CONTEXT)).toMatchObject({ status: 'done' })
  expect(effects()).toBe('started\nfinished\n')
})

test('停止は実行中の command も止めるが、起きた副作用は戻さない', async () => {
  const { conversation, submission, effects, pid } = await startCommand()
  expect(process.kill(pid, 0)).toBe(true)
  await conversation.abort(BACKGROUND_CONTEXT)
  expect(await submission.wait(BACKGROUND_CONTEXT)).toMatchObject({
    status: 'unanswered',
    reason: 'aborted',
  })
  // command の process が残っていなければ、続きの副作用は起きない
  await vi.waitFor(() => {
    expect(() => {
      process.kill(pid, 0)
    }).toThrow('ESRCH')
  })
  expect(effects()).toBe('started\n')
})

test('停止した会話を続きから始めても、止めた command は再実行しない', async () => {
  const { conversation, submission, effects, release } = await startCommand()
  await conversation.abort(BACKGROUND_CONTEXT)
  // command が再実行されれば、release があるので最後の行まで書かれる
  await release()
  expect(
    await (
      await conversation.submit({ type: 'continue' }, BACKGROUND_CONTEXT)
    ).wait(BACKGROUND_CONTEXT),
  ).toMatchObject({ status: 'done' })
  expect(await submission.status(BACKGROUND_CONTEXT)).toMatchObject({
    status: 'unanswered',
    reason: 'aborted',
  })
  expect(effects()).toBe('started\n')
})

test('終わった後に届いた停止は、結果を変えない', async () => {
  const { conversation, submission, effects, release } = await startCommand()
  await release()
  expect(await submission.wait(BACKGROUND_CONTEXT)).toMatchObject({ status: 'done' })
  await conversation.abort(BACKGROUND_CONTEXT)
  expect(await submission.status(BACKGROUND_CONTEXT)).toMatchObject({ status: 'done' })
  expect(effects()).toBe('started\nfinished\n')
})

// stop の競合: 同じ run を 2 回止めても、どちらかが勝つ単一の結果になる
test('同時に 2 回止めても、1 回の停止として unanswered に落ち着く', async () => {
  const { conversation, submission, effects, pid } = await startCommand()
  const results = await Promise.allSettled([
    conversation.abort(BACKGROUND_CONTEXT),
    conversation.abort(BACKGROUND_CONTEXT),
  ])
  expect(
    results.every((result) => {
      return result.status === 'fulfilled'
    }),
  ).toBe(true)
  expect(await submission.wait(BACKGROUND_CONTEXT)).toMatchObject({
    status: 'unanswered',
    reason: 'aborted',
  })
  await vi.waitFor(() => {
    expect(() => {
      process.kill(pid, 0)
    }).toThrow('ESRCH')
  })
  expect(effects()).toBe('started\n')
})

test('受付の取り消しと会話の停止が同時に来ても、unanswered に落ち着く', async () => {
  const { conversation, submission, effects } = await startCommand()
  const results = await Promise.allSettled([
    submission.abort(BACKGROUND_CONTEXT),
    conversation.abort(BACKGROUND_CONTEXT),
  ])
  expect(
    results.every((result) => {
      return result.status === 'fulfilled'
    }),
  ).toBe(true)
  expect(await submission.wait(BACKGROUND_CONTEXT)).toMatchObject({
    status: 'unanswered',
    reason: 'aborted',
  })
  expect(effects()).toBe('started\n')
})

test('止めた後にもう一度止めても、結果は変わらない', async () => {
  const { conversation, submission, effects } = await startCommand()
  await conversation.abort(BACKGROUND_CONTEXT)
  expect(await submission.wait(BACKGROUND_CONTEXT)).toMatchObject({
    status: 'unanswered',
    reason: 'aborted',
  })
  await expect(conversation.abort(BACKGROUND_CONTEXT)).resolves.toBeUndefined()
  expect(await submission.status(BACKGROUND_CONTEXT)).toMatchObject({
    status: 'unanswered',
    reason: 'aborted',
  })
  expect(effects()).toBe('started\n')
})
