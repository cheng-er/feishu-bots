import assert from "node:assert/strict";
import { ruleCases } from "./harness.mjs";

ruleCases("PACKAGE", (hits) => {
  assert.ok(hits.some(hit => hit.reason.includes("server/omitted.ts")));
  assert.ok(hits.some(hit => hit.file === "OVERVIEW.md"));
});
