import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { check, fixture, temporary } from "./harness.mjs";

for (const [name, prepare, id, expected] of [
  ["missing-tsconfig", root => rmSync(join(root, "tsconfig.client.json")), "IMPORT", "tsconfig.client.json"],
  ["missing-entry", root => rmSync(join(root, "index.server.ts")), "IMPORT", "index.server.ts"],
  ["syntax", root => writeFileSync(join(root, "index.server.ts"), "export const = ;"), "IMPORT", "index.server.ts"],
  ["zero-coverage", () => {}, "WINDOWS", "WINDOWS"],
]) {
  test("C-ERROR-" + name, t => {
    const root = temporary(t, "IMPORT", "good");
    prepare(root);
    const result = check(root, id);
    assert.equal(result.status, 2, result.stdout);
    assert.ok(result.stdout.includes(expected));
  });
}

test("C-PATH-cjk-space", t => {
  const root = temporary(t, "PACKAGE", "bad", "检查 测试");
  assert.deepEqual(check(root, "PACKAGE"), check(fixture("PACKAGE", "bad"), "PACKAGE"));
});

test("C-ALLOW-registered-and-unregistered", t => {
  const root = temporary(t, "ALLOW", "good");
  assert.equal(check(root, "DIAG").status, 0);
  writeFileSync(join(root, "scripts/check-allow.json"), JSON.stringify({ version: 1, items: [] }));
  assert.equal(check(root, "DIAG").status, 1);
});

test("C-PERSONAL-default-patterns", t => {
  const root = temporary(t, "PERSONAL", "good");
  const samples = ["C:" + "\\Users\\sample", "/Users/" + "sample", "/home/" + "sample", "sk-" + "a".repeat(30), "Bearer " + "A".repeat(24), "ghp_" + "z".repeat(36), "app_secret=" + "x".repeat(32)];
  writeFileSync(join(root, "README.md"), samples.join("\n"));
  const result = check(root, "PERSONAL");
  assert.equal(result.status, 1, result.stdout);
  assert.deepEqual(result.rows.filter(row => row.reason).map(row => row.line), samples.map((_, index) => index + 1));
  assert.ok(result.rows.some(row => row.notice === "NO_LOCAL_PATTERNS"));
  for (const sample of samples) assert.ok(!result.stdout.includes(sample));
});
