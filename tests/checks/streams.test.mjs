import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { check, temporary } from "./harness.mjs";

test("C-DIAG-stream-aliases-not-reads", t => {
  const root = temporary(t, "DIAG", "good");
  writeFileSync(join(root, "index.server.ts"), [
    'import { stderr as diagnostic } from "node:process";',
    'const output = process.stdout;',
    'output.write("message");',
    'diagnostic.write("message");',
    'const interactive = process.stdout.isTTY;',
  ].join("\n"));
  const { status, rows } = check(root, "DIAG");
  assert.equal(status, 1);
  assert.deepEqual(rows.filter(row => row.reason).map(row => row.line), [3, 4]);
});
