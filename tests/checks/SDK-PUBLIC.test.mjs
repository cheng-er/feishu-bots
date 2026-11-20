import assert from "node:assert/strict";
import { ruleCases } from "./harness.mjs";

ruleCases("SDK-PUBLIC", (hits) => {
  assert.ok(hits.some(hit => hit.line === 3));
});
