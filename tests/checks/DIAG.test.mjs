import assert from "node:assert/strict";
import { ruleCases } from "./harness.mjs";

ruleCases("DIAG", (hits) => {
  assert.equal(hits.length, 4);
});
