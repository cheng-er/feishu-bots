import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FakeLark } from "../fakes/fake-lark.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { createRoleRuntime } from "../../server/runtime.ts";
test("M5a-R1-02 stop deadline fences pending state.json publish", async t => {
  const appId = "cli_0000000000000507";
  const root = await mkdtemp(join(tmpdir(), "m5a-review-fence-"));
  const storage = assembleStorage(root, appId), lark = new FakeLark();
  const runtime = createRoleRuntime({ appId, target: null }, storage, {
    home: root, claimApplication: async () => async () => {}, feishuForApp: async () => lark.deps,
    connectRole: async () => ({ connected: () => true, close: async () => {} }),
  });
  await storage.secrets.write({ appId, appSecret: "fixture" });
  await storage.state.update(state => { state.f6AppId = appId; });
  const destination = join(storage.root, "state.json");
  const before = await readFile(destination, "utf8");
  await runtime.start();
  const publish = Promise.withResolvers(), entered = Promise.withResolvers();
  const originalRename = fsPromises.rename;
  fsPromises.rename = async (from, to) => {
    if (to === destination) { entered.resolve(); await publish.promise; }
    return originalRename(from, to);
  };
  syncBuiltinESMExports();
  t.after(async () => { publish.resolve(); fsPromises.rename = originalRename; syncBuiltinESMExports();
    await runtime.dispose(); await rm(root, {recursive:true, force:true}); });
  const writing = storage.state.update(state => { state.f6AppId = null; }).then(() => "written", () => "rejected");
  await entered.promise;
  const started = performance.now();
  await runtime.stop();
  const stopMilliseconds = Math.round(performance.now() - started);
  assert.ok(stopMilliseconds < 1800);
  assert.equal(await readFile(destination, "utf8"), before);
  publish.resolve();
  const lateResult = await writing;
  const changedAfterStop = await readFile(destination, "utf8") !== before;
  console.log({ stopMilliseconds, lateResult, changedAfterStop });
  assert.equal(changedAfterStop, false, "old in-flight rename must be revoked by the stop deadline");
  assert.equal(lateResult, "rejected");
  await runtime.start();
  await storage.state.update(state => { state.f6AppId = null; });
  assert.notEqual(await readFile(destination, "utf8"), before, "new generation can publish after cleanup");
});
