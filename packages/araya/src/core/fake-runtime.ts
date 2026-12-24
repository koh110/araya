// RuntimePort の in-memory fake。domain test で Main の有無に依存しない dispatch を検証する。
import type { Observation, RuntimeRef, SubmitOutcome } from './runtime-port.ts'

type FakeSubmission = {
  requestId: string
  content: string
  settledAt: string | null
}

export function createFakeRuntime() {
  let sessions = new Map<string, RuntimeRef>()
  let submissions = new Map<string, FakeSubmission>()
  let entryCounts = new Map<string, number>()
  let sequence = 0
  let failNextSubmitUnknown = false
  let disconnected = false
  const stopped: RuntimeRef[] = []
  async function createSession(missionId: string): Promise<RuntimeRef> {
    const existing = sessions.get(missionId)
    if (existing !== undefined) {
      return existing
    }
    sequence += 1
    const ref = `fake-session-${sequence}`
    sessions.set(missionId, ref)
    return ref
  }

  async function resolveSession(missionId: string): Promise<RuntimeRef | undefined> {
    return sessions.get(missionId)
  }

  async function submit(input: {
    runtimeRef: RuntimeRef
    requestId: string
    content: string
  }): Promise<SubmitOutcome> {
    if (disconnected) {
      return { kind: 'unknown' }
    }
    if (failNextSubmitUnknown) {
      failNextSubmitUnknown = false
      return { kind: 'unknown' }
    }
    const existing = submissions.get(input.requestId)
    if (existing !== undefined) {
      // 同一 request ID の再送は既存受付を返す
      return { kind: 'accepted', runtimeRef: input.runtimeRef }
    }
    submissions.set(input.requestId, {
      requestId: input.requestId,
      content: input.content,
      settledAt: null,
    })
    entryCounts.set(input.runtimeRef, (entryCounts.get(input.runtimeRef) ?? 0) + 1)
    return { kind: 'accepted', runtimeRef: input.runtimeRef }
  }

  async function reconcile(input: {
    runtimeRef: RuntimeRef
    requestId: string
  }): Promise<
    | { kind: 'accepted' }
    | { kind: 'settled'; settledAt: string }
    | { kind: 'rejected'; reason: string }
    | { kind: 'unknown' }
  > {
    if (disconnected) {
      return { kind: 'unknown' }
    }
    const submission = submissions.get(input.requestId)
    if (submission === undefined) {
      return { kind: 'unknown' }
    }
    if (submission.settledAt !== null) {
      return { kind: 'settled', settledAt: submission.settledAt }
    }
    return { kind: 'accepted' }
  }

  async function stop(input: { runtimeRef: RuntimeRef }): Promise<'stopped' | 'unknown'> {
    if (disconnected) {
      return 'unknown'
    }
    stopped.push(input.runtimeRef)
    return 'stopped'
  }

  async function observe(input: { runtimeRef: RuntimeRef }): Promise<Observation> {
    return {
      accepted: entryCounts.has(input.runtimeRef),
      settledAt: null,
      entryCount: entryCounts.get(input.runtimeRef) ?? 0,
      cursor: null,
    }
  }

  // test 用: 受付済み submission を settled にする

  function settle(requestId: string, settledAt: string): void {
    const submission = submissions.get(requestId)
    if (submission !== undefined) {
      submission.settledAt = settledAt
    }
  }
  // test 用: 切断状態にする。submit / reconcile は unknown を返し、受付可否を保証しない
  function disconnect(): void {
    disconnected = true
  }

  function reconnect(): void {
    disconnected = false
  }

  return {
    get failNextSubmitUnknown() {
      return failNextSubmitUnknown
    },
    set failNextSubmitUnknown(value: boolean) {
      failNextSubmitUnknown = value
    },
    disconnect,
    reconnect,
    stopped,
    stop,
    createSession,
    resolveSession,
    submit,
    reconcile,
    observe,
    settle,
  }
}

export type FakeRuntime = ReturnType<typeof createFakeRuntime>
