// Discovery plugin contract（docs/spec/discovery-plugin-boundary.md 実装順 1）。
// core（tick・model・store）は class 固有 client を import しない。plugin は scope grammar
// `<pluginId>:<target>` から自分の target を選び、class 固有の観測を fingerprint・gap へ落として返す。
// fingerprint・gap・precheck・gate が core の lifecycle。class 固有 payload（data）は core が解釈せず
// plugin の assemble へ渡すだけ（opaque な受け渡し）。
// prompt・evidence snapshot への occurrence view 変換は assemble が持つ。snapshot/prompt の class 中立
// 迁移は実装順 2。それまで view を持たない plugin の観測は fingerprint・gap だけ lifecycle に出す。

import type { HootObservationSnapshot } from './model.ts'
import type { HootObservation } from './observe.ts'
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
  target: string
  // 実際の観測時刻。assemble 時刻とは異なる場合がある
  observedAt?: string
  // precheck の根拠。観測が壊れた target は null（常に「変化あり」側へ倒す）
  fingerprint: string | null
  gaps: string[]
  // class 固有 payload。core は解釈せず assemble へ渡すだけ
  data?: TData
}

// plugin が occurrence ごとに prompt・state へ渡す evidence view。
// 実装順 2 まで observation・snapshot は GitHub の形のままである（境界 doc の残存結合）
export type PluginOccurrenceView = {
  observation: HootObservation
  snapshot: HootObservationSnapshot | null
}

export type DiscoveryPlugin<TData = unknown> = {
  // scope grammar の pluginId と一致させる
  id: string
  // 1 occurrence で collect する target 上限
  maxTargets: number
  // class 固有の target grammar。core はこの判定を maxTargets 適用より前に行う
  acceptsTarget(target: string): boolean
  // plugin が利用する秘密値。core は失敗/gap の redaction のみに使い、保存しない
  secretValues(ctx: PluginContext): readonly string[]
  collect(targets: readonly string[], ctx: PluginContext): Promise<PluginObservation<TData>[]>
  assemble(
    occurrenceKey: string,
    observations: readonly PluginObservation<TData>[],
    ctx: PluginContext,
  ): PluginOccurrenceView | null
}

export type AnyDiscoveryPlugin = DiscoveryPlugin<any>

export type PluginRun = {
  plugin: AnyDiscoveryPlugin
  targets: readonly string[]
  observations: PluginObservation<any>[]
}
