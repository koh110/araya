export type NotificationKind = 'task-report' | 'task-abort' | 'progress' | 'loop'

export type NotificationEvent = {
  id: string
  kind: NotificationKind
  createdAtMs: number
  title: string | null
  body: string
}

export type NotificationSink = {
  id: string
  delivery: 'immediate' | 'durable-queue'
  deliver(event: NotificationEvent): Promise<void>
}

export type NotificationDeliveryResult = {
  delivered: readonly string[]
  queued: readonly string[]
  failed: readonly string[]
}

export function createNotificationDispatcher(input: {
  sinks: readonly NotificationSink[]
  log?: (entry: Record<string, unknown>) => void
}) {
  const sinkIds = new Set<string>()

  for (const sink of input.sinks) {
    if (sink.id === '' || sinkIds.has(sink.id)) {
      throw new Error('notification_sink_id_invalid')
    }
    sinkIds.add(sink.id)
  }

  const inFlight = new Map<string, Promise<NotificationDeliveryResult>>()

  async function deliverOnce(event: NotificationEvent): Promise<NotificationDeliveryResult> {
    const results = await Promise.allSettled(
      input.sinks.map(async (sink) => {
        await sink.deliver(event)
        return sink.id
      }),
    )
    const delivered: string[] = []
    const queued: string[] = []
    const failed: string[] = []

    for (const [index, result] of results.entries()) {
      const sink = input.sinks[index]
      if (sink === undefined) continue

      if (result.status === 'fulfilled') {
        const queuedForReplay = sink.delivery === 'durable-queue'
        if (queuedForReplay) {
          queued.push(sink.id)
        } else {
          delivered.push(sink.id)
        }
        input.log?.({
          type: queuedForReplay ? 'notification_queued' : 'notification_delivered',
          notificationId: event.id,
          kind: event.kind,
          sink: sink.id,
        })
      } else {
        failed.push(sink.id)
        input.log?.({
          type: 'notification_delivery_failed',
          notificationId: event.id,
          kind: event.kind,
          sink: sink.id,
        })
      }
    }

    if (failed.length > 0) {
      throw Object.assign(new Error('notification_delivery_incomplete'), {
        delivered,
        queued,
        failed,
      })
    }

    return { delivered, queued, failed }
  }

  return {
    async deliver(event: NotificationEvent): Promise<NotificationDeliveryResult> {
      const pending = inFlight.get(event.id)
      if (pending !== undefined) return await pending

      const delivery = deliverOnce(event)
      inFlight.set(event.id, delivery)
      try {
        return await delivery
      } finally {
        if (inFlight.get(event.id) === delivery) inFlight.delete(event.id)
      }
    },
  }
}
