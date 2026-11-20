import assert from "node:assert/strict";
import { ruleCases } from "./harness.mjs";

ruleCases("CORE-PURE", hits => {
  assert.deepEqual(hits.map(hit => hit.line), Array.from({ length: 12 }, (_, index) => index + 1));
});
