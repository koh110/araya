import { typed } from '../shared/core/typed.ts'

const STALE_DATA_WARNING = 'Loop の最新状態を取得できませんでした。表示中の情報は前回取得時点です。'

export function staleDataWarning(data: unknown, isError: boolean) {
  if (data === null || data === undefined || !isError) {
    return null
  }
  return typed<string>(STALE_DATA_WARNING)
}
