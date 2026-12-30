// 戻り値型を注釈せずに、宣言した型のまま返す。`satisfies` では literal や空配列が狭い型に推論され、
// knip も型の参照として数えない
export function typed<T>(value: T) {
  return value
}
