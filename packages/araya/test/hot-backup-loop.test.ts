import { copyFile, mkdir, mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { expect, onTestFinished, test } from 'vite-plus/test'

import { openArayaAgentHost } from '../src/agent/host.ts'
import { defaultSettings, defaultState } from '../src/loop/model.ts'
import { loopStateFilePath, readLoopState, writeLoopState } from '../src/loop/store.ts'
import { main } from '../src/main.ts'
import { answer, createFauxModels, toolCall } from './support/faux-shiki.ts'
import { takeHotBackup } from './support/hot-backup.ts'
import { removeTempFixture } from './support/temp-fixture-removal.ts'

// #281: Araya を止めずに取ったバックアップから戻したとき、Loop の依頼と作業 session が食い違わないかを固定する。
// 依頼の進み具合は loop/state.json、作業 session は agent/agent.sqlite にあり、同時には取れない。
// 組み立ては本番と同じ main を使い、model と外部 command だけを差し替える

async function waitUntil(condition: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 20_000

  while (!(await condition())) {
    expect(Date.now(), '20 秒待っても進まない').toBeLessThan(deadline)
    await new Promise((resolve) => {
      setTimeout(resolve, 20)
    })
  }
}

// 作業 session の model が呼ばれた段階。作業は「bash で effects に 1 行足す（effect）→ 回答する（answer）」の順に進む
type WorkStep = { requestId: string; step: 'effect' | 'answer' }

// from の時刻から Araya を動かす
async function startAraya(input: {
  root: string
  dataDir: string
  from: string
  beforeAnswer?: Promise<void>
}) {
  const models = await createFauxModels({ agentDir: input.root, dataDir: input.dataDir })
  const works: WorkStep[] = []
  models.script(async (view) => {
    const requestId = /^loop goal 定期巡査（inject request: (\S+)）/u.exec(view.prompt)?.[1]

    if (requestId !== undefined && view.toolResults.length === 0) {
      works.push({ requestId, step: 'effect' })

      return toolCall('bash', { command: `echo ${requestId} >> ${join(input.root, 'effects')}` })
    }

    if (requestId !== undefined) {
      works.push({ requestId, step: 'answer' })
      await input.beforeAnswer
    }

    return answer('DECISION: noop\nREASON: 変化なし')
  })
  const controller = new AbortController()
  const offsetMs = Date.parse(input.from) - Date.now()
  const running = main({
    dataDir: input.dataDir,
    env: { HOME: input.root },
    stopSignal: controller.signal,
    nowMs: () => {
      return Date.now() + offsetMs
    },
    log: () => {},
    discord: {
      verifyUnit: false,
      loopPollMs: 20,
      loopRunCommand: async () => {
        return {
          exitCode: 0,
          signal: null,
          stdout: '',
          stderr: '',
          stdoutBytes: 0,
          stderrBytes: 0,
          terminationReason: undefined,
          terminationConfirmed: true,
        }
      },
    },
    createChatSession: async (session) => {
      return await openArayaAgentHost({
        ...session,
        dataDir: input.dataDir,
        devRoot: input.root,
        models: models.runtime,
        model: {
          provider: models.model.provider,
          modelId: models.model.id,
          thinkingLevel: 'medium',
        },
        context: BACKGROUND_CONTEXT,
      })
    },
  })
  async function stop() {
    controller.abort('test finished')
    expect(await running).toBe(0)
  }
  onTestFinished(stop)

  return { works, stop }
}

async function patrolStatuses(dataDir: string) {
  return (await readLoopState(dataDir)).injectRequests.map((request) => {
    return request.status
  })
}

type Moment = 'before' | 'running' | 'finished'

// 巡査の作業が始まる前・途中（effect の後）・終わった後のうち、指定の時点で 2 つの file を取り、
// 元の Araya が作業を終えてから、取った file だけで別の Araya を起動する
async function restoreFrom(taken: { state: Moment; agent: Moment }) {
  const root = await mkdtemp(join(tmpdir(), 'araya-hot-loop-'))
  onTestFinished(async () => {
    await removeTempFixture({ root })
  })
  const dataDir = join(root, 'data')
  const restoredDir = join(root, 'restored')
  let stateAfterAgent = ''

  async function take(moment: Moment) {
    if (taken.state === moment) {
      await mkdir(dirname(loopStateFilePath(restoredDir)), { recursive: true })
      await copyFile(loopStateFilePath(dataDir), loopStateFilePath(restoredDir))
    }

    if (taken.agent === moment) {
      await mkdir(join(restoredDir, 'agent'), { recursive: true })
      await takeHotBackup(
        join(dataDir, 'agent', 'agent.sqlite'),
        join(restoredDir, 'agent', 'agent.sqlite'),
      )
      stateAfterAgent = await readFile(loopStateFilePath(dataDir), 'utf8')
    }
  }

  await writeLoopState(dataDir, {
    ...defaultState(),
    settings: { ...defaultSettings(), enabled: true, tickMinutes: 5, goalPatrolMinutes: 60 },
    goals: [
      {
        key: 'docs-upkeep',
        objective: '文書を最新に保つ',
        scope: ['docs'],
        constraints: [],
        status: 'active',
        createdAt: '2026-11-19T00:00:00.000Z',
        updatedAt: '2026-11-19T00:00:00.000Z',
        reviewAt: null,
        lastPatrolAt: null,
      },
    ],
  })
  await take('before')

  const release = Promise.withResolvers<void>()
  const original = await startAraya({
    root,
    dataDir,
    from: '2026-11-19T09:00:00.000Z',
    beforeAnswer: release.promise,
  })
  await waitUntil(() => {
    return original.works.length === 2
  })
  await take('running')
  release.resolve()
  await waitUntil(async () => {
    return (await patrolStatuses(dataDir)).includes('injected')
  })
  await take('finished')
  await original.stop()

  const requestId = original.works[0]?.requestId ?? ''
  expect(original.works).toEqual([
    { requestId, step: 'effect' },
    { requestId, step: 'answer' },
  ])

  return {
    requestId,
    // agent.sqlite を取り終えた時点で、state.json が取った内容から変わっていたか
    stateChanged: stateAfterAgent !== (await readFile(loopStateFilePath(restoredDir), 'utf8')),
    statusesAtRestore: await patrolStatuses(restoredDir),
    restored: await startAraya({ root, dataDir: restoredDir, from: '2026-11-19T09:07:00.000Z' }),
    async waitUntilInjected() {
      await waitUntil(async () => {
        return (await patrolStatuses(restoredDir)).includes('injected')
      })
    },
    // 元の Araya の分も含めて、effect が起きた依頼の ID
    async effects() {
      return (await readFile(join(root, 'effects'), 'utf8')).trimEnd().split('\n')
    },
  }
}

test('作業の途中で取ったバックアップから戻すと、済んだ手順を繰り返さず、続きから終える', async () => {
  const run = await restoreFrom({ state: 'running', agent: 'running' })
  expect(run.statusesAtRestore).toEqual(['pending'])
  await run.waitUntilInjected()
  expect(run.restored.works).toEqual([{ requestId: run.requestId, step: 'answer' }])
  expect(await run.effects()).toEqual([run.requestId])
})

test('state.json を先に取れば、2 つを取る間に作業が終わっても、復元後にやり直さない', async () => {
  const run = await restoreFrom({ state: 'running', agent: 'finished' })
  expect(run.statusesAtRestore).toEqual(['pending'])
  await run.waitUntilInjected()
  expect(run.restored.works).toEqual([])
})

test('agent.sqlite を先に取ると、state.json で終わっている作業が、復元後にまた動く', async () => {
  const run = await restoreFrom({ state: 'finished', agent: 'running' })
  expect(run.statusesAtRestore).toEqual(['injected'])
  await waitUntil(() => {
    return run.restored.works.length > 0
  })
  expect(run.restored.works).toEqual([{ requestId: run.requestId, step: 'answer' }])
})

test('state.json を取った後に始まった作業があると、復元後は同じ Goal の作業が 2 つ動く', async () => {
  const run = await restoreFrom({ state: 'before', agent: 'running' })
  // 作業の開始は先に state.json へ書かれるので、取った後の state.json と比べれば気付ける
  expect(run.stateChanged).toBe(true)
  expect(run.statusesAtRestore).toEqual([])
  await run.waitUntilInjected()
  await waitUntil(() => {
    return run.restored.works.length === 3
  })
  // 元の作業の続きと、依頼の記録がないために新しく始まった作業
  expect(run.restored.works).toContainEqual({ requestId: run.requestId, step: 'answer' })
  const effects = await run.effects()
  expect(effects).toHaveLength(2)
  expect(new Set(effects).size).toBe(2)
})
