// HOOT の host 側 assembly（本体側）。
//
// main session が本体で、Discord・Paseo・CLI はすべてその写し。HOOT loop は viewer を
// 知らない: 判断は `session`（hootDecide）で行い、通知・dispatch は `inject` port で
// main 会話の queue へ注入する。viewer への mirror push（Discord gateway の送信など）は
// host process が渡す `pushToViewer` port が担うので、loop は Discord の existence を
// 知っていない。viewer 追加は port の実装を変えるだけで済み、HOOT のロジックは変わらない。
//
// Phase 1（refactor/hoot-host-extraction）: createHootLoop の組み立てと lifecycle を
// process wrapper からここへ抽出したもの。discord 側の adapter（handler.inject +
// gatewayReady + gateway.sendText）は transport.ts に残る。
import path from 'node:path'
import os from 'node:os'
import type { ArayaAgentSession } from '../agent/host.ts'
import type { Redactor } from '../infrastructure/redaction.ts'
import { githubDiscoveryPlugin } from './github-plugin.ts'
import type { ObservationDependencies } from './observe.ts'
import { readHootState } from './store.ts'
import { createHootLoop, type HootInjectInput } from './tick.ts'

export type HootHostDependencies = {
  dataDir: string
  // dev checkout の root。省略時は ARAYA_DEV_ROOT || $HOME/dev から解決する
  devRoot?: string
  env?: Readonly<Record<string, string | undefined>>
  // main session（本体）。null なら loop を起動しない（hoot_disabled）。
  // 判断 run は tool を持たない専用 conversation なので、ここで file も child も変わらない
  session: ArayaAgentSession | null
  // main 会話の queue への注入 port。reply callback に turn answer が渡り、
  // viewer への mirror push（gateway 送信など）の hook になる。
  // 実装側（discord/transport.ts）は ready でない時に hoot_notice_unavailable /
  // hoot_inject_unavailable を投げる
  inject: (
    input: HootInjectInput & { purpose: 'notice' | 'dispatch' },
    reply: (text: string, nonce: string) => Promise<void>,
  ) => Promise<string>
  // viewer への mirror push（Discord gateway の sendText など）。
  // 実装側が gateway ready でないことを確認し、ready でなければ throw する
  pushToViewer: (text: string, nonce: string) => Promise<void>
  redactor: Redactor
  // structured log sink（redaction 前の entry を受ける。host が redactDeep してから流す）
  log: (entry: Record<string, unknown>) => void
  nowMs: () => number
  pollMs?: number
  runCommand?: ObservationDependencies['runCommand']
  observationTimeoutMs?: number
}

export type HootHost = {
  // loop を開始する。session が無いか state 読み込みに失敗しても throw せず log して abort する
  start: () => Promise<void>
  stop: () => void
  // 実行中の run を budget 内に収める。越えたら 'timeout' を返す（task の throw は
  // start 側で hoot_loop_failed として握られているので、ここは settled / timeout だけ）
  settle: (budgetMs: number) => Promise<'settled' | 'timeout'>
}

export function createHootHost(deps: HootHostDependencies): HootHost {
  let loop: ReturnType<typeof createHootLoop> | undefined
  let task: Promise<void> | undefined

  const devRoot =
    deps.devRoot ??
    path.resolve(deps.env?.ARAYA_DEV_ROOT || path.join(deps.env?.HOME || os.homedir(), 'dev'))

  function logError(type: string, error: unknown) {
    const message = error instanceof Error ? error.message : String(error)

    deps.log({ type, message: deps.redactor.redact(message).slice(0, 500) })
  }

  // HOOT の log entry は gh・model 由来の text を含む。書く前に秘密を置き換える
  function logRedacted(entry: Record<string, unknown>) {
    const redacted = deps.redactor.redactDeep(entry)

    deps.log(
      typeof redacted === 'object' && redacted !== null
        ? (redacted as Record<string, unknown>)
        : { message: String(redacted) },
    )
  }

  return {
    async start() {
      try {
        const hootState = await readHootState(deps.dataDir)

        deps.log({
          type: 'hoot_state',
          enabled: hootState.settings.enabled,
          mode: hootState.settings.mode,
          activeGoals: hootState.goals.filter((goal) => {
            return goal.status === 'active'
          }).length,
          lastRunAt: hootState.loop.lastRunAt,
        })

        if (deps.session === null) {
          deps.log({ type: 'hoot_disabled', reason: 'no_agent_session' })

          return
        }

        const session = deps.session

        loop = createHootLoop({
          dataDir: deps.dataDir,
          devRoot,
          // discovery plugin の host 側 assembly（現時点は GitHub class plugin のみ）
          plugins: [githubDiscoveryPlugin()],
          decide: async (input) => {
            if (session.hootDecide === undefined) {
              throw new Error('hoot_decide_unavailable: agent session に hootDecide がありません')
            }

            return await session.hootDecide(input)
          },
          // 通知（reminder・digest・run 結果など）と承認済み dispatch は main session の
          // queue へ注入する。main session が本体で、Discord・Paseo・CLI はすべてその写し
          // なので、channel へ直行すると写し看不到信だが、session に入れば全 view に映る。
          // viewer への配送は inject の reply callback（notice + answer）が担う
          deliver: async (text, nonce) => {
            await deps.inject(
              {
                content: text,
                notice: 'HOOT 通知',
                requestId: nonce,
                proposalKey: '',
                injectKey: '',
                purpose: 'notice',
              },
              async (answerText, answerNonce) => {
                await deps.pushToViewer(answerText, answerNonce)
              },
            )
          },
          // 承認済みの dispatch を main 会話へ注入する。HOOT 判断 run 側には tool が無く、
          // 作業を実行するのはこの main 会話だけ。人間の message と同じ queue で直列化する
          dispatchInject: async (input) => {
            const answer = await deps.inject(
              { ...input, purpose: 'dispatch' },
              async (text, nonce) => {
                await deps.pushToViewer(text, nonce)
              },
            )

            logRedacted({
              type: 'hoot_inject_delivered',
              injectKey: input.injectKey,
              proposalKey: input.proposalKey,
              // goal 定期巡査の inject は proposalKey が空で goal を持つ
              patrolGoalKey: input.patrolGoalKey ?? null,
              answerChars: answer.length,
            })
          },
          redactor: deps.redactor,
          log: logRedacted,
          nowMs: deps.nowMs,
          env: deps.env,
          pollMs: deps.pollMs,
          runCommand: deps.runCommand,
          observationTimeoutMs: deps.observationTimeoutMs,
        })

        task = loop.run().catch((error: unknown) => {
          logError('hoot_loop_failed', error)
        })
      } catch (error) {
        logError('hoot_state_failed', error)
      }
    },
    stop() {
      loop?.stop()
    },
    async settle(budgetMs: number) {
      const current = task

      if (current === undefined) {
        return 'settled'
      }

      return await new Promise<'settled' | 'timeout'>((resolve) => {
        let settled = false
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true
            resolve('timeout')
          }
        }, budgetMs)

        void current.then(() => {
          if (!settled) {
            settled = true
            clearTimeout(timer)
            resolve('settled')
          }
        })
      })
    },
  }
}