// 認証された principal と認可。権限は I/O entry で Principal に結び付けて確認し、
// モデルや外部 text による権限拡大を信用しない。委任範囲内の通常作業は再承認不要で、
// 人間判断が要るのは委任外・自己改善の適用・不可逆な操作に限る。
export type PrincipalKind = 'human' | 'hoot' | 'system'

export type Principal = {
  // 認証済み principal の不透明 ID
  id: string
  kind: PrincipalKind
  // 委任された対象 scope の prefix 一覧。hoot の dispatch はここに含まれる targetKey のみ
  scopes: readonly string[]
}

export type Action =
  | 'mission:dispatch'
  | 'mission:cancel'
  | 'decision:answer'
  | 'self-improvement:apply'

export type Authorization = { ok: true } | { ok: false; reason: 'forbidden' | 'out_of_scope' }

export function authorizeAction(
  principal: Principal,
  action: Action,
  targetKey?: string,
): Authorization {
  switch (action) {
    case 'decision:answer':
    case 'self-improvement:apply':
      // 承認と自己改善の適用は人間だけ。承認後の差分変更は再承認不要だが、適用自体は人間が承認する
      return principal.kind === 'human' ? { ok: true } : { ok: false, reason: 'forbidden' }
    case 'mission:dispatch':
      if (principal.kind === 'human') {
        return { ok: true }
      }
      if (principal.kind !== 'hoot') {
        return { ok: false, reason: 'forbidden' }
      }
      if (
        targetKey !== undefined &&
        !principal.scopes.some((scope) => {
          return targetKey.startsWith(scope)
        })
      ) {
        return { ok: false, reason: 'out_of_scope' }
      }
      return { ok: true }
    case 'mission:cancel':
      if (principal.kind === 'system') {
        return { ok: false, reason: 'forbidden' }
      }
      if (
        principal.kind === 'hoot' &&
        targetKey !== undefined &&
        !principal.scopes.some((scope) => {
          return targetKey.startsWith(scope)
        })
      ) {
        return { ok: false, reason: 'out_of_scope' }
      }
      return { ok: true }
  }
}
