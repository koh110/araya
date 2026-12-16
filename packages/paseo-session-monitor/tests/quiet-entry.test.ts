import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { isQuietEntryKind, quietEntryLabel } from "../shared/core/quiet-entry.ts";
import type { TailEntryKind } from "../shared/core/types.ts";

const QUIET_KINDS = ["system", "compaction", "reset"] as const satisfies readonly TailEntryKind[];
const VISIBLE_KINDS = [
  "user",
  "assistant",
  "tool-result",
  "unknown",
] as const satisfies readonly TailEntryKind[];

describe("既定で畳む entry の判定", () => {
  it("system・compaction・reset は畳む対象にする", () => {
    for (const kind of QUIET_KINDS) {
      assert.equal(isQuietEntryKind(kind), true, kind);
    }
  });

  it("会話本体と未知の kind は畳まない", () => {
    for (const kind of VISIBLE_KINDS) {
      assert.equal(isQuietEntryKind(kind), false, kind);
    }
  });

  it("畳んだ行の見出しを日本語で返し、対象外には返さない", () => {
    assert.equal(quietEntryLabel("system"), "システム");
    assert.equal(quietEntryLabel("compaction"), "圧縮");
    assert.equal(quietEntryLabel("reset"), "リセット");
    for (const kind of VISIBLE_KINDS) {
      assert.equal(quietEntryLabel(kind), null, kind);
    }
  });
});
