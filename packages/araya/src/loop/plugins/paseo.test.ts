// Paseo agent 状態観測 plugin（paseo）の unit test。
// 対象: `<paseoDir>/agents` 配下の agent state 集計と summary、fingerprint の安定性、
// attentionReason=finished を attention に数えないこと、外部 text を載せないこと。
// 失敗系（壊れた JSON・agent dir 不在・予期しない読み取り失敗）は gap / skip として
// 吸収し、collect は失敗させない。実 ~/.paseo には触れず fake dir だけで完結する。

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vite-plus/test'

import { paseoDiscoveryPlugin } from './paseo.ts'
import type { PluginContext } from '../plugin.ts'

function pluginCtx(overrides?: Partial<PluginContext>): PluginContext {
  return {
    cwd: '/tmp',
    env: {},
    nowMs: () => {
      return new Date('2026-12-01T09:00:00.000Z').getTime()
    },
    timeoutMs: 5_000,
    ...overrides,
  }
}

type PaseoAgentDataView = {
  matchedDirs: string[]
  agents: unknown[]
  skipped: number
  note: string | null
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((item): item is string => {
      return typeof item === 'string'
    })
  )
}

function isPaseoAgentDataView(value: unknown): value is PaseoAgentDataView {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  return (
    'matchedDirs' in value &&
    isStringArray(value.matchedDirs) &&
    'agents' in value &&
    Array.isArray(value.agents) &&
    'skipped' in value &&
    typeof value.skipped === 'number' &&
    'note' in value &&
    (typeof value.note === 'string' || value.note === null)
  )
}

function paseoAgentDataView(value: unknown): PaseoAgentDataView {
  if (!isPaseoAgentDataView(value)) throw new Error('Paseo plugin data has an invalid shape')
  return value
}

async function makeTmpDir(prefix: string): Promise<string> {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)))
}

async function writeAgentFile(
  paseoDir: string,
  workspaceDir: string,
  fileName: string,
  record: unknown,
) {
  const dir = path.join(paseoDir, 'agents', workspaceDir)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, fileName), JSON.stringify(record), 'utf8')
}

test('paseo: agent state を集計し attentionReason=finished は attention 扱いしない', async () => {
  const paseoDir = await makeTmpDir('araya-paseo-test-')
  await writeAgentFile(paseoDir, 'home-dev-araya', 'agent-a.json', {
    title: 'untrusted title should not appear',
    lastStatus: 'running',
    requiresAttention: false,
    attentionReason: null,
  })
  await writeAgentFile(paseoDir, 'home-dev-araya', 'agent-b.json', {
    lastStatus: 'waiting',
    requiresAttention: true,
    attentionReason: 'question',
  })
  await writeAgentFile(paseoDir, 'home-dev-other', 'agent-c.json', {
    lastStatus: 'done',
    requiresAttention: true,
    attentionReason: 'finished',
  })

  const plugin = paseoDiscoveryPlugin()
  assert.equal(plugin.acceptsTarget('araya'), true)
  assert.equal(plugin.acceptsTarget('../escape'), false)

  const observations = await plugin.collect(
    ['araya'],
    pluginCtx({
      env: { ARAYA_PASEO_DIR: paseoDir },
    }),
  )
  const data = paseoAgentDataView(observations[0]?.data)
  assert.equal(observations[0]?.fingerprint === null, false)
  assert.equal(data.matchedDirs.length, 1)
  assert.equal(data.agents.length, 2)
  assert.equal(data.skipped, 0)

  const view = plugin.assemble('occ-3', observations, pluginCtx())
  const section = view?.observation.sections?.[0]
  assert.ok(section !== undefined)
  assert.equal(section.section, 'paseo agents (araya)')
  // requiresAttention 2 件のうち finished は Attention 行に出さず 1 件だけ載る
  assert.match(section.lines[0] ?? '', /agents 2: running 1, waiting 1, requiresAttention 1/u)
  assert.match(section.lines.join('\n'), /home-dev-araya\/agent-b: waiting \(question\)/u)
  assert.equal(section.lines.join('\n').includes('finished'), false)
  // 外部 text（title）は summary に載せない
  assert.equal(section.lines.join('\n').includes('untrusted title'), false)

  // 同一 state なら fingerprint 一致（precheck 経路を reuse）
  const again = await plugin.collect(['araya'], pluginCtx({ env: { ARAYA_PASEO_DIR: paseoDir } }))
  assert.equal(again[0]?.fingerprint, observations[0]?.fingerprint)
})

test('paseo: 壊れた JSON は skip として数え、collect は成功する', async () => {
  const paseoDir = await makeTmpDir('araya-paseo-test-')
  await writeAgentFile(paseoDir, 'dev-araya', 'ok.json', { lastStatus: 'idle' })
  await fs.writeFile(path.join(paseoDir, 'agents', 'dev-araya', 'bad.json'), '{{{', 'utf8')

  const plugin = paseoDiscoveryPlugin()
  const observations = await plugin.collect(
    ['araya'],
    pluginCtx({ env: { ARAYA_PASEO_DIR: paseoDir } }),
  )
  const data = paseoAgentDataView(observations[0]?.data)

  assert.notEqual(observations[0]?.fingerprint, null)
  assert.deepEqual(observations[0]?.gaps, [])
  assert.equal(data.agents.length, 1)
  assert.equal(data.skipped, 1)
  const view = plugin.assemble('occ-4', observations, pluginCtx())
  assert.match(view?.observation.sections?.[0]?.lines[0] ?? '', /読めない file 1/u)
})

test('paseo: agent dir 不在は空観測（gap にしない・fingerprint は安定）', async () => {
  const paseoDir = await makeTmpDir('araya-paseo-test-')
  const plugin = paseoDiscoveryPlugin()
  const observations = await plugin.collect(
    ['araya'],
    pluginCtx({ env: { ARAYA_PASEO_DIR: paseoDir } }),
  )
  const data = paseoAgentDataView(observations[0]?.data)

  assert.deepEqual(observations[0]?.gaps, [])
  assert.equal(data.agents.length, 0)
  assert.match(data.note ?? '', /agent dir/u)
  const again = await plugin.collect(['araya'], pluginCtx({ env: { ARAYA_PASEO_DIR: paseoDir } }))
  assert.equal(again[0]?.fingerprint, observations[0]?.fingerprint)
})

test('paseo: dir 読み取りの予期しない失敗は gap + null fingerprint（loop は失敗しない）', async () => {
  const root = await makeTmpDir('araya-paseo-test-')
  // `agents` が file だと readdir は ENOTDIR を投げる（ENOENT ではない）
  await fs.writeFile(path.join(root, 'agents'), 'not a dir', 'utf8')

  const plugin = paseoDiscoveryPlugin()
  const observations = await plugin.collect(
    ['araya'],
    pluginCtx({ env: { ARAYA_PASEO_DIR: root } }),
  )

  assert.equal(observations[0]?.fingerprint, null)
  assert.equal(observations[0]?.gaps.length, 1)
  assert.equal(plugin.assemble('occ-5', observations, pluginCtx()), null)
})
