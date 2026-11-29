import assert from "node:assert/strict";
import fsPromises, { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readJsonIfPresent } from "./wait.ts";

test("readJsonIfPresent returns parsed JSON, undefined on transient fs/parse errors, and rethrows other errors", async t => {
  const dir = await mkdtemp(join(tmpdir(), "feishu-wait-helper-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const missing = join(dir, "state.json");
  assert.equal(await readJsonIfPresent(missing), undefined);

  const partial = join(dir, "partial.json");
  await writeFile(partial, '{"jobs":[', "utf8");
  assert.equal(await readJsonIfPresent(partial), undefined);

  const empty = join(dir, "empty.json");
  await writeFile(empty, "", "utf8");
  assert.equal(await readJsonIfPresent(empty), undefined);

  const valid = join(dir, "valid.json");
  await writeFile(valid, JSON.stringify({ jobs: [{ id: "j1" }] }), "utf8");
  assert.deepEqual(await readJsonIfPresent<{ jobs: Array<{ id: string }> }>(valid), { jobs: [{ id: "j1" }] });

  // Non-transient error (reading a directory) must still throw.
  await assert.rejects(readJsonIfPresent(dir), { code: "EISDIR" });

  // Transient Windows atomic-replace errors (EPERM / EBUSY) return undefined; other errors rethrow.
  for (const code of ["EPERM", "EBUSY"] as const) {
    await t.test(`returns undefined on ${code}`, async st => {
      st.mock.method(fsPromises, "readFile", async () => {
        const err = Object.assign(new Error(`simulated ${code}`), { code });
        throw err;
      });
      assert.equal(await readJsonIfPresent(valid), undefined);
    });
  }

  await t.test("rethrows non-transient EIO error", async st => {
    st.mock.method(fsPromises, "readFile", async () => {
      const err = Object.assign(new Error("simulated EIO"), { code: "EIO" });
      throw err;
    });
    await assert.rejects(readJsonIfPresent(valid), { code: "EIO" });
  });
});
