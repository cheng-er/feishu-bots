import assert from "node:assert/strict";
import test from "node:test";
import { check, fixture } from "./harness.mjs";

for (const kind of ["bad", "good"]) {
  test("F2-B-10-HERMES-" + kind, () => {
    const result = check(fixture("HERMES", kind), "HERMES");
    assert.equal(result.status, kind === "bad" ? 1 : 0, result.stdout);
    const hits = result.rows.filter(row => row.file);
    assert.deepEqual(hits.map(row => [row.file, row.line]), kind === "bad" ? [1, 2, 3].map(line => ["shared/code.ts", line]) : []);
  });
}
