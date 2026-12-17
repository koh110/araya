import type { TailEntry, TailEntryKind } from "./types.ts";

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
  "tool-result": "ツール",
  unknown: null,
  system: "システム",
  compaction: "圧縮",
  reset: "リセット",
} as const satisfies Record<TailEntryKind, string | null>;

/**
 * 畳んだ行の見出し。畳む対象でない kind は null。
 * tool-result の summary は切り詰め済みの preview なので、見出しにツール名と
 * 失敗状態を添えて、展開しなくてもどのツールの結果か分かるようにする。
 */
export function quietEntryLabel(entry: TailEntry): string | null {
  const label = QUIET_ENTRY_LABELS[entry.kind];
  if (label === null || entry.kind !== "tool-result") {
    return label;
  }
  const tool = entry.toolName ? `: ${entry.toolName}` : "";
  const failed = entry.isError === true ? " (失敗)" : "";
  return `${label}${tool}${failed}`;
}

/** system・compaction・reset・tool-result のように、既定で畳んで表示する entry か。 */
export function isQuietEntryKind(kind: TailEntryKind): boolean {
  return QUIET_ENTRY_LABELS[kind] !== null;
}
