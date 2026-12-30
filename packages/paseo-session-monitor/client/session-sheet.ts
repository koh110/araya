import { typed } from '../shared/core/typed.ts'

export type SessionSheetSnap = 'peek' | 'half' | 'full'

/** ヘッダー（ドラッグハンドル＋タイトル行）のみを表示する高さ。 */
export const SESSION_SHEET_PEEK_HEIGHT = 64

export function sessionSheetHeight(snap: SessionSheetSnap, containerHeight: number) {
  if (!Number.isFinite(containerHeight) || containerHeight <= 0) {
    return 0
  }
  switch (snap) {
    case 'peek':
      return Math.min(SESSION_SHEET_PEEK_HEIGHT, containerHeight)
    case 'half':
      return containerHeight * 0.5
    case 'full':
      return containerHeight
  }
}

/** ドラッグ中の高さを 0〜コンテナ全体に収める。 */
export function clampSessionSheetHeight(height: number, containerHeight: number) {
  if (!Number.isFinite(containerHeight) || containerHeight <= 0) {
    return 0
  }
  return Math.min(Math.max(height, 0), containerHeight)
}

export function nearestSessionSheetSnap(height: number, containerHeight: number) {
  const snaps: SessionSheetSnap[] = ['peek', 'half', 'full']
  let nearest: SessionSheetSnap = 'peek'
  let nearestDistance = Number.POSITIVE_INFINITY
  for (const snap of snaps) {
    const distance = Math.abs(sessionSheetHeight(snap, containerHeight) - height)
    if (distance < nearestDistance) {
      nearest = snap
      nearestDistance = distance
    }
  }
  return nearest
}

/** ハンドルをタップしたときの遷移: peek → half → full → half。 */
export function nextSessionSheetSnap(snap: SessionSheetSnap) {
  switch (snap) {
    case 'peek':
      return typed<SessionSheetSnap>('half')
    case 'half':
      return typed<SessionSheetSnap>('full')
    case 'full':
      return typed<SessionSheetSnap>('half')
  }
}
