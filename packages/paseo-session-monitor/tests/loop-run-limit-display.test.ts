import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vite-plus/test";
import { fileURLToPath } from "node:url";
import { dailyModelRunLimitLabel } from "../shared/core/loop-run-limit-display.ts";

test("Loop model run 上限は0を制限なし、有限値を回数、不明値を不明と表示する", () => {
  assert.equal(dailyModelRunLimitLabel(0), "制限なし");
  assert.equal(dailyModelRunLimitLabel(1), "1回");
  assert.equal(dailyModelRunLimitLabel(12), "12回");
  assert.equal(dailyModelRunLimitLabel(null), "不明");
});

test("Paseo Loop overviewが共有の上限表示を使う", () => {
  const clientPath = fileURLToPath(new URL("../client/araya-home.tsx", import.meta.url));
  const source = readFileSync(clientPath, "utf8");

  assert.ok(
    source.includes(
      "1日あたり上限 {dailyModelRunLimitLabel(overview.settings.maxRunsPerDay)} · 観測",
    ),
  );
});
