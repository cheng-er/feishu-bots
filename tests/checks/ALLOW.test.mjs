import assert from "node:assert/strict";
import { ruleCases } from "./harness.mjs";

ruleCases("ALLOW", (hits) => {
  assert.equal(hits[0].reason, "STALE_ALLOW");
});
