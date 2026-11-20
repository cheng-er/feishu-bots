import assert from "node:assert/strict";
import { ruleCases } from "./harness.mjs";

ruleCases("PERSONAL", (hits, stdout) => {
  assert.equal(hits[0].reason, "fixture-identity");
  assert.ok(!stdout.includes("sample_marker_for_checker"));
});
