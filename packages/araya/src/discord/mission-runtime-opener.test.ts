import assert from 'node:assert/strict'
import { access, mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, test, vi } from 'vite-plus/test'
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai'

import { createMissionRuntimeOpener } from './mission-runtime-opener.ts'

const NOW = '2026-12-22T12:00:00.000Z'

function makeModels() {
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] })
  faux.setResponses(
    Array.from({ length: 10 }, () => {
      return fauxAssistantMessage('P1 answer')
    }),
  )
  const models = createModels()
  models.setProvider(faux.provider)
  return { models, provider: faux.models[0].provider }
}

describe('createMissionRuntimeOpener', () => {
  it('faux model で runtime を開き、session を作って resolve できる', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'araya-mission-opener-'))
    const opener = createMissionRuntimeOpener({
      env: {},
      resolveModel: async () => {
        const { models, provider } = makeModels()
        return { models, model: { provider, modelId: 'faux-1' } }
      },
    })
    const opened = await opener({
      dataDir: dir,
      nowMs: () => {
        return Date.parse(NOW)
      },
    })
    assert.notEqual(opened, null)
    try {
      const ref = await opened?.port.createSession('mission-1')
      assert.equal(typeof ref, 'string')
      assert.equal(await opened?.port.resolveSession('mission-1'), ref)
    } finally {
      await opened?.close()
    }
  })

  it('model が解決できなければ null を返す', async () => {
    const opener = createMissionRuntimeOpener({
      env: {},
      resolveModel: async () => {
        return null
      },
    })
    assert.equal(
      await opener({
        dataDir: await mkdtemp(join(tmpdir(), 'araya-mission-opener-')),
        nowMs: () => {
          return Date.parse(NOW)
        },
      }),
      null,
    )
  })
})

async function openWithTool(env: Record<string, string>, command: string) {
  const dir = await mkdtemp(join(tmpdir(), 'araya-mission-tool-'))
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] })
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('bash', { command }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(`調査結果 ${env.EXAMPLE_API_TOKEN ?? ''}`),
  ])
  const models = createModels()
  models.setProvider(faux.provider)
  const open = createMissionRuntimeOpener({
    env: { ARAYA_DEV_ROOT: dir, ...env },
    resolveModel: async () => {
      return { models, model: { provider: faux.models[0].provider, modelId: 'faux-1' } }
    },
  })
  const runtime = await open({ dataDir: dir, nowMs: Date.now })
  if (runtime === null) {
    throw new Error('runtime unavailable')
  }
  const ref = await runtime.port.createSession('mission-1')
  await runtime.port.submit({ runtimeRef: ref, requestId: 'req-1', content: '調査' })
  return { dir, ref, runtime }
}

test('mission runtime: dev root で bash を実行し、bot token を渡さず、回答の秘密値を伏せる', async () => {
  vi.stubEnv('ARAYA_DISCORD_BOT_TOKEN', 'example-bot-token-value')
  const { dir, ref, runtime } = await openWithTool(
    { EXAMPLE_API_TOKEN: 'example-secret-value' },
    'echo "token=$ARAYA_DISCORD_BOT_TOKEN" > out.txt',
  )
  try {
    await vi.waitFor(async () => {
      const outcome = await runtime.port.reconcile({ runtimeRef: ref, requestId: 'req-1' })
      expect(outcome.kind).toBe('settled')
    })

    expect(await readFile(join(dir, 'out.txt'), 'utf8')).toBe('token=\n')
    const answer = await runtime.port.answer?.({ runtimeRef: ref, requestId: 'req-1' })
    expect(answer).toContain('調査結果')
    expect(answer).not.toContain('example-secret-value')
  } finally {
    vi.unstubAllEnvs()
    await runtime.close()
  }
})

test('mission runtime: stop は実行中の bash を中断する', async () => {
  const { dir, ref, runtime } = await openWithTool({}, 'touch started; sleep 3; touch finished')
  try {
    await vi.waitFor(async () => {
      await access(join(dir, 'started'))
    })

    expect(await runtime.port.stop({ runtimeRef: ref })).toBe('stopped')

    await new Promise((resolve) => {
      setTimeout(resolve, 3500)
    })
    await expect(access(join(dir, 'finished'))).rejects.toThrow()
  } finally {
    await runtime.close()
  }
}, 20_000)
