import assert from "node:assert/strict";
import test from "node:test";
import { publicClient } from "../../scripts/rules/SDK-PUBLIC.mjs";
import { ruleCases } from "./harness.mjs";

ruleCases("SDK-PUBLIC", (hits) => {
  assert.ok(hits.some(hit => hit.line === 3));
  assert.equal(hits.filter(hit => hit.file.endsWith("/adapter.ts")).length, 3);
});

test("D0-public-client-imports-scoped-to-adapter", () => {
  for (const spec of ["@getpaseo/client", "@getpaseo/client/node"]) {
    assert.equal(publicClient("server/paseo/agents.ts", spec), true);
    assert.equal(publicClient("server/paseo-extra/agents.ts", spec), false);
  }
  assert.equal(publicClient("server/paseo/agents.ts", "@getpaseo/client/internal/daemon-client"), false);
});
