// GitHub class の DiscoveryPlugin adapter（docs/spec/discovery-plugin-boundary.md 実装順 1）。
// 観測実装（observe.ts）と snapshot reduce（observationSnapshotOf）は変更しない。この adapter は
// contract への適合（target・fingerprint・gap への落し込み）と legacy occurrence view の組み立てだけを持つ。
// 観測の挙動（fingerprint・snapshot の中身・gap text）は retrofit 前の safeObserve →
// collectGitHubObservations 経路と同じであることが合格条件（既存 test がそのまま通る）。
//
// scope grammar 拡張: target は `owner/repo` に加え `owner/*` wildcard も受理する。wildcard は
// `gh repo list <owner>` で展開し（archived を除き repo 名昇順・決定的）、明示指定 repo を優先して
// 残り枠まで採用する。展開失敗・truncation は既存 gap 形式で記録し、観測全体は失敗させない。

import { createHash } from 'node:crypto'

import {
  OBSERVATION_ERROR_CHARS,
  OBSERVATION_REPOS_MAX,
  OBSERVATION_TIMEOUT_MS,
  collectGitHubObservations,
  isObservationRepo,
  isObservationWildcardRepo,
  observationSnapshotOf,
  type LoopObservation,
  type LoopRepoObservation,
  type ObservationDependencies,
} from '../observe.ts'
import { isoUtc } from '../model.ts'
import { runBoundedCommand } from '../../infrastructure/process.ts'
import type { DiscoveryPlugin, PluginContext, PluginObservation } from '../plugin.ts'

// `owner/*` の展開に使う gh repo list の cap。観測上限（OBSERVATION_REPOS_MAX）と同数にする
// （明示指定を優先した残り枠までしか採用しないので、それ分以上は取らない）
const REPO_LIST_LIMIT = OBSERVATION_REPOS_MAX
// gh repo list の name に受理する文字（observe.ts の REPO_PATTERN の repo 名部と同じ）
const REPO_NAME_PATTERN = /^[A-Za-z0-9_.-]+$/u
// gh repo list の stdout 上限（observe.ts の repo 観測と同じ 256KB）
const REPO_LIST_STDOUT_LIMIT_BYTES = 256 * 1024
// wildcard 1 target に添付できる gap の上限（展開 gap + repo 別 gap）
const WILDCARD_GAPS_MAX = 16

// wildcard 展開前の target（`owner/*`）は data に展開済み repo observation の配列を載せる。
// core は data を解釈しないので、assemble だけが両形を読む
export type GitHubPluginData = LoopRepoObservation | readonly LoopRepoObservation[]

type WildcardExpansion = {
  target: string
  owner: string
  // 採用した実 repo（決定的: owner 配下の repo 名昇順・明示指定を優先した残り枠まで）
  repos: string[]
  // 展開そのものの失敗・cap 到達の gap（展開失敗でも観測全体は失敗させない）
  gaps: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function gapText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)

  return message.slice(0, OBSERVATION_ERROR_CHARS)
}

// 展開済み repo の fingerprint から wildcard target 用の決定的 fingerprint を作る。
// どれか 1 つでも null（観測壊れ）なら null に倒す（precheck を「変化あり」側に）
function aggregateFingerprint(parts: readonly (string | null)[]): string | null {
  if (
    parts.length === 0 ||
    parts.some((part) => {
      return part === null
    })
  ) {
    return null
  }

  return createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 16)
}

function wildcardOwnerOf(target: string): string {
  return target.slice(0, -'/*'.length)
}

// `gh repo list <owner>` から観測する repo 名を決定的に返す（archived を除き、名前昇順・dedupe）。
// 失敗は例外（呼び出し側が gap に落として観測を継続する）。isPrivate は filter しない
async function listOwnerRepoNames(owner: string, deps: ObservationDependencies): Promise<string[]> {
  const runCommand = deps.runCommand ?? runBoundedCommand
  const result = await runCommand(
    'gh',
    [
      'repo',
      'list',
      owner,
      '--limit',
      String(REPO_LIST_LIMIT),
      '--json',
      'name,isPrivate,archivedAt',
    ],
    {
      cwd: deps.cwd,
      env: deps.env,
      timeoutMs: deps.timeoutMs ?? OBSERVATION_TIMEOUT_MS,
      stdout: { mode: 'tail', limitBytes: REPO_LIST_STDOUT_LIMIT_BYTES },
    },
  )

  if (result.exitCode !== 0) {
    throw new Error(
      `gh repo list ${owner}: exit ${result.exitCode ?? 'null'}${result.terminationReason ? ` (${result.terminationReason})` : ''} ${result.stderr.split(/\r?\n/u)[0] ?? ''}`.slice(
        0,
        OBSERVATION_ERROR_CHARS,
      ),
    )
  }

  let parsed: unknown

  try {
    parsed = JSON.parse(result.stdout)
  } catch {
    throw new Error(`gh repo list ${owner}: output is not valid JSON`)
  }

  if (!Array.isArray(parsed)) {
    throw new Error(`gh repo list ${owner}: output is not a list`)
  }

  const names = new Set<string>()

  for (const entry of parsed) {
    // archived repo は観測しない（archivedAt が non-null）。name が grammar 外は黙って捨てる
    if (
      isRecord(entry) &&
      typeof entry.name === 'string' &&
      REPO_NAME_PATTERN.test(entry.name) &&
      entry.archivedAt === null
    ) {
      names.add(entry.name)
    }
  }

  return [...names].sort()
}

// wildcard target を実 repo に展開する。明示指定 target を確保した後の残り枠まで採用し、
// 超過分は truncation gap として記録する（truncate しても観測は継続する）
async function expandWildcardTargets(
  targets: readonly string[],
  explicitTargets: readonly string[],
  ctx: PluginContext,
): Promise<WildcardExpansion[]> {
  const deps: ObservationDependencies = {
    cwd: ctx.cwd,
    env: ctx.env,
    nowMs: ctx.nowMs,
    runCommand: ctx.runCommand,
    timeoutMs: ctx.timeoutMs,
  }
  const seen = new Set<string>(explicitTargets)
  let remaining = OBSERVATION_REPOS_MAX - seen.size
  const expansions: WildcardExpansion[] = []

  for (const target of targets) {
    const owner = wildcardOwnerOf(target)
    const gaps: string[] = []
    const repos: string[] = []

    try {
      const listed = await listOwnerRepoNames(owner, deps)

      for (const name of listed) {
        const repo = `${owner}/${name}`

        // 明示指定・他 wildcard との重複はスキップ（枠も消費しない）
        if (seen.has(repo)) {
          continue
        }

        if (repos.length >= remaining) {
          gaps.push(
            `expansion truncated: ${owner}/* has ${listed.length} repos but the observation cap (${OBSERVATION_REPOS_MAX}) is reached`,
          )
          break
        }

        seen.add(repo)
        repos.push(repo)
      }

      remaining -= repos.length
    } catch (error) {
      // 展開失敗は gap だけ。この target の repo は無くしても観測全体は失敗させない
      gaps.push(`expansion failed: ${gapText(error)}`)
    }

    expansions.push({ target, owner, repos, gaps })
  }

  return expansions
}

export function githubDiscoveryPlugin(): DiscoveryPlugin<GitHubPluginData> {
  return {
    id: 'github',
    maxTargets: OBSERVATION_REPOS_MAX,
    acceptsTarget(target: string): boolean {
      // wildcard は `owner/*` だけ受理（`a/b/c`・`owner/**`・`*/repo` は受理しない）
      return isObservationRepo(target) || isObservationWildcardRepo(target)
    },
    secretValues: () => {
      return []
    },
    async collect(targets, ctx) {
      // grammar 上は通るが repo / wildcard 形でない target は retrofit 前と同じ扱い（観測対象にしない）。
      // observeRepo 側の invalid repo gap を経由させないことで、既存の無視挙動を保つ
      const validTargets = targets.filter((target) => {
        return isObservationRepo(target) || isObservationWildcardRepo(target)
      })

      if (validTargets.length === 0) {
        return []
      }

      const explicitTargets = validTargets.filter(isObservationRepo)
      const wildcardTargets = validTargets.filter(isObservationWildcardRepo)
      // wildcard は target 順（tick 由来の sorted target）で展開し、採用 repo は名前昇順で決定的
      const expansions = await expandWildcardTargets(wildcardTargets, explicitTargets, ctx)

      // 実 repo 一覧: 明示指定を先に、続きに wildcard 採用分。dedupe して collectGitHubObservations に 1 回渡す
      const finalRepos: string[] = []

      for (const repo of [
        ...explicitTargets,
        ...expansions.flatMap((plan) => {
          return plan.repos
        }),
      ]) {
        if (!finalRepos.includes(repo)) {
          finalRepos.push(repo)
        }
      }

      const collected = await collectGitHubObservations(finalRepos, {
        cwd: ctx.cwd,
        env: ctx.env,
        nowMs: ctx.nowMs,
        runCommand: ctx.runCommand,
        timeoutMs: ctx.timeoutMs,
      })
      const observationOf = new Map(
        collected.repos.map((obs) => {
          return [obs.repo, obs]
        }),
      )
      const result: PluginObservation<GitHubPluginData>[] = []

      // 明示指定 target は retrofit 前と同じ 1 target 1 observation（data は単一 repo observation）
      for (const target of explicitTargets) {
        const obs = observationOf.get(target)

        if (obs !== undefined) {
          result.push({
            target,
            observedAt: collected.collectedAt,
            fingerprint: obs.fingerprint,
            gaps: [...obs.gaps],
            data: obs,
          })
        }
      }

      for (const plan of expansions) {
        const gaps = [...plan.gaps]
        const parts: (string | null)[] = []
        const repos: LoopRepoObservation[] = []

        for (const repo of plan.repos) {
          const obs = observationOf.get(repo)

          if (obs === undefined) {
            continue
          }

          repos.push(obs)
          parts.push(obs.fingerprint)

          if (obs.gaps.length > 0) {
            gaps.push(`${repo}: ${obs.gaps.join(' / ').slice(0, OBSERVATION_ERROR_CHARS)}`)
          }
        }

        result.push({
          target: plan.target,
          observedAt: collected.collectedAt,
          // fingerprint は展開済み repo の fingerprint の集約（壊れ repo が 1 つでもあれば null）
          fingerprint: aggregateFingerprint(parts),
          gaps: gaps.slice(0, WILDCARD_GAPS_MAX),
          data: repos,
        })
      }

      return result
    },
    assemble(occurrenceKey, observations, ctx) {
      // wildcard target は data が配列（展開済み repo observation）。明示指定は単一 observation
      const repos = observations.flatMap((entry) => {
        const data = entry.data

        if (data === undefined) {
          return []
        }

        return Array.isArray(data) ? [...data] : [data]
      })

      if (repos.length === 0) {
        return null
      }

      const observation: LoopObservation = {
        collectedAt:
          observations.find((entry) => {
            return entry.observedAt !== undefined
          })?.observedAt ?? isoUtc(ctx.nowMs()),
        repos,
      }

      return { observation, snapshot: observationSnapshotOf(occurrenceKey, observation) }
    },
  }
}
