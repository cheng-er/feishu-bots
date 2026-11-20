import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../../scripts/check.mjs", import.meta.url));
export const fixture = (id, kind) => fileURLToPath(new URL("../../scripts/fixtures/" + id + "/" + kind + "/", import.meta.url));

export function check(root, id) {
  const args = [cli, "--root", root];
  if (id) args.push("--rule", id);
  const { status, stdout, stderr, error } = spawnSync(process.execPath, args, { encoding: "utf8" });
  if (error) throw error;
  assert.ok(stdout.trim(), stderr);
  const rows = stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.deepEqual(rows.at(-1), { result: ["pass", "fail", "error"][status] }, stdout);
  return { status, stdout, rows };
}

export function temporary(t, id, kind, name = "plugin") {
  const parent = mkdtempSync(join(tmpdir(), "feishu-check-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, name);
  cpSync(fixture(id, kind), root, { recursive: true });
  return root;
}

export function ruleCases(id, verifyBad) {
  for (const kind of ["bad", "good"]) {
    test("C-" + id + "-" + kind, () => {
      const { status, stdout, rows } = check(fixture(id, kind), id);
      const hits = rows.filter(row => row.rule === id && row.reason);
      assert.equal(status, kind === "bad" ? 1 : 0, stdout);
      const summary = rows.find(row => row.rule === id && "covered" in row);
      assert.ok(summary?.covered > 0, stdout);
      assert.equal(summary.violations, hits.length);
      assert.equal(hits.length > 0, kind === "bad");
      for (const hit of hits) {
        assert.deepEqual(Object.keys(hit).sort(), ["file", "line", "reason", "rule"]);
        assert.doesNotMatch(hit.file, /\\|^\/|^\w:/);
        assert.ok(Number.isInteger(hit.line) && hit.line > 0);
      }
      if (kind === "bad") verifyBad?.(hits, stdout);
    });
  }
}
