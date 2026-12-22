// RuntimePort の in-memory fake。domain test で Main の有無に依存しない dispatch を検証する。
import type { Observation, RuntimePort, RuntimeRef, SubmitOutcome } from './runtime-port.ts'

type FakeSubmission = {
  requestId: string
  content: string
  settledAt: string | null
}

export class FakeRuntime implements RuntimePort {
  private readonly sessions = new Map<string, RuntimeRef>()
  private readonly submissions = new Map<string, FakeSubmission>()
  private readonly entryCounts = new Map<string, number>()
  private sequence = 0
  // 次の submit を unknown にする（受付後切断の模擬）
  failNextSubmitUnknown = false

  async createSession(missionId: string): Promise<RuntimeRef> {
    const existing = this.sessions.get(missionId)
    if (existing !== undefined) {
      return existing
    }
    this.sequence += 1
    const ref = `fake-session-${this.sequence}`
    this.sessions.set(missionId, ref)
    return ref
  }

  async resolveSession(missionId: string): Promise<RuntimeRef | undefined> {
    return this.sessions.get(missionId)
  }

  async submit(input: { runtimeRef: RuntimeRef; requestId: string; content: string }): Promise<SubmitOutcome> {
    if (this.failNextSubmitUnknown) {
      this.failNextSubmitUnknown = false
      return { kind: 'unknown' }
    }
    const existing = this.submissions.get(input.requestId)
    if (existing !== undefined) {
      // 同一 request ID の再送は既存受付を返す
      return { kind: 'accepted', runtimeRef: input.runtimeRef }
    }
    this.submissions.set(input.requestId, { requestId: input.requestId, content: input.content, settledAt: null })
    this.entryCounts.set(input.runtimeRef, (this.entryCounts.get(input.runtimeRef) ?? 0) + 1)
    return { kind: 'accepted', runtimeRef: input.runtimeRef }
  }

  async reconcile(input: { runtimeRef: RuntimeRef; requestId: string }): Promise<{ kind: 'accepted' } | { kind: 'settled'; settledAt: string } | { kind: 'rejected'; reason: string } | { kind: 'unknown' }> {
    const submission = this.submissions.get(input.requestId)
    if (submission === undefined) {
      return { kind: 'unknown' }
    }
    if (submission.settledAt !== null) {
      return { kind: 'settled', settledAt: submission.settledAt }
    }
    return { kind: 'accepted' }
  }

  async observe(input: { runtimeRef: RuntimeRef }): Promise<Observation> {
    return {
      accepted: this.entryCounts.has(input.runtimeRef),
      settledAt: null,
      entryCount: this.entryCounts.get(input.runtimeRef) ?? 0,
      cursor: null,
    }
  }

  // test 用: 受付済み submission を settled にする
  settle(requestId: string, settledAt: string): void {
    const submission = this.submissions.get(requestId)
    if (submission !== undefined) {
      submission.settledAt = settledAt
    }
  }
}
