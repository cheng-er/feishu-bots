import assert from "node:assert/strict";
import test from "node:test";
import { check, fixture } from "./harness.mjs";
test("F2-B-4-agents-list-import-context-guard", () => {
  const bad = check(fixture("IMPORT", "bad"), "IMPORT");
  assert.ok(bad.rows.some(row => row.reason?.includes("设置页没有这些上下文，见 F2 裁定 2")));
  assert.equal(check(fixture("IMPORT", "good"), "IMPORT").status, 0);
});
