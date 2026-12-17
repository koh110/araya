// Paseo agent state 観測 plugin。
// `<paseoDir>/agents/<workspace-dir>/*.json` を read-only に読み、agent ごとの
// lastStatus / requiresAttention / attentionReason を class-neutral な observation section として集計する。
// `attentionReason === 'finished'` は注意不要として扱う。
// agent dir 不在は「空観測」（gap にしない）。予期しない読み取り失敗だけ gap として記録し loop を失敗させない。
// agent の title などの外部 text は state に載せず、summary 行には status と agent label だけを載せる。
// paseoDir は env `ARAYA_PASEO_DIR`（テストは fake dir を指す）で上書きでき、既定は `~/.paseo`。

import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { isoUtc } from '../model.ts'
import { replaceAsciiControlCharacters } from '../../infrastructure/ascii-controls.ts'
import type {
  DiscoveryPlugin,
  PluginContext,
  PluginObservation,
  PluginOccurrenceView,
} from '../plugin.ts'

// target grammar: `<paseoDir>/agents` 直下の workspace dir 名に対する部分一致（例: `araya` →
// `home-koh110-dev-araya`）。path として結合しないため traversal の面を持たせない
const PASEO_TARGET_PATTERN = /^[A-Za-z0-9_.-]{1,120}$/u
const PASEO_FILES_MAX = 200
const PASEO_STATUS_CHARS = 40
const PASEO_REASON_CHARS = 60
const PASEO_LABEL_CHARS = 160
const PASEO_STATUS_SUMMARY_MAX = 8
const PASEO_ATTENTION_LINES_MAX = 6

type PaseoAgentState = {
  // `<workspace-dir>/<file stem>`（uuid 等）。外部 text ではなく label だけを使う
  label: string
  lastStatus: string | null
  requiresAttention: boolean
  attentionReason: string | null
}

export type PaseoAgentData = {
  // target に部分一致した workspace dir 名
  matchedDirs: string[]
  agents: readonly PaseoAgentState[]
  // 読めなかった / 壊れた JSON の数（silent loss を summary 行に出すため）
  skipped: number
  // PASEO_FILES_MAX で頭打ちになり全件を見ていない
  truncated: boolean
  // 空観測の理由（stable な internal text のみ）
  note: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  return typeof error.code === 'string' ? error.code : undefined
}

function sanitizeText(value: unknown, maxChars: number): string | null {
  if (typeof value !== 'string') {
    return null
  }

  const text = replaceAsciiControlCharacters(value).replace(/\s+/gu, ' ').trim().slice(0, maxChars)

  return text === '' ? null : text
}

function resolveAgentsDir(ctx: PluginContext): string {
  const override = sanitizeText(ctx.env?.ARAYA_PASEO_DIR, 400)
  const base = override ?? path.join(sanitizeText(ctx.env?.HOME, 400) ?? os.homedir(), '.paseo')

  return path.join(base, 'agents')
}

async function collectTarget(target: string, ctx: PluginContext): Promise<PaseoAgentData> {
  const agentsDir = resolveAgentsDir(ctx)

  let entries: import('node:fs').Dirent[]
  try {
    entries = await fs.readdir(agentsDir, { withFileTypes: true })
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      // paseo 未導入の環境は「空観測」。precheck を殺さないため gap にしない
      return {
        matchedDirs: [],
        agents: [],
        skipped: 0,
        truncated: false,
        note: 'agent dir が存在しない',
      }
    }

    throw error
  }

  const matchedDirs = entries
    .filter((entry) => {
      return entry.isDirectory() && entry.name.includes(target)
    })
    .map((entry) => {
      return entry.name
    })
    .sort()

  if (matchedDirs.length === 0) {
    return {
      matchedDirs: [],
      agents: [],
      skipped: 0,
      truncated: false,
      note: 'target に一致する agent dir なし',
    }
  }

  const agents: PaseoAgentState[] = []
  let skipped = 0
  let truncated = false
  let read = 0

  for (const dirName of matchedDirs) {
    if (truncated) {
      break
    }

    let files: string[]
    try {
      files = (await fs.readdir(path.join(agentsDir, dirName), { withFileTypes: true }))
        .filter((entry) => {
          return entry.isFile() && entry.name.endsWith('.json')
        })
        .map((entry) => {
          return entry.name
        })
        .sort()
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        continue
      }

      throw error
    }

    for (const fileName of files) {
      if (read >= PASEO_FILES_MAX) {
        truncated = true
        break
      }

      read += 1
      const filePath = path.join(agentsDir, dirName, fileName)

      let parsed: unknown
      try {
        parsed = JSON.parse(await fs.readFile(filePath, 'utf8'))
      } catch {
        // 壊れた 1 file が collect 全体を落とさないよう skip として数えるだけ
        skipped += 1
        continue
      }

      if (!isRecord(parsed)) {
        skipped += 1
        continue
      }

      agents.push({
        label: `${dirName}/${fileName.replace(/\.json$/u, '')}`.slice(0, PASEO_LABEL_CHARS),
        lastStatus: sanitizeText(parsed.lastStatus, PASEO_STATUS_CHARS),
        requiresAttention: parsed.requiresAttention === true,
        attentionReason: sanitizeText(parsed.attentionReason, PASEO_REASON_CHARS),
      })
    }
  }

  agents.sort((left, right) => {
    return left.label.localeCompare(right.label)
  })

  return { matchedDirs, agents, skipped, truncated, note: null }
}

// fingerprint は「agent label・lastStatus・requiresAttention・attentionReason・skip/truncated 数」だけ。
// title などの外部 text は入れない（title の変更だけで「変化あり」にならない。precheck 経路を reuse する）
function agentFingerprint(target: string, data: PaseoAgentData): string {
  const sorted = [...data.agents]
    .map((agent) => {
      return `${agent.label}|${agent.lastStatus ?? ''}|${agent.requiresAttention ? '1' : '0'}|${agent.attentionReason ?? ''}`
    })
    .sort()
    .join('\n')
  const raw =
    `paseo:${target}:${data.matchedDirs.join(',')}:${sorted}` +
    `:skipped=${data.skipped}:truncated=${data.truncated ? '1' : '0'}:note=${data.note ?? ''}`

  return createHash('sha256').update(raw).digest('hex').slice(0, 16)
}

// `attentionReason === 'finished'` は注意不要（finish 通知は正常終了のしるし）
function needsAttention(agent: PaseoAgentState): boolean {
  return agent.requiresAttention && agent.attentionReason !== 'finished'
}

function agentSummaryLines(target: string, data: PaseoAgentData): string[] {
  const statusCounts = new Map<string, number>()

  for (const agent of data.agents) {
    const status = agent.lastStatus ?? 'unknown'
    statusCounts.set(status, (statusCounts.get(status) ?? 0) + 1)
  }

  const summary = [...statusCounts.entries()]
    .sort((left, right) => {
      return right[1] - left[1] || left[0].localeCompare(right[0])
    })
    .slice(0, PASEO_STATUS_SUMMARY_MAX)
    .map(([status, count]) => {
      return `${status} ${count}`
    })
    .join(', ')
  const attention = data.agents.filter(needsAttention)
  const lines = [
    `agents ${data.agents.length}${summary === '' ? '' : `: ${summary}`}, requiresAttention ${attention.length}` +
      (data.truncated ? `（file 上限 ${PASEO_FILES_MAX} で頭打ち）` : '') +
      (data.skipped > 0 ? `（読めない file ${data.skipped}）` : '') +
      (data.note === null ? '' : `（${data.note}）`),
  ]

  for (const agent of attention.slice(0, PASEO_ATTENTION_LINES_MAX)) {
    lines.push(
      `- ${agent.label}: ${agent.lastStatus ?? 'unknown'}${agent.attentionReason === null ? '' : ` (${agent.attentionReason})`}`,
    )
  }

  if (attention.length > PASEO_ATTENTION_LINES_MAX) {
    lines.push(`- …他 ${attention.length - PASEO_ATTENTION_LINES_MAX} agent が attention 状態`)
  }

  return lines
}

export function paseoDiscoveryPlugin(): DiscoveryPlugin<PaseoAgentData> {
  return {
    id: 'paseo',
    maxTargets: 4,
    acceptsTarget(target) {
      return PASEO_TARGET_PATTERN.test(target)
    },
    secretValues: () => {
      return []
    },
    async collect(targets, ctx) {
      const observations: PluginObservation<PaseoAgentData>[] = []

      for (const target of targets) {
        try {
          const data = await collectTarget(target, ctx)
          observations.push({ target, fingerprint: agentFingerprint(target, data), gaps: [], data })
        } catch (error) {
          // dir 不在は空観測として上の path を通るため、ここは予期しない失敗だけ
          const message = error instanceof Error ? error.message : String(error)
          observations.push({
            target,
            fingerprint: null,
            gaps: [`paseo: ${target}: ${message.replace(/\s+/gu, ' ').trim().slice(0, 200)}`],
          })
        }
      }

      return observations
    },
    assemble(occurrenceKey, observations, ctx) {
      const sections = observations.flatMap((entry) => {
        return entry.data === undefined
          ? []
          : [
              {
                section: `paseo agents (${entry.target})`,
                lines: agentSummaryLines(entry.target, entry.data),
              },
            ]
      })

      // 全 target が観測不能の occurrence は view を出さず、fingerprint・gap だけ lifecycle に出す
      if (sections.length === 0) {
        return null
      }

      const view: PluginOccurrenceView = {
        observation: {
          collectedAt:
            observations.find((entry) => {
              return entry.observedAt !== undefined
            })?.observedAt ?? isoUtc(ctx.nowMs()),
          repos: [],
          sections,
        },
        snapshot: null,
      }

      return view
    },
  }
}
