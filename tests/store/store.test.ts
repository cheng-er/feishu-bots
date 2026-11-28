import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import timers from "node:timers/promises";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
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
    draft.bindings.push({ chatId: String(index), agentId: "agent-" + index, ownerOpenId: "owner", boundAt: "now" });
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

test("A1-normalize-home", async t => {
  const home = await scratch(t);
  const warn = t.mock.method(console, "warn", () => {});
  const fallback = join(homedir(), ".paseo", "plugin-data", "feishu-bots");
  assert.equal(dataRoot({ PASEO_HOME: "  " + home + " " }), join(home, "plugin-data", "feishu-bots"));
  assert.equal(dataRoot({ PASEO_HOME: "  " }), fallback);
  assert.equal(warn.mock.callCount(), 0);
  const invalid = ["nested/folder", "~", "~/folder"];
  if (process.platform === "win32") invalid.push("C:relative", "\\drive-relative");
  for (const relative of invalid) {
    assert.equal(dataRoot({ PASEO_HOME: relative }), fallback);
  }
  assert.equal(warn.mock.callCount(), invalid.length);
});

test("A3-drain-waits-for-late-enqueue", async () => {
  const chain = new WriteChain();
  const first = Promise.withResolvers<void>();
  const last = Promise.withResolvers<void>();
  const events: string[] = [];
  const initial = chain.run(() => first.promise);
  const drained = chain.drain().then(() => events.push("drained"));
  const late = chain.run(async () => { await last.promise; events.push("late"); });
  first.resolve();
  await initial;
  await new Promise<void>(resolve => setImmediate(resolve));
  last.resolve();
  await Promise.all([drained, late]);
  assert.deepEqual(events, ["late", "drained"]);
});

test("A4-reject-thenable-mutator", async t => {
  const root = await scratch(t);
  const store = new StateStore({ root });
  await store.load();
  const update = store.update(async draft => {
    draft.seen.push("before");
    await Promise.resolve();
    draft.seen.push("after");
    throw Error("late rejection");
  });
  await assert.rejects(update, /synchronous/);
  await assert.rejects(store.update(() => ({ then(resolve: () => void) { resolve(); } })), /synchronous/);
  assert.deepEqual(store.get(), emptyState());
  assert.deepEqual(await readdir(root), []);
});

test("A4-failed-mutator-disk-before-next-write", async t => {
  const root = await scratch(t);
  const store = new StateStore({ root });
  await store.update(draft => draft.seen.push("committed"));
  const file = join(root, "state.json");
  const before = await readFile(file);
  await assert.rejects(store.update(draft => {
    draft.seen.push("broken");
    throw Error("abort");
  }), /abort/);
  assert.deepEqual(await readFile(file), before);
  assert.deepEqual((await store.update(draft => draft.seen.push("later"))).seen, ["committed", "later"]);
});

test("A4-publish-after-commit", async t => {
  const root = await scratch(t);
  const store = new StateStore({ root });
  await store.load();
  const mutated = Promise.withResolvers<void>();
  const pending = store.update(draft => { draft.seen.push("new"); mutated.resolve(); });
  await mutated.promise;
  assert.deepEqual(store.get().seen, []);
  await pending;
  assert.deepEqual(store.get().seen, ["new"]);
  assert.deepEqual(JSON.parse(await readFile(join(root, "state.json"), "utf8")), store.get());
});

test("A5-empty-credentials", async t => {
  const root = await scratch(t);
  const value = { appId: "sample", appSecret: "private marker" };
  await writeAppSecret(root, value);
  const file = join(root, "secrets", "app.json");
  for (const key of ["appId", "appSecret"]) {
    const invalid = { ...value, [key]: "" };
    await assert.rejects(writeAppSecret(root, invalid), /Invalid app credentials/);
    assert.deepEqual(await readAppSecret(root), value);
    await writeFile(file, JSON.stringify(invalid));
    await assert.rejects(readAppSecret(root), StoreCorruptError);
    await writeAppSecret(root, value);
  }
});

// Node's named builtin exports are snapshots. Refresh them after installing and restoring spies.
function activateFsMocks(t: TestContext) {
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

test("A2-sync-before-close-and-rename", async t => {
  const root = await scratch(t);
  const file = join(root, "state.json");
  await writeFile(file, "old");
  const open = fs.open.bind(fs);
  const rename = fs.rename.bind(fs);
  const events: string[] = [];
  let syncFails = true;
  t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
    const handle = await open(...args);
    const close = handle.close.bind(handle);
    t.mock.method(handle, "close", async () => { events.push("close"); await close(); });
    const sync = handle.sync.bind(handle);
    t.mock.method(handle, "sync", async () => {
      events.push("sync");
      if (syncFails) throw Error("fsync failed");
      await sync();
    });
    return handle;
  });
  t.mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => {
    events.push("rename");
    await rename(...args);
  });
  activateFsMocks(t);
  await assert.rejects(atomicWrite(file, "new"), /fsync failed/);
  assert.deepEqual(await readFile(file, "utf8"), "old");
  assert.deepEqual(await readdir(root), ["state.json"]);
  syncFails = false;
  await atomicWrite(file, "new");
  assert.deepEqual(events, ["sync", "close", "sync", "close", "rename"]);
  assert.equal(await readFile(file, "utf8"), "new");
});

test("A2-transient-rename-retries", async t => {
  const root = await scratch(t);
  const file = join(root, "state.json");
  const rename = fs.rename.bind(fs);
  let codes = ["EPERM", "EBUSY", "EACCES"];
  const attempts = t.mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => {
    const code = codes.shift();
    if (code) throw Object.assign(Error(code), { code });
    await rename(...args);
  });
  const delays: number[] = [];
  t.mock.method(timers, "setTimeout", async (ms: number) => { delays.push(ms); });
  activateFsMocks(t);
  await atomicWrite(file, "committed");
  assert.deepEqual(delays, [50, 100, 200]);
  assert.equal(attempts.mock.callCount(), 4);
  for (const [code, count] of [["EBUSY", 4], ["ENOENT", 1]] as const) {
    codes = Array(count).fill(code);
    delays.length = 0;
    attempts.mock.resetCalls();
    await assert.rejects(atomicWrite(file, "discard"), { code });
    assert.equal(attempts.mock.callCount(), count);
    assert.deepEqual(delays, count === 1 ? [] : [50, 100, 200]);
    assert.equal(await readFile(file, "utf8"), "committed");
    assert.deepEqual(await readdir(root), ["state.json"]);
  }
});

test("A4-N1-close-during-fsync-discards-temp-and-queued-updates", {timeout:5000}, async t => {
  const root = await scratch(t);
  const store = new StateStore({root});
  await store.update(draft => { draft.seen.push("base"); });
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  t.signal.addEventListener("abort", () => release.resolve(), {once:true});
  const open = fs.open.bind(fs);
  t.mock.method(fs,"open", async (...args: Parameters<typeof fs.open>) => {
    const file = await open(...args);
    const sync = file.sync.bind(file);
    t.mock.method(file,"sync", async () => {
      entered.resolve(); await release.promise; await sync();
    });
    return file;
  });
  const rename = t.mock.method(fs,"rename");
  activateFsMocks(t);
  const stopped = {code:"STOPPED"};
  const first = assert.rejects(store.update(draft => {draft.seen.push("late");}),stopped);
  const second = assert.rejects(store.update(() => assert.fail("closed mutator ran")),stopped);
  try {
    await entered.promise;
    await store.close();
  } finally { release.resolve(); }
  await Promise.all([first,second,store.drain()]);
  assert.equal(rename.mock.callCount(),0);
  assert.deepEqual(await readdir(root),["state.json"]);
  assert.deepEqual(JSON.parse(await readFile(join(root,"state.json"),"utf8")).seen,["base"]);
  assert.deepEqual(store.get().seen,["base"]);
});

test("STORE_RENAME_DELAYS absorbs burst of 6 EPERM renames on BotOperationsStore", async t => {
  const { BotOperationsStore } = await import("../../server/store/bot-operations.ts");
  const root = await scratch(t);
  const ops = new BotOperationsStore({ root });
  await ops.load();
  const rename = fs.rename.bind(fs);
  let eperms = 6;
  const delays: number[] = [];
  t.mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => {
    if (eperms > 0) {
      eperms--;
      throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    }
    await rename(...args);
  });
  t.mock.method(timers, "setTimeout", async (ms: number) => { delays.push(ms); });
  activateFsMocks(t);
  await ops.update(draft => {
    draft.operations.op1 = {
      id: "op1", managerAppId: "cli_0000000000000001", managerOwnerOpenId: "owner",
      formMessageId: "m1", phase: "starting", name: "Bot", description: "",
      provider: "codex", model: "m", cwd: root,
    };
  });
  assert.equal(eperms, 0);
  assert.deepEqual(delays, [5, 10, 20, 40, 80, 150]);
  assert.equal(ops.get().operations.op1?.phase, "starting");
  await ops.close();
});
