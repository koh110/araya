// 外部 message（Discord 等）から Mission を作り、MissionRuntime へ dispatch する入口。
// message ID から mission / intent / request ID を決定的に作るため、at-least-once な
// 再配信（backfill 等）でも新しい実行は作られない。Main の会話には関与せず、
// 対象の判定（targetKey / goalId）は呼び出し側が routing で決める。
import { createHash } from 'node:crypto'

import type { Intent, Mission } from './mission.ts'
import { MissionRuntime, type MissionStore } from './mission-runtime.ts'
import type { Principal } from './principal.ts'

export type IntakeStore = MissionStore & {
  create(mission: Mission): Promise<void>
}

export type IntakeMessage = {
  // 外部 message の不透明 ID。mission / intent / request ID の決定的な元になる
  messageId: string
  // 送信者の不透明 ID。human principal の ID になる
  authorId: string
  channelId: string
  content: string
  // 対象の衝突キー（repository・issue/PR など）。routing 側が決める
  targetKey: string
  goalId: string
}

export function fingerprintOf(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

export function principalForAuthor(authorId: string, namespace = 'human'): Principal {
  return { id: `${namespace}:${authorId}`, kind: 'human', scopes: [] }
}

export class MissionIntake {
  private readonly store: IntakeStore
  private readonly runtime: MissionRuntime
  private readonly principalForAuthor: (authorId: string) => Principal

  constructor(
    store: IntakeStore,
    runtime: MissionRuntime,
    resolvePrincipal: (authorId: string) => Principal = principalForAuthor,
  ) {
    this.store = store
    this.runtime = runtime
    this.principalForAuthor = resolvePrincipal
  }

  async intake(message: IntakeMessage, input: { now: string; leaseExpiresAt: string }) {
    const missionId = `mission:${message.messageId}`
    const existing = await this.store.get(missionId)
    if (existing === undefined) {
      await this.store.create({
        id: missionId,
        goalId: message.goalId,
        objective: message.content,
        state: 'queued',
        revision: 0,
        targetKey: message.targetKey,
        leaseExpiresAt: null,
        receipt: null,
        createdAt: input.now,
        updatedAt: input.now,
      })
    }
    const current = existing ?? (await this.store.get(missionId))
    if (current === undefined) {
      return { ok: false as const, reason: 'not_found' as const }
    }
    const intent: Intent = {
      id: `intent:${message.messageId}`,
      missionId,
      expectedRevision: current.revision,
      requestId: `req:${message.messageId}`,
      fingerprint: fingerprintOf(message.content),
      content: message.content,
      createdAt: input.now,
    }
    return this.runtime.dispatch(intent, {
      now: input.now,
      leaseExpiresAt: input.leaseExpiresAt,
      principal: this.principalForAuthor(message.authorId),
    })
  }
}
