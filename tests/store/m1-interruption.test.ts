import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assembleStorage } from "../../server/store/paths.ts";
import { BotCatalogStore } from "../../server/store/bot-catalog.ts";
import { PluginStateSchema } from "../../shared/state.ts";
import { fullV1Fixture } from "./m1-v1-fixture.ts";

async function scratch(t: import("node:test").TestContext) {
  const root = await fs.mkdtemp(join(tmpdir(), "m1-interruption-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}
function activate(t: import("node:test").TestContext) {
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}

for (const kind of ["state", "secret"] as const) {
  test(`M1-25 ${kind} delayed rename cannot publish after close`, { timeout: 5000 }, async t => {
    const root = await scratch(t);
    const storage = assembleStorage(root, "cli_test");
    await storage.state.load();
    await storage.state.update(d => { d.seen.push("old"); });
    await storage.secrets.write({ appId: "cli_test", appSecret: "old" });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    t.signal.addEventListener("abort", () => release.resolve(), { once: true });
    const rename = fs.rename.bind(fs);
    t.mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => { entered.resolve(); await release.promise; await rename(...args); });
    activate(t);
    const late = kind === "state" ? storage.state.update(d => { d.seen.push("late"); }) : storage.secrets.write({ appId: "cli_test", appSecret: "late" });
    const rejected = assert.rejects(late);
    try { await entered.promise; await storage.close(); } finally { release.resolve(); }
    await rejected; await storage.drain();
    const reopened = assembleStorage(root, "cli_test");
    await reopened.state.load();
    assert.deepEqual(reopened.state.get().seen, ["old"]);
    assert.equal((await reopened.secrets.read())?.appSecret, "old");
    await reopened.close();
  });
}

test("M1-26 failed rename and orphan temporary preserve committed state", async t => {
  const root = await scratch(t);
  const storage = assembleStorage(root, "cli_test");
  await storage.state.load(); await storage.state.update(d => { d.seen.push("old"); });
  const statePath = join(storage.root, "state.json");
  await fs.writeFile(statePath + ".interrupted.tmp", "incomplete");
  t.mock.method(fs, "rename", async () => { throw Object.assign(new Error("disk failure"), { code: "EIO" }); });
  activate(t);
  await assert.rejects(storage.state.update(d => { d.seen.push("new"); }), { code: "EIO" });
  assert.deepEqual(storage.state.get().seen, ["old"]);
  await storage.close();
  const reopened = assembleStorage(root, "cli_test"); await reopened.state.load();
  assert.deepEqual(reopened.state.get().seen, ["old"]);
  assert.equal(await fs.readFile(statePath + ".interrupted.tmp", "utf8"), "incomplete");
  await reopened.close();
});

test("M1-27 full v1 state and request keys survive load restart and rollback", async t => {
  const root = await scratch(t);
  const original = JSON.stringify(fullV1Fixture(), null, 2);
  await fs.writeFile(join(root, "state.json"), original);
  for (let i = 0; i < 2; i++) {
    const catalog = new BotCatalogStore({ root }); const legacy = assembleStorage(root);
    await catalog.load(); await legacy.state.load();
    const loaded = legacy.state.get();
    assert.equal(loaded.jobs[0]?.id, "request-key");
    assert.equal(loaded.approvals[0]?.requestId, "permission-key");
    assert.equal(loaded.groupCreations[0]?.state, "creating");
    assert.equal(loaded.gCardData?.[0]?.instanceKey, "task");
    assert.equal(loaded.stopRequests?.[0]?.messageId, "stop-key");
    await catalog.close(); await legacy.close();
  }
  const rollback = await fs.readFile(join(root, "state.json"), "utf8");
  assert.equal(rollback, original);
  assert.equal(PluginStateSchema.parse(JSON.parse(rollback)).jobs[0]?.id, "request-key");
});
