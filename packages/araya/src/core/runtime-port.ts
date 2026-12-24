// Runtime port: Core が Pi Durable の native session へ直接 dispatch するための最小境界。
// Main を仲介しない。SDK の具体型は adapter 側に閉じ込め、Core は opaque な参照だけを扱う。

import type { ReconcileOutcome } from './mission.ts'

// Runtime 側の session を指す不透明参照。Core は中身を解釈しない
export type RuntimeRef = string

// 観測の続きを取るための不透明 cursor。Core は中身を解釈しない
export type OpaqueCursor = string

export type SubmitOutcome =
  | { kind: 'accepted'; runtimeRef: RuntimeRef }
  | { kind: 'rejected'; reason: string }
  | { kind: 'unknown' }

export type Observation = {
  // 受付済みかどうか。未受付なら reconcile で unknown 扱いにする
  accepted: boolean
  // settled なら完了時刻。未 settled なら null
  settledAt: string | null
  // 観測した entry の数（bounded projection 用）
  entryCount: number
  cursor: OpaqueCursor | null
}

export type RuntimePort = {
  // Mission 専用の独立 session を作成する。Main の session は使わない
  createSession(missionId: string): Promise<RuntimeRef>
  // 既存 session を解決する。無ければ undefined
  resolveSession(missionId: string): Promise<RuntimeRef | undefined>
  // 固定 request ID で直接 submit する。受付成功は任務完了ではない
  submit(input: {
    runtimeRef: RuntimeRef
    requestId: string
    content: string
  }): Promise<SubmitOutcome>
  // 受付 receipt を照合する。受付後切断・再起動後の照合に使う
  reconcile(input: { runtimeRef: RuntimeRef; requestId: string }): Promise<ReconcileOutcome>
  // settled になった request の回答本文。通知に使う。無ければ undefined
  answer?(input: { runtimeRef: RuntimeRef; requestId: string }): Promise<string | undefined>
  // session の実行を停止する。停止を確認できた場合だけ stopped。照合の待機をやめることとは別
  stop(input: { runtimeRef: RuntimeRef }): Promise<'stopped' | 'unknown'>
  // bounded な観測を取得する。cursor があれば続きから読む
  observe(input: { runtimeRef: RuntimeRef; cursor?: OpaqueCursor }): Promise<Observation>
}
