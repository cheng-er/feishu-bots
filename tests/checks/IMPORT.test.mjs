import assert from "node:assert/strict";
import { ruleCases } from "./harness.mjs";

ruleCases("IMPORT", (hits) => {
  assert.deepEqual(hits.map(({ file, line }) => [file, line]).sort(), [["index.client.tsx", 1], ["index.client.tsx", 2], ["server/core/routing.ts", 1], ["server/core/routing.ts", 2], ["server/paseo/adapter.ts", 1], ["server/store/adapter.ts", 1], ["server/store/adapter.ts", 2]]);
});
