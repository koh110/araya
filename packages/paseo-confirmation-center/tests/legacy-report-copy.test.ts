import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  LEGACY_REPORT_STATUS_NOTICE,
  LEGACY_REPORT_STATUS_TITLE,
} from "../client/legacy-report-copy";

test("plain schedule report copy does not infer whether the decision tool was called", () => {
  assert.equal(LEGACY_REPORT_STATUS_TITLE, "巡回報告（構造化判断なし）");
  assert.match(
    LEGACY_REPORT_STATUS_NOTICE,
    /この報告には確認センター用の構造化判断項目がありません/u,
  );
  assert.match(
    LEGACY_REPORT_STATUS_NOTICE,
    /判断依頼toolの呼び出し有無は、この報告だけからは判定できません/u,
  );
  assert.doesNotMatch(LEGACY_REPORT_STATUS_NOTICE, /呼び出されていません/u);
  assert.match(LEGACY_REPORT_STATUS_NOTICE, /runの再開ではなく/u);
});
