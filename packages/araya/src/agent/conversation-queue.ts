export type ArayaInputQueue = {
  enqueue<T>(operation: () => Promise<T>): Promise<T>
  track(operation: Promise<unknown>): void
  drain(): Promise<void>
  pendingCount(): number
}

export function createArayaInputQueue() {
  let tail = Promise.resolve()
  let pending = 0

  function enqueue<T>(operation: () => Promise<T>) {
    pending += 1
    const result = tail.then(operation)
    const settled = result.finally(() => {
      pending -= 1
    })
    tail = settled.then(
      () => {
        return undefined
      },
      () => {
        return undefined
      },
    )

    return settled
  }

  function track(operation: Promise<unknown>) {
    void enqueue(async () => {
      await operation
    }).catch(() => {
      return undefined
    })
  }

  return {
    enqueue,
    track,
    drain: async () => {
      await tail
    },
    pendingCount: () => {
      return pending
    },
  }
}
