import type { TailEntryKind } from "./types.ts";

/**
 * 常に読む必要がなく、既定で畳んだ1行として表示する entry の見出し。
 * 値が null の kind は会話の本体として従来どおり全文で表示する。
 *
 * `satisfies Record<TailEntryKind, ...>` で TailEntryKind の全値を列挙させているのは、
 * kind が増えたときに「畳むか・見せるか」の判断を型検査で強制するため。
 */
const QUIET_ENTRY_LABELS = {
  assistant: null,
  user: null,
  "tool-result": null,
  unknown: null,
  system: "システム",
  compaction: "圧縮",
  reset: "リセット",
} as const satisfies Record<TailEntryKind, string | null>;

/** 畳んだ行の見出し。畳む対象でない kind は null。 */
export function quietEntryLabel(kind: TailEntryKind): string | null {
  return QUIET_ENTRY_LABELS[kind];
}

/** system・compaction・reset のように、既定で畳んで表示する entry か。 */
export function isQuietEntryKind(kind: TailEntryKind): boolean {
  return QUIET_ENTRY_LABELS[kind] !== null;
}
