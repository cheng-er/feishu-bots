import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { check, temporary } from "./harness.mjs";

const cases = JSON.parse(readFileSync(new URL("../../scripts/fixtures/rework/cases.json", import.meta.url), "utf8"));
for (const item of cases) test("C-" + item.rule + "-" + item.name, t => {
  const root = temporary(t, item.rule, "good");
  function write(file, source) {
    const target = join(root, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, source);
  }
  if (item.privacy) {
    execFileSync("git", ["init", "-q"], { cwd: root });
    write(".gitignore", ".local/\n");
    write(".local/personal-patterns.json", JSON.stringify({ version: 1, patterns: [{ name: "marker", regex: "SAMPLE_PRIVATE_MARK" }] }));
    execFileSync("git", ["add", "."], { cwd: root });
  }
  write(item.file, item.source);
  for (const [file, source] of Object.entries(item.files ?? {})) write(file, source);
  const { rows, status, stdout } = check(root, item.rule);
  assert.equal(status, item.status, stdout);
  const hits = rows.filter(row => row.rule === item.rule && row.reason);
  assert.equal(Boolean(hits.length), item.status === 1);
  if (item.lines) assert.deepEqual(hits.map(hit => hit.line), item.lines);
  if (item.privacy) {
    assert.ok(!stdout.includes("SAMPLE_PRIVATE_MARK"));
    if (item.name !== "untracked") assert.ok(stdout.includes("[personal:marker]"));
    if (item.rule === "PERSONAL") assert.ok(hits.every(hit => hit.reason === "marker"));
  }
});
