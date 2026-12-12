// GitHub class の DiscoveryPlugin adapter（docs/spec/discovery-plugin-boundary.md 実装順 1）。
// 観測実装（observe.ts）と snapshot reduce（observationSnapshotOf）は変更しない。この adapter は
// contract への適合（target・fingerprint・gap への落し込み）と legacy occurrence view の組み立てだけを持つ。
// 観測の挙動（fingerprint・snapshot の中身・gap text）は retrofit 前の safeObserve →
// collectGitHubObservations 経路と同じであることが合格条件（既存 test がそのまま通る）。

import {
  OBSERVATION_REPOS_MAX,
  collectGitHubObservations,
  isObservationRepo,
  observationSnapshotOf,
  type LoopObservation,
  type LoopRepoObservation,
} from '../observe.ts'
import { isoUtc } from '../model.ts'
import type { DiscoveryPlugin } from '../plugin.ts'

export function githubDiscoveryPlugin(): DiscoveryPlugin<LoopRepoObservation> {
  return {
    id: 'github',
    maxTargets: OBSERVATION_REPOS_MAX,
    acceptsTarget: isObservationRepo,
    secretValues: () => [],
    async collect(targets, ctx) {
      // grammar 上は通るが repo 形でない target は retrofit 前と同じ扱い（観測対象にしない）。
      // observeRepo 側の invalid repo gap を経由させないことで、既存の無視挙動を保つ
      const repos = targets.filter(isObservationRepo)
      const collected = await collectGitHubObservations(repos, {
        cwd: ctx.cwd,
        env: ctx.env,
        nowMs: ctx.nowMs,
        runCommand: ctx.runCommand,
        timeoutMs: ctx.timeoutMs,
      })

      return collected.repos.map((repo) => {
        return {
          target: repo.repo,
          observedAt: collected.collectedAt,
          fingerprint: repo.fingerprint,
          gaps: [...repo.gaps],
          data: repo,
        }
      })
    },
    assemble(occurrenceKey, observations, ctx) {
      const repos = observations.flatMap((entry) => {
        return entry.data === undefined ? [] : [entry.data]
      })

      if (repos.length === 0) {
        return null
      }

      const observation: LoopObservation = {
        collectedAt:
          observations.find((entry) => entry.observedAt !== undefined)?.observedAt ??
          isoUtc(ctx.nowMs()),
        repos,
      }

      return { observation, snapshot: observationSnapshotOf(occurrenceKey, observation) }
    },
  }
}
