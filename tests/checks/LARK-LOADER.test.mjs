import assert from "node:assert/strict";
import { ruleCases } from "./harness.mjs";

ruleCases("LARK-LOADER", (hits) => {
  assert.equal(hits.length, 2);
});
