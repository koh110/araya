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
 * assistant entry 内の toolCall はツール名を、tool-result はツール名と失敗状態を見出しに添える。
 */
export function quietEntryLabel(entry: TailEntry): string | null {
  if (entry.kind === "assistant" && entry.toolName !== null) {
    return `ツール呼び出し: ${entry.toolName}`;
  }
  const label = QUIET_ENTRY_LABELS[entry.kind];
  if (label === null || entry.kind !== "tool-result") {
    return label;
  }
  const tool = entry.toolName ? `: ${entry.toolName}` : "";
  const failed = entry.isError === true ? " (失敗)" : "";
  return `${label}${tool}${failed}`;
}

export function isQuietEntry(entry: Pick<TailEntry, "kind" | "toolName">): boolean {
  return isQuietEntryKind(entry.kind) || (entry.kind === "assistant" && entry.toolName !== null);
}

export function isToolExecutionEntry(entry: Pick<TailEntry, "kind" | "toolName">): boolean {
  return entry.kind === "tool-result" || (entry.kind === "assistant" && entry.toolName !== null);
}

/** system・compaction・reset・tool-result のように、kind 単位で既定で畳む entry か。 */
export function isQuietEntryKind(kind: TailEntryKind): boolean {
  return QUIET_ENTRY_LABELS[kind] !== null;
}
