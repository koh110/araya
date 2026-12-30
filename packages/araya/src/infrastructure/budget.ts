// budget 付き await の shared helper。
//
// shutdown などで「budget を超えたら置きに行く」待機を 1 実装で共有する
// （discord/transport.ts の shutdown と app/host.ts の shutdown が同一 semantics を使う）。
export type BudgetOutcome =
  | { outcome: 'done' }
  | { outcome: 'failed'; error: unknown }
  | { outcome: 'timeout' }

// budget 内に task を収める。越えたら timeout を返して置きに行く（実行中の reply 送信を途中で潰すより、
// 次の SIGKILL に任せる方が被害が小さい。task の throw は here で握らず failed として返す）
export async function withBudget(task: Promise<unknown>, budgetMs: number) {
  let timer: NodeJS.Timeout | undefined

  try {
    return await new Promise<BudgetOutcome>((resolve) => {
      let settled = false

      timer = setTimeout(() => {
        if (settled) {
          return
        }

        settled = true
        resolve({ outcome: 'timeout' })
      }, budgetMs)
      timer.unref?.()

      void task.then(
        () => {
          if (settled) {
            return
          }

          settled = true
          resolve({ outcome: 'done' })
        },
        (error: unknown) => {
          if (settled) {
            return
          }

          settled = true
          resolve({ outcome: 'failed', error })
        },
      )
    })
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
}
