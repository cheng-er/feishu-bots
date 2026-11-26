import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import test from "node:test";

const renameKey = Symbol.for("b6.rework2.rename");
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "node:fs/promises" && context.parentURL?.endsWith("/server/store/files.ts")) {
      return {
        url: "data:text/javascript,export * from 'node:fs/promises';export const rename=(...args)=>globalThis[Symbol.for('b6.rework2.rename')](...args);",
        shortCircuit: true,
      };
    }
    return next(specifier, context);
  },
});
globalThis[renameKey] = fs.rename;
const { createManagerMenu, createSetupService } = await import("../../server/bots/manager-menu.ts");
const { BotOperationsStore } = await import("../../server/store/bot-operations.ts");
hook.deregister();

const ttl = 30 * 60_000;

async function fixture(t, { realHandoff = false } = {}) {
  const root = await fs.mkdtemp(join(tmpdir(), "b6-rework2-"));
  const dataFile = join(root, "bot-operations.v1.json");
  const store = new BotOperationsStore({ root });
  await store.load();
  const starts = [], patches = [];
  const state = { now: 0, verifiedAt: "v1", patch: async () => {} };
  let sequence = 0, sent = 0;
  const ports = {
    appId: "cli_manager", locale: "en", store, now: () => state.now,
    identity: () => ({ appId: "cli_manager", openId: "owner", verifiedAt: state.verifiedAt }),
    config: async () => ({ directories: { version: 1, directories: [{ key: "w", name: "Work", path: root }] } }),
    catalog: async () => [{
      provider: "codex", label: "Codex", enabled: true, status: "ready",
      models: [{ id: "m", label: "Model" }], modes: [{ id: "auto", label: "Default" }],
    }],
    send: async () => ({ messageId: "msg" + (++sent), chatId: "private" }),
    update: async messageId => { patches.push(messageId); await state.patch(messageId); },
    start: async id => { starts.push(id); },
    cancel: async () => {},
    randomId: () => "id" + (++sequence),
  };
  const wizard = realHandoff
    ? await createSetupService({
      ...ports, sweepIntervalMs: 60_000,
      registerApp: async () => { starts.push("sdk"); throw new Error("Unexpected SDK call"); },
      secrets: () => { throw new Error("Unexpected credentials access"); },
    })
    : createManagerMenu(ports);
  t.after(async () => {
    globalThis[renameKey] = fs.rename;
    await wizard.stop();
    await store.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const open = () => wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  await open();
  const act = (revision, formValue) => wizard.action({
    operatorOpenId: "owner", chatId: "private", messageId: "msg1",
    value: { action: "new_bot_submit", formId: "id1", revision, direction: "next" }, formValue,
  });
  async function selectModel() {
    await act(0, { role: "Bot", directoryKey: "w", provider: "codex" });
    await act(1, { model: "m" });
  }
  const onPublish = (phase, run) => {
    globalThis[renameKey] = async (from, to) => {
      if (to === dataFile && JSON.parse(await fs.readFile(from, "utf8")).operations.id2?.phase === phase) {
        await run();
      }
      return fs.rename(from, to);
    };
  };
  const readOperations = async () => JSON.parse(await fs.readFile(dataFile, "utf8")).operations;
  return { wizard, state, starts, patches, store, open, act, selectModel, onPublish, readOperations };
}

for (const [number, invalidation] of [["01", "expiry"], ["02", "verification generation"]]) {
  test("B6-返工2-" + number + " (" + invalidation + ") during atomic publish leaves no operation or registration", async t => {
    const f = await fixture(t);
    await f.selectModel();
    f.state.now = ttl - 1;
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    f.onPublish("starting", () => { entered.resolve(); return release.promise; });
    try {
      assert.equal((await f.act(2, { modeId: "auto" })).toast.type, "info");
      await entered.promise;
      assert.deepEqual(await f.readOperations(), {});
      if (invalidation === "expiry") f.state.now++;
      else f.state.verifiedAt = "v2";
    } finally { release.resolve(); }
    await f.store.drain();
    await nextTurn();
    await f.wizard.stop();
    assert.deepEqual({ starts: f.starts, operations: await f.readOperations() }, { starts: [], operations: {} });
  });
}

test("B6-返工2-03 failed PATCH neither starves other cards nor queues overlapping sweeps", async t => {
  const f = await fixture(t);
  await f.open();
  f.state.now = ttl;
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  f.state.patch = async messageId => {
    if (messageId !== "msg1") return;
    entered.resolve();
    await release.promise;
    throw new Error("Message unavailable");
  };
  const first = f.wizard.expireForms();
  await entered.promise;
  const overlap = f.wizard.expireForms();
  release.resolve();
  await Promise.allSettled([first, overlap]);
  await Promise.allSettled([f.wizard.expireForms()]);
  const forms = f.store.get().wizardForms;
  assert.deepEqual({
    patches: f.patches, firstClosed: forms.id1.closed, firstWithdrawn: forms.id1.withdrawn,
    secondClosed: forms.id3.closed, secondWithdrawn: forms.id3.withdrawn,
  }, { patches: ["msg1", "msg2", "msg1"], firstClosed: true, firstWithdrawn: undefined,
    secondClosed: true, secondWithdrawn: true });
});

test("B6-返工2-04 an expired acceptance does not retry atomic replacement", async t => {
  const f = await fixture(t);
  await f.selectModel();
  f.state.now = ttl - 1;
  const entered = Promise.withResolvers();
  let attempts = 0;
  f.onPublish("starting", () => {
    if (++attempts !== 1) return;
    f.state.now++;
    entered.resolve();
    throw Object.assign(new Error("File busy"), { code: "EBUSY" });
  });
  assert.equal((await f.act(2, { modeId: "auto" })).toast.type, "info");
  await entered.promise;
  await f.store.drain();
  await nextTurn();
  await f.wizard.stop();
  assert.deepEqual({ attempts, starts: f.starts, operations: await f.readOperations() }, { attempts: 1, starts: [], operations: {} });
});

for (const [number, invalidation] of [["05", "expiry"], ["06", "verification generation"], ["07", "stop"]]) {
  test("B6-返工2-" + number + " (" + invalidation + ") during durable handoff prevents the SDK call", async t => {
    const f = await fixture(t, { realHandoff: true });
    await f.selectModel();
    f.state.now = ttl - 1;
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    let stopping;
    f.onPublish("needs_reconciliation", () => { entered.resolve(); return release.promise; });
    try {
      assert.equal((await f.act(2, { modeId: "auto" })).toast.type, "info");
      await entered.promise;
      assert.equal((await f.readOperations()).id2?.phase, "starting");
      if (invalidation === "expiry") f.state.now++;
      else if (invalidation === "verification generation") f.state.verifiedAt = "v2";
      else stopping = f.wizard.stop();
    } finally { release.resolve(); }
    await f.store.drain();
    await nextTurn();
    await (stopping ?? f.wizard.stop());
    assert.deepEqual({ starts: f.starts, operations: await f.readOperations() }, { starts: [], operations: {} });
  });
}
