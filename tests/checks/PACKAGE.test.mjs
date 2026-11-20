import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import cases from "../../scripts/fixtures/PACKAGE/dependency-cases.json" with { type: "json" };
import { check, ruleCases, temporary } from "./harness.mjs";

ruleCases("PACKAGE", (hits) => {
  assert.ok(hits.some(hit => hit.reason.includes("server/omitted.ts")));
  assert.ok(hits.some(hit => hit.file === "OVERVIEW.md"));
});

for (const [name, dependencies] of Object.entries(cases)) {
  test("D0-PACKAGE-rejects-" + name, t => {
    const root = temporary(t, "PACKAGE", "good");
    const manifest = join(root, "package.json");
    const shrinkwrap = join(root, "npm-shrinkwrap.json");
    const pkg = JSON.parse(readFileSync(manifest, "utf8"));
    const lock = JSON.parse(readFileSync(shrinkwrap, "utf8"));
    pkg.dependencies = dependencies;
    lock.packages[""].dependencies = dependencies;
    writeFileSync(manifest, JSON.stringify(pkg));
    writeFileSync(shrinkwrap, JSON.stringify(lock));

    const { status, rows } = check(root, "PACKAGE");
    assert.equal(status, 1);
    assert.deepEqual(rows.filter(row => row.reason).map(row => [row.file, row.reason]),
      [["package.json", "Unexpected runtime dependency set"]]);
  });
}
