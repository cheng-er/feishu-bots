import assert from "node:assert/strict";
import test from "node:test";
import { check, fixture, ruleCases } from "./harness.mjs";

ruleCases("NO-DIRNAME");

test("C-NO-DIRNAME-string-literal", () => {
  const { status, rows } = check(fixture("NO-DIRNAME", "bad"), "NO-DIRNAME");
  assert.equal(status, 1);
  const hits = rows.filter(row => row.file === "index.server.ts");
  for (const line of [2, 3]) assert.ok(hits.some(row => row.line === line));
});
