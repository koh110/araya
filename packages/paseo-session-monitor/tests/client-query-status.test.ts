import assert from "node:assert/strict";
import { describe, it } from "vite-plus/test";
import { staleDataWarning } from "../client/query-status.ts";

describe("staleDataWarning", () => {
  it("warns when a background refresh fails while cached data remains", () => {
    assert.equal(
      staleDataWarning({ enabled: true }, true),
      "Loop の最新状態を取得できませんでした。表示中の情報は前回取得時点です。",
    );
  });

  it("does not call a first-load failure stale data", () => {
    assert.equal(staleDataWarning(null, true), null);
    assert.equal(staleDataWarning(undefined, true), null);
  });

  it("does not warn when the latest refresh succeeded", () => {
    assert.equal(staleDataWarning({ enabled: true }, false), null);
  });
});
