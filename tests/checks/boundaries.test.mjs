import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { check, temporary } from "./harness.mjs";

function put(root, file, text) {
  const target = join(root, file);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text);
}

test("C-IMPORT-transitive-both-entries", t => {
  const root = temporary(t, "IMPORT", "good");
  put(root, "index.client.tsx", 'export * from "./client/screen.ts";');
  put(root, "client/screen.ts", 'export type { Schema } from "../shared/schema.ts";');
  put(root, "shared/schema.ts", 'import "node:path";');
  put(root, "index.server.ts", 'void import("./server/adapter.ts");');
  put(root, "server/adapter.ts", 'const screen = require("../client/screen.ts");');
  const { rows, status } = check(root, "IMPORT");
  assert.equal(status, 1);
  assert.deepEqual(rows.filter(row => row.reason).map(row => row.file).sort(), ["server/adapter.ts", "shared/schema.ts"]);
});

test("C-FS-WRITE-bindings-and-open-flags", t => {
  const root = temporary(t, "FS-WRITE", "good");
  const methods = ["writeFile", "appendFile", "rename", "mkdir", "rm", "unlink", "createWriteStream"];
  put(root, "index.server.ts", [
    'import * as files from "node:fs";',
    ...methods.map(method => "files." + method + "('sample');"),
    'const { appendFile: append } = require("fs/promises");', 'append("sample", "");',
    'files.openSync("sample", "a+");', 'files.openSync("sample", 0);',
    'const unrelated = { rename() {} }; unrelated.rename();',
  ].join("\n"));
  const { rows, status } = check(root, "FS-WRITE");
  assert.equal(status, 1);
  assert.deepEqual(rows.filter(row => row.reason).map(row => row.line), [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
});

test("C-PACKAGE-packlist-and-metadata", t => {
  const root = temporary(t, "PACKAGE", "good");
  const metadata = file => JSON.parse(readFileSync(join(root, file), "utf8"));
  const pkg = metadata("package.json");
  pkg.files.push("scripts/");
  pkg.optionalDependencies = { extra: "1.0.0" };
  pkg.dependencies["@larksuiteoapi/node-sdk"] = "^1.76.0";
  put(root, "package.json", JSON.stringify(pkg));
  const manifest = metadata("paseo-plugin.json");
  manifest.requirements.paseo = "0.16.2";
  put(root, "paseo-plugin.json", JSON.stringify(manifest));
  const lock = metadata("npm-shrinkwrap.json");
  const entry = lock.packages["node_modules/@larksuiteoapi/node-sdk"];
  entry.resolved = "https://example.invalid/package.tgz";
  delete entry.integrity;
  put(root, "npm-shrinkwrap.json", JSON.stringify(lock));
  const { rows, status } = check(root, "PACKAGE");
  assert.equal(status, 1);
  const reasons = rows.filter(row => row.reason).map(row => row.reason);
  for (const reason of ["Paseo version range", "files whitelist", "not pinned", "Unexpected runtime dependency set", "npmjs source or integrity", "Unexpected packed file"]) assert.ok(reasons.some(text => text.includes(reason)), reason);
});

test("C-ALLOW-reason-required", t => {
  const root = temporary(t, "ALLOW", "good");
  put(root, "scripts/check-allow.json", JSON.stringify({ version: 1, items: [{ rule: "DIAG", file: "index.server.ts", reason: " " }] }));
  const { rows, status } = check(root, "DIAG");
  assert.equal(status, 1);
  assert.deepEqual(rows.filter(row => row.reason).map(row => row.rule).sort(), ["ALLOW", "DIAG"]);
});
