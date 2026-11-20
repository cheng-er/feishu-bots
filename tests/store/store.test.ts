import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { emptyState, PluginStateSchema } from "../../shared/state.ts";
import { dataRoot, ensureDir } from "../../server/store/paths.ts";
import { atomicWrite, readJsonStrict, StoreCorruptError } from "../../server/store/files.ts";
import { WriteChain } from "../../server/store/chain.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { readAppSecret, writeAppSecret } from "../../server/store/secret-store.ts";
import { logDiagnostic } from "../../server/diag/log.ts";

async function scratch(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "feishu-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("A1-injected-home-private-directory", async t => {
  const home = await scratch(t);
  const root = dataRoot({ PASEO_HOME: home });
  assert.equal(root, join(home, "plugin-data", "feishu-bots"));
  await mkdir(root, { recursive: true, mode: 0o755 });
  await ensureDir(root);
  const info = await stat(root);
  assert.ok(info.isDirectory());
  if (process.platform !== "win32") assert.equal(info.mode & 0o777, 0o700);
});

test("A2-strict-json-and-atomic-replacement", async t => {
  const root = await scratch(t);
  const file = join(root, "state.json");
  assert.equal(await readJsonStrict(file, PluginStateSchema), null);
  for (const contents of ["invalid-json-marker", '{"invalid-field-marker":1}']) {
    await atomicWrite(file, contents);
    await assert.rejects(readJsonStrict(file, PluginStateSchema), error => {
      assert.ok(error instanceof StoreCorruptError);
      assert.equal(error.path, file);
      assert.doesNotMatch(error.message, /marker/);
      return true;
    });
    assert.equal(await readFile(file, "utf8"), contents);
  }
  await atomicWrite(file, JSON.stringify(emptyState()));
  assert.deepEqual(await readJsonStrict(file, PluginStateSchema), emptyState());
});

test("A2-failed-rename-cleans-temporary-file", async t => {
  const root = await scratch(t);
  const directory = join(root, "occupied");
  await mkdir(directory);
  await assert.rejects(atomicWrite(directory, "payload"));
  assert.deepEqual(await readdir(root), ["occupied"]);
});

test("A3-strict-order-rejection-and-drain", async () => {
  const chain = new WriteChain();
  const gate = Promise.withResolvers<void>();
  const events: string[] = [];
  const first = chain.run(async () => {
    events.push("start");
    await gate.promise;
    events.push("end");
    throw Error("rejected");
  });
  const second = chain.run(async () => { events.push("next"); return 42; });
  const drained = chain.drain().then(() => events.push("drained"));
  await Promise.resolve();
  assert.deepEqual(events, ["start"]);
  gate.resolve();
  await assert.rejects(first, /rejected/);
  assert.equal(await second, 42);
  await drained;
  assert.deepEqual(events, ["start", "end", "next", "drained"]);
});

test("A4-concurrent-update-and-reload", async t => {
  const root = await scratch(t);
  const store = new StateStore({ root });
  await store.load();
  assert.deepEqual(store.get(), emptyState());
  const writes = Array.from({ length: 11 }, (_, index) => store.update(draft => {
    draft.bindings.push({ chatId: String(index), agentId: "agent", ownerOpenId: "owner", boundAt: "now" });
    if (index === 5) throw Error("mutator failed");
  }));
  const settled = await Promise.allSettled(writes);
  assert.deepEqual(settled.map(r => r.status), writes.map((_, i) => i === 5 ? "rejected" : "fulfilled"));
  await store.drain();
  const expected = ["0", "1", "2", "3", "4", "6", "7", "8", "9", "10"];
  assert.deepEqual(store.get().bindings.map(b => b.chatId), expected);
  const saved = store.get();
  const returned = await writes[10];
  assert.deepEqual(returned, saved);
  returned.bindings.pop();
  store.get().bindings.pop();
  assert.deepEqual(store.get(), saved);
  assert.deepEqual(JSON.parse(await readFile(join(root, "state.json"), "utf8")), saved);
  const reopened = new StateStore({ root });
  await reopened.load();
  assert.deepEqual(reopened.get(), saved);
});

test("A4-load-preserves-corrupt-state", async t => {
  const root = await scratch(t);
  const file = join(root, "state.json");
  const store = new StateStore({ root });
  for (const data of ['{"version":2}', "{truncated"]) {
    await writeFile(file, data);
    await assert.rejects(store.load(), StoreCorruptError);
    await assert.rejects(store.update(draft => draft.seen.push("new")));
    assert.equal(await readFile(file, "utf8"), data);
  }
});

test("A4-failed-commit-preserves-memory", async t => {
  const root = await scratch(t);
  const store = new StateStore({ root });
  await store.load();
  await mkdir(join(root, "state.json"));
  await assert.rejects(store.update(draft => draft.seen.push("uncommitted")));
  assert.deepEqual(store.get(), emptyState());
});

test("A5-private-secret-roundtrip-and-safe-errors", async t => {
  const root = await scratch(t);
  const value = { appId: "sample", appSecret: "fictional value" };
  const warnings = t.mock.method(console, "warn", () => {});
  assert.equal(await readAppSecret(root), null);
  await writeAppSecret(root, value);
  const file = join(root, "secrets", "app.json");
  assert.deepEqual(await readAppSecret(root), value);
  if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
  await writeFile(file, value.appSecret);
  await assert.rejects(readAppSecret(root), error => {
    assert.ok(error instanceof StoreCorruptError);
    assert.ok(!error.message.includes(value.appSecret));
    logDiagnostic(error.code, { message: error.message, ...value });
    return true;
  });
  const calls = JSON.stringify(warnings.mock.calls.map(c => c.arguments));
  assert.ok(calls.includes("STORE_CORRUPT"));
  assert.ok(!calls.includes(value.appSecret));
});
