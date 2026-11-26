import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assembleStorage } from "../../server/store/paths.ts";

test("M1-R8 suspended rename: transient unlink error must not permanently retain the storage lease", { timeout: 5000 }, async t => {
  const root = await fs.mkdtemp(join(tmpdir(), "m1-recheck-lease-"));
  const first = assembleStorage(root, "cli_role");
  await first.state.load();
  await first.state.update(d => { d.seen.push("committed"); });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const rm = fs.rm.bind(fs);
  const rename = fs.rename.bind(fs);
  let pendingTemporary;
  let failures = 0;
  t.after(async () => {
    release.resolve();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  });
  t.mock.method(fs, "rename", async (temporary, destination) => {
    pendingTemporary = temporary;
    entered.resolve();
    await release.promise;
    await rename(temporary, destination);
  });
  t.mock.method(fs, "rm", async (path, options) => {
    if (path === pendingTemporary && failures === 0) {
      failures += 1;
      throw Object.assign(new Error("bounded one-shot unlink failure"), {code: "EBUSY"});
    }
    await rm(path, options);
  });
  syncBuiltinESMExports();
  const late = first.state.update(d => { d.seen.push("late"); });
  const outcome = late.then(() => "fulfilled", error => error.code);
  let retry;
  try {
    await entered.promise;
    await assert.rejects(first.close(), {code:"EBUSY"});
    assert.throws(() => assembleStorage(root, "cli_role"), /Storage root already active/);
    retry = await first.close().then(() => "ok", error => error.code);
  } finally {
    release.resolve();
  }
  await outcome;
  await first.drain();
  let reopened;
  let reassembly;
  try {
    reopened = assembleStorage(root, "cli_role");
    await reopened.state.load();
    reassembly = reopened.state.get().seen.join(",");
  } catch (error) {
    reassembly = error.message;
  } finally {
    await reopened?.close();
  }
  assert.deepEqual({ failCount:failures, retry, reassembly }, {failCount:1, retry:"ok", reassembly:"committed"});
});
