import assert from "node:assert/strict";
import { copyFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { check, fixture, temporary } from "./harness.mjs";

const cases = {
  performance: ["performance"],
  crypto: ["crypto"],
  "unknown-global": ["navigator", "Buffer", "unknownKey"],
  "allowed-globals": [],
  "restricted-members": ["Math.random", "Math.random", "Math.random", "Date", "Date", "Date", "Date", "Date", "Date", "Math.random"],
};

for (const [name, expected] of Object.entries(cases)) test("C-CORE-PURE-" + name, t => {
  const root = temporary(t, "CORE-PURE", "good");
  const directory = join(root, "server/core");
  writeFileSync(join(directory, "offset.ts"), "export const offset = 1;");
  copyFileSync(join(fixture("CORE-PURE", "references"), name + ".ts"), join(directory, "example.ts"));
  const { status, rows, stdout } = check(root, "CORE-PURE");
  assert.equal(status, expected.length ? 1 : 0, stdout);
  const hits = rows.filter(row => row.rule === "CORE-PURE" && row.reason);
  assert.equal(hits.length, expected.length, stdout);
  expected.forEach((identifier, index) => {
    assert.equal(hits[index].file, "server/core/example.ts");
    assert.ok(hits[index].reason.includes(identifier), stdout);
  });
});
