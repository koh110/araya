import assert from "node:assert/strict";
import { describe, it } from "vite-plus/test";
import {
  isQuietEntry,
  isQuietEntryKind,
  isToolExecutionEntry,
  quietEntryLabel,
} from "../shared/core/quiet-entry.ts";
import type { TailEntry, TailEntryKind } from "../shared/core/types.ts";

const QUIET_KINDS = [
  "system",
  "compaction",
  "reset",
  "tool-result",
] as const satisfies readonly TailEntryKind[];
const VISIBLE_KINDS = ["user", "assistant", "unknown"] as const satisfies readonly TailEntryKind[];

function entry(overrides: Partial<TailEntry>): TailEntry {
  return {
    entryId: 1,
    conversationId: 1,
    timestamp: null,
    kind: "system",
    summary: "",
    toolName: null,
    isError: null,
    ...overrides,
  };
}

describe("既定で畳む entry の判定", () => {
  it("system・compaction・reset・tool-result は畳む対象にする", () => {
    for (const kind of QUIET_KINDS) {
      assert.equal(isQuietEntryKind(kind), true, kind);
    }
  });

  it("会話本体と未知の kind は畳まない", () => {
    for (const kind of VISIBLE_KINDS) {
      assert.equal(isQuietEntryKind(kind), false, kind);
    }
  });

  it("toolCall を含む assistant entry も tool execution として畳む", () => {
    const toolCall = entry({ kind: "assistant", toolName: "bash" });
    assert.equal(isQuietEntry(toolCall), true);
    assert.equal(isToolExecutionEntry(toolCall), true);
    assert.equal(isQuietEntry(entry({ kind: "assistant" })), false);
    assert.equal(isToolExecutionEntry(entry({ kind: "assistant" })), false);
  });

  it("畳んだ行の見出しを日本語で返し、対象外には返さない", () => {
    assert.equal(quietEntryLabel(entry({ kind: "system" })), "システム");
    assert.equal(quietEntryLabel(entry({ kind: "compaction" })), "圧縮");
    assert.equal(quietEntryLabel(entry({ kind: "reset" })), "リセット");
    assert.equal(
      quietEntryLabel(entry({ kind: "assistant", toolName: "bash" })),
      "ツール呼び出し: bash",
    );
    for (const kind of VISIBLE_KINDS) {
      assert.equal(quietEntryLabel(entry({ kind })), null, kind);
    }
  });

  it("tool-result の見出しにはツール名と失敗状態を添える", () => {
    assert.equal(quietEntryLabel(entry({ kind: "tool-result", toolName: "bash" })), "ツール: bash");
    assert.equal(
      quietEntryLabel(entry({ kind: "tool-result", toolName: "bash", isError: true })),
      "ツール: bash (失敗)",
    );
    assert.equal(quietEntryLabel(entry({ kind: "tool-result" })), "ツール");
  });
});
