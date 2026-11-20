import assert from "node:assert/strict";
import { ruleCases } from "./harness.mjs";

ruleCases("FS-WRITE", (hits) => {
  assert.equal(hits.length, 2);
});
