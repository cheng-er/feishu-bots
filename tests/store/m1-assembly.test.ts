import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as paths from "../../server/store/paths.ts";

test("M1-15 production assembly isolates application roots and retains legacy location", async t => {
  const root = await mkdtemp(join(tmpdir(), "m1-assembly-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const assemble = (paths as typeof paths & { assembleStorage?: (root: string, appId?: string) => any }).assembleStorage;
  assert.equal(typeof assemble, "function");
  const legacy = assemble!(root);
  const first = assemble!(root, "cli_first");
  const second = assemble!(root, "cli_second");
  assert.equal(legacy.root, root);
  assert.equal(first.root, join(root, "apps", "cli_first"));
  assert.equal(first.sidecarRoot, first.root);
  assert.notEqual(first.sidecarRoot, second.sidecarRoot);
  await Promise.all([legacy.state.load(), first.state.load(), second.state.load()]);
  await first.state.update((draft: { seen: string[] }) => { draft.seen.push("same"); });
  await first.secrets.write({ appId: "cli_first", appSecret: "fictional" });
  assert.deepEqual(second.state.get().seen, []);
  assert.equal((await first.secrets.read()).appId, "cli_first");
  assert.equal(await second.secrets.read(), null);
  await Promise.all([legacy.close(), first.close(), second.close()]);
  assert.throws(() => assemble!(root, "../bad"));
});

test("M1-16 secret writes are fenced after closure", async t => {
  const root = await mkdtemp(join(tmpdir(), "m1-secret-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const assemble = (paths as typeof paths & { assembleStorage?: (root: string, appId?: string) => any }).assembleStorage;
  assert.equal(typeof assemble, "function");
  const storage = assemble!(root, "cli_first");
  await storage.secrets.write({ appId: "cli_first", appSecret: "original" });
  await storage.close();
  await assert.rejects(storage.secrets.write({ appId: "cli_first", appSecret: "changed" }));
  const reopened = assemble!(root, "cli_first");
  assert.equal((await reopened.secrets.read()).appSecret, "original");
  await reopened.close();
});
