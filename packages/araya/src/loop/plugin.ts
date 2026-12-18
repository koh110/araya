// Discovery plugin contract（docs/spec/discovery-plugin-boundary.md 実装順 1）。
// core（tick・model・store）は class 固有 client を import しない。plugin は scope grammar
// `<pluginId>:<target>` から自分の target を選び、class 固有の観測を fingerprint・gap へ落として返す。
// fingerprint・gap・precheck・gate が core の lifecycle。class 固有 payload（data）は core が解釈せず
// plugin の assemble へ渡すだけ（opaque な受け渡し）。
// prompt・evidence snapshot への occurrence view 変換は assemble が持つ。snapshot/prompt の class 中立
// 迁移は実装順 2。それまで view を持たない plugin の観測は fingerprint・gap だけ lifecycle に出す。

import type { LoopObservationSnapshot } from './model.ts'
import type { LoopObservation } from './observe.ts'
import type { runBoundedCommand } from '../infrastructure/process.ts'

export type PluginContext = {
  cwd: string
  env?: Readonly<Record<string, string | undefined>>
  nowMs: () => number
  runCommand?: typeof runBoundedCommand
  timeoutMs?: number
}

export type PluginObservation<TData = unknown> = {
  // plugin の scope から解決された class 固有 target（github class では owner/repo）
  readonly target: string
  // 実際の観測時刻。assemble 時刻とは異なる場合がある
  readonly observedAt?: string
  // precheck の根拠。観測が壊れた target は null（常に「変化あり」側へ倒す）
  readonly fingerprint: string | null
  // core が host-owned copy を assemble に渡す。runtime でも immutable に保つ
  readonly gaps: readonly string[]
  // class 固有 payload。core は解釈せず assemble へ渡すだけ
  readonly data?: TData
}

// plugin が occurrence ごとに prompt・state へ渡す evidence view。
// 実装順 2 まで observation・snapshot は GitHub の形のままである（境界 doc の残存結合）
export type PluginOccurrenceView = {
  observation: LoopObservation
  snapshot: LoopObservationSnapshot | null
}

export type DiscoveryPlugin<TData = unknown> = {
  // scope grammar の pluginId と一致させる
  id: string
  // 1 occurrence で collect する target 上限
  maxTargets: number
  // class 固有の target grammar。core はこの判定を maxTargets 適用より前に行う
  acceptsTarget(target: string): boolean
  // plugin が利用する秘密値。core は plugin 出力の redaction に使い、値自体は保存しない
  secretValues(ctx: PluginContext): readonly string[]
  collect(targets: readonly string[], ctx: PluginContext): Promise<PluginObservation<TData>[]>
  // assemble は副作用なしの決定的変換とし、occurrence 内で secret 集合が増えた場合の再評価を許容する
  assemble(
    occurrenceKey: string,
    observations: readonly PluginObservation<TData>[],
    ctx: PluginContext,
  ): PluginOccurrenceView | null
}

export type AnyDiscoveryPlugin = DiscoveryPlugin<unknown>

export type PluginRun = {
  readonly plugin: AnyDiscoveryPlugin
  readonly pluginId: string
  // collect と assemble の境界をまたいで保持し、後段で secretValues が変わっても redaction を維持する
  readonly redactionSecrets: readonly string[]
  // target と結び付かない plugin failure（例: identity / 空 target の assemble）
  readonly pluginGaps: readonly string[]
  readonly skipAssembly: boolean
  // この occurrence で collect した対象
  readonly targets: readonly string[]
  readonly observations: readonly PluginObservation<unknown>[]
  // plugin が受理したが maxTargets により collect しなかった対象
  readonly unobservedTargets: readonly string[]
}
